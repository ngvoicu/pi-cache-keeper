import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { clockText, footerParts, formatFooter } from "../footer.ts";
import { fitParts, type Tone } from "../footer-fit.ts";
import {
	lifetimesView,
	outsideText,
	priceAt,
	sentView,
	servedText,
	servedView,
	tierInUse,
	type FooterView,
} from "../footer-view.ts";
import { requestCache } from "../keep-warm.ts";
import type { TierState, TierStates } from "../shown.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
// Claude on the Anthropic API with the longer cache: what the footer shows most of the time.
const claude: FooterView = {
	lifetimes: { inUse: "long", short: { seconds: 300 }, long: { seconds: 3600 } },
	sent: { what: { lifetimes: [HOUR], tiers: [] }, conflict: false },
	price: { via: "api", rates: { input: 5, output: 25 } },
	data: {},
};
const warm = (ms: number, view: FooterView = claude): FooterView => ({ countdown: { state: "warm", ms }, ...view });
const paint = (text: string, tone: Tone) => `<${tone}>${text}</>`;

test("the footer, wide: the countdown, then the cache lifetimes with the one in use, what was sent, and the price", () => {
	assert.equal(
		formatFooter(warm(59 * MIN)),
		"cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(
		formatFooter(warm(25_000)),
		"cache warm · 0:25 left · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ countdown: { state: "cold" }, ...claude }),
		"cache cold · next message full price · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ countdown: { state: "running" }, ...claude }),
		"cache in use · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ countdown: { state: "refreshing" }, ...claude }),
		"cache warm · refreshing · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	// No countdown (no answer yet, or none since a compaction): the values alone.
	assert.equal(formatFooter(claude), "long 1h (in use) · short 5m · sent 1h · api $5/$25 per M");
	// A 12-hour cache counts in hours.
	assert.match(formatFooter(warm(11 * HOUR + 59 * MIN))!, /^cache warm · 11h 59m left · /);
	assert.equal(formatFooter({}), undefined);
});

test("the footer's colours: the last 30 seconds and errors in the warning colour, what explains them muted, the rest dim", () => {
	assert.equal(
		formatFooter(warm(25_000), Infinity, paint),
		"<warning>cache warm · 0:25 left</> · long 1h<dim> (in use)</> · <dim>short </><dim>5m</> · <dim>sent 1h</> · api $5/$25<dim> per M</>",
	);
	assert.equal(
		formatFooter({ countdown: { state: "cold" } }, Infinity, paint),
		"<dim>cache cold · next message full price</>",
	);
	assert.equal(formatFooter({ countdown: { state: "warm", ms: 31_000 } }, Infinity, paint), "cache warm · 0:31 left");
	assert.equal(
		formatFooter({ keepWarm: { fallback: true } }, Infinity, paint),
		"<warning>⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)</>",
	);
	assert.equal(
		formatFooter({ keepWarm: { stopped: "route's lifetime unconfirmed" } }, Infinity, paint),
		"<muted>keep-warm: stopped (route's lifetime unconfirmed)</>",
	);
	assert.equal(
		formatFooter({ keepWarm: { stopped: "route's lifetime unconfirmed" } }, 20, paint),
		"<muted>keep-warm: stopped</>",
	);
	assert.equal(
		formatFooter({ keepWarm: { leftToPi: "thinking on" } }, Infinity, paint),
		"<muted>keep-warm: Pi's (thinking on)</>",
	);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 300 }, { tier: "long" }) }, Infinity, paint),
		"long <dim>unknown</><dim> (in use)</> · <dim>short </><dim>5m</>",
	);
});

test("keep-warm in the footer: why it ended, why a period is Pi's, and two misses in a row, right after the countdown", () => {
	const ended = (
		stop: "budget" | "limit" | "missed" | "failed" | "unable",
		amounts = "$1.98 spent, a miss costs $2.07",
	) => formatFooter(warm(24_000, { keepWarm: { ended: { stop, limit: "2 h", amounts } }, ...claude }));
	const values = " · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M";
	// The rule at work: muted, after any error.
	assert.equal(
		ended("budget"),
		`cache warm · 0:24 left · keep-warm ended (budget reached): $1.98 spent, a miss costs $2.07${values}`,
	);
	assert.equal(
		ended("limit", "$0.36 spent, a miss costs $2.07"),
		`cache warm · 0:24 left · keep-warm ended (2 h limit): $0.36 spent, a miss costs $2.07${values}`,
	);
	assert.equal(
		ended("budget", "10 of 10 refreshes"),
		`cache warm · 0:24 left · keep-warm ended (budget reached): 10 of 10 refreshes${values}`,
	);
	// Something gone wrong: marked.
	assert.equal(
		ended("missed"),
		`cache warm · 0:24 left · ⚠ keep-warm ended (a refresh missed the cache): $1.98 spent, a miss costs $2.07${values}`,
	);
	assert.equal(
		ended("failed"),
		`cache warm · 0:24 left · ⚠ keep-warm ended (a refresh failed): $1.98 spent, a miss costs $2.07${values}`,
	);
	assert.equal(
		ended("unable"),
		`cache warm · 0:24 left · ⚠ keep-warm ended (the request can't be re-sent): $1.98 spent, a miss costs $2.07${values}`,
	);
	// Two misses in a row: also with the cache cold, and with no countdown at all.
	assert.equal(
		formatFooter({ countdown: { state: "cold" }, keepWarm: { fallback: true }, ...claude }),
		`cache cold · next message full price · ⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)${values}`,
	);
	assert.equal(
		formatFooter({ keepWarm: { fallback: true }, ...claude }),
		`⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)${values}`,
	);
	assert.equal(
		formatFooter(warm(5 * MIN, { keepWarm: { leftToPi: "several cache lifetimes" }, ...claude })),
		`cache warm · 5m left · keep-warm: Pi's (several cache lifetimes)${values}`,
	);
	assert.equal(
		formatFooter(warm(5 * MIN, { keepWarm: { pending: true }, ...claude })),
		`cache warm · 5m left · keep-warm: from your next message${values}`,
	);
});

