// Pi's own warmer times its refreshes by the tier `PI_CACHE_RETENTION` names (Pi's session requests never set
// `cacheRetention`); this extension sets its tier after the warmer read the options. Where the two differ, Pi is told to
// stop (pi-warm-fit.ts). Lifetimes imported from models.dev or pi.dev are not written into models.json, where Pi's
// warmer would start on them (published-override.ts); the extension's own views still read them, marked imported. Nor
// is any lifetime written for a route more than one entry may serve, where which one's applies is not known, or for an
// OpenRouter model with no published cache-write price, or one of Google's.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import { planOverrides } from "../src/models-overrides.ts";
import { piWarmerTier, staleWriteMisfit, tierMisfit } from "../src/pi-warm-fit.ts";
import { publishedOverride, whyNoLifetime } from "../src/published-override.ts";
import { tierStates } from "../src/tier-states.ts";
import { piRoute, tierLifetimes } from "../src/shown.ts";
import { describeTrace } from "../src/trace-log.ts";
import { catalogOf, store, summary, writeStore } from "./data-fixture.ts";
import {
	adapterPayload,
	GPT_DATA,
	MODELS,
	noNetwork,
	refreshesOf,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";
import {
	CONFIRMING_HOUR,
	clock,
	dir,
	fresh,
	gateway,
	harness,
	traces,
	WITH_WRITE,
	withPiWarmer,
} from "./keep-warm-harness.ts";

const AT = "2026-12-11T12:00:00.000Z";
const FIVE_AND_HOUR = { short: 300, long: 3600 };
const CLAUDE = {
	provider: "anthropic",
	id: "claude-sonnet-4-6",
	api: "anthropic-messages",
	promptCache: FIVE_AND_HOUR,
};
const asking = (ttl: "5m" | "1h", model = CLAUDE.id) => ({
	model,
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
});
const FIVE_MINUTE_WRITE = { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 };
const MISTIMED_HOUR =
	"Pi times its refreshes by the short tier, 5 min (PI_CACHE_RETENTION is not \"long\"), but this session's cache is the long tier, 60 min: Pi's refresh would come long before the cache expires";
const MISTIMED_FIVE =
	"Pi times its refreshes by the long tier, 60 min (PI_CACHE_RETENTION is \"long\"), but this session's cache is the short tier, 5 min: Pi's refresh would come after the cache expired, so it would write the cache again";
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const since = (start: number, times: number[]) => times.map((at) => Math.round((at - start) / 1000));

// ------------------------------------------------------------------------------------------------------- the rules

test('Pi\'s warmer tier: PI_CACHE_RETENTION "long" is the long tier, anything else the short one', () => {
	assert.equal(piWarmerTier({}), "short");
	assert.equal(piWarmerTier({ PI_CACHE_RETENTION: "short" }), "short");
	assert.equal(piWarmerTier({ PI_CACHE_RETENTION: "LONG" }), "short");
	assert.equal(piWarmerTier({ PI_CACHE_RETENTION: "long" }), "long");
});

test("tier misfit: both directions stop; the same tier, the same lifetime, or no lifetime to time by do not", () => {
	assert.deepEqual(tierMisfit(FIVE_AND_HOUR, "long", "short"), { reason: MISTIMED_HOUR, lifetimeSeconds: 3600 });
	assert.deepEqual(tierMisfit(FIVE_AND_HOUR, "short", "long"), { reason: MISTIMED_FIVE, lifetimeSeconds: 300 });
	assert.equal(tierMisfit(FIVE_AND_HOUR, "short", "short"), undefined, "the 5-minute control");
	assert.equal(tierMisfit(FIVE_AND_HOUR, "long", "long"), undefined);
	assert.equal(tierMisfit({ short: 3600, long: 3600 }, "long", "short"), undefined, "one lifetime for both tiers");
	assert.equal(
		tierMisfit({ long: 3600 }, "long", "short"),
		undefined,
		"Pi does not warm a tier it has no lifetime for",
	);
	assert.equal(tierMisfit(undefined, "long", "short"), undefined);
	assert.deepEqual(tierMisfit({ short: 300 }, "long", "short"), {
		reason:
			"Pi times its refreshes by the short tier, 5 min (PI_CACHE_RETENTION is not \"long\"), but this session's cache is the long tier, which Pi's model gives no lifetime",
	});
});

test("stale write: only a lifetime this extension wrote, still Pi's, and no longer written", () => {
	// Any imported source: the rule that keeps a lifetime out of models.json (published-override.ts) decides, never
	// whether Pi's own catalog may hold the same value.
	for (const source of ["models.dev", "pi.dev", "litellm"] as const) {
		const stale = staleWriteMisfit("short", 300, 300, source);
		assert.match(
			stale?.reason ?? "",
			new RegExp(
				`^Pi times its refreshes by the short tier, 5 min .*, a lifetime this extension wrote into models\\.json; the model data has that tier from ${source.replace(".", "\\.")} only now, .*a model data refresh takes it out and Pi drops it at its next start$`,
			),
			source,
		);
		assert.equal(stale?.lifetimeSeconds, 300);
	}
	assert.match(staleWriteMisfit("short", 300, 300, null)!.reason, /no longer has a checked source/);
	for (const source of ["measured", "providers.dev", "provider-docs"] as const)
		assert.equal(staleWriteMisfit("short", 300, 300, source), undefined, `${source}: still written`);
	assert.equal(staleWriteMisfit("short", 300, undefined, "models.dev"), undefined, "not written by this extension");
	assert.equal(staleWriteMisfit("short", 120, 300, "models.dev"), undefined, "the user's value over it");
	assert.equal(staleWriteMisfit("short", undefined, 300, "models.dev"), undefined, "Pi has no lifetime: no warming");
});

test("stale write: a route more than one entry may serve now, whatever the lifetime's source", () => {
	const withheld = whyNoLifetime(twoOnLogin, ACME_LOGIN, AT);
	for (const source of ["measured", "providers.dev", "pi.dev", null] as const) {
		const stale = staleWriteMisfit("short", 300, 300, source, withheld);
		assert.match(
			stale?.reason ?? "",
			/^Pi times its refreshes by the short tier, 5 min .*, a lifetime this extension wrote into models\.json; more than one providers\.dev entry may serve this model now, and this extension writes no lifetime where it cannot tell which entry's applies, so a model data refresh takes it out and Pi drops it at its next start$/,
			`${source}`,
		);
		assert.equal(stale?.lifetimeSeconds, 300);
	}
	assert.equal(
		staleWriteMisfit("short", 300, undefined, "measured", withheld),
		undefined,
		"not written by this extension",
	);
	assert.equal(staleWriteMisfit("short", 120, 300, "measured", withheld), undefined, "the user's value over it");
	assert.equal(staleWriteMisfit("short", undefined, 300, "measured", withheld), undefined, "Pi has no lifetime");
});

// --------------------------------------------------------------------------------------- what models.json gets

const sourced = (short: string | undefined, long: string | undefined) =>
	catalogOf([
		summary("acme/model", {
			window: 200_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			source: { short, long },
		}),
	]);
const ACME = piRoute({ provider: "acme", id: "model" }, false);

test("models.json: an imported lifetime is never written; a checked one is; size and prices as before", () => {
	const checked = publishedOverride(sourced("measured", "providers.dev"), ACME, AT);
	assert.deepEqual(checked.promptCache, { short: 300, long: 3600 });
	for (const [short, long, promptCache] of [
		["models.dev", "pi.dev", undefined],
		["pi.dev", "models.dev", undefined],
		["litellm", "future-x", undefined],
		[undefined, undefined, undefined],
		["models.dev", "measured", { long: 3600 }],
		["provider-docs", "models.dev", { short: 300 }],
	] as const) {
		const written = publishedOverride(sourced(short, long), ACME, AT);
		assert.deepEqual(written.promptCache, promptCache, `${short}, ${long}`);
		assert.deepEqual(
			{ ...written, promptCache: undefined },
			{ ...checked, promptCache: undefined },
			`${short}, ${long}: window, output and prices unchanged`,
		);
	}
	// The extension's own views still read the imported lifetimes, marked as such (footer, clock, /cache-keeper).
	const imported = sourced("models.dev", "pi.dev");
	assert.deepEqual(tierLifetimes(imported, ACME, AT), { short: 300, long: 3600 });
	assert.deepEqual(tierStates(imported, ACME, AT), {
		short: { kind: "timed", seconds: 300, approx: false, imported: true },
		long: { kind: "timed", seconds: 3600, approx: false, imported: true },
	});
});

test("models.json: the next data refresh takes out the imported lifetimes this extension wrote before, never the user's", () => {
	// Written by an earlier version: both tiers, imported. The user since changed the long one and named the model.
	const before = {
		providers: { acme: { modelOverrides: { model: { name: "Mine", promptCache: { short: 300, long: 7200 } } } } },
	};
	const written = { acme: { model: { promptCache: { short: 300, long: 3600 } } } };
	const imported = sourced("models.dev", "pi.dev");
	const plan = planOverrides(before, written, [{ provider: "acme", id: "model" }], () =>
		publishedOverride(imported, ACME, AT),
	);
	const model = (plan.file.providers as typeof before.providers).acme.modelOverrides.model as Record<string, unknown>;
	assert.equal(model.name, "Mine");
	assert.deepEqual(model.promptCache, { long: 7200 }, "the user's long kept, the imported short taken out");
	assert.equal(model.contextWindow, 200_000, "the checked values written as before");
	assert.equal(plan.written.acme?.model?.promptCache, undefined, "no lifetime owned any more");
	// A measured tier beside an imported one: the measured one stays, the imported one goes.
	const mixed = planOverrides(
		{ providers: { acme: { modelOverrides: { model: { promptCache: { short: 300, long: 3600 } } } } } },
		written,
		[{ provider: "acme", id: "model" }],
		() => publishedOverride(sourced("measured", "models.dev"), ACME, AT),
	);
	const kept = (mixed.file.providers as typeof before.providers).acme.modelOverrides.model as Record<string, unknown>;
	assert.deepEqual(kept.promptCache, { short: 300 });
	assert.deepEqual(mixed.written.acme?.model?.promptCache, { short: 300 });
});

/**
 * `acme` signs in with a plan login reaching two providers.dev providers, `acme-plan/model` and `acme/model`, which may
 * serve it (not known which), and with a key reaching `acme/model` alone; `solo` signs in reaching `solo-plan/model`
 * alone. Every lifetime is measured.
 */
const twoOnLogin = catalogOf(
	[
		summary("acme/model", {
			window: 400_000,
			maxOutput: 64_000,
			short: 1800,
			long: 43_200,
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			source: { short: "measured", long: "measured" },
		}),
		summary("acme-plan/model", {
			window: 300_000,
			maxOutput: 64_000,
			short: 300,
			access: "subscription",
			source: { short: "measured", long: "measured" },
		}),
		summary("solo-plan/model", {
			window: 300_000,
			maxOutput: 64_000,
			short: 300,
			access: "subscription",
			source: { short: "measured", long: "measured" },
		}),
	],
	{
		piProviders: {
			acme: { apiKey: ["acme"], login: ["acme-plan", "acme"] },
			solo: { apiKey: null, login: ["solo-plan"] },
		},
	},
);
const ACME_LOGIN = piRoute({ provider: "acme", id: "model" }, true);

test("models.json: a route more than one entry may serve gets no lifetime; a route one entry serves keeps its own", () => {
	const ambiguous = publishedOverride(twoOnLogin, ACME_LOGIN, AT);
	assert.equal(ambiguous.promptCache, undefined, "two entries: which one's lifetime applies is not known");
	assert.deepEqual(
		[ambiguous.contextWindow, ambiguous.maxTokens],
		[300_000, 64_000],
		"the window and the output limit written as before (the smaller of the two)",
	);
	const key = publishedOverride(twoOnLogin, ACME, AT);
	assert.deepEqual(key.promptCache, { short: 1800, long: 43_200 }, "the key reaches one entry: its lifetimes");
	assert.deepEqual(key.cost, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
	const solo = publishedOverride(twoOnLogin, piRoute({ provider: "solo", id: "model" }, true), AT);
	assert.deepEqual(solo.promptCache, { short: 300 }, "a login reaching one entry: its lifetime");
});

test("models.json: the next data refresh takes out the lifetime this extension wrote on a route two entries may serve, never the user's", () => {
	// Written by an earlier version from the shorter of the two entries; the user since set the long tier.
	const before = {
		providers: {
			acme: { modelOverrides: { model: { contextWindow: 300_000, promptCache: { short: 300, long: 900 } } } },
		},
	};
	const written = { acme: { model: { contextWindow: 300_000, promptCache: { short: 300 } } } };
	const plan = planOverrides(before, written, [{ provider: "acme", id: "model" }], () =>
		publishedOverride(twoOnLogin, ACME_LOGIN, AT),
	);
	const model = (plan.file.providers as typeof before.providers).acme.modelOverrides.model as Record<string, unknown>;
	assert.deepEqual(model.promptCache, { long: 900 }, "the user's long kept, the written short taken out");
	assert.equal(model.contextWindow, 300_000, "the window still written");
	assert.deepEqual(
		plan.written.acme?.model,
		{ contextWindow: 300_000, maxTokens: 64_000 },
		"no lifetime owned any more",
	);
	assert.deepEqual(plan.changed, [{ provider: "acme", id: "model" }]);
});

// ------------------------------------------------------------------------------------ Pi's warmer, end to end

type Retention = "short" | "long" | undefined;
const SETTINGS: Retention[] = [undefined, "short", "long"];

/** The tier this extension asks for: its explicit setting, else PI_CACHE_RETENTION, else long (interactive). */
const effectiveOf = (env: Retention, keeper: Retention): "short" | "long" => keeper ?? env ?? "long";

/** A direct Claude session asking `tier`, answered from that cache, idle under Pi's real warmer for `seconds`. */
async function idleUnderPi(o: {
	tier: "short" | "long";
	keepWarmMinutes: number;
	keeper?: Retention;
	seconds: number;
}) {
	clock();
	fresh({
		keepWarmMinutes: o.keepWarmMinutes,
		compactBeforeExpiry: false,
		...(o.keeper ? { cacheRetention: o.keeper } : {}),
	});
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: CLAUDE,
		sent: asking(o.tier === "long" ? "1h" : "5m"),
		answer: o.tier === "long" ? CONFIRMING_HOUR : FIVE_MINUTE_WRITE,
	});
	const start = Date.now();
	const pi = withPiWarmer(h);
	pi.start();
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	await pi.advance(o.seconds * 1000);
	const result = {
		h,
		pi: since(start, pi.piRefreshes),
		asked: pi.decisions.map((d) => ({ at: since(start, [d.at])[0], answer: d.answer })),
		keeper: since(
			start,
			refreshesOf(h).map((w) => w.at),
		),
	};
	pi.warmer.cancel();
	return result;
}

