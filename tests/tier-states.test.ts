// What each tier of a route offers (route-reader.ts `tierStates`), rule by rule, on data-fixture catalogs:
// 1. unknown where the gateway may rewrite a request's cache settings;
// 2. no cache where every reading reached says so;
// 3. a lifetime (best effort below APPROX_BELOW), no safe lifetime (with the checks it rests on), or unknown;
// 4-5. the long tier by its value: its state, absent where no reading publishes a long tier, the published long tier
//      (shown only) where every reading leaves its cache controls unstated, else unknown;
// 6. a long tier lasting less than the short one: absent.
// `tierLifetimes` (models.json, the in-memory promptCache) is unchanged beside it: a 0 stays a 0.
import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { formatFooter } from "../footer.ts";
import { lifetimesView } from "../footer-view.ts";
import type * as R from "../readings/index.ts";
import { tierStates } from "../route-reader.ts";
import {
	APPROX_BELOW,
	CLIENT_PATH,
	piRoute,
	shownValues,
	tierLifetimes,
	valuedModel,
	type Route,
	type TierState,
} from "../shown.ts";
import { catalogOf, OPENAI_RETENTION, summary, type EntryValues } from "./data-fixture.ts";

const AT = "2026-12-01T12:00:00.000Z";
const UNKNOWN: TierState = { kind: "unknown" };
const ABSENT: TierState = { kind: "absent" };
const NONE: TierState = { kind: "none" };
const timed = (seconds: number, approx = false, imported = false): TierState => ({
	kind: "timed",
	seconds,
	approx,
	imported,
});
const row = (client: string, hits: number, checks: number, counts = true) => ({ client, hits, checks, counts });

/** A direct route to `ref`'s own provider (an API key). */
const direct = (ref: string): Route => {
	const slash = ref.indexOf("/");
	return piRoute({ provider: ref.slice(0, slash), id: ref.slice(slash + 1) }, false);
};
/** A gateway route whose accounts answer with `refs`, nothing added unless `adds` says. */
const gateway = (refs: string[], adds: Record<string, string> | null = {}): Route => ({
	kind: "provimux",
	model: "m",
	accounts: refs.map((ref) => ({ access: "key" as const, answered: [ref], expected: null, adds })),
});
/** The states of one reading, through a direct route unless another is given. */
const statesOf = (values: EntryValues, route?: Route, options: { api?: string } = {}) => {
	const one = summary("acme/model-a", values);
	return tierStates(catalogOf([one]), route ?? direct("acme/model-a"), AT, undefined, options);
};
/** A short tier alone: the route publishes no long tier. */
const shortOnly = (values: EntryValues): EntryValues => ({ retention: null, ...values });

test("1. where the gateway may rewrite a request's cache settings, both tiers are unknown", () => {
	const data = catalogOf([summary("acme/model-a", { short: 300, long: 3600 })]);
	assert.deepEqual(tierStates(data, gateway(["acme/model-a"], null), AT), { short: UNKNOWN, long: UNKNOWN });
	assert.deepEqual(tierLifetimes(data, gateway(["acme/model-a"], null), AT), { short: null, long: null });
	assert.deepEqual(tierStates(data, gateway(["acme/model-a"]), AT), { short: timed(300), long: timed(3600) });
});

test("2. where every reading the route reaches has no cache, both tiers are no cache; promptCache keeps the 0", () => {
	const none = summary("acme/no-cache", shortOnly({ short: 0, support: "no" }));
	const cached = summary("acme/cached", shortOnly({ short: 1800 }));
	const data = catalogOf([none, cached]);
	assert.deepEqual(tierStates(data, direct("acme/no-cache"), AT), { short: NONE, long: NONE });
	assert.deepEqual(tierLifetimes(data, direct("acme/no-cache"), AT), { short: 0, long: null });
	assert.deepEqual(tierStates(data, gateway(["acme/no-cache"]), AT), { short: NONE, long: NONE });
	// One reading with a cache: not "no cache"; the route's lifetime is the shortest, 0.
	assert.deepEqual(tierStates(data, gateway(["acme/no-cache", "acme/cached"]), AT), {
		short: { kind: "unsafe" },
		long: ABSENT,
	});
	// Nothing reached: nothing known.
	assert.deepEqual(tierStates(data, direct("acme/missing"), AT), { short: UNKNOWN, long: UNKNOWN });
});