test("the keep-warm goal: the setting, and while the period is kept warm, until when and its budget; a clock time, not a duration", (t) => {
	// A fixed local morning, so the clock texts and their widths do not depend on when the test runs.
	mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 20, 9, 32).getTime() });
	t.after(() => mock.timers.reset());
	const until = Date.now() + 72 * MIN;
	assert.equal(clockText(until), "10:44");
	const at = clockText(until);
	const goal = (
		budget?: { spent: string; of: string; refreshes?: true },
		minutes = 120,
		when: number | undefined = until,
	) => ({ goal: { minutes, until: when, ...(budget ? { budget } : {}) } });
	const values = " · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M";
	// Kept warm: the goal, until when, and what the period has spent of one cache miss.
	assert.equal(
		formatFooter(warm(59 * MIN, { keepWarm: goal({ spent: "$0.36", of: "$2.07" }), ...claude })),
		`cache warm · 59m left · keep-warm 2h until ${at}, $0.36 spent of $2.07${values}`,
	);
	assert.equal(
		formatFooter(warm(59 * MIN, { keepWarm: goal({ spent: "$0.36", of: "$2.07" }), ...claude }), Infinity, paint),
		`cache warm · 59m left · <muted>keep-warm 2h until ${at}, $0.36 spent of $2.07</> · long 1h<dim> (in use)</> · <dim>short </><dim>5m</> · <dim>sent 1h</> · api $5/$25<dim> per M</>`,
	);
	// Without prices: refreshes against the most.
	assert.equal(
		formatFooter(warm(4 * MIN, { keepWarm: goal({ spent: "3", of: "10", refreshes: true }, 30) })),
		`cache warm · 4m left · keep-warm 30m until ${at}, 3 of 10 refreshes`,
	);
	assert.equal(
		formatFooter(warm(4 * MIN, { keepWarm: goal({ spent: "3", of: "10", refreshes: true }, 90) })),
		`cache warm · 4m left · keep-warm 1h30m until ${at}, 3 of 10 refreshes`,
	);
	// While a refresh is out, the same.
	assert.equal(
		formatFooter({ countdown: { state: "refreshing" }, keepWarm: goal({ spent: "$0.18", of: "$2.07" }) }),
		`cache warm · refreshing · keep-warm 2h until ${at}, $0.18 spent of $2.07`,
	);
	// Not being kept warm right now (a request runs, the cache is cold, no countdown, the limit passed): the setting only.
	assert.equal(
		formatFooter({ countdown: { state: "running" }, keepWarm: goal({ spent: "$0", of: "$2.07" }), ...claude }),
		`cache in use · keep-warm 2h${values}`,
	);
	assert.equal(
		formatFooter({ countdown: { state: "cold" }, keepWarm: goal({ spent: "$0", of: "$2.07" }) }),
		"cache cold · next message full price · keep-warm 2h",
	);
	assert.equal(formatFooter({ keepWarm: { goal: { minutes: 120 } }, ...claude }), `keep-warm 2h${values}`);
	assert.equal(
		formatFooter(warm(5 * MIN, { keepWarm: goal({ spent: "$0", of: "$2.07" }, 120, Date.now() - 1000) })),
		"cache warm · 5m left · keep-warm 2h",
	);
	// A limit that runs out after midnight says so.
	const tonight = new Date(Date.now());
	tonight.setHours(23, 59, 0, 0);
	assert.equal(clockText(tonight.getTime()), "23:59");
	assert.equal(
		clockText(tonight.getTime() + 11 * MIN),
		`tomorrow ${clockText(tonight.getTime() + 11 * MIN).slice(-5)}`,
	);
	assert.match(clockText(tonight.getTime() + 11 * MIN), /^tomorrow 00:10$/);
	// Narrower: the goal's wording first, then the budget, then the goal itself before the price; errors outlast it.
	const line = warm(59 * MIN, { keepWarm: goal({ spent: "$0.36", of: "$2.07" }), ...claude });
	assert.equal(
		formatFooter(line, 120),
		"cache warm · 59m left · keep-warm until 10:44, $0.36/$2.07 · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(
		formatFooter(line, 100),
		"cache warm · 59m left · keep-warm until 10:44 · long 1h (in use) · short 5m · sent 1h · api $5/$25",
	);
	assert.equal(formatFooter(line, 80), "warm 59m · keep-warm until 10:44 · long 1h · short 5m · sent 1h · api $5/$25");
	assert.equal(
		formatFooter(line, 60),
		"warm 59m · keep-warm until 10:44 · long 1h · api $5/$25",
		"it outlasts the other lifetime",
	);
	assert.equal(formatFooter(line, 50), "warm 59m · long 1h · short 5m · api $5/$25", "and goes before the price");
	// An error outlasts it, as before.
	const failed = warm(25_000, {
		keepWarm: { ended: { stop: "failed", limit: "2 h", amounts: "$0.18 spent, a miss costs $2.07" } },
		...claude,
	});
	assert.equal(formatFooter(failed, 40), "warm 0:25 · ⚠ keep-warm failed · long 1h");
});

test("the cache lifetimes: the countdown's for the tier in use, providers.dev's for the other, unknown said, 0 shown", () => {
	// providers.dev publishes both.
	assert.deepEqual(lifetimesView({ short: 300, long: 3600 }, { tier: "long", seconds: 3600 }), {
		inUse: "long",
		short: { seconds: 300 },
		long: { seconds: 3600 },
	});
	// The countdown's lifetime where providers.dev gives the tier none (a tier the provider reports).
	assert.equal(
		formatFooter({ lifetimes: lifetimesView(undefined, { tier: "long", seconds: 1800 }) }),
		"long 30m (in use) · short unknown",
	);
	// Nothing known at all.
	assert.equal(formatFooter({ lifetimes: lifetimesView(undefined, { tier: "long" }) }), "cache lifetime unknown");
	// Unknown because the gateway says a payload rule can change the request's cache settings (`adds` null): said, and
	// shortened to the plain form where the line is narrow.
	assert.equal(
		formatFooter({ lifetimes: { ...lifetimesView(undefined, {}), unknownWhy: "gateway" } }),
		"cache lifetime unknown: the gateway may change it",
	);
	assert.equal(
		formatFooter({ lifetimes: { ...lifetimesView(undefined, {}), unknownWhy: "gateway" } }, 30),
		"cache lifetime unknown",
	);
	// Claude Code picks the tier for the bridge: short then long, neither in use.
	assert.equal(formatFooter({ lifetimes: lifetimesView({ short: 3600, long: 3600 }, {}) }), "short 1h · long 1h");

	// 0 is a value providers.dev publishes: no safe lifetime. Shown, never hidden as unknown; without the tiers' states the
	// long tier is unknown.
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 0 }, { tier: "short" }) }),
		"short no safe lifetime (in use) · long unknown",
	);
});

const timed = (seconds: number, approx = false, imported = false): TierState => ({
	kind: "timed",
	seconds,
	approx,
	imported,
});
const UNSAFE: TierState = { kind: "unsafe", hits: 28, checks: 52 };
const NONE: TierState = { kind: "none" };
const ABSENT: TierState = { kind: "absent" };
const UNKNOWN: TierState = { kind: "unknown" };
const tiers = (short: TierState, long: TierState): TierStates => ({ short, long });
/** Every rendering of every part, widest first. */
const forms = (view: FooterView) =>
	footerParts(view).map((part) => part.forms.map((form) => form.map((piece) => piece.text).join("")));