test("direct Claude 1 h, PI_CACHE_RETENTION unset, keep-warm off: Pi asks at 270 s and is told to stop; no refresh in 30 min, said in /cache-keeper and the log", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	const run = await idleUnderPi({ tier: "long", keepWarmMinutes: 0, seconds: 1800 });
	assert.deepEqual(run.pi, [], "before: six refreshes at 270 … 1,620 s of a cache that lives an hour");
	assert.deepEqual(run.asked, [{ at: 270, answer: { action: "stop" } }]);
	assert.deepEqual(run.keeper, []);
	const shown = await run.h.command("cache-keeper");
	assert.match(
		shown,
		new RegExp(
			`\\nkeep warm while you are away: off: this extension sends no refresh while you are away; Pi's own warming is told to stop when it asks: ${escaped(MISTIMED_HOUR)}\\n`,
		),
	);
	assert.match(shown, /\ncache: \d+m left \(lifetime 60 min, /, "the clock counts the hour as before");
	const record = traces().find((r) => r.action === "pi-stopped");
	assert.equal(record?.lifetimeSeconds, 3600);
	assert.equal(record?.secondsLeft, 3600 - 270 - 0);
	assert.equal(record?.running, undefined);
	assert.equal(record?.model, "anthropic/claude-sonnet-4-6");
	assert.match(
		describeTrace(record),
		new RegExp(`told Pi's own idle warming to stop: ${escaped(MISTIMED_HOUR)} \\(Pi would have refreshed\\)$`),
	);
});

