// The trust tier of a cache lifetime (the source its profile's `stamp` names): a lifetime imported from models.dev,
// pi.dev or litellm, which nobody checked, is marked "(imported)" in the footer and `/cache-keeper`. The mark is shown, never a
// reason: the gate quotes a refresh and a summary on it as on a measured lifetime (Tier 1), providers.dev's or the
// provider's docs' (Tier 2), or an unknown source. Only models.json keeps it out (pi-warm-fit.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { mayDispatch, REFUSED, type DispatchInput, type ListedAccount } from "../dispatch.ts";
import { footerParts, formatFooter } from "../footer.ts";
import { lifetimesView, type FooterView } from "../footer-view.ts";
import type * as R from "../readings/index.ts";
import { tierStates } from "../tier-states.ts";
import { CLIENT_PATH } from "../shown-routes.ts";
import {
	accountsRoute,
	describeValues,
	piRoute,
	relyOnEvidence,
	shownValues,
	type Route,
	type TierState,
} from "../shown.ts";
import { catalogOf, summary, type EntryValues, type FixtureReading, type PiProviderMatch } from "./data-fixture.ts";

const AT = "2026-12-11T12:00:00.000Z";
const ABSENT: TierState = { kind: "absent" };
const timed = (seconds: number, imported = false, approx = false): TierState => ({
	kind: "timed",
	seconds,
	approx,
	imported,
});
/** Every rendering of every part, widest first. */
const forms = (view: FooterView) =>
	footerParts(view).map((part) => part.forms.map((form) => form.map((piece) => piece.text).join("")));
const AT_REST = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };
const COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

// A catalog-only entry, shaped as openrouter/~google/gemini-neon-latest is published: one 5-minute tier, its cache
// controls unstated, billed per use, its lifetime stamped with the source given.
const NEON = "openrouter/~google/gemini-neon-latest";
const NEON_ROUTE = piRoute({ provider: "openrouter", id: "~google/gemini-neon-latest" }, false);
const neon = (source: unknown, extra: EntryValues = {}): FixtureReading =>
	summary(NEON, {
		window: 1_048_576,
		maxOutput: 65_536,
		short: 300,
		retention: null,
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 },
		recommendedApi: "chat-completions",
		source: { short: source },
		...extra,
	});
const OPENROUTER: PiProviderMatch = { openrouter: { apiKey: ["openrouter"], login: null } };
const neonData = (source: unknown, extra: EntryValues = {}) =>
	catalogOf([neon(source, extra)], { piProviders: OPENROUTER });
const neonInput = (source: unknown, change: Partial<DispatchInput> = {}): DispatchInput => ({
	kind: "refresh",
	modelDataOn: true,
	data: neonData(source),
	route: NEON_ROUTE,
	marker: null,
	size: 200_000,
	carried: null,
	evidence: undefined,
	serviceTier: null,
	at: AT,
	...change,
});
const neonView = (data: R.ReadingsCatalog, inUse: { tier?: "short" | "long"; seconds?: number }): FooterView => ({
	lifetimes: lifetimesView({ short: 300 }, inUse, tierStates(data, NEON_ROUTE, AT)),
});
/** The gate quotes `input` on a lifetime of `seconds`, whatever its source. */
function quoted(input: DispatchInput, seconds: number, label = "") {
	const verdict = mayDispatch(input);
	assert.ok(verdict.ok, `${label}: ${verdict.ok ? "" : verdict.reason}`);
	if (verdict.ok) assert.equal(verdict.quote.lifetime.seconds, seconds, label);
	return verdict.ok ? verdict.quote : undefined;
}

const IMPORTED = ["models.dev", "pi.dev", "litellm"] as const;
const VERIFIED = ["measured", "providers.dev", "provider-docs"] as const;