test("the cache lifetimes by the tiers' states: no cache, both unknown, a short tier alone, none safe, then each tier", () => {
	const shown = (short: TierState, long: TierState, inUse: { tier?: "short" | "long"; seconds?: number } = {}) =>
		forms({ lifetimes: lifetimesView(undefined, inUse, tiers(short, long)) });
	// 1. No cache, whatever the long tier.
	assert.deepEqual(shown(NONE, NONE, { tier: "short" }), [["no cache"]]);
	assert.deepEqual(shown(NONE, timed(3600)), [["no cache"]]);
	// 2. Both unknown, or short unknown and no long tier: as before.
	assert.deepEqual(shown(UNKNOWN, UNKNOWN), [["cache lifetime unknown", "lifetime unknown", "lifetime –"]]);
	assert.deepEqual(shown(UNKNOWN, ABSENT, { tier: "short" }), [
		["cache lifetime unknown", "lifetime unknown", "lifetime –"],
	]);
	// 3. A short tier alone (the route publishes no long tier): its lifetime, best effort with "~".
	assert.deepEqual(shown(timed(1800), ABSENT, { tier: "short" }), [["cache 30m", "30m"]]);
	assert.deepEqual(shown(timed(1800, true), ABSENT, { tier: "short" }), [["cache ~30m", "~30m"]]);
	// 4. No safe lifetime on a short tier alone: the checks it rests on where they are exact.
	assert.deepEqual(shown(UNSAFE, ABSENT, { tier: "short" }), [
		["no safe cache lifetime · hit 28/52", "no safe cache lifetime", "no safe lifetime"],
	]);
	assert.deepEqual(shown({ kind: "unsafe" }, ABSENT), [["no safe cache lifetime", "no safe lifetime"]]);
	// 5. Any other pair: one part per tier, the tier in use first, "(in use)" only wide.
	assert.deepEqual(shown(timed(1800, true), timed(43_200), { tier: "short" }), [
		["short ~30m (in use)", "short ~30m"],
		["long 12h"],
	]);
	assert.deepEqual(shown(UNSAFE, timed(14_400), { tier: "short" }), [
		["short no safe lifetime (in use)", "short no safe lifetime"],
		["long 4h"],
	]);
	assert.deepEqual(shown(UNKNOWN, timed(1800), { tier: "long" }), [
		["long 30m (in use)", "long 30m"],
		["short unknown", "short –"],
	]);
	assert.deepEqual(shown(timed(300), timed(3600), { tier: "short" }), [
		["short 5m (in use)", "short 5m"],
		["long 1h"],
	]);
	assert.deepEqual(shown(timed(3600), timed(3600)), [["short 1h"], ["long 1h"]]);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView(undefined, { tier: "short" }, tiers(timed(1800, true), ABSENT)) }, 8),
		"~30m",
	);
	// One part, muted, kept as long as the tier in use.
	assert.equal(
		formatFooter({ lifetimes: lifetimesView(undefined, {}, tiers(timed(1800, true), ABSENT)) }, Infinity, paint),
		"<muted>cache ~30m</>",
	);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView(undefined, {}, tiers(NONE, NONE)) }, Infinity, paint),
		"<muted>no cache</>",
	);
});

test("`· hit X/Y` only where exact counts are available; a long tier beside a short one with none safe shows its own", () => {
	const lifetimes = (short: TierState, long: TierState) =>
		lifetimesView({ short: 0 }, { tier: "short" }, tiers(short, long));
	assert.equal(formatFooter({ lifetimes: lifetimes(UNSAFE, ABSENT) }), "no safe cache lifetime · hit 28/52");
	// No counted rows, or accounts whose totals disagree (tierStates gives no counts): the hits are left out.
	assert.equal(formatFooter({ lifetimes: lifetimes({ kind: "unsafe" }, ABSENT) }), "no safe cache lifetime");
	assert.equal(
		formatFooter({ lifetimes: lifetimes({ kind: "unsafe", hits: 28 }, ABSENT) }),
		"no safe cache lifetime",
		"hits without checks",
	);
	// Two tiers: one part each, the counts not shown.
	assert.equal(
		formatFooter({ lifetimes: lifetimes(UNSAFE, timed(14_400)) }),
		"short no safe lifetime (in use) · long 4h",
	);
	assert.equal(
		formatFooter({ lifetimes: lifetimes({ kind: "unsafe" }, UNKNOWN) }),
		"short no safe lifetime (in use) · long unknown",
	);
});

test("the tier in use: the countdown's lifetime replaces the tier's own only where it is another", () => {
	// A tier with no safe lifetime is declared 0 in the model's lifetimes: after a request the countdown's 0 is the same,
	// so its checks stay; no cache stays no cache.
	assert.deepEqual(lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, tiers(UNSAFE, ABSENT)), {
		inUse: "short",
		short: { seconds: 0, hits: 28, checks: 52 },
		long: { state: "absent" },
	});
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, tiers(UNSAFE, ABSENT)) }),
		"no safe cache lifetime · hit 28/52",
	);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, tiers(NONE, NONE)) }),
		"no cache",
	);
	// A best-effort lifetime in use with the same seconds keeps its "~"; with others (the provider reported its write) it
	// is the countdown's, without "~".
	const bestEffort = tiers(timed(1800, true), timed(43_200));
	assert.deepEqual(lifetimesView({ short: 1800 }, { tier: "short", seconds: 1800 }, bestEffort).short, {
		seconds: 1800,
		approx: true,
	});
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 1800 }, { tier: "short", seconds: 1800 }, bestEffort) }),
		"short ~30m (in use) · long 12h",
	);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 1800 }, { tier: "short", seconds: 3600 }, bestEffort) }),
		"short 1h (in use) · long 12h",
	);
	assert.equal(
		formatFooter({
			lifetimes: lifetimesView({ short: 1800 }, { tier: "short", seconds: 3600 }, tiers(timed(1800, true), ABSENT)),
		}),
		"cache 1h",
	);
	// The other tier keeps its own state; an unknown tier in use takes the countdown's lifetime.
	assert.deepEqual(lifetimesView(undefined, { tier: "long", seconds: 1800 }, tiers(timed(300, true), UNKNOWN)), {
		inUse: "long",
		short: { seconds: 300, approx: true },
		long: { seconds: 1800 },
	});
});

test("a cold countdown is not shown where the tier in use has no lifetime to rely on; warm, in use and refreshing are", () => {
	const unsafe = lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, tiers(UNSAFE, ABSENT));
	const none = lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, tiers(NONE, NONE));
	const cold = { state: "cold" } as const;
	assert.equal(formatFooter({ countdown: cold, lifetimes: unsafe }), "no safe cache lifetime · hit 28/52");
	assert.equal(formatFooter({ countdown: cold, lifetimes: none }), "no cache");
	// Nor its warning that it runs on another model's tier.
	assert.equal(
		formatFooter({ countdown: cold, countdownTier: "long", lifetimes: unsafe }),
		"no safe cache lifetime · hit 28/52",
	);
	// Without a tier in use (Claude Code picks it), the short tier's.
	assert.equal(
		formatFooter({ countdown: cold, lifetimes: lifetimesView(undefined, {}, tiers(NONE, NONE)) }),
		"no cache",
	);
	// The long tier in use with no safe lifetime, the short one with one.
	assert.equal(
		formatFooter({
			countdown: cold,
			lifetimes: lifetimesView(undefined, { tier: "long", seconds: 0 }, tiers(timed(300), UNSAFE)),
		}),
		"long no safe lifetime (in use) · short 5m",
	);
	// A lifetime to rely on: the cold countdown stays.
	assert.equal(
		formatFooter({
			countdown: cold,
			lifetimes: lifetimesView({ short: 1800 }, { tier: "short", seconds: 1800 }, tiers(timed(1800), ABSENT)),
		}),
		"cache cold · next message full price · cache 30m",
	);
	assert.equal(
		formatFooter({
			countdown: cold,
			lifetimes: lifetimesView(undefined, { tier: "short" }, tiers(UNKNOWN, UNKNOWN)),
		}),
		"cache cold · next message full price · cache lifetime unknown",
	);
	// What an answer reported is shown, whatever the lifetime.
	assert.equal(
		formatFooter({ countdown: { state: "warm", ms: 4 * MIN }, lifetimes: unsafe }),
		"cache warm · 4m left · no safe cache lifetime · hit 28/52",
	);
	assert.equal(formatFooter({ countdown: { state: "running" }, lifetimes: none }), "cache in use · no cache");
	assert.equal(
		formatFooter({ countdown: { state: "refreshing" }, lifetimes: unsafe }),
		"cache warm · refreshing · no safe cache lifetime · hit 28/52",
	);
});

