import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	CacheWarmer,
	HOUR,
	KEY_UPSTREAM,
	NO_BREAKDOWN,
	WITH_WRITE,
	clock,
	flush,
	fresh,
	gateway,
	harness,
	online,
	traces,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import {
	FIVE_MINUTE_WRITE,
	GPT_DATA,
	HOUR_WRITE,
	MODELS,
	UNCONFIRMED,
	adapterPayload,
	claude,
	lastFooter,
	noNetwork,
	ownedRefresh,
	plainMarker,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";

// ------------------------------------------------------------------------------- the owned period's one expiry

// The reviewer's 1c: a preparation that takes 7 s (a credential lookup). The hit counts from when the refresh left, not
// from when its preparation started: the cache is warm to 1,958 s, past the window's end at 1,955 s, so no seventh
// refresh goes out (counted from the start of preparation, 1,951 s, one more went out at 1,926 s).
test("the owned period's expiry: a hit counts from when its refresh passed the last gate, not from the start of a slow preparation", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ keepWarmMinutes: 30, compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.state.beforePayload = () => {
		if (h.state.attempts === 6) mock.timers.tick(7_000);
	};
	// Pi goes idle at 155 s, so the window ends at 1,955 s.
	mock.timers.tick(154_000);
	h.emit("agent_settled");
	await h.idle(HOUR);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000),
		[276, 551, 826, 1101, 1376, 1658],
		"the sixth left at 1,658 s after a 7-s preparation; no seventh",
	);
	assert.equal(traces().find((r) => r.stop)?.stop, "limit");
});

// The reviewer's 1d: the period before's refresh, cancelled by a real answer, settles late with its hit, after the new
// period's own hit. It moves nothing in the new period: the new period's refresh due at 1,200 s goes out.
test("the owned period's expiry: a late settlement of the period before's refresh moves nothing in the new period", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, hold: (n) => n === 1 });
	h.state.ignoresAbort = true;
	h.emit("agent_settled");
	await h.idle(649_000);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000),
		[276],
	);
	// A real answer at 650 s: a new period; the first refresh's stream stays open (the transport ignores the cancellation).
	h.run(true);
	await h.idle(331_000);
	// Held for the model until 10 minutes after the first left (876 s), then sent at 925 s with a hit.
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000),
		[276, 925],
	);
	// At 981 s the old stream settles with its hit from 276 s.
	h.release();
	await flush();
	await h.idle(400_000);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000).slice(0, 3),
		[276, 925, 1200],
		"the refresh due 25 s before 1,225 s goes out",
	);
});

// The reviewer's 1e: Pi's own refresh entry recorded at 1,850 s (the receipt of a request sent earlier) after the
// extension's refresh at 1,711 s: the next refresh counts from 1,711 s and goes out before the cache expires at 3,511 s.
test("the owned period's expiry: Pi's refresh entries, or when they were recorded, move nothing", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 1800, cost: WITH_WRITE, model: NO_BREAKDOWN });
	h.emit("agent_settled");
	await h.idle(1_800_000);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000),
		[1711],
	);
	mock.timers.tick(49_000);
	h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, h.usage());
	await h.idle(1_800_000);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000).slice(0, 2),
		[1711, 3421],
		"90 s before 3,511 s (counted from Pi's entry: 3,560 s, after the cache expired)",
	);
});

// The reviewer's first sequence: the period started on the login's hour; at 400 s an answer shows the API key's
// 5-minute route served the request. The lifetime read now is shorter: warming ends ("unable"), and every reader counts
// with the 5 minutes from then on, which have passed: the footer reads cold and no summary is sent at 3,580 s.
test("the owned period never counts a longer lifetime than the one read now: a route change reported by an answer", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	clock();
	fresh();
	const keyRoute = gateway(t, 300);
	const h = harness({ lifetime: 3600, cost: WITH_WRITE, ui: true, sent: plainMarker, answer: CONFIRMING_HOUR });
	h.emit("agent_settled");
	await h.idle(399_000);
	assert.match(lastFooter(h) ?? "", /^cache warm · 53m left/);
	keyRoute(h);
	await h.idle(15_000);
	assert.match(lastFooter(h) ?? "", /^cache cold/, "cold from then");
	assert.match(await h.command("cache-keeper"), /cache: expiry not known \(lifetime 5 min/);
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 0, "no summary after the shorter lifetime passed");
	assert.deepEqual(h.warms, []);
	assert.match(
		traces().find((r) => r.stop)?.reason ?? "",
		/^the request's cache now lasts 5 min by the route's data, the cached request was written with 60 min$/,
	);
});