test("the neon shape (5m from models.dev, per use): imported in the tier state, the footer and /cache-keeper", () => {
	const data = neonData("models.dev");
	const values = shownValues(data, NEON_ROUTE, AT_REST);
	assert.deepEqual([values.lifetime_s, values.rely_on_source, values.billing], [300, "models.dev", "per_use"]);
	assert.equal(relyOnEvidence(data, NEON_ROUTE, AT_REST).rely_on_source, "models.dev");
	assert.deepEqual(tierStates(data, NEON_ROUTE, AT), { short: timed(300, true), long: ABSENT });
	// Before the first request, and after it with the countdown at the tier's own 5 minutes: "(imported)" stays.
	assert.equal(formatFooter(neonView(data, {})), "cache 5m (imported)");
	assert.equal(formatFooter(neonView(data, { tier: "short", seconds: 300 })), "cache 5m (imported)");
	assert.deepEqual(neonView(data, { tier: "short", seconds: 300 }).lifetimes, {
		inUse: "short",
		short: { seconds: 300, imported: true },
		long: { state: "absent" },
	});
	// The provider reported another lifetime for its write: the countdown's, which rests on no import.
	assert.equal(formatFooter(neonView(data, { tier: "short", seconds: 3600 })), "cache 1h");
	// Narrower: the mark goes first, then the word "cache".
	const view = neonView(data, { tier: "short", seconds: 300 });
	assert.deepEqual(forms(view), [["cache 5m (imported)", "cache 5m", "5m"]]);
	assert.equal(formatFooter(view, 10), "cache 5m");
	assert.equal(formatFooter(view, 4), "5m");
	assert.match(describeValues(values), /, cache 5 min \(imported from models\.dev, not checked\), /);
});

test("the neon shape, paid per use: the gate quotes a refresh and a summary on an imported lifetime as on a measured one", () => {
	const measured = quoted(neonInput("measured"), 300, "measured");
	for (const source of IMPORTED) {
		const data = neonData(source);
		assert.equal(formatFooter(neonView(data, {})), "cache 5m (imported)");
		assert.ok(
			describeValues(shownValues(data, NEON_ROUTE, AT_REST)).includes(
				`cache 5 min (imported from ${source}, not checked)`,
			),
		);
		const refresh = quoted(neonInput(source), 300, source);
		assert.deepEqual([refresh?.lifetime, refresh?.price], [measured?.lifetime, measured?.price], source);
		const summaryQuote = quoted(neonInput(source, { kind: "summary" }), 300, source);
		assert.deepEqual(summaryQuote?.lifetime, { value: null, seconds: 300 }, source);
	}
	assert.ok(!("importedLifetime" in REFUSED), "no refusal names the source");
});

test("Tier 1 and Tier 2 lifetimes, and a lifetime with no readable source: no mark, and a paid refresh is quoted", () => {
	for (const source of [...VERIFIED, "listing", "future-x", undefined]) {
		const label = String(source);
		const data = neonData(source);
		assert.deepEqual(tierStates(data, NEON_ROUTE, AT), { short: timed(300), long: ABSENT }, label);
		assert.equal(formatFooter(neonView(data, { tier: "short", seconds: 300 })), "cache 5m", label);
		assert.doesNotMatch(describeValues(shownValues(data, NEON_ROUTE, AT_REST)), /imported/, label);
		const refresh = mayDispatch(neonInput(source));
		assert.ok(refresh.ok, `${label}: refresh quoted`);
		assert.equal(refresh.quote.lifetime.seconds, 300, label);
	}
});

test("two tiers: the wide form says (in use, imported) or (imported); the narrow form drops both", () => {
	const route = piRoute({ provider: "acme", id: "model" }, false);
	const stamped = (short: string, long: string) =>
		catalogOf([summary("acme/model", { short: 300, long: 3600, source: { short, long } })]);
	const states = tierStates(stamped("pi.dev", "models.dev"), route, AT);
	assert.deepEqual(states, { short: timed(300, true), long: timed(3600, true) });
	const inShort = lifetimesView({ short: 300, long: 3600 }, { tier: "short", seconds: 300 }, states);
	assert.deepEqual(forms({ lifetimes: inShort }), [
		["short 5m (in use, imported)", "short 5m"],
		["long 1h (imported)", "long 1h"],
	]);
	assert.equal(formatFooter({ lifetimes: inShort }), "short 5m (in use, imported) · long 1h (imported)");
	// Only the long tier imported, and in use.
	const mixed = tierStates(stamped("measured", "models.dev"), route, AT);
	const inLong = lifetimesView({ short: 300, long: 3600 }, { tier: "long", seconds: 3600 }, mixed);
	assert.equal(formatFooter({ lifetimes: inLong }), "long 1h (in use, imported) · short 5m");
	// The countdown's lifetime in place of the tier's own: no mark on it.
	const reported = lifetimesView({ short: 300, long: 3600 }, { tier: "long", seconds: 1800 }, mixed);
	assert.equal(formatFooter({ lifetimes: reported }), "long 30m (in use) · short 5m");
	// Claude Code picks the tier (none in use): each tier's own mark.
	assert.equal(
		formatFooter({ lifetimes: lifetimesView(undefined, {}, states) }),
		"short 5m (imported) · long 1h (imported)",
	);
});