test("what was sent: what the request's cache markers state, against the lifetime in use and the retention in force", () => {
	const anthropic = (ttl?: string) => ({
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }],
		messages: [],
		max_tokens: 1,
	});
	const both = { short: 300, long: 3600 };
	const sent = (
		payload: Record<string, unknown>,
		inUse: { tier?: "short" | "long"; ms?: number },
		retention: "short" | "long" = "long",
		declared: { short?: number; long?: number } = both,
	) => formatFooter({ sent: sentView(requestCache(payload), inUse, declared, retention) }, Infinity, paint);
	// What the countdown counts: dim.
	assert.equal(sent(anthropic("1h"), { tier: "long", ms: HOUR }), "<dim>sent 1h</>");
	// A cache_control without ttl states no lifetime: it asks for the short tier, whatever that lasts on the route.
	assert.equal(sent(anthropic(), { tier: "short", ms: 5 * MIN }, "short"), "<dim>sent short</>");
	// A stated "5m" is shown as stated.
	assert.equal(sent(anthropic("5m"), { tier: "short", ms: 5 * MIN }, "short"), "<dim>sent 5m</>");
	// The request asked for the short tier while the retention says long, and the provider wrote that: said, muted.
	assert.equal(sent(anthropic(), { tier: "short", ms: 5 * MIN }), "<muted>sent short (retention long)</>");
	// A proxy on a subscription login, retention short: the short tier lasts an hour on this route and the answer
	// reported the one-hour write. The same lifetime under another tier's name is no difference (it said "⚠ sent 5m").
	const hourBoth = { short: 3600, long: 3600 };
	assert.equal(sent(anthropic(), { tier: "long", ms: HOUR }, "short", hourBoth), "<dim>sent short</>");
	assert.equal(
		sent(anthropic("1h"), { tier: "short", ms: HOUR }, "long", hourBoth),
		"<dim>sent 1h</>",
		"a stated hour, the hour in use under the short tier's name",
	);
	// A stated lifetime that is not the one in use is a difference, whatever the route gives the tier.
	assert.equal(sent(anthropic("5m"), { tier: "long", ms: HOUR }, "short", hourBoth), "<warning>⚠ sent 5m</>");
	// No lifetime stated and none on the route for the tier asked: nothing to compare, no warning.
	assert.equal(sent(anthropic(), { tier: "long", ms: HOUR }, "short", { long: 3600 }), "<dim>sent short</>");
	// Mixed markers warn as before; the unstated one is named by its tier.
	const mixed = {
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
	};
	assert.equal(sent(mixed, { tier: "long", ms: HOUR }), "<warning>⚠ sent 1h + short</>");
	// Asked for 1 hour, the provider wrote 5 minutes: the countdown runs on another lifetime than the request asked for.
	assert.equal(sent(anthropic("1h"), { tier: "short", ms: 5 * MIN }), "<warning>⚠ sent 1h</>");
	// GPT on OpenAI with two lifetimes of its own: a 12-hour breakpoint and the 30-minute conversation (a request this
	// extension does not build: it adds no breakpoint of its own).
	const gpt = {
		input: [
			{
				role: "developer",
				content: [{ type: "input_text", text: "s", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }],
			},
		],
		prompt_cache_options: { mode: "explicit", ttl: "30m" },
	};
	assert.equal(sent(gpt, { tier: "long", ms: 12 * HOUR }), "<warning>⚠ sent 30m + 12h</>");
	// No marker: the provider's default cache, the short tier.
	assert.equal(sent({ messages: [] }, { tier: "short", ms: 5 * MIN }, "short"), "<dim>sent default cache</>");
	assert.equal(
		sent({ messages: [] }, { tier: "long", ms: HOUR }),
		"<warning>⚠ sent default cache</>",
		"the countdown counts the long tier's hour",
	);
	assert.equal(
		sent({ messages: [] }, { tier: "long" }, "long", { short: 1800 }),
		"<muted>sent default cache (retention long)</>",
		"no lifetime is counted, so nothing to contradict",
	);
	// Kimi's 1-hour option, and OpenAI's extended retention, which states no lifetime.
	assert.equal(
		sent(
			{ messages: [], prompt_cache_retention: "24h", prompt_cache_options: { mode: "implicit", ttl: "1h" } },
			{ tier: "long", ms: HOUR },
		),
		"<dim>sent 1h</>",
	);
	assert.equal(sent({ input: [], prompt_cache_retention: "24h" }, { tier: "long", ms: HOUR }), "<dim>sent long</>");
	// A marker the extension does not read.
	assert.equal(
		sent({ messages: [], cache_control: { type: "persistent" } }, { tier: "long", ms: HOUR }),
		"<warning>⚠ sent a cache marker it can't read</>",
	);
	// The rules still read the documented 5 minutes for an unstated marker; only the footer tells the two apart.
	assert.deepEqual(
		requestCache(anthropic()).markers,
		[{ at: "system[0].cache_control", tier: "short", implied: true }],
		"no lifetime stated: the route's default holds",
	);
	assert.deepEqual(requestCache(anthropic("5m")).markers, [
		{ at: "system[0].cache_control", tier: "short", ms: 300_000 },
	]);
});

