import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	HOUR,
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
	HOUR_WRITE,
	STATED_HOUR,
	lastFooter,
	ownedRefresh,
	plainMarker,
	refreshesOf,
	withRetention,
} from "./keep-warm-cases.ts";

// ------------------------------- the reviewer's third look: evidence after the start, mixed writes, a model round trip

// The reviewer's signalled sequence: the login's route keeps the plain marker's short tier for an hour, and the
// period's own answer reported the 1-hour write, so the period is the extension's at the hour. Pi's refresh from the run
// is answered by the API key's route: its receipt (at 273 s) reports a 5-minute write, and the gateway says so. Either
// one alone is evidence against the hour: the period is Pi's from then on, Pi's refresh at 543 s goes out, and the
// extension sends nothing (no cold re-send at 3,420 s).
test("evidence since the start: Pi's refresh reporting a write of another lifetime, or the route read now giving another, hands the period to Pi: Pi's next refresh goes out, the extension sends nothing", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	withRetention(t, undefined);
	const receipt = { input: 5, output: 1, cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 };
	for (const evidence of ["the receipt and the route", "the receipt only", "the route only"] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const keyRoute = gateway(t, 300);
		const h = harness({
			lifetime: 3600,
			cost: WITH_WRITE,
			sent: plainMarker,
			answer: { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
		});
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, `${evidence}: owned at the login's hour`);
		await h.idle(272_000);
		if (evidence !== "the route only")
			h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, receipt);
		if (evidence !== "the receipt only") keyRoute(h);
		await h.idle(270_000);
		// Mid-idle evidence against ends warming and keeps Pi stopped (never hands over to Pi).
		assert.deepEqual(h.decide(), { action: "stop" }, `${evidence}: Pi stays stopped at 543 s`);
		await h.idle(2 * HOUR);
		await flush();
		assert.deepEqual(refreshesOf(h), [], `${evidence}: the extension sends nothing`);
		const stops = traces().filter((r) => r.stop);
		assert.deepEqual(
			stops.map((r) => r.stop),
			["unable"],
			`${evidence}: warming ended once`,
		);
		assert.match(
			stops[0].reason,
			evidence === "the receipt only"
				? /^a refresh of Pi's after the answer reports a cache write partly in the 5-minute and partly in the 1-hour cache; the request's cache lasts 60 min by the route's data$/
				: /^the request's cache now lasts 5 min by the route's data, the cached request was written with 60 min$/,
			evidence,
		);
		const shown = await h.command("cache-keeper");
		assert.match(shown, /keep-warm ended \(the request can't be re-sent\)/, evidence);
		// Counted as never longer than the five minutes read since.
		assert.match(shown, /\(lifetime 5 min, /, evidence);
	}
	// The receipt already on the branch when Pi goes idle (Pi's refresh during the run settled first): safety-declined (Pi stopped).
	clock();
	fresh({ compactBeforeExpiry: false });
	gateway(t, 300);
	const early = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		sent: plainMarker,
		answer: { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
	});
	mock.timers.tick(272_000);
	early.ctx.sessionManager.appendUsage("cache_warm", early.model.provider, early.model.id, receipt);
	early.emit("agent_settled");
	assert.deepEqual(early.decide(), { action: "stop" });
	assert.match(
		await early.command("cache-keeper"),
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): a refresh of Pi's after the answer reports a cache write partly in the 5-minute and partly in the 1-hour cache/,
	);
	// A receipt that reports a 1-hour write, or that only read, is no evidence against the hour: still the extension's.
	// A receipt with no breakdown (cacheWrite1h: 0) invalidates warming and keeps Pi stopped.
	for (const [usage, expectEnded] of [
		[{ ...receipt, cacheWrite1h: 30_000 }, false],
		[{ ...receipt, cacheRead: 600_000, cacheWrite: 0 }, false],
		[{ ...receipt, cacheWrite1h: 0 }, true],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		gateway(t, 300);
		const h = harness({
			lifetime: 3600,
			cost: WITH_WRITE,
			sent: plainMarker,
			answer: { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
		});
		h.emit("agent_settled");
		await h.idle(272_000);
		h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, usage);
		await h.idle(270_000);
		assert.deepEqual(h.decide(), { action: "stop" }, JSON.stringify(usage));
		await h.idle(HOUR);
		assert.equal(refreshesOf(h).length, expectEnded ? 0 : 1, JSON.stringify(usage));
	}
});