test("footer forms for every pairing of best effort and imported; imported never marks 0 or no cache, and never ~", () => {
	const shown = (short: TierState, long: TierState, inUse: { tier?: "short" | "long"; seconds?: number } = {}) =>
		forms({ lifetimes: lifetimesView(undefined, inUse, { short, long }) });
	// A state that says both (stateOf never builds it, but it is read safely): "~" is a measurement's, so it is dropped.
	assert.deepEqual(shown(timed(1800, true, true), ABSENT, { tier: "short" }), [
		["cache 30m (imported)", "cache 30m", "30m"],
	]);
	assert.deepEqual(shown(timed(1800, false, true), ABSENT, { tier: "short" }), [["cache ~30m", "~30m"]]);
	assert.deepEqual(shown(timed(1800, true), ABSENT, { tier: "short" }), [
		["cache 30m (imported)", "cache 30m", "30m"],
	]);
	assert.deepEqual(shown(timed(1800, true), timed(43_200), { tier: "short" }), [
		["short 30m (in use, imported)", "short 30m"],
		["long 12h"],
	]);
	assert.deepEqual(shown(timed(1800, true, true), timed(43_200, true), { tier: "long" }), [
		["long 12h (in use, imported)", "long 12h"],
		["short 30m (imported)", "short 30m"],
	]);
	assert.deepEqual(shown(timed(1800, false, true), timed(43_200, true), { tier: "long" }), [
		["long 12h (in use, imported)", "long 12h"],
		["short ~30m"],
	]);
	// A value that says imported on 0 seconds (never built so, but read safely): no mark.
	const zero = { seconds: 0, imported: true } as const;
	assert.deepEqual(forms({ lifetimes: { inUse: "short", short: zero, long: { state: "absent" } } }), [
		["no safe cache lifetime", "no safe lifetime"],
	]);
	assert.deepEqual(forms({ lifetimes: { inUse: "short", short: zero, long: { seconds: 3600, imported: true } } }), [
		["short no safe lifetime (in use)", "short no safe lifetime"],
		["long 1h (imported)", "long 1h"],
	]);
	// lifetimesView keeps `imported` on the tier's own value only.
	const own = { short: timed(300, true), long: ABSENT };
	assert.deepEqual(lifetimesView({ short: 300 }, { tier: "short", seconds: 300 }, own).short, {
		seconds: 300,
		imported: true,
	});
	assert.deepEqual(lifetimesView({ short: 300 }, { tier: "short", seconds: 600 }, own).short, { seconds: 600 });
});

test("a subscription (included) with a models.dev lifetime: marked imported; its refresh costs no money and is quoted", () => {
	const login = summary("acme-login/model", {
		window: 200_000,
		maxOutput: 64_000,
		short: 300,
		retention: null,
		access: "subscription",
		billing: "reference",
		priceFrom: "acme/model",
		cost: COST,
		source: { short: "models.dev" },
	});
	const data = catalogOf([login], { piProviders: { acme: { apiKey: null, login: ["acme-login"] } } });
	const route = piRoute({ provider: "acme", id: "model" }, true);
	const values = shownValues(data, route, AT_REST);
	assert.deepEqual(
		[values.raw_billing, values.billing, values.rely_on_source],
		["included", "reference", "models.dev"],
	);
	const states = tierStates(data, route, AT);
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 300 }, { tier: "short", seconds: 300 }, states) }),
		"cache 5m (imported)",
	);
	assert.ok(mayDispatch(neonInput("models.dev", { data, route })).ok, "included: the refresh is quoted");
	assert.ok(mayDispatch(neonInput("models.dev", { data, route, kind: "summary" })).ok);
});