test("what was sent, wide and narrow: a proxy on a subscription login, Anthropic's API at either retention, a stated lifetime that differs", () => {
	const control = (ttl?: string) =>
		requestCache({
			system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }],
			messages: [],
		});
	const line = (view: FooterView, width = Infinity) => formatFooter(view, width);
	// A proxy on a subscription login, retention short, short and long an hour each, the one-hour write reported.
	const proxy: FooterView = {
		countdown: { state: "running" },
		lifetimes: { inUse: "long", short: { seconds: 3600 }, long: { seconds: 3600 } },
		sent: sentView(control(), { tier: "long", ms: HOUR }, { short: 3600, long: 3600 }, "short"),
		price: { via: "sub", billing: "not_applicable" },
	};
	assert.equal(line(proxy), "cache in use · long 1h (in use) · short 1h · sent short · sub, no per-token price");
	assert.equal(line(proxy, 60), "cache in use · long 1h · short 1h · sent short · sub");
	assert.equal(line(proxy, 40), "cache in use · long 1h · short 1h · sub", "what was sent goes first when it agrees");
	// Anthropic's API, retention short: the 5-minute write reported.
	const shortApi: FooterView = {
		countdown: { state: "warm", ms: 4 * MIN },
		lifetimes: { inUse: "short", short: { seconds: 300 }, long: { seconds: 3600 } },
		sent: sentView(control(), { tier: "short", ms: 5 * MIN }, { short: 300, long: 3600 }, "short"),
		price: { via: "api", rates: { input: 3, output: 15 } },
	};
	assert.equal(line(shortApi), "cache warm · 4m left · short 5m (in use) · long 1h · sent short · api $3/$15 per M");
	assert.equal(line(shortApi, 60), "warm 4m · short 5m · long 1h · sent short · api $3/$15");
	// Retention long: the request states the hour.
	const longApi: FooterView = {
		...shortApi,
		countdown: { state: "warm", ms: 59 * MIN },
		lifetimes: { ...shortApi.lifetimes!, inUse: "long" },
		sent: sentView(control("1h"), { tier: "long", ms: HOUR }, { short: 300, long: 3600 }, "long"),
	};
	assert.equal(line(longApi), "cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M");
	assert.equal(line(longApi, 60), "warm 59m · long 1h · short 5m · sent 1h · api $3/$15");
	// The request states an hour and the provider wrote 5 minutes: a real difference, kept past the values.
	const differs: FooterView = {
		...shortApi,
		sent: sentView(control("1h"), { tier: "short", ms: 5 * MIN }, { short: 300, long: 3600 }, "long"),
	};
	assert.equal(line(differs), "cache warm · 4m left · short 5m (in use) · long 1h · ⚠ sent 1h · api $3/$15 per M");
	assert.equal(line(differs, 40), "warm 4m · short 5m · long 1h · ⚠ sent 1h");
	assert.equal(line(differs, 30), "warm 4m · short 5m · ⚠ sent 1h");
	assert.equal(line(differs, 20), "warm 4m · ⚠ sent 1h");
});

test("the tier in use: the one the request asked for where the route's lifetime for it is the countdown's; without a request, the lifetime decides", () => {
	const HOUR_S = 3600;
	const hourBoth = { short: HOUR_S, long: HOUR_S };
	const anthropic = { short: 300, long: HOUR_S };
	// A route whose short tier lasts an hour: asked short, the one-hour write reported (the bucket names it "long").
	assert.equal(
		tierInUse({ asked: "short", countdownMs: HOUR, route: hourBoth, retention: "short", fallback: "long" }),
		"short",
	);
	assert.equal(
		tierInUse({ asked: "short", countdownMs: HOUR, route: hourBoth, retention: "long", fallback: "long" }),
		"short",
		"the request, not the retention",
	);
	// Anthropic's API: the tier asked and the bucket agree.
	assert.equal(
		tierInUse({ asked: "short", countdownMs: 5 * MIN, route: anthropic, retention: "short", fallback: "short" }),
		"short",
	);
	assert.equal(
		tierInUse({ asked: "long", countdownMs: HOUR, route: anthropic, retention: "long", fallback: "long" }),
		"long",
	);
	// Asked for the hour, written as 5 minutes: what is in use is the 5-minute tier.
	assert.equal(
		tierInUse({ asked: "long", countdownMs: 5 * MIN, route: anthropic, retention: "long", fallback: "short" }),
		"short",
	);
	// No request read (after /reload, /resume, /fork, a compaction or /tree): the tier whose lifetime is the countdown's,
	// and where both tiers have it, the retention in force.
	assert.equal(tierInUse({ countdownMs: 5 * MIN, route: anthropic, retention: "long", fallback: "short" }), "short");
	assert.equal(tierInUse({ countdownMs: HOUR, route: anthropic, retention: "short", fallback: "long" }), "long");
	assert.equal(tierInUse({ countdownMs: HOUR, route: hourBoth, retention: "short", fallback: "long" }), "short");
	assert.equal(tierInUse({ countdownMs: HOUR, route: hourBoth, retention: "long", fallback: "short" }), "long");
	// Nothing to go by (no lifetime on the route for it, or no countdown lifetime): the tier as before.
	assert.equal(tierInUse({ countdownMs: HOUR, route: undefined, retention: "short", fallback: "long" }), "long");
	assert.equal(
		tierInUse({ asked: "short", countdownMs: undefined, route: hourBoth, retention: "short", fallback: "long" }),
		"long",
	);
	// Formats whose answers report no write bucket: the tier asked is the retention's, and reads as before.
	assert.equal(
		tierInUse({
			asked: "short",
			countdownMs: 30 * MIN,
			route: { short: 1800, long: 43_200 },
			retention: "short",
			fallback: "short",
		}),
		"short",
	);
	assert.equal(
		tierInUse({
			asked: "long",
			countdownMs: HOUR,
			route: { short: 300, long: HOUR_S },
			retention: "long",
			fallback: "long",
		}),
		"long",
	);
	assert.equal(
		tierInUse({
			asked: "short",
			countdownMs: 12 * HOUR,
			route: { short: 1800, long: 43_200 },
			retention: "long",
			fallback: "long",
		}),
		"long",
		"GPT's 30-minute conversation marker, the countdown on the 12 hours",
	);
});

test("the price in use: per million tokens for the request; a reference price counted with, none per token where billing is not applicable, billing not established said; unknown said", () => {
	const tiered = { input: 1.25, output: 10, tiers: [{ inputTokensAbove: 200_000, input: 2.5, output: 15 }] };
	assert.deepEqual(priceAt(tiered, 150_000), { input: 1.25, output: 10 });
	assert.deepEqual(priceAt(tiered, 250_000), { input: 2.5, output: 15, above: 200_000 });
	assert.deepEqual(priceAt(tiered), { input: 1.25, output: 10 });
	const price = (view: FooterView["price"]) => formatFooter({ price: view });
	assert.equal(price({ via: "api", rates: priceAt(tiered, 250_000) }), "api $2.5/$15 per M above 200k");
	assert.equal(price({ via: "api", rates: { input: 0.075, output: 0.3 } }), "api $0.075/$0.3 per M");
	// A subscription counted at a reference price (row 10): the API list price the extension counts with, not billed.
	assert.equal(
		price({
			via: "sub",
			billing: "reference",
			priceFrom: "anthropic/claude-opus-5-5",
			rates: { input: 5, output: 25 },
		}),
		"sub, counted at $5/$25 per M",
	);
	assert.equal(
		formatFooter({ price: { via: "sub", billing: "reference", rates: { input: 5, output: 25 } } }, Infinity, paint),
		"<muted>sub, counted at $5/$25</><dim> per M</>",
	);
	assert.equal(
		price({ via: "sub", billing: "reference", rates: priceAt(tiered, 250_000) }),
		"sub, counted at $2.5/$15 per M above 200k",
	);
	assert.equal(
		formatFooter({ price: { via: "sub", billing: "reference", rates: { input: 5, output: 25 } } }, 20),
		"sub, counted $5/$25",
	);
	assert.equal(
		formatFooter({ price: { via: "sub", billing: "reference", rates: { input: 5, output: 25 } } }, 10),
		"sub",
	);
	// Billing not applicable: no per-token price, whatever rates there are.
	assert.equal(price({ via: "sub", billing: "not_applicable" }), "sub, no per-token price");
	assert.equal(
		price({ via: "sub", billing: "not_applicable", rates: { input: 5, output: 25 } }),
		"sub, no per-token price",
	);
	assert.equal(formatFooter({ price: { via: "sub", billing: "not_applicable" } }, 10), "sub");
	assert.equal(price({ billing: "not_applicable" }), "no per-token price");
	// Billing not established: the rates as listed, and said so.
	assert.equal(
		price({ via: "api", billing: "unknown", rates: { input: 2, output: 10 } }),
		"api $2/$10 per M, billing not established",
	);
	assert.equal(price({ via: "sub or api", rates: { input: 2, output: 10 } }), "sub or api $2/$10 per M");
	assert.equal(price({ via: "api" }), "api, price unknown");
	assert.equal(formatFooter({ price: { via: "sub or api", rates: { input: 2, output: 10 } } }, 18), "sub/api $2/$10");
});