// The reviewer's second sequence: Pi's own refresh during a long run comes back after the period started, through the
// API key's route (2.5 minutes). The period's 10-minute expiry counts with 2.5 minutes from then: long passed.
test("the owned period never counts a longer lifetime than the one read now: a route change reported by Pi's in-run refresh", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	clock();
	fresh();
	const keyRoute = gateway(t, 150, 600);
	const h = harness({ lifetime: 600, cost: WITH_WRITE, ui: true, model: NO_BREAKDOWN });
	// The answer's request at 1 s; the answer streams until 545 s, and Pi's warmer refreshes the request at 541 s.
	h.state.idle = false;
	h.emit("agent_start");
	const piSent: number[] = [];
	let landed: (() => void) | undefined;
	const answer = () => ({ stopReason: "stop", provider: h.model.provider, model: h.model.id, usage: h.usage() });
	const warmer = new CacheWarmer(
		{
			streamSimple: () => {
				piSent.push(Date.now());
				return { result: () => new Promise((resolve) => (landed = () => resolve(answer()))) };
			},
		},
		h.ctx.sessionManager,
		() => "idle",
		async (event: { action: string }) =>
			(h.emit("cache_warming_decision", event) as { action?: string } | undefined)?.action ?? event.action,
	);
	t.after(() => warmer.cancel());
	warmer.start({ model: h.model, context: { messages: [] }, options: {} }, () => true);
	for (let s = 0; s < 544; s++) {
		mock.timers.tick(1000);
		await flush();
	}
	assert.deepEqual(piSent, [541_000]);
	h.state.idle = true;
	h.emit("agent_settled");
	warmer.onAgentSettled();
	assert.match(lastFooter(h) ?? "", /^cache warm · 0:56 left/, "owned, on the login's 10 minutes");
	await h.idle(3_000);
	// Pi's refresh lands; the proxy says the API key served it.
	landed?.();
	keyRoute(h);
	await flush();
	await h.idle(15_000);
	// The key named by its marker: its own 150 s, counted from Pi's refresh it served, never the login's 10 minutes.
	assert.match(lastFooter(h) ?? "", /^cache warm · 2m left/);
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 0, "no summary after the shorter lifetime passed");
	assert.deepEqual(h.warms, [], "nothing sent on the fallback's cache");
});

test("the owned period stops warming if another window drops the lifetime from its catalog", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh();
	const h = harness({ lifetime: 3600, cost: WITH_WRITE, ui: true, model: NO_BREAKDOWN });
	h.emit("agent_settled");
	await h.idle(100_000);
	h.data({ promptCache: undefined });
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 0);
	assert.deepEqual(h.warms, []);
	assert.deepEqual(h.decide(), { action: "stop" }, "Pi stays stopped on unknown lifetime");
});

// ------------------------------------------------------------------- a marker that states no lifetime: the route's

test("route lifetimes: a plain marker on a route whose data gives the short tier an hour, the answer reporting a 1-hour write: owned at one hour, refreshed at 57 minutes, within the budget", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker, answer: HOUR_WRITE });
	assert.equal(await ownedRefresh(h, HOUR), 3_421_000, "57 min after the answer at 1 s");
	assert.equal(h.warms.length, 1);
	const refresh = traces().find((r) => r.event === "warm" && r.action === "warm");
	assert.equal(refresh.lifetimeSeconds, 3600);
	assert.equal(refresh.budget.unit, "count", "counted in refreshes at the period's start quote");
	assert.equal(refresh.stop, undefined, "warming goes on");
});