test("billing not established: a refresh on an imported lifetime is quoted as on a measured one", () => {
	const data = neonData("models.dev", { billing: "unknown" });
	const values = shownValues(data, NEON_ROUTE, AT_REST);
	assert.deepEqual([values.raw_billing, values.billing], [null, null]);
	quoted(neonInput("models.dev", { data }), 300, "imported");
	quoted(neonInput("measured", { data: neonData("measured", { billing: "unknown" }) }), 300, "measured");
});

test("the request asks for the hour: no long lifetime published is refused; an imported long lifetime is quoted", () => {
	const route = piRoute({ provider: "acme", id: "model" }, false);
	const hourData = (long: number | null, source: Record<string, string>) =>
		catalogOf([summary("acme/model", { window: 200_000, maxOutput: 64_000, short: 300, long, cost: COST, source })]);
	const noLong = mayDispatch(
		neonInput("models.dev", {
			data: hourData(null, { short: "models.dev" }),
			route,
			carried: "1h",
			evidence: "hour",
		}),
	);
	assert.deepEqual(noLong, { ok: false, reason: REFUSED.lifetime, halt: true });
	const importedHour = hourData(3600, { short: "measured", long: "pi.dev" });
	quoted(neonInput("models.dev", { data: importedHour, route, carried: "1h", evidence: "hour" }), 3600, "hour asked");
	quoted(neonInput("models.dev", { data: importedHour, route, carried: "1h" }), 3600, "1h carried");
	quoted(neonInput("models.dev", { data: importedHour, route, carried: "5m" }), 300, "5m carried");
});

test("accounts measured and from models.dev: the combined lifetime is imported; the gate goes by the account that answers", () => {
	const reading = (ref: string, short: number, source: string) =>
		summary(ref, {
			window: 200_000,
			maxOutput: 64_000,
			short,
			retention: null,
			cost: COST,
			source: { short: source },
		});
	const data = catalogOf([reading("acme/model-a", 300, "measured"), reading("acme/model-b", 600, "models.dev")]);
	const both: Route = accountsRoute({ id: "model" }, [
		{ account: "a.a", subscription: false, answered: ["acme/model-a"], expected: null, adds: {} },
		{ account: "a.b", subscription: false, answered: ["acme/model-b"], expected: null, adds: {} },
	]);
	// The shortest lifetime is the measured account's, yet it holds only where the imported one's does: the lower tier.
	const values = shownValues(data, both, AT_REST);
	assert.deepEqual([values.lifetime_s, values.rely_on_source], [300, "models.dev"]);
	const states = tierStates(data, both, AT);
	assert.deepEqual(states, { short: timed(300, true), long: ABSENT });
	assert.equal(
		formatFooter({ lifetimes: lifetimesView({ short: 300 }, { tier: "short", seconds: 300 }, states) }),
		"cache 5m (imported)",
	);
	// The gate quotes the one account that answered at the top priority.
	const listed = (account: string, priority: number, entry: string): ListedAccount => ({
		account,
		priority,
		subscription: false,
		answered: [entry],
		expected: null,
		adds: {},
	});
	const answeredBy = (top: "a.a" | "a.b"): DispatchInput => {
		const entry = top === "a.a" ? "acme/model-a" : "acme/model-b";
		const rows = [
			listed("a.a", top === "a.a" ? 5 : 1, "acme/model-a"),
			listed("a.b", top === "a.b" ? 5 : 1, "acme/model-b"),
		];
		return {
			...neonInput("models.dev"),
			data,
			route: both,
			gateway: { model: "model", rows, answer: { marker: top, entry } },
		};
	};
	quoted(answeredBy("a.a"), 300, "the measured account answered");
	quoted(answeredBy("a.b"), 600, "the imported account answered");
	quoted({ ...answeredBy("a.b"), kind: "summary" }, 600, "a summary");
});