test("the 5-minute control: Pi times by the cache in use and warms as without this extension", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	const run = await idleUnderPi({ tier: "short", keepWarmMinutes: 0, keeper: "short", seconds: 1800 });
	assert.deepEqual(run.pi, [270, 540, 810, 1080, 1350, 1620]);
	assert.ok(run.asked.length === 6 && run.asked.every((d) => d.answer === undefined), "never answered");
	assert.doesNotMatch(await run.h.command("cache-keeper"), /told to stop/);
	assert.equal(
		traces().find((r) => r.action === "pi-stopped"),
		undefined,
	);
});

for (const keepWarmMinutes of [0, 120])
	for (const env of SETTINGS)
		for (const keeper of SETTINGS) {
			const tier = effectiveOf(env, keeper);
			const piTier = env === "long" ? "long" : "short";
			test(`settings: PI_CACHE_RETENTION ${env ?? "unset"}, cacheRetention ${keeper ?? "unset"}, keep-warm ${keepWarmMinutes ? "2 h" : "off"}: the ${tier} tier, Pi timed by ${piTier}; never two warmers`, async (t) => {
				t.after(() => mock.timers.reset());
				noNetwork(t);
				withRetention(t, env);
				const lifetime = FIVE_AND_HOUR[tier];
				const seconds = keepWarmMinutes ? lifetime + 30 : 1800;
				const run = await idleUnderPi({ tier, keepWarmMinutes, keeper, seconds });
				assert.ok(run.pi.length === 0 || run.keeper.length === 0, "never Pi's and this extension's refreshes");
				const decided = run.h.decide();
				if (keepWarmMinutes) {
					// Owned: Pi is told to stop by the period, whatever its timing; one refresh before the cache expires.
					assert.deepEqual(run.pi, []);
					assert.deepEqual(run.keeper, [tier === "long" ? 3420 : 275]);
					assert.deepEqual(decided, { action: "stop" });
				} else if (tier !== piTier) {
					// Pi's refresh would come at the wrong time: told to stop when it asks (the long-tier ask comes past
					// Pi's 30-minute idle limit, so only a running ask meets it).
					assert.deepEqual(run.pi, []);
					assert.deepEqual(run.asked, piTier === "short" ? [{ at: 270, answer: { action: "stop" } }] : []);
					assert.deepEqual(decided, { action: "stop" });
					assert.match(
						await run.h.command("cache-keeper"),
						new RegExp(escaped(tier === "long" ? MISTIMED_HOUR : MISTIMED_FIVE)),
					);
				} else {
					// Pi times by the cache in use: its warming as without this extension.
					assert.deepEqual(run.pi, tier === "short" ? [270, 540, 810, 1080, 1350, 1620] : []);
					assert.ok(run.asked.every((d) => d.answer === undefined));
					assert.equal(decided, undefined);
				}
			});
		}