test("3. a lifetime is best effort only where the published share of checks that hit inside it is below 0.95", () => {
	assert.equal(APPROX_BELOW, 0.95);
	const short = (rate: unknown) => statesOf(shortOnly({ short: 1800, rate: { short: rate } })).short;
	assert.deepEqual(short(0.83), timed(1800, true));
	assert.deepEqual(short(0.9499), timed(1800, true));
	assert.deepEqual(short(0.95), timed(1800));
	assert.deepEqual(short(1), timed(1800));
	assert.deepEqual(statesOf(shortOnly({ short: 1800 })).short, timed(1800), "no rate published");
	for (const malformed of [null, "0.9", Number.NaN, -0.1, 1.2]) assert.deepEqual(short(malformed), timed(1800));
	// Through a gateway, the rate comes with the combined estimate.
	assert.deepEqual(
		statesOf(shortOnly({ short: 1800, rate: { short: 0.83 } }), gateway(["acme/model-a"])).short,
		timed(1800, true),
	);
});

test("3. a published lifetime of 0 is no safe lifetime, with the counted checks it rests on where they are exact", () => {
	const checks = [row("agent", 20, 40), row("direct", 8, 12), row("agent", 1, 9, false)];
	assert.deepEqual(statesOf(shortOnly({ short: 0, checks: { short: checks } })), {
		short: { kind: "unsafe", hits: 28, checks: 52 },
		long: ABSENT,
	});
	assert.deepEqual(statesOf(shortOnly({ short: 0 })).short, { kind: "unsafe" }, "no rows published");
	const unreadable = [row("agent", 20, 40), row("direct", 13, 12)];
	assert.deepEqual(statesOf(shortOnly({ short: 0, checks: { short: unreadable } })).short, { kind: "unsafe" });
	// A rate beside a 0 changes nothing.
	assert.deepEqual(statesOf(shortOnly({ short: 0, rate: { short: 0.5 } })).short, { kind: "unsafe" });
	// No lifetime published: unknown.
	assert.deepEqual(statesOf({ short: null, long: 3600 }), { short: UNKNOWN, long: timed(3600) });
});

test("3. the gateway's own measured figure (`through`) carries no rate, and only its own check rows", () => {
	const values: EntryValues = shortOnly({
		short: 1800,
		rate: { short: 0.99 },
		checks: { short: [row(CLIENT_PATH, 3, 10), row("direct", 25, 42)] },
		lifetimes: [{ retention_profile: "short", client: CLIENT_PATH, lifetime_s: 0 }],
	});
	assert.deepEqual(statesOf(values, gateway(["acme/model-a"])).short, { kind: "unsafe", hits: 3, checks: 10 });
	// A direct route reads the published lifetime and its rate.
	assert.deepEqual(statesOf(values).short, timed(1800));
	const own = {
		...values,
		lifetimes: [{ retention_profile: "short" as const, client: CLIENT_PATH, lifetime_s: 900 }],
	};
	assert.deepEqual(statesOf({ ...own, rate: { short: 0.5 } }, gateway(["acme/model-a"])).short, timed(900));
});

test("3. several accounts or readings: the lowest rate of those with a lifetime, totals only where all agree", () => {
	const data = catalogOf([
		summary("acme/model-a", shortOnly({ short: 1800, rate: { short: 0.99 } })),
		summary("acme/model-b", shortOnly({ short: 3600, rate: { short: 0.8 } })),
		summary("acme/zero-a", shortOnly({ short: 0, checks: { short: [row("agent", 28, 52)] } })),
		summary("acme/zero-b", shortOnly({ short: 0, checks: { short: [row("agent", 28, 52)] } })),
		summary("acme/zero-c", shortOnly({ short: 0, checks: { short: [row("agent", 2, 7)] } })),
	]);
	// A longer-lived account with a low rate still marks the line best effort.
	assert.deepEqual(tierStates(data, gateway(["acme/model-a", "acme/model-b"]), AT).short, timed(1800, true));
	assert.deepEqual(tierStates(data, gateway(["acme/zero-a", "acme/zero-b"]), AT).short, {
		kind: "unsafe",
		hits: 28,
		checks: 52,
	});
	assert.deepEqual(tierStates(data, gateway(["acme/zero-a", "acme/zero-c"]), AT).short, { kind: "unsafe" });
	// Only the parts at the combined lifetime give totals.
	assert.deepEqual(tierStates(data, gateway(["acme/zero-a", "acme/model-a"]), AT).short, {
		kind: "unsafe",
		hits: 28,
		checks: 52,
	});

	// A direct Pi route over two providers' readings combines the same way.
	const viaPi = (values: EntryValues): EntryValues => shortOnly({ piRef: "acme-pi/m", ...values });
	const pi = catalogOf([
		summary("acme-one/m", viaPi({ short: 600, rate: { short: 0.99 }, checks: { short: [row("agent", 9, 10)] } })),
		summary("acme-two/m", viaPi({ short: 1200, rate: { short: 0.9 } })),
	]);
	const piRouteOf = piRoute({ provider: "acme-pi", id: "m" }, false);
	assert.deepEqual(tierStates(pi, piRouteOf, AT).short, timed(600, true));
	assert.deepEqual(tierLifetimes(pi, piRouteOf, AT).short, 600);
	const piZero = catalogOf([
		summary("acme-one/m", viaPi({ short: 0, checks: { short: [row("agent", 28, 52)] } })),
		summary("acme-two/m", viaPi({ short: 1200, checks: { short: [row("agent", 7, 7)] } })),
	]);
	assert.deepEqual(tierStates(piZero, piRouteOf, AT).short, { kind: "unsafe", hits: 28, checks: 52 });
});