test("route lifetimes: the same request whose answer reports the 5-minute write (the proxy fell back to an API key): Pi's, never kept warm on the fallback, nor at an hour", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	// The proxy said the API key served it, the fallback below the login: no paid action rests on a fallback (the
	// gateway may move back to the login at any time), so the period is Pi's.
	clock();
	fresh({ compactBeforeExpiry: false });
	gateway(t, 300);
	const served = harness({
		lifetime: 3600,
		sent: plainMarker,
		answer: FIVE_MINUTE_WRITE,
		report: { provider: "provimux", model: "sub/claude", upstreams: [KEY_UPSTREAM] },
	});
	served.emit("agent_settled");
	assert.equal(served.decide(), undefined, "not owned on the fallback");
	assert.match(
		await served.command("cache-keeper"),
		/left to Pi's own warming: the latest answer came from a fallback account \(a\.k+\), not the one at the top priority; through a gateway with a fallback account, at most one refresh or summary/,
	);
	await served.idle(2 * HOUR);
	assert.equal(served.state.attempts, 0);
	// Nobody said so: the data gives the short tier an hour, the answer's split was not told (Pi's 0, never five minutes):
	// nothing confirms the hour, so Pi's.
	clock();
	fresh({ compactBeforeExpiry: false });
	const unsaid = harness({ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker, answer: FIVE_MINUTE_WRITE });
	unsaid.emit("agent_settled");
	assert.deepEqual(unsaid.decide(), { action: "stop" }, "safety-declined: Pi stopped");
	assert.match(
		await unsaid.command("cache-keeper"),
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request states no cache lifetime \(system\[0\]\.cache_control\), and the route's lifetime for its tier \(60 min\) is not the 5 min that marker defaults to; the answer did not report a cache write, all of it in that cache, that confirms it/,
	);
	await unsaid.idle(2 * HOUR);
	assert.equal(unsaid.state.attempts, 0, "the extension sends nothing");
});

test("route lifetimes: only the period's own answer confirms an unstated 1h route: pure read is declined and stops Pi", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker });
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "unconfirmed start: Pi stopped");
	assert.match(
		await h.command("cache-keeper"),
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request states no cache lifetime \(system\[0\]\.cache_control\), and the route's lifetime for its tier \(60 min\) is not the 5 min that marker defaults to; the answer did not report a cache write, all of it in that cache, that confirms it/,
	);
	await h.idle(2 * HOUR);
	assert.equal(h.state.attempts, 0);
	clock();
	fresh({ compactBeforeExpiry: false });
	const earlier = {
		role: "assistant",
		content: [],
		timestamp: 500,
		stopReason: "stop",
		provider: "provimux",
		model: "sub/claude",
		usage: { input: 2, output: 5, cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
	};
	const readOnly = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		sent: plainMarker,
		before: [{ type: "message", id: "e", parentId: null, timestamp: new Date(500).toISOString(), message: earlier }],
	});
	readOnly.emit("agent_settled");
	assert.deepEqual(readOnly.decide(), { action: "stop" });
	assert.match(await readOnly.command("cache-keeper"), UNCONFIRMED);
	await readOnly.idle(2 * HOUR);
	assert.equal(readOnly.state.attempts, 0, "nothing sent: no cold refresh at 3,420 s");
	clock();
	fresh({ compactBeforeExpiry: false });
	const proven = harness({ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker, answer: HOUR_WRITE });
	assert.equal(await ownedRefresh(proven, HOUR), 3_421_000);
	clock();
	fresh({ compactBeforeExpiry: false });
	const other = { ...earlier, provider: "claude-bridge", model: "opus" };
	const unproven = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		sent: plainMarker,
		before: [{ type: "message", id: "e", parentId: null, timestamp: new Date(500).toISOString(), message: other }],
	});
	unproven.emit("agent_settled");
	assert.deepEqual(unproven.decide(), { action: "stop" });
});

// Every row of the probe (route data in seconds for the short and the long tier, the request's marker, the bucket the
// answer reports), keep-warm on: owned at a lifetime, with the first refresh 5% (at least 25 s) before it expires, or
// Pi's, with why. The bucket is evidence of a lifetime: owned only where it is the request's lifetime. For a marker
// without ttl, a write all of it into the 1-hour cache where the route's data gives the tier less is the request's
// lifetime: the route served it for the hour (0.11.3 left it to Pi).
const PROBE_ROUTES: Record<string, { short?: number; long?: number } | undefined> = {
	"300/3600": { short: 300, long: 3600 },
	"3600/3600": { short: 3600, long: 3600 },
	"3600/-": { short: 3600 },
	"3600/7200": { short: 3600, long: 7200 },
	"300/1800": { short: 300, long: 1800 },
	"1800/3600": { short: 1800, long: 3600 },
	"300/300": { short: 300, long: 300 },
	"-/-": undefined,
};

const PROBE_MARKERS = { plain: { type: "ephemeral" }, "1h": { type: "ephemeral", ttl: "1h" } } as const;

const PROBE_BUCKETS = { "5m": FIVE_MINUTE_WRITE, "1h": HOUR_WRITE, none: {} } as const;