test("through Provimux: the login's hour, Pi timed by five minutes, is told to stop; with PI_CACHE_RETENTION long Pi decides", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	for (const env of [undefined, "long"] as const) {
		withRetention(t, env);
		clock();
		fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
		gateway(t, 300);
		const h = harness({
			ui: true,
			cost: WITH_WRITE,
			model: { promptCache: FIVE_AND_HOUR },
			sent: asking("1h"),
			answer: CONFIRMING_HOUR,
		});
		const start = Date.now();
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(1800_000);
		pi.warmer.cancel();
		assert.deepEqual(pi.piRefreshes, [], `${env}: no refresh of the login's hour`);
		const asked = pi.decisions.map((d) => ({ at: since(start, [d.at])[0], answer: d.answer }));
		if (env === "long") {
			assert.deepEqual(asked, [], "Pi's first refresh (3,240 s) is past its idle limit");
			assert.equal(h.decide(), undefined);
		} else {
			assert.deepEqual(asked, [{ at: 270, answer: { action: "stop" } }]);
			assert.match(await h.command("cache-keeper"), new RegExp(escaped(MISTIMED_HOUR)));
		}
	}
});

test("a running ask is answered too, and said as Pi's own warming (not idle)", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ ui: true, cost: WITH_WRITE, model: CLAUDE, sent: asking("1h"), answer: CONFIRMING_HOUR });
	h.emit("agent_settled");
	h.state.idle = false;
	h.emit("agent_start");
	assert.deepEqual(h.decide(), { action: "stop" }, "before: Pi refreshed the hour every 4.5 minutes during a run");
	const record = traces().findLast((r) => r.action === "pi-stopped");
	assert.equal(record?.running, true);
	assert.match(
		describeTrace(record),
		new RegExp(`told Pi's own warming to stop: ${escaped(MISTIMED_HOUR)} \\(Pi would have refreshed\\)$`),
	);
});