test("a countdown on another model's tier is said to be so, right after it, and only beside a countdown that says how long", () => {
	const kimi: FooterView = {
		lifetimes: { inUse: "short", short: { seconds: 300 }, long: { seconds: 3600 } },
		countdownTier: "long",
		price: { via: "api", rates: { input: 3, output: 15 } },
	};
	assert.equal(
		formatFooter(warm(59 * MIN, kimi)),
		"cache warm · 59m left · ⚠ countdown on another model's long tier · short 5m (in use) · long 1h · api $3/$15 per M",
	);
	assert.equal(
		formatFooter({ countdown: { state: "cold" }, ...kimi }),
		"cache cold · next message full price · ⚠ countdown on another model's long tier · short 5m (in use) · long 1h · api $3/$15 per M",
	);
	assert.equal(
		formatFooter({ countdown: { state: "running" }, ...kimi }),
		"cache in use · short 5m (in use) · long 1h · api $3/$15 per M",
	);
	assert.equal(formatFooter(kimi), "short 5m (in use) · long 1h · api $3/$15 per M");
	assert.equal(formatFooter(warm(59 * MIN, kimi), 60), "warm 59m · ⚠ countdown: other model · short 5m · api $3/$15");
	assert.equal(formatFooter(warm(59 * MIN, kimi), 14), "warm 59m · ⚠");
});

test("gateway failure alerts name Provimux at wide and narrow widths", () => {
	const failed: FooterView = { data: { gateway: true, fetch: "failed" } };
	assert.equal(formatFooter(failed), "⚠ Provimux gateway: no data, fetch failed");
	assert.equal(formatFooter(failed, 28), "⚠ Provimux gateway failed");
	assert.equal(
		formatFooter({ data: { gateway: true, staleMs: 40 * MIN } }),
		"⚠ Provimux refresh failed: data 40m old",
	);
});

test("providers.dev in the footer: an answer from elsewhere, no data, stale data, PI_OFFLINE", () => {
	const values = { lifetimes: claude.lifetimes, price: claude.price };
	assert.equal(
		formatFooter(warm(4 * MIN, { ...values, data: { served: { via: "api" } } })),
		"cache warm · 4m left · ⚠ answered by an API key · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ ...values, data: { served: { via: "sub" } } }),
		"⚠ answered by a login · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({
			lifetimes: { inUse: "long", short: {}, long: {} },
			price: { via: "api", rates: { input: 2, output: 10 } },
			data: { fetch: "failed" },
		}),
		"⚠ providers.dev: no data, fetch failed · cache lifetime unknown · api $2/$10 per M",
	);
	assert.equal(
		formatFooter({ ...values, data: { staleMs: 26 * HOUR } }),
		"⚠ providers.dev refresh failed: data 26h old · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ ...values, data: { staleMs: 40 * MIN } }),
		"⚠ providers.dev refresh failed: data 40m old · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ ...values, data: { staleMs: 3 * 24 * HOUR } }),
		"⚠ providers.dev refresh failed: data 3d old · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		formatFooter({ ...values, data: { fetch: "offline" } }),
		"long 1h (in use) · short 5m · api $5/$25 per M · providers.dev: no data (PI_OFFLINE)",
	);
	assert.equal(
		formatFooter({ ...values, data: { noEntry: true } }),
		"long 1h (in use) · short 5m · api $5/$25 per M · providers.dev: no data for this model",
	);
	assert.equal(
		formatFooter({ ...values, data: { noData: ["devin/swe-2"] } }),
		"long 1h (in use) · short 5m · api $5/$25 per M · providers.dev: no data for devin/swe-2",
	);
	assert.equal(
		formatFooter({ ...values, data: { noData: [null] } }),
		"long 1h (in use) · short 5m · api $5/$25 per M · no data: no providers.dev entry named",
	);
});