const probeRequest = (marker: keyof typeof PROBE_MARKERS) => ({
	...plainMarker,
	system: [{ type: "text", text: "s", cache_control: PROBE_MARKERS[marker] }],
});

const probeHarness = (
	route: string,
	marker: keyof typeof PROBE_MARKERS,
	bucket: keyof typeof PROBE_BUCKETS,
	options: Options = {},
) =>
	harness({
		cost: WITH_WRITE,
		model: { provider: "gw", promptCache: PROBE_ROUTES[route] },
		sent: probeRequest(marker),
		answer: PROBE_BUCKETS[bucket],
		...options,
	});

const DISAGREE = /an answer of this model reports a \d+ min cache write; the request's cache lasts \d+ min/;

const STATED = /the request's cache lifetime does not match the model data/;

const UNKNOWN = /the cache lifetime is unknown/;

const STATED_UNCONFIRMED =
	/the request states a \d+ min cache lifetime, and no answer on this branch reported a confirmed 1-hour cache write/;
const NO_LIFETIME_PUBLISHED = /(the cache lifetime is unknown|providers\.dev publishes no cache lifetime)/;

// Probe table: no reportedMs upgrade on unadvertised 1h writes, no unproven 1h from "no breakdown",
// no pure-read Turn 1 on 1h, and no stated 1h when long lifetime is unpublished.
const KEEP_WARM_ROWS: [string, keyof typeof PROBE_MARKERS, keyof typeof PROBE_BUCKETS, number | RegExp][] = [
	["300/3600", "plain", "5m", 300],
	["300/3600", "plain", "1h", DISAGREE],
	["300/3600", "plain", "none", 300],
	["300/3600", "1h", "5m", STATED_UNCONFIRMED],
	["300/3600", "1h", "1h", 3600],
	["300/3600", "1h", "none", STATED_UNCONFIRMED],
	["3600/3600", "plain", "5m", UNCONFIRMED],
	["3600/3600", "plain", "1h", 3600],
	["3600/3600", "plain", "none", UNCONFIRMED],
	["3600/3600", "1h", "5m", STATED_UNCONFIRMED],
	["3600/3600", "1h", "1h", 3600],
	["3600/3600", "1h", "none", STATED_UNCONFIRMED],
	["3600/-", "plain", "5m", UNCONFIRMED],
	["3600/-", "plain", "1h", 3600],
	["3600/-", "plain", "none", UNCONFIRMED],
	["3600/-", "1h", "5m", NO_LIFETIME_PUBLISHED],
	["3600/-", "1h", "1h", NO_LIFETIME_PUBLISHED],
	["3600/-", "1h", "none", NO_LIFETIME_PUBLISHED],
	["3600/7200", "plain", "5m", UNCONFIRMED],
	["3600/7200", "plain", "1h", 3600],
	["3600/7200", "plain", "none", UNCONFIRMED],
	["3600/7200", "1h", "5m", STATED],
	["3600/7200", "1h", "1h", STATED],
	["3600/7200", "1h", "none", STATED],
	["300/1800", "plain", "5m", 300],
	["300/1800", "plain", "1h", DISAGREE],
	["300/1800", "plain", "none", 300],
	["300/1800", "1h", "5m", STATED],
	["300/1800", "1h", "1h", STATED],
	["300/1800", "1h", "none", STATED],
	["1800/3600", "plain", "5m", UNCONFIRMED],
	["1800/3600", "plain", "1h", DISAGREE],
	["1800/3600", "plain", "none", UNCONFIRMED],
	["1800/3600", "1h", "5m", STATED_UNCONFIRMED],
	["1800/3600", "1h", "1h", 3600],
	["1800/3600", "1h", "none", STATED_UNCONFIRMED],
	["300/300", "plain", "5m", 300],
	["300/300", "plain", "1h", DISAGREE],
	["-/-", "plain", "5m", NO_LIFETIME_PUBLISHED],
	["-/-", "plain", "1h", NO_LIFETIME_PUBLISHED],
	["-/-", "plain", "none", NO_LIFETIME_PUBLISHED],
	["-/-", "1h", "5m", NO_LIFETIME_PUBLISHED],
	["-/-", "1h", "1h", NO_LIFETIME_PUBLISHED],
	["-/-", "1h", "none", NO_LIFETIME_PUBLISHED],
];