test("a model switch: each model's ask reads its own request and answers, never another's stop", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const haiku = { ...CLAUDE, id: "claude-haiku-4-5", cost: WITH_WRITE, contextWindow: 200_000, maxTokens: 64_000 };
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: CLAUDE,
		sent: asking("1h"),
		answer: CONFIRMING_HOUR,
		moreModels: [haiku],
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "Claude's hour");
	// Haiku asks for the five-minute cache and reads it: its answer names no tier, its request does (Claude's answer,
	// which wrote the hour, is another model's).
	h.ctx.model = haiku as never;
	h.emit("model_select");
	h.emit("agent_start");
	const answer = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		provider: haiku.provider,
		model: haiku.id,
		usage: { input: 2, output: 5, cacheRead: 600_000, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	h.emit("context_with_system", { messages: [] });
	h.emit("before_provider_request", { payload: asking("5m", haiku.id) });
	h.emit("message_end", { message: answer });
	h.branch.push({
		type: "message",
		id: "haiku",
		parentId: "a",
		timestamp: new Date().toISOString(),
		message: answer,
	} as never);
	h.emit("agent_settled", { aborted: false });
	assert.equal(h.decide(), undefined, "Haiku's five minutes: Pi's warming as usual");
	// Back on Claude: its own answer still wrote the hour.
	h.ctx.model = CLAUDE as never;
	h.emit("model_select");
	assert.deepEqual(h.decide(), { action: "stop" });
});