// The review's route: one model through two accounts, one reaching an entry measured at 1,500 s with 81.82% of its checks
// hitting inside it, the other an entry whose 300 s comes from models.dev, unmeasured. The combined lifetime is the
// imported 300 s; the measured entry's rate is no rate of it, so it is never shown as best effort ("~").
test("regression: a measured best-effort account beside an imported one never puts ~ on the imported lifetime", () => {
	const measured = summary("openrouter/moonshotai/kimi-k3.1-pro", {
		window: 262_144,
		maxOutput: 65_536,
		short: 1500,
		retention: null,
		cost: COST,
		rate: { short: 0.8182 },
		source: { short: "measured" },
	});
	const second = (source: string) =>
		summary("moonshotai/kimi-k3.1-pro", {
			window: 262_144,
			maxOutput: 65_536,
			short: 300,
			cost: COST,
			source: { short: source },
		});
	const data = catalogOf([measured, second("models.dev")]);
	const route: Route = accountsRoute({ id: "kimi-k3.1-pro" }, [
		{
			account: "or",
			subscription: false,
			answered: ["openrouter/moonshotai/kimi-k3.1-pro"],
			expected: null,
			adds: {},
		},
		{ account: "ms", subscription: false, answered: ["moonshotai/kimi-k3.1-pro"], expected: null, adds: {} },
	]);
	for (const source of ["litellm", "future-x"]) {
		const states = tierStates(catalogOf([measured, second(source)]), route, AT);
		assert.deepEqual(states.short, timed(300, source === "litellm"));
		assert.doesNotMatch(formatFooter({ lifetimes: lifetimesView({ short: 300 }, {}, states) }) ?? "", /~/);
	}
	const values = shownValues(data, route, AT_REST);
	assert.deepEqual(
		[values.lifetime_s, values.hit_rate_inside, values.rely_on_source],
		[300, 0.8182, "models.dev"],
		"the combined evidence still carries the measured account's rate",
	);
	const states = tierStates(data, route, AT);
	assert.deepEqual(states, { short: timed(300, true), long: { kind: "unknown" } });
	const view = { lifetimes: lifetimesView({ short: 300 }, { tier: "short", seconds: 300 }, states) };
	assert.deepEqual(forms(view), [
		["short 5m (in use, imported)", "short 5m"],
		["long unknown", "long –"],
	]);
	assert.equal(formatFooter(view), "short 5m (in use, imported) · long unknown");
	assert.equal(formatFooter(view, 8), "short 5m");
	for (const width of [Number.POSITIVE_INFINITY, 40, 20, 8]) assert.doesNotMatch(formatFooter(view, width) ?? "", /~/);
	// The paid refresh, quoted by the account that answered at the top priority: on the imported entry as on any.
	const rows: ListedAccount[] = [
		{
			account: "or",
			priority: 1,
			subscription: false,
			answered: ["openrouter/moonshotai/kimi-k3.1-pro"],
			expected: null,
			adds: {},
		},
		{
			account: "ms",
			priority: 5,
			subscription: false,
			answered: ["moonshotai/kimi-k3.1-pro"],
			expected: null,
			adds: {},
		},
	];
	const input: DispatchInput = {
		...neonInput("models.dev"),
		data,
		route,
		gateway: { model: "kimi-k3.1-pro", rows, answer: { marker: "ms", entry: "moonshotai/kimi-k3.1-pro" } },
	};
	quoted(input, 300, "refresh");
	quoted({ ...input, kind: "summary" }, 300, "summary");
});

test("a gateway's own measured figure (through) rests on a measurement, whatever the profile's stamp", () => {
	const reading = summary("acme/model", {
		window: 200_000,
		maxOutput: 64_000,
		short: 300,
		retention: null,
		cost: COST,
		lifetimes: [{ retention_profile: "short", client: CLIENT_PATH, lifetime_s: 240 }],
		source: { short: "models.dev" },
	});
	const data = catalogOf([reading]);
	const gateway: Route = accountsRoute({ id: "model" }, [
		{ account: "a.a", subscription: false, answered: ["acme/model"], expected: null, adds: {} },
	]);
	const values = shownValues(data, gateway, AT_REST);
	assert.deepEqual([values.lifetime_s, values.rely_on_source], [240, "measured"]);
	assert.deepEqual(tierStates(data, gateway, AT).short, timed(240));
	// The same reading straight to the provider: the published lifetime, imported.
	assert.deepEqual(tierStates(data, piRoute({ provider: "acme", id: "model" }, false), AT).short, timed(300, true));
});

test("a published long tier shown where controls are unstated carries its own source", () => {
	const reading = summary("acme/model", {
		short: 300,
		long: 3600,
		retention: null,
		regimes: [{ when: {}, value: "short" }],
		source: { short: "measured", long: "pi.dev" },
	});
	const states = tierStates(catalogOf([reading]), piRoute({ provider: "acme", id: "model" }, false), AT);
	assert.deepEqual(states, { short: timed(300), long: timed(3600, true) });
});