// The reviewer's mixed write: 4,096 of 180,000 written tokens in the 1-hour cache, the rest in the 5-minute one. Evidence of neither
// lifetime: never a confirmation, and after it the model's periods are Pi's until an answer reports a write in one cache
// only; an answer that only read does not open ownership.
test("mixed writes: a write partly in each cache confirms no lifetime: the period is Pi's, counted as before (5 minutes), and stays so until a write in one cache only", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	const mixed = { cacheRead: 0, cacheWrite: 180_000, cacheWrite1h: 4_096 };
	// On a route whose tiers both last five minutes: Pi's; and with two lifetimes reported, compacting before expiry sends
	// no summary (0.10 sent it at 3,580 s, after the five-minute part had expired): Pi's own compaction is left to do it.
	clock();
	fresh({ minContextTokens: 0 });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, answer: mixed });
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	const shown = await h.command("cache-keeper");
	assert.match(
		shown,
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): the answer reports cache writes in both tiers \(5 min and 1 h\)/,
	);
	assert.match(shown, /\ncache: lifetime unknown /);
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 0);
	// With keep-warm off, plain mode hits expiryEvidence and skips compacting before expiry on the split write.
	clock();
	fresh({ keepWarmMinutes: 0, minContextTokens: 0 });
	const keepWarmOff = harness({ lifetime: 300, cost: WITH_WRITE, answer: mixed });
	keepWarmOff.emit("agent_settled");
	await keepWarmOff.idle(HOUR);
	assert.equal(keepWarmOff.state.compacts, 0);
	assert.deepEqual(
		traces()
			.filter((r) => r.event === "expiry")
			.map((r) => [r.action, r.reason]),
		[["skip", "the last cache write was split between the 5-minute and the 1-hour cache: compacting is left to Pi"]],
	);
	// An earlier answer of the model wrote partly in each cache; the period's answer only read. A request that states
	// the hour, on a route whose long tier lasts an hour: Pi's, nothing sent.
	const before = (usage: Record<string, number>) => [
		{
			type: "message",
			id: "e",
			parentId: null,
			timestamp: new Date(500).toISOString(),
			message: {
				role: "assistant",
				content: [],
				timestamp: 500,
				stopReason: "stop",
				provider: "provimux",
				model: "sub/claude",
				usage: { input: 2, output: 5, cacheRead: 0, ...usage },
			},
		},
	];
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const readOnly = harness({
		cost: WITH_WRITE,
		model: { promptCache: { short: 300, long: 3600 } },
		sent: STATED_HOUR,
		before: before(mixed),
	});
	readOnly.emit("agent_settled");
	assert.deepEqual(readOnly.decide(), { action: "stop" });
	assert.match(
		await readOnly.command("cache-keeper"),
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): an answer of this model reports a cache write partly in the 5-minute and partly in the 1-hour cache/,
	);
	await readOnly.idle(2 * HOUR);
	await flush();
	assert.deepEqual(refreshesOf(readOnly), [], "no re-send at 3,420 s");
	// The period's own answer reports a write all in the 1-hour cache: the mixed write is behind it.
	clock();
	fresh({ compactBeforeExpiry: false });
	const pure = harness({
		cost: WITH_WRITE,
		model: { promptCache: { short: 300, long: 3600 } },
		sent: STATED_HOUR,
		before: before(mixed),
		answer: HOUR_WRITE,
	});
	assert.equal(await ownedRefresh(pure, HOUR), 3_421_000);
	// On a route whose short tier lasts an hour, a plain marker: the mixed write confirms nothing.
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const plain = harness({ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker, answer: mixed });
	plain.emit("agent_settled");
	assert.deepEqual(plain.decide(), { action: "stop" });
	await plain.idle(2 * HOUR);
	await flush();
	assert.deepEqual(refreshesOf(plain), []);
});