test("4-5. the long tier: its state where a value asks for it, absent where no reading publishes one, else unknown", () => {
	const both = { short: 300, long: 3600 };
	const data = catalogOf([summary("acme/model-a", both)]);
	assert.deepEqual(tierStates(data, direct("acme/model-a"), AT), { short: timed(300), long: timed(3600) });
	assert.deepEqual(tierLifetimes(data, direct("acme/model-a"), AT), both);
	// The route publishes no long tier: nothing can ask for it, so it is not named.
	assert.deepEqual(statesOf(shortOnly({ short: 1800 })), { short: timed(1800), long: ABSENT });
	assert.deepEqual(statesOf(shortOnly({})), { short: UNKNOWN, long: ABSENT });
	// A long tier is published, but no option asks for it on this API: unknown.
	const responsesOnly: EntryValues = { short: 1800, long: 43_200, retention: OPENAI_RETENTION };
	assert.deepEqual(statesOf(responsesOnly, undefined, { api: "openai-completions" }), {
		short: timed(1800),
		long: UNKNOWN,
	});
	assert.deepEqual(statesOf(responsesOnly, undefined, { api: "openai-responses" }), {
		short: timed(1800),
		long: timed(43_200),
	});
	// The value a request carried for the long tier, which selects no profile: unknown.
	assert.deepEqual(tierStates(data, direct("acme/model-a"), AT, { tier: "long", value: "24h" }).long, UNKNOWN);
	assert.deepEqual(tierStates(data, direct("acme/model-a"), AT, { tier: "long", value: "1h" }).long, timed(3600));
	// The long tier's own rate and checks.
	const longZero: EntryValues = { short: 0, long: 0, checks: { long: [row("agent", 1, 4)] } };
	assert.deepEqual(statesOf(longZero).long, { kind: "unsafe", hits: 1, checks: 4 });
	assert.deepEqual(statesOf({ short: 300, long: 3600, rate: { long: 0.7 } }).long, timed(3600, true));
});

test("6. a long tier lasting less than the short one is absent; equal lifetimes stay shown", () => {
	assert.deepEqual(statesOf({ short: 450, long: 300 }), { short: timed(450), long: ABSENT });
	assert.deepEqual(statesOf({ short: 3600, long: 3600 }), { short: timed(3600), long: timed(3600) });
	assert.deepEqual(statesOf({ short: 300, long: 0 }), { short: timed(300), long: ABSENT });
	assert.deepEqual(statesOf({ short: 0, long: 0 }), { short: { kind: "unsafe" }, long: { kind: "unsafe" } });
	// No safe short lifetime beside a long one (a route whose long tier is the one to rely on).
	assert.deepEqual(statesOf({ short: 0, long: 14_400 }), { short: { kind: "unsafe" }, long: timed(14_400) });
	// models.json and the in-memory lifetimes are unchanged: valuedModel leaves the shorter long tier out.
	const data = catalogOf([summary("acme/model-a", { short: 450, long: 300 })]);
	assert.deepEqual(tierLifetimes(data, direct("acme/model-a"), AT), { short: 450, long: 300 });
});

/** A cache profile as a reading publishes it: its lifetime, and beside it a rate, check rows, and a client's own figure. */
type Published = { seconds: number | null; rate?: number; checks?: unknown[]; through?: Record<string, number> };
const profileOf = ({ seconds, rate, checks, through }: Published): R.CacheProfile => ({
	retention_s: null,
	rely_on_s: seconds,
	through: through ?? {},
	...(rate !== undefined ? { hit_rate_inside: rate } : {}),
	...(checks !== undefined ? { checks } : {}),
});
/**
 * A reading that leaves its cache controls unstated (`support: "unknown"`, no options) yet publishes an implicit short
 * tier and a long one, its regimes reaching only the short: the shape providers.dev publishes for Muse Wonder.
 */