test("a forgotten request claims no tier: GPT's 30-minute conversation with long retention, after a switch away and back, is Pi's", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false, cacheRetention: "long" });
	const real = MODELS.openai["gpt-6.1-sol"];
	const sent = await adapterPayload(real, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	const h = harness({
		ui: true,
		model: { ...real, cost: WITH_WRITE, promptCache: GPT_DATA },
		sent,
		stream: viaRealAdapter(real),
		moreModels: [{ ...CLAUDE, cost: WITH_WRITE, contextWindow: 1_000_000, maxTokens: 64_000 }],
	});
	// An interactive session: the saved long retention setting is in force.
	h.emit("session_start", { reason: "startup" });
	assert.match(await h.command("cache-keeper"), /\ncache retention: long/);
	h.emit("agent_settled");
	assert.equal(h.decide(), undefined, "the request sent the 30-minute tier Pi times by");
	h.ctx.model = CLAUDE as never;
	h.emit("model_select");
	h.ctx.model = h.model as never;
	h.emit("model_select");
	// Pi's run from before the switch still asks; the long retention setting does not make its cache the 12 hours.
	assert.equal(h.decide(), undefined);
	assert.match(await h.command("cache-keeper"), /Pi's own warming works as usual/);
});

const OVERRIDES = join(dir, "cache-keeper-overrides.json");
const LEGACY = join(dir, "cache-keeper-models.json");
const MODELS_FILE = join(dir, "models.json");
const WRITTEN = { promptCache: { short: 300, long: 3600 } };

/**
 * A direct Claude session answered from its 5-minute cache, idle, on a key reaching the entries of `providers` (each
 * with lifetimes from `source`); this extension's ownership record holds `owned`, and Pi's model times by `piShort`.
 */
function idleAfterWrite(o: {
	source?: string;
	owned: Record<string, unknown> | undefined;
	piShort?: number;
	providers?: string[];
	legacy?: boolean;
	model?: typeof CLAUDE;
	/** No published cache-write price. */
	implicit?: boolean;
}) {
	const { source = "measured", piShort = 300, model = CLAUDE, legacy = false } = o;
	const { providers = [model.provider] } = o;
	const implicit = { when: {}, value: { input: 3, output: 15, cache_read: 0.3, cache_write: {} } };
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	writeStore(
		dir,
		store(
			providers.map((provider) =>
				summary(`${provider}/${model.id}`, {
					window: 1_000_000,
					maxOutput: 64_000,
					short: 300,
					long: 3600,
					...(o.implicit ? { textRates: [implicit] } : { cost: WITH_WRITE }),
					source: { short: source, long: source },
				}),
			),
			{ piProviders: { [model.provider]: { apiKey: providers, login: null } } },
		),
	);
	rmSync(LEGACY, { force: true });
	rmSync(MODELS_FILE, { force: true });
	if (legacy && o.owned) {
		rmSync(OVERRIDES, { force: true });
		writeFileSync(LEGACY, JSON.stringify({ version: 1, written: { [model.provider]: { [model.id]: o.owned } } }));
		writeFileSync(
			MODELS_FILE,
			JSON.stringify({
				providers: {
					[model.provider]: {
						modelOverrides: { [model.id]: { promptCache: { short: piShort, long: 3600 } } },
					},
				},
			}),
		);
	} else if (o.owned) {
		writeFileSync(OVERRIDES, JSON.stringify({ version: 1, written: { [model.provider]: { [model.id]: o.owned } } }));
	} else {
		rmSync(OVERRIDES, { force: true });
	}
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: { ...model, promptCache: { short: piShort, long: 3600 } },
		sent: asking("5m", model.id),
		answer: FIVE_MINUTE_WRITE,
	});
	h.emit("agent_settled");
	return h;
}