// The reviewer's model round trip: the model switched away and back without a message. The extension let go of the period's request with the
// first switch, so it can't refresh the period: the period is Pi's, and Pi's warming is never told to stop (it was told
// so at 270 s, and neither warmer sent anything). Also on a plain five-minute route, as on 0.5.3.
test("a model round trip: a model switch away and back without a message: the period is Pi's from the first switch, no 'stop', nothing sent by the extension", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	withRetention(t, undefined);
	const routes: [string, Options][] = [
		["a direct five-minute route", { lifetime: 300, cost: WITH_WRITE }],
		[
			"a route whose short tier lasts an hour",
			{ lifetime: 3600, cost: WITH_WRITE, sent: plainMarker, answer: HOUR_WRITE },
		],
	];
	for (const [label, options] of routes) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ ui: true, ...options });
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: owned`);
		await h.idle(59_000);
		const own = h.ctx.model;
		h.ctx.model = { ...h.model, provider: "google", id: "gemini-3.8-pro", api: "google-generative-ai" } as never;
		h.emit("model_select");
		await h.idle(1_000);
		h.ctx.model = own;
		h.emit("model_select");
		await h.idle(209_000);
		assert.equal(h.decide(), undefined, `${label}: Pi's refresh at 270 s goes out`);
		await h.idle(2 * HOUR);
		await flush();
		assert.deepEqual(refreshesOf(h), [], `${label}: the extension sends nothing`);
		const stops = traces().filter((r) => r.stop);
		assert.deepEqual(
			stops.map((r) => [r.stop, r.reason]),
			[
				[
					"unable",
					"you switched the model or the branch, or the conversation was compacted, so the extension no longer has the request to re-send",
				],
			],
			label,
		);
		assert.match(lastFooter(h) ?? "", /keep-warm: Pi's \(you switched model or branch, or compacted\)/, label);
	}
});

// ---------------------------------- the reviewer's second look: one judge of the evidence (lifetime-evidence.ts)

// The reviewer's 1a: a route whose short tier lasts an hour, confirmed by the period's own answer. At 3,421 s the
// extension's refresh reads 570,000 and writes 30,000, all of it to the five-minute cache: the gateway switched route.
// The 95% read is a hit for the budget, and the write is evidence against the hour: warming ends, the period is Pi's, and
// nothing goes out at 6,841 s (it rewrote all 600,000 there). The countdown counts five minutes from that refresh's send.
test("the extension's own refresh is a report: a hit that wrote the rest into the five-minute cache hands the period to Pi, no second refresh", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false, keepWarmMinutes: 240 });
	const h = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		ui: true,
		sent: plainMarker,
		answer: CONFIRMING_HOUR,
		respond: () => ({ usage: { cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 } }),
	});
	assert.equal(await ownedRefresh(h, HOUR), 3_421_000);
	const refresh = traces().find((r) => r.event === "warm" && r.action === "warm");
	assert.equal(refresh.stop, "unable");
	assert.equal(
		refresh.reason,
		"the extension's refresh reports a cache write partly in the 5-minute and partly in the 1-hour cache; the request's cache lasts 60 min by the route's data",
	);
	assert.ok(refresh.budget.spent > 0, "a hit, counted in the budget");
	assert.deepEqual(h.decide(), { action: "stop" }, "Pi stays stopped on evidence against");
	assert.match(await h.command("cache-keeper"), /\(lifetime 5 min, /);
	await h.idle(4 * HOUR);
	await flush();
	assert.equal(refreshesOf(h).length, 1, "nothing at 6,841 s");
	assert.match(
		lastFooter(h) ?? "",
		/^cache cold · next message full price · ⚠ keep-warm ended \(the request can't be re-sent\)/,
	);
});