function unstated(ref: string, short: Published, long: Published, piRef?: string): R.Reading {
	const base = summary(ref, { retention: null, ...(piRef ? { piRef } : {}) });
	assert.deepEqual(base.controls["cache.retention"], { support: "unknown", default: [], options: null });
	return {
		...base,
		cache: {
			support: "unknown",
			short_profile: "implicit",
			long_profile: "long",
			profiles: { implicit: profileOf(short), long: profileOf(long) },
			regimes: [{ when: {}, value: "implicit" }],
		},
	};
}
const WONDER_SHORT: Published = {
	seconds: 0,
	checks: [row(CLIENT_PATH, 16, 23), row("own-client", 0, 22), row(CLIENT_PATH, 22, 22, false)],
};
const WONDER_LONG: Published = { seconds: 14_400, rate: 1, checks: [row(CLIENT_PATH, 4, 10)] };

test("4. controls unstated, a long tier published: its lifetime is shown, through a direct route and a gateway", () => {
	const data = catalogOf([unstated("acme/wonder", WONDER_SHORT, WONDER_LONG)]);
	for (const route of [direct("acme/wonder"), gateway(["acme/wonder"])]) {
		const states = tierStates(data, route, AT, undefined, { api: "openai-completions" });
		assert.deepEqual(states, { short: { kind: "unsafe", hits: 16, checks: 45 }, long: timed(14_400) }, route.kind);
		const lifetimes = lifetimesView({ short: 0 }, { tier: "short" }, states);
		assert.equal(formatFooter({ lifetimes }), "short no safe lifetime (in use) · long 4h", route.kind);
		// After a request: the countdown's 0 is the short tier's own, so the line is the same.
		const counted = lifetimesView({ short: 0 }, { tier: "short", seconds: 0 }, states);
		assert.equal(formatFooter({ lifetimes: counted }), "short no safe lifetime (in use) · long 4h", route.kind);
	}
	// Through the gateway, its own measured figure stands for the profile's, without a rate, with only its own checks.
	const own: Published = {
		seconds: 14_400,
		rate: 0.5,
		through: { [CLIENT_PATH]: 7200 },
		checks: [row(CLIENT_PATH, 3, 10), row("direct", 25, 42)],
	};
	const ownData = catalogOf([unstated("acme/wonder", WONDER_SHORT, own)]);
	assert.deepEqual(tierStates(ownData, gateway(["acme/wonder"]), AT).long, timed(7200));
	assert.deepEqual(tierStates(ownData, direct("acme/wonder"), AT).long, timed(14_400, true));
	const ownZero = catalogOf([unstated("acme/wonder", WONDER_SHORT, { ...own, through: { [CLIENT_PATH]: 0 } })]);
	assert.deepEqual(tierStates(ownZero, gateway(["acme/wonder"]), AT).long, { kind: "unsafe", hits: 3, checks: 10 });
	// A long profile without a lifetime: unknown.
	const unpublished = catalogOf([unstated("acme/wonder", WONDER_SHORT, { seconds: null, rate: 1 })]);
	assert.deepEqual(tierStates(unpublished, direct("acme/wonder"), AT).long, UNKNOWN);
});

test("4/6. controls unstated, a long tier lasting less than the short one: absent, the short tier alone", () => {
	const data = catalogOf([unstated("acme/spark", { seconds: 1500, rate: 1 }, { seconds: 300, rate: 1 })]);
	for (const route of [direct("acme/spark"), gateway(["acme/spark"])]) {
		const states = tierStates(data, route, AT);
		assert.deepEqual(states, { short: timed(1500), long: ABSENT }, route.kind);
		assert.equal(formatFooter({ lifetimes: lifetimesView({ short: 1500 }, { tier: "short" }, states) }), "cache 25m");
	}
});