test("a lifetime this extension wrote and writes no longer (imported) stops Pi until Pi next starts; a checked one or the user's does not", async (t) => {
	t.after(() => mock.timers.reset());
	t.after(() => rmSync(OVERRIDES, { force: true }));
	noNetwork(t);
	withRetention(t, undefined);
	const ask = (source: string, owned: Record<string, unknown> | undefined, piShort = 300) =>
		idleAfterWrite({ source, owned, piShort });
	const stale = ask("models.dev", WRITTEN);
	assert.deepEqual(stale.decide(), { action: "stop" });
	const record = traces().findLast((r) => r.action === "pi-stopped");
	assert.deepEqual([record?.lifetimeSeconds, record?.secondsLeft], [300, 300]);
	// A model data refresh in this process takes it out of models.json; Pi keeps the value it loaded until it starts again.
	writeFileSync(OVERRIDES, JSON.stringify({ version: 1, written: {} }));
	assert.deepEqual(stale.decide(), { action: "stop" }, "Pi still times by the value it loaded");
	const shown = await stale.command("cache-keeper");
	assert.match(
		shown,
		/Pi's own warming is told to stop when it asks: Pi times its refreshes by the short tier, 5 min \(PI_CACHE_RETENTION is not "long"\), a lifetime this extension wrote into models\.json; /,
	);
	assert.match(shown, /imported/, "the status still reads the imported lifetime, marked");
	for (const name of ["future-x", "litellm"]) assert.deepEqual(ask(name, WRITTEN).decide(), { action: "stop" }, name);
	assert.equal(ask("measured", WRITTEN).decide(), undefined, "checked: still written");
	assert.deepEqual(ask("pi.dev", WRITTEN).decide(), { action: "stop" }, "pi.dev is imported too: no longer written");
	assert.equal(ask("models.dev", undefined).decide(), undefined, "Pi's own lifetime (or a new Pi process)");
	assert.equal(ask("models.dev", WRITTEN, 240).decide(), undefined, "the user's value over the written one");
});

test("a lifetime this extension wrote on a route two entries may serve now stops Pi until Pi next starts; on one entry, or the user's, it does not", async (t) => {
	t.after(() => mock.timers.reset());
	t.after(() => rmSync(OVERRIDES, { force: true }));
	noNetwork(t);
	withRetention(t, undefined);
	const both = ["anthropic", "anthropic-mirror"];
	const stale = idleAfterWrite({ owned: WRITTEN, providers: both });
	assert.deepEqual(stale.decide(), { action: "stop" });
	const record = traces().findLast((r) => r.action === "pi-stopped");
	assert.deepEqual([record?.lifetimeSeconds, record?.secondsLeft], [300, 300]);
	// A model data refresh in this process takes it out of models.json; Pi keeps the value it loaded until it starts again.
	writeFileSync(OVERRIDES, JSON.stringify({ version: 1, written: {} }));
	assert.deepEqual(stale.decide(), { action: "stop" }, "Pi still times by the value it loaded");
	assert.match(
		await stale.command("cache-keeper"),
		/Pi's own warming is told to stop when it asks: Pi times its refreshes by the short tier, 5 min \(PI_CACHE_RETENTION is not "long"\), a lifetime this extension wrote into models\.json; more than one providers\.dev entry may serve this model now, /,
	);
	assert.equal(idleAfterWrite({ owned: WRITTEN }).decide(), undefined, "one entry: still written, Pi warms");
	assert.equal(
		idleAfterWrite({ owned: undefined, providers: both }).decide(),
		undefined,
		"Pi's own lifetime, or one the user wrote: Pi warms as without this extension",
	);
	assert.equal(
		idleAfterWrite({ owned: WRITTEN, piShort: 240, providers: both }).decide(),
		undefined,
		"the user's value over the written one",
	);
});

test("a lifetime this extension wrote on an OpenRouter model it times nothing on stops Pi until Pi next starts", async (t) => {
	t.after(() => mock.timers.reset());
	t.after(() => rmSync(OVERRIDES, { force: true }));
	noNetwork(t);
	withRetention(t, undefined);
	const on = (provider: string, id: string, implicit = false) =>
		idleAfterWrite({ owned: WRITTEN, model: { ...CLAUDE, provider, id }, implicit });
	const why =
		/a lifetime this extension wrote into models\.json; on OpenRouter this extension writes one only for models with a published cache-write price, and never for Google's, so a model data refresh takes it out and Pi drops it at its next start/;
	for (const [id, implicit] of [
		["upstage/solar-mini-4-5", true],
		["google/gemini-3.1-pro-preview", false],
		["~google/gemini-pro-latest", false],
	] as const) {
		const stale = on("openrouter", id, implicit);
		assert.deepEqual(stale.decide(), { action: "stop" }, id);
		assert.match(await stale.command("cache-keeper"), why, id);
	}
	assert.equal(on("openrouter", "anthropic/claude-sonnet-5.5").decide(), undefined, "still written: Pi warms");
	assert.equal(on("acme", "google/gemini-3.1-pro-preview", true).decide(), undefined, "another provider's");
	const users = idleAfterWrite({
		owned: undefined,
		model: { ...CLAUDE, provider: "openrouter", id: "upstage/solar-mini-4-5" },
		implicit: true,
	});
	assert.equal(users.decide(), undefined, "the user's own lifetime");
});