test("what answered, by name: the provider id as the report gives it, then the kind; several or none named: the kind alone", () => {
	const values = { lifetimes: claude.lifetimes, price: claude.price };
	const line = (upstreams: Parameters<typeof servedView>[0], width?: number) =>
		formatFooter(warm(59 * MIN, { ...values, data: { served: servedView(upstreams) } }), width);
	// One login, one API key, named.
	assert.equal(
		line([{ provider: "devin", subscription: true }]),
		"cache warm · 59m left · ⚠ answered by devin (login) · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		line([{ provider: "openrouter", subscription: false }]),
		"cache warm · 59m left · ⚠ answered by openrouter (API key) · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	// An id providers.dev's data does not know: shown as reported.
	assert.equal(
		line([{ provider: "some-new-gateway", model: "x", subscription: true }]),
		"cache warm · 59m left · ⚠ answered by some-new-gateway (login) · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	// One upstream whose kind the report does not give: named, no kind.
	assert.equal(
		line([{ provider: "antigravity" }]),
		"cache warm · 59m left · ⚠ answered by antigravity · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	// Several upstreams: not known which, so none is named; the kind alone, as before.
	assert.equal(
		line([
			{ provider: "devin", subscription: true },
			{ provider: "antigravity", subscription: true },
		]),
		"cache warm · 59m left · ⚠ answered by a login · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	assert.equal(
		line([
			{ provider: "anthropic", subscription: true },
			{ provider: "anthropic", subscription: false },
		]),
		"cache warm · 59m left · ⚠ answered by another account · long 1h (in use) · short 5m · api $5/$25 per M",
	);
	// An empty report names nothing.
	assert.deepEqual(servedView([]), { via: "sub or api" });
	assert.equal(servedText(servedView([])), "another account");
	// Narrow: "⚠ devin login", "⚠ openrouter API key", "⚠ by antigravity"; unnamed as before.
	assert.equal(
		line([{ provider: "devin", subscription: true }], 60),
		"warm 59m · ⚠ devin login · long 1h · short 5m · api $5/$25",
	);
	assert.equal(
		line([{ provider: "openrouter", subscription: false }], 60),
		"warm 59m · ⚠ openrouter API key · long 1h · api $5/$25",
	);
	assert.equal(line([{ provider: "antigravity" }], 40), "warm 59m · ⚠ by antigravity · long 1h");
	assert.equal(
		line(
			[
				{ provider: "devin", subscription: true },
				{ provider: "antigravity", subscription: true },
			],
			60,
		),
		"warm 59m · ⚠ login answered · long 1h · api $5/$25",
	);
	assert.equal(line([{ provider: "devin", subscription: true }], 14), "warm 59m · ⚠", "at the last, the mark alone");
	// In the warning colour, as text.
	assert.match(
		formatFooter(
			{ data: { served: servedView([{ provider: "devin", subscription: true }]) } },
			Number.POSITIVE_INFINITY,
			paint,
		)!,
		/^<warning>⚠ answered by devin \(login\)<\/>$/,
	);
});

test("a reported provider id is text: control and format characters go, and it is cut to its width", () => {
	// An escape sequence, a line break, a bidi override: no markup reaches the footer.
	const view = servedView([{ provider: "dev\u001b[31min\nx\u202e", subscription: true }]);
	assert.equal(view.by, "dev [31min x");
	assert.doesNotMatch(formatFooter({ data: { served: view } })!, /[\u0000-\u001f\u007f-\u009f\u202e]/);
	// Longer than 24 columns: cut at its end, in the footer; 64 in /cache-keeper.
	const long = "a-provider-id-much-longer-than-any-real-one";
	assert.equal(servedView([{ provider: long, subscription: true }]).by, "a-provider-id-much-long…");
	assert.equal(visibleWidth(servedView([{ provider: long, subscription: true }]).by!), 24);
	assert.equal(servedView([{ provider: long, subscription: true }], 64).by, long);
	assert.equal(outsideText("模型".repeat(20), 10), "模型模型…", "wide characters count their columns");
	// An id that is nothing once cleaned names nothing.
	assert.deepEqual(servedView([{ provider: "\u0007\u200b", subscription: false }]), { via: "api" });
});

test("narrow terminals: wording goes first, then the least important values; the countdown and errors stay", () => {
	const line = warm(59 * MIN);
	assert.equal(
		formatFooter(line, 80),
		"cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M",
	);
	assert.equal(formatFooter(line, 79), "cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $5/$25");
	assert.equal(formatFooter(line, 60), "warm 59m · long 1h · short 5m · sent 1h · api $5/$25");
	assert.equal(
		formatFooter(line, 40),
		"warm 59m · long 1h · api $5/$25",
		"what was sent goes first, when it agrees with the countdown, then the other lifetime",
	);
	assert.equal(
		formatFooter(line, 30),
		"warm 59m · long 1h · short 5m",
		"then the price, and the other lifetime fits again",
	);
	assert.equal(formatFooter(line, 20), "warm 59m · long 1h");
	assert.equal(formatFooter(line, 10), "warm 59m", "the countdown alone");
	assert.equal(formatFooter(line, 5), "warm 59m", "never dropped: Pi cuts what does not fit");
	// The wide wording comes back, the most important first, as far as it fits.
	assert.equal(
		formatFooter(warm(59 * MIN, { lifetimes: claude.lifetimes }), 51),
		"cache warm · 59m left · long 1h (in use) · short 5m",
	);
	assert.equal(
		formatFooter(warm(59 * MIN, { lifetimes: claude.lifetimes }), 50),
		"cache warm · 59m left · long 1h · short 5m",
	);

	// An error outlasts every value, and keeps its detail longer than the countdown its words.
	const failed = warm(25_000, {
		keepWarm: { ended: { stop: "failed", limit: "2 h", amounts: "$0.18 spent, a miss costs $2.07" } },
		...claude,
	});
	assert.equal(
		formatFooter(failed, 100),
		"warm 0:25 · ⚠ keep-warm ended: a refresh failed · long 1h · short 5m · sent 1h · api $5/$25",
	);
	assert.equal(formatFooter(failed, 60), "warm 0:25 · ⚠ keep-warm failed · long 1h · api $5/$25");
	assert.equal(formatFooter(failed, 30), "warm 0:25 · ⚠ keep-warm failed");
	assert.equal(formatFooter(failed, 14), "warm 0:25 · ⚠", "at the last, the mark alone");
	const fallback = { countdown: { state: "cold" as const }, keepWarm: { fallback: true as const }, ...claude };
	assert.equal(
		formatFooter(fallback, 100),
		"cold · ⚠ keep-warm: Pi's after 2 without a hit · long 1h · short 5m · sent 1h · api $5/$25",
	);
	assert.equal(formatFooter(fallback, 24), "cold · ⚠ keep-warm: Pi's");
	assert.equal(formatFooter(fallback, 14), "cold · ⚠");
	// A request that asked for another lifetime than the countdown counts outlasts the values too.
	const gpt: FooterView = warm(11 * HOUR, {
		keepWarm: { leftToPi: "several cache lifetimes" },
		lifetimes: { inUse: "long", short: { seconds: 1800 }, long: { seconds: 43_200 } },
		sent: { what: { lifetimes: [30 * MIN, 12 * HOUR], tiers: [] }, conflict: true },
		price: { via: "api", rates: { input: 1.25, output: 10 } },
		data: {},
	});
	assert.equal(
		formatFooter(gpt),
		"cache warm · 11h left · keep-warm: Pi's (several cache lifetimes) · long 12h (in use) · short 30m · ⚠ sent 30m + 12h · api $1.25/$10 per M",
	);
	assert.equal(formatFooter(gpt, 80), "warm 11h · keep-warm: Pi's · long 12h · ⚠ sent 30m+12h · api $1.25/$10");
	assert.equal(
		formatFooter(gpt, 40),
		"warm 11h · long 12h · ⚠ sent 30m+12h",
		"a part that fits again after a larger one went comes back",
	);
	assert.equal(formatFooter(gpt, 26), "warm 11h · ⚠ sent 30m+12h");
});

test("at every width from 1 to 200 columns, in every state: within the width, and no value outlasts an error", () => {
	const views: FooterView[] = [
		warm(59 * MIN),
		warm(59 * MIN, {
			keepWarm: { goal: { minutes: 120, until: Date.now() + HOUR, budget: { spent: "$0.36", of: "$2.07" } } },
			...claude,
		}),
		warm(25_000, {
			keepWarm: {
				goal: { minutes: 1440, until: Date.now() + 23 * HOUR, budget: { spent: "9", of: "10", refreshes: true } },
			},
			...claude,
			data: { served: { via: "api" } },
		}),
		warm(59 * MIN, {
			...claude,
			price: { via: "sub", billing: "reference", rates: { input: 4, output: 20, above: 200_000 } },
		}),
		warm(59 * MIN, {
			lifetimes: { inUse: "short", short: { seconds: 3600 }, long: { seconds: 3600 } },
			sent: { what: { lifetimes: [], tiers: ["short"] }, conflict: false },
			price: { via: "sub", billing: "not_applicable" },
		}),
		{
			countdown: { state: "running" },
			lifetimes: { inUse: "long", short: { seconds: 3600 }, long: { seconds: 3600 } },
			sent: { what: { lifetimes: [], tiers: ["short"] }, conflict: false },
			price: { via: "sub", billing: "not_applicable" },
		},
		warm(59 * MIN, {
			...claude,
			lifetimes: { inUse: "short", short: { seconds: 300 }, long: { seconds: 3600 } },
			countdownTier: "long",
			data: { served: { via: "api" } },
		}),
		{ countdown: { state: "cold" }, keepWarm: { fallback: true }, ...claude },
		warm(24_000, {
			keepWarm: { ended: { stop: "budget", limit: "24 h", amounts: "$1.98 spent, a miss costs $2.07" } },
			...claude,
		}),
		warm(24_000, {
			keepWarm: { ended: { stop: "missed", limit: "2 h", amounts: "$1.22 spent, a miss costs $2.07" } },
			...claude,
			data: { served: { via: "api" }, staleMs: 30 * HOUR },
		}),
		{
			lifetimes: { inUse: "long", short: { seconds: 300 }, long: {} },
			price: { via: "sub or api", billing: "unknown", rates: { input: 2, output: 10 } },
			data: { fetch: "offline", noEntry: true },
		},
		{
			lifetimes: { inUse: "long", short: {}, long: {} },
			sent: { what: "none", conflict: false, retention: "long" },
			price: { via: "api" },
			data: { fetch: "failed" },
		},
		warm(11 * HOUR, {
			keepWarm: { leftToPi: "several cache lifetimes" },
			lifetimes: { inUse: "long", short: { seconds: 1800 }, long: { seconds: 43_200 } },
			sent: { what: { lifetimes: [30 * MIN, 12 * HOUR], tiers: [] }, conflict: true },
			price: { via: "api", rates: { input: 1.25, output: 10 } },
			data: { served: { via: "sub" } },
		}),
		warm(59 * MIN, { ...claude, data: { served: { via: "sub", by: "devin" } } }),
		warm(25_000, {
			keepWarm: { ended: { stop: "failed", limit: "2 h", amounts: "$0.18 spent, a miss costs $2.07" } },
			...claude,
			data: { served: { via: "api", by: "openrouter" } },
		}),
		{
			countdown: { state: "cold" },
			...claude,
			data: {
				served: servedView([{ provider: "a-provider-id-much-longer-than-any-real-one", subscription: true }]),
			},
		},
		warm(59 * MIN, { ...claude, data: { served: { via: "sub or api", by: "antigravity" } } }),
	];
	const text = (form: { text: string }[]) => form.map((piece) => piece.text).join("");
	const isValue = (first: string) => /^(long|short|cache lifetime|api|sub|sent [^⚠])/.test(first);
	for (const view of views) {
		const parts = footerParts(view);
		const smallest = Math.min(
			...parts.filter((part) => part.keep).map((part) => visibleWidth(text(part.forms.at(-1)!))),
		);
		for (let width = 1; width <= 200; width++) {
			const line = formatFooter(view, width)!;
			if (width >= smallest) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
			const shown = fitParts(parts, width);
			const bareMarks = parts.filter(
				(part, i) => shown[i] !== undefined && text(part.forms[shown[i] as number]) === "⚠",
			).length;
			assert.ok(bareMarks <= 1, `${width}: one bare mark at most: ${line}`);
			// An error not shown in words is stood for by the bare mark whenever a value is shown.
			const errorCut = parts.some(
				(part, i) => part.lastResort && (shown[i] === undefined || text(part.forms[shown[i] as number]) === "⚠"),
			);
			const valueShown = parts.some((part, i) => shown[i] !== undefined && isValue(text(part.forms[0])));
			if (errorCut && valueShown) assert.equal(bareMarks, 1, `${width}: ${line}`);
		}
	}
});

test("a stop in the footer: in the place of keep-warm's own muted part, with keep-warm on or off; keep-warm's warnings stay beside it; narrower, warming stopped", () => {
	const STOPPED = "warming stopped until your next message";
	const ended = { ended: { stop: "stopped" as const, limit: "2 h", amounts: "$0.36 spent, a miss costs $2.07" } };
	assert.equal(
		formatFooter({ ...warm(41 * MIN), keepWarm: ended, stopped: true }),
		`cache warm · 41m left · ${STOPPED} · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M`,
	);
	// It replaces the goal, an end by the rule, a period left to Pi, and keep-warm switched on during the period.
	for (const keepWarm of [
		{ goal: { minutes: 120, until: Date.now() + HOUR } },
		{ ended: { stop: "budget" as const, limit: "2 h", amounts: "$1.98 spent" } },
		{ leftToPi: "no cache lifetime" },
		{ pending: true as const },
	]) {
		const line = formatFooter({ ...warm(41 * MIN), keepWarm, stopped: true })!;
		assert.equal(line.split(" · ")[2], STOPPED, JSON.stringify(keepWarm));
		assert.doesNotMatch(line, /keep-warm/, JSON.stringify(keepWarm));
	}
	// The warnings stay, before it.
	assert.match(
		formatFooter({ ...warm(41 * MIN), keepWarm: { fallback: true }, stopped: true })!,
		/^cache warm · 41m left · ⚠ keep-warm: Pi's after 2 refreshes without a hit \(\/cache-keeper-warm\) · warming stopped until your next message · /,
	);
	assert.match(
		formatFooter({
			...warm(41 * MIN),
			keepWarm: { ended: { stop: "missed", limit: "2 h", amounts: "$1.22 spent, a miss costs $2.07" } },
			stopped: true,
		})!,
		/^cache warm · 41m left · ⚠ keep-warm ended \(a refresh missed the cache\): \$1\.22 spent, a miss costs \$2\.07 · warming stopped until your next message · /,
	);
	// Keep-warm off: it stands alone; a cold cache; no countdown (after a compaction): first.
	assert.equal(formatFooter({ ...warm(41 * MIN), stopped: true })!.split(" · ")[2], STOPPED);
	assert.equal(
		formatFooter({ countdown: { state: "cold" }, ...claude, stopped: true }),
		`cache cold · next message full price · ${STOPPED} · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M`,
	);
	assert.equal(
		formatFooter({ ...claude, stopped: true }),
		`${STOPPED} · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M`,
	);
	// Muted.
	assert.match(
		formatFooter({ ...warm(41 * MIN), stopped: true }, Number.POSITIVE_INFINITY, paint)!,
		/<muted>warming stopped until your next message<\/>/,
	);
	// Narrower: at 60 columns "warming stopped"; at 40, dropped with the other keep-warm notes.
	assert.equal(
		formatFooter({ ...warm(41 * MIN), stopped: true }, 140),
		`cache warm · 41m left · ${STOPPED} · long 1h (in use) · short 5m · sent 1h · api $5/$25 per M`,
	);
	assert.equal(
		formatFooter({ ...warm(41 * MIN), stopped: true }, 60),
		"warm 41m · warming stopped · long 1h · short 5m · api $5/$25",
	);
	assert.equal(formatFooter({ ...warm(41 * MIN), stopped: true }, 40), "warm 41m · warming stopped · long 1h");
});