// The reviewer's 1b: a gateway that caches requests without markers. The request carries none (Pi's adapter with
// `cacheRetention: "none"`), the route's data gives it an hour, an earlier answer wrote the hour and the period's own
// answer only read: no confirmation, Pi's; nothing sent (it re-sent at 3,421 s, after the five-minute cache was gone).
test("a request without any cache marker on Anthropic Messages: five minutes by default, any other route lifetime confirmed by the period's own answer only", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	const unmarked = {
		model: "claude",
		max_tokens: 64_000,
		system: "s",
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const earlierHour = [
		{
			type: "message",
			id: "e",
			parentId: null,
			timestamp: new Date(500).toISOString(),
			message: {
				role: "assistant",
				content: [],
				timestamp: 500,
				stopReason: "stop",
				provider: "provimux",
				model: "sub/claude",
				usage: { input: 2, output: 5, cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
			},
		},
	];
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 3600, cost: WITH_WRITE, sent: unmarked, before: earlierHour });
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	assert.match(
		await h.command("cache-keeper"),
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request states no cache lifetime \(it carries no cache marker\), and the route's lifetime for its tier \(60 min\) is not the 5 min a request without one defaults to; the answer did not report a cache write, all of it in that cache, that confirms it/,
	);
	await h.idle(2 * HOUR);
	await flush();
	assert.deepEqual(refreshesOf(h), []);
	// The period's own answer wrote the hour: kept warm at the hour.
	clock();
	fresh({ compactBeforeExpiry: false });
	assert.equal(
		await ownedRefresh(harness({ lifetime: 3600, cost: WITH_WRITE, sent: unmarked, answer: CONFIRMING_HOUR }), HOUR),
		3_421_000,
	);
	// On a five-minute route the default holds, with or without a write.
	clock();
	fresh({ compactBeforeExpiry: false });
	assert.equal(await ownedRefresh(harness({ lifetime: 300, cost: WITH_WRITE, sent: unmarked })), 276_000);
});

// The reviewer's 3: a 30-minute goal and an hour cache: no refresh needed, so warming ends on the time limit at the
// start. Then Pi's refresh from the run reports a five-minute write and the gateway its API key's route: the period's
// lifetime no longer holds, so Pi's first idle proposal at 543 s goes out (it was told "stop", and the next message at
// 600 s rewrote all 600,000). And after the time limit ended warming, letting the request go releases Pi too.
test("a period whose warming ended on its time limit is still asked: evidence against its lifetime, or its request let go, and Pi's warming decides", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	withRetention(t, undefined);
	const receipt = { input: 5, output: 1, cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 };
	const covered = () => {
		clock();
		fresh({ compactBeforeExpiry: false, keepWarmMinutes: 30 });
		const keyRoute = gateway(t, 300);
		const h = harness({ lifetime: 3600, cost: WITH_WRITE, ui: true, sent: plainMarker, answer: CONFIRMING_HOUR });
		h.emit("agent_settled");
		return { h, keyRoute };
	};
	for (const evidence of ["the receipt and the route", "the receipt only", "the route only"] as const) {
		const { h, keyRoute } = covered();
		await h.idle(5_000);
		assert.deepEqual(
			traces()
				.filter((r) => r.stop)
				.map((r) => r.stop),
			["limit"],
			`${evidence}: the hour covers the 30 minutes`,
		);
		assert.deepEqual(h.decide(), { action: "stop" }, `${evidence}: Pi stays stopped while the period holds`);
		await h.idle(267_000);
		if (evidence !== "the route only")
			h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, receipt);
		if (evidence !== "the receipt only") keyRoute(h);
		await h.idle(270_000);
		assert.deepEqual(h.decide(), { action: "stop" }, `${evidence}: Pi stays stopped`);
		assert.match(await h.command("cache-keeper"), /keep-warm ended \(30 min limit\)/, evidence);
		assert.deepEqual(refreshesOf(h), []);
	}
	// Ended on the time limit, then the request let go (a model switch away and back, a move on the tree).
	for (const letGo of ["a model switch", "/tree"] as const) {
		const { h } = covered();
		await h.idle(60_000);
		assert.deepEqual(h.decide(), { action: "stop" });
		if (letGo === "/tree") h.emit("session_tree");
		else {
			const own = h.ctx.model;
			h.ctx.model = { ...h.model, provider: "google", id: "gemini-3.8-pro", api: "google-generative-ai" } as never;
			h.emit("model_select");
			h.ctx.model = own;
			h.emit("model_select");
		}
		assert.equal(h.decide(), undefined, `${letGo}: Pi's warming decides`);
	}
	// Ended for good (the budget): Pi stays stopped, as before, also after the request is let go.
	clock();
	fresh({ compactBeforeExpiry: false, keepWarmMinutes: 1440 });
	const spent = harness({ lifetime: 300, cost: WITH_WRITE });
	spent.emit("agent_settled");
	await spent.idle(2 * HOUR);
	assert.equal(traces().find((r) => r.stop)?.stop, "budget");
	spent.emit("session_tree");
	assert.deepEqual(spent.decide(), { action: "stop" });
});