test("route lifetimes, keep-warm on: every row of the probe is owned at the proven lifetime, else safety-declined (Pi stopped)", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [route, marker, bucket, expected] of KEEP_WARM_ROWS) {
		const label = `${route}, ${marker} marker, ${bucket} bucket`;
		withRetention(t, marker === "1h" ? "long" : undefined);
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = probeHarness(route, marker, bucket);
		if (typeof expected === "number") {
			const at = await ownedRefresh(h, (expected + 10) * 1000);
			assert.equal(at, 1_000 + expected * 1000 - Math.max(25_000, expected * 50), `${label}: the first refresh`);
			const refresh = traces().find((r) => r.event === "warm" && r.action === "warm");
			assert.equal(refresh?.lifetimeSeconds, expected, `${label}: the period's lifetime`);
		} else {
			h.emit("agent_settled");
			const unmeasuredPlain = route === "-/-" && marker === "plain" && bucket !== "1h";
			assert.deepEqual(
				h.decide(),
				unmeasuredPlain ? undefined : { action: "stop" },
				`${label}: ${unmeasuredPlain ? "unmeasured plain left to Pi" : "safety-declined stops Pi"}`,
			);
			const status = await h.command("cache-keeper");
			const prefix = unmeasuredPlain
				? "left to Pi's own warming: "
				: "warming is stopped for this idle period \\(Pi's own warming is told to stop\\): ";
			assert.match(status, new RegExp(`${prefix}${expected.source}`), label);
			if (!unmeasuredPlain) assert.match(status, /\ncache: lifetime unknown/, `${label}: no unproven countdown`);
			await h.idle(HOUR + 10_000);
			assert.equal(h.state.attempts, 0, `${label}: the extension sends nothing`);
		}
	}
});

test("route lifetimes: a period owned by the data for the tier asked names that source, not the bucket's", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = probeHarness("3600/-", "plain", "1h");
	assert.equal(await ownedRefresh(h, HOUR), 3_421_000);
	assert.equal(traces().find((r) => r.event === "warm" && r.action === "warm").lifetimeSource, "providers.dev");
});

test("route lifetimes: Claude on Anthropic API with real adapter — 5m works, confirmed 1h works, pure-read Turn 1 on 1h & unadvertised 1h on plain are declined", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	for (const [retention, answer, at] of [
		["short", FIVE_MINUTE_WRITE, 276_000],
		["short", {}, 276_000],
		["long", HOUR_WRITE, 3_421_000],
	] as const) {
		withRetention(t, retention === "long" ? "long" : undefined);
		clock();
		fresh({ compactBeforeExpiry: false });
		const sent = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: retention }, systemAndUser);
		const h = harness({ model: { ...claude(), cost: WITH_WRITE }, sent, answer, stream: viaRealAdapter(claude()) });
		assert.equal(await ownedRefresh(h, HOUR), at, `${retention} ${JSON.stringify(answer)}`);
	}
	// Pure-read Turn 1 on explicit 1h with zero prior branch writes is declined (and stops Pi).
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const longSent = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	const pureReadLong = harness({
		model: { ...claude(), cost: WITH_WRITE },
		sent: longSent,
		answer: {},
		stream: viaRealAdapter(claude()),
	});
	pureReadLong.emit("agent_settled");
	assert.deepEqual(pureReadLong.decide(), { action: "stop" }, "pure-read Turn 1 on 1h stops Pi");
	await pureReadLong.idle(HOUR + 10_000);
	assert.equal(pureReadLong.state.attempts, 0, "pure-read Turn 1 sends no refresh");

	// Plain marker on 5m route whose answer writes 1h is declined (no reportedMs upgrade).
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const sent = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
	const h = harness({
		model: { ...claude(), cost: WITH_WRITE },
		sent,
		answer: HOUR_WRITE,
		stream: viaRealAdapter(claude()),
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "unadvertised 1h on plain marker stops Pi");
	await h.idle(HOUR + 10_000);
	assert.equal(h.state.attempts, 0, "unadvertised 1h sends no refresh");
});

test("route lifetimes: a format whose answers report no bucket goes by the data, as before (GPT-6.1 Sol on OpenAI's API, providers.dev's 30 minutes)", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const real = MODELS.openai["gpt-6.1-sol"];
	const model = { ...real, promptCache: GPT_DATA, cost: WITH_WRITE };
	const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
	const h = harness({ model, sent, stream: viaRealAdapter(model) });
	assert.equal(await ownedRefresh(h), 1_711_000, "providers.dev's 30 minutes, no bucket");
	assert.equal(traces().find((r) => r.event === "warm" && r.action !== "pi-stopped").lifetimeSource, "providers.dev");
});