test("standalone, signed in since the data on disk was fetched: the entry fetched after Pi started is the second one, and Pi is told to stop", async (t) => {
	t.after(() => mock.timers.reset());
	t.after(() => rmSync(OVERRIDES, { force: true }));
	withRetention(t, undefined);
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false, cacheRetention: "short" });
	const gpt = MODELS.openai["gpt-6.1-sol"];
	const entry = (provider: string, short: number) =>
		summary(`${provider}/${gpt.id}`, {
			window: 1_000_000,
			maxOutput: 128_000,
			short,
			cost: WITH_WRITE,
			source: { short: "measured", long: "measured" },
			...(provider === "openai-codex" ? { access: "subscription" as const } : {}),
		});
	// Pi's openai: an API key reaches openai's entry; Sign in with ChatGPT reaches openai-codex's or openai's.
	const piProviders = { openai: { apiKey: ["openai"], login: ["openai-codex", "openai"] } };
	const published = store([entry("openai", 1800), entry("openai-codex", 300)], { piProviders });
	// What the API-key session left: openai's shard alone on disk, and the lifetime this extension wrote from it.
	writeStore(dir, store([entry("openai", 1800)], { piProviders }));
	writeFileSync(
		OVERRIDES,
		JSON.stringify({ version: 1, written: { openai: { [gpt.id]: { promptCache: { short: 1800 } } } } }),
	);
	const asked: string[] = [];
	const realFetch = globalThis.fetch;
	t.after(() => (globalThis.fetch = realFetch));
	globalThis.fetch = (async (input: string | URL | Request) => {
		const path = new URL(String(input)).pathname;
		asked.push(path);
		const body =
			path === "/api/v3/meta"
				? published.meta.body
				: published.providers[decodeURIComponent(path.slice("/api/v3/readings/".length))]?.body;
		return body ? new Response(JSON.stringify(body)) : new Response("", { status: 404 });
	}) as typeof fetch;
	const sent = await adapterPayload(gpt, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
	const h = harness({
		ui: true,
		model: { ...gpt, cost: WITH_WRITE, promptCache: { short: 1800 } },
		sent,
		stream: viaRealAdapter(gpt),
	});
	Object.assign(h.ctx.modelRegistry, {
		isUsingOAuth: () => true,
		getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
	});
	h.emit("session_start", { reason: "startup" });
	h.emit("agent_settled");
	assert.equal(h.decide(), undefined, "the data on disk lacks the sign-in's second shard: unread, Pi warms");
	for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(asked, ["/api/v3/readings/openai-codex"], "the refresh fetched the sign-in's second entry");
	assert.deepEqual(h.decide(), { action: "stop" }, "two entries now: the lifetime written from one is told to stop");
	assert.match(
		await h.command("cache-keeper"),
		/Pi's own warming is told to stop when it asks: Pi times its refreshes by the short tier, 30 min \(PI_CACHE_RETENTION is not "long"\), a lifetime this extension wrote into models\.json; more than one providers\.dev entry may serve this model now, /,
	);
});

test("legacy cache-keeper-models.json record adopted at load immediately stops Pi's warmer on stale lifetimes", async (t) => {
	t.after(() => mock.timers.reset());
	t.after(() => {
		for (const file of [OVERRIDES, LEGACY, MODELS_FILE]) rmSync(file, { force: true });
	});
	noNetwork(t);
	withRetention(t, undefined);
	const both = ["anthropic", "anthropic-mirror"];
	assert.deepEqual(
		idleAfterWrite({ owned: WRITTEN, providers: both, legacy: true }).decide(),
		{ action: "stop" },
		"adopted legacy record, two entries may serve",
	);
	assert.deepEqual(
		idleAfterWrite({ owned: WRITTEN, source: "models.dev", legacy: true }).decide(),
		{ action: "stop" },
		"adopted legacy record, lifetime only imported now",
	);
	assert.equal(
		idleAfterWrite({ owned: WRITTEN, legacy: true }).decide(),
		undefined,
		"adopted legacy record, still a checked lifetime of one entry",
	);
	assert.equal(
		idleAfterWrite({ owned: WRITTEN, piShort: 240, providers: both, legacy: true }).decide(),
		undefined,
		"user changed value since legacy version: not adopted, Pi warms",
	);
});