// The reviewer's 4: after a hand-over on evidence against, the period's countdown counts the shortest lifetime read from
// the period's own last fact (its answer here), never from when a receipt of Pi's was recorded; a write in both caches
// counts as the shorter, and a marker without ttl has its five minutes where the route gives its tier none. Read cold
// early, compacting before expiry sends nothing (each sent a summary that read nothing from the cache).
test("after a hand-over on evidence against, the countdown counts the shortest lifetime from the period's own last fact: no cold summary", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: [string, Options, string | undefined, (h: ReturnType<typeof harness>) => void][] = [
		[
			"an explicit hour, Pi's receipt writing into both caches at 350 s",
			{ model: { promptCache: { short: 300, long: 3600 } }, sent: STATED_HOUR, answer: CONFIRMING_HOUR },
			"long",
			(h) => {
				h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, {
					input: 5,
					output: 1,
					cacheRead: 570_000,
					cacheWrite: 30_000,
					cacheWrite1h: 1_000,
				});
			},
		],
		[
			"the short-hour route, Pi's receipt writing into both caches",
			{ lifetime: 3600, sent: plainMarker, answer: CONFIRMING_HOUR },
			undefined,
			(h) =>
				h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, {
					input: 5,
					output: 1,
					cacheRead: 0,
					cacheWrite: 180_000,
					cacheWrite1h: 4_096,
				}),
		],
	];
	for (const [label, options, retention, evidence] of cases) {
		withRetention(t, retention);
		clock();
		fresh({ minContextTokens: 0 });
		const h = harness({ cost: WITH_WRITE, ui: true, ...options });
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: owned`);
		await h.idle(349_000);
		evidence(h);
		await h.idle(15_000);
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: Pi stays stopped`);
		// Counted from the answer at 1 s, five minutes (301 s) has passed at 365 s: cold, no summary, no refresh.
		assert.match(lastFooter(h) ?? "", /^cache cold · next message full price · /, `${label}: cold after 5m floor`);
		assert.match(
			await h.command("cache-keeper"),
			/\ncache: expired \(lifetime 5 min, [^)]*\); your next message pays full price to write it again\n/,
			`${label}: /cache-keeper too`,
		);
		await h.idle(2 * HOUR);
		assert.equal(h.state.compacts, 0, `${label}: no summary`);
		assert.deepEqual(refreshesOf(h), [], label);
	}
});

// The route whose short tier lasts an hour, confirmed by the period's own answer, through two refreshes: one reports an
// hour write, one only reads. Both agree with the hour: warming goes on.
test("the confirmed short-hour route stays the extension's through refreshes that report an hour write or no write", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false, keepWarmMinutes: 120 });
	const h = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		sent: plainMarker,
		answer: CONFIRMING_HOUR,
		respond: (n) => ({
			usage:
				n === 1
					? { cacheRead: 590_000, cacheWrite: 10_000, cacheWrite1h: 10_000 }
					: { cacheRead: 600_000, cacheWrite: 0, cacheWrite1h: 0 },
		}),
	});
	h.emit("agent_settled");
	await h.idle(3 * HOUR);
	await flush();
	assert.deepEqual(
		refreshesOf(h).map((w) => w.at),
		[3_421_000, 6_841_000],
	);
	assert.deepEqual(
		traces()
			.filter((r) => r.stop)
			.map((r) => r.stop),
		["limit"],
		"ended only by the time limit",
	);
	assert.deepEqual(h.decide(), { action: "stop" });
});