test("4. a long option scoped to another API stays unknown: only unstated controls show the published long tier", () => {
	const messagesOnly: R.Control = {
		support: "supported",
		default: [{ when: { api: "messages" }, value: "5m" }],
		options: [
			{ value: "5m", when: { api: "messages" }, settings: [], profile: "short" },
			{ value: "1h", when: { api: "messages" }, settings: [], profile: "long" },
		],
	};
	const scoped = summary("acme/scoped", { short: 300, long: 3600, retention: messagesOnly });
	const data = catalogOf([scoped, unstated("acme/wonder", WONDER_SHORT, WONDER_LONG)]);
	for (const route of [direct("acme/scoped"), gateway(["acme/scoped"])]) {
		assert.equal(tierStates(data, route, AT, undefined, { api: "openai-completions" }).long.kind, "unknown");
		assert.deepEqual(tierStates(data, route, AT, undefined, { api: "anthropic-messages" }).long, timed(3600));
	}
	// One reading reached states its controls: the unstated one's long tier is not shown for the route.
	const mixed = gateway(["acme/wonder", "acme/scoped"]);
	assert.deepEqual(tierStates(data, mixed, AT, undefined, { api: "openai-completions" }).long, UNKNOWN);
	// Controls stated as unsupported, a long profile named: nothing asks for it, unknown.
	const unsupported = unstated("acme/fixed", { seconds: 300 }, { seconds: 3600 });
	const stated: R.Control = { support: "unsupported", default: [], options: null };
	const fixed: R.Reading = { ...unsupported, controls: { ...unsupported.controls, "cache.retention": stated } };
	assert.deepEqual(tierStates(catalogOf([fixed]), direct("acme/fixed"), AT).long, UNKNOWN);
});

test("4. controls unstated over several readings: the shortest long lifetime, the lowest rate, unknown where any is", () => {
	const data = catalogOf([
		unstated("acme/wonder", WONDER_SHORT, { seconds: 14_400, rate: 1 }),
		unstated("acme/ember", { seconds: 1800, rate: 0.96 }, { seconds: 7200, rate: 0.85 }),
		unstated("acme/blank", { seconds: 1800 }, { seconds: null }),
	]);
	assert.deepEqual(tierStates(data, gateway(["acme/wonder", "acme/ember"]), AT), {
		short: { kind: "unsafe", hits: 16, checks: 45 },
		long: timed(7200, true),
	});
	assert.deepEqual(tierStates(data, gateway(["acme/ember"]), AT), { short: timed(1800), long: timed(7200, true) });
	assert.deepEqual(tierStates(data, gateway(["acme/ember", "acme/blank"]), AT).long, UNKNOWN);
	// A direct Pi route over two providers' readings combines the same way.
	const pi = catalogOf([
		unstated("acme-one/m", { seconds: 1800 }, { seconds: 14_400, rate: 1 }, "acme-pi/m"),
		unstated("acme-two/m", { seconds: 1800 }, { seconds: 7200, rate: 0.85 }, "acme-pi/m"),
	]);
	assert.deepEqual(tierStates(pi, piRoute({ provider: "acme-pi", id: "m" }, false), AT), {
		short: timed(1800),
		long: timed(7200, true),
	});
});

test("4. a long tier shown where controls are unstated is shown only: tierLifetimes and valuedModel declare none", () => {
	const data = catalogOf([unstated("acme/wonder", WONDER_SHORT, WONDER_LONG)]);
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model: Pick<Model<Api>, "contextWindow" | "maxTokens" | "cost" | "promptCache"> = {
		contextWindow: 1,
		maxTokens: 1,
		cost,
		promptCache: { short: 300, long: 3600 },
	};
	for (const route of [direct("acme/wonder"), gateway(["acme/wonder"])]) {
		assert.equal(tierStates(data, route, AT).long.kind, "timed");
		const lifetimes = tierLifetimes(data, route, AT);
		assert.deepEqual(lifetimes, { short: 0, long: null }, route.kind);
		const values = shownValues(data, route, { input_tokens: 0, lifetime: null, service_tier: null, at: AT });
		assert.deepEqual(valuedModel(model, values, lifetimes).promptCache, { short: 0 }, route.kind);
	}
});

test("the reading's tier states agree with tierLifetimes wherever a lifetime is timed", () => {
	const cases: EntryValues[] = [
		{ short: 300, long: 3600, rate: { short: 0.5 } },
		shortOnly({ short: 1800, rate: { short: 0.99 } }),
		{ short: 3600, long: 3600 },
	];
	for (const values of cases) {
		const data = catalogOf([summary("acme/model-a", values)]);
		for (const route of [direct("acme/model-a"), gateway(["acme/model-a"])]) {
			const states = tierStates(data, route, AT);
			const lifetimes = tierLifetimes(data, route, AT);
			for (const tier of ["short", "long"] as const) {
				const state = states[tier];
				if (state.kind === "timed") assert.equal(state.seconds, lifetimes[tier]);
			}
		}
	}
});
