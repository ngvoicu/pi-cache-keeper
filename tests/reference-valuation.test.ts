// A login's API reference is a valuation beside the route's own card, never a price of its own. The shown price is
// the route's materialized card. A reference valuation is made only where the route rests on one identified entry,
// at standard or at a tier that entry's own controls offer this request. Several possible entries stay unknown
// under R8, and a tier only the API offers stays unknown on the login, in the price, the reference price and the
// card savings are shown at. The reference's own rates stand in only for a login with no text table of its own,
// whose billing is included: a missing or withheld row in the login's own table stays missing, and per-use or
// unestablished billing gets no valuation. The `/cache-keeper` line says the same comparison the footer counts with:
// a valid reference valuation where billing is a reference, and nothing more. Offline, on synthetic readings shaped
// like the published Gemini key and login rows.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mayDispatch } from "../dispatch.ts";
import * as R from "../readings/index.ts";
import {
	describeValues,
	type GatewayRouteAccount,
	piRoute,
	publishedOverride,
	type Route,
	type Situation,
	type ShownValues,
	savingsPrice,
	shownValues,
	valuedModel,
} from "../shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

type Price = readonly [number | null, number | null, number | null, number | null];
const UNKNOWN: Price = [null, null, null, null];
const card = (price: Price) => ({ input: price[0], output: price[1], cache_read: price[2], cache_write: price[3] });

const BEFORE = "2027-01-11T23:59:59.999Z";
const AT = "2027-01-12T00:00:00.000Z";
const AFTER = "2027-01-13T00:00:00.000Z";

/** One tier's card, withdrawing input and cache read from 2027-01-12 on and keeping output; no write price. */
const dated = (when: R.When, before: [number, number, number], output: number): R.Rule<R.Card | null>[] => [
	{
		when: { ...when, date_range: { from: "2027-01-12", until: null } },
		value: { input: null, output, cache_read: null, cache_write: { "*": null } },
	},
	{
		when,
		value: { input: before[0], output: before[1], cache_read: before[2], cache_write: { "*": null } },
	},
];
const STANDARD: Price = [3, 15, 0.15, null];
const STANDARD_FROM: Price = [null, 15, null, null];
const PRIORITY: Price = [5.4, 27, 0.27, null];
const PRIORITY_FROM: Price = [null, 27, null, null];
const FLEX: Price = [1.5, 7.5, 0.075, null];
const FLEX_FROM: Price = [null, 7.5, null, null];
/** The API key's own schedule: standard, priority and flex, each dated. */
const API_RATES: R.Table<R.Card | null> = [
	...dated({ service_tier: "standard" }, [3, 15, 0.15], 15),
	...dated({ service_tier: "priority", batch: false }, [5.4, 27, 0.27], 27),
	...dated({ service_tier: "flex", batch: false }, [1.5, 7.5, 0.075], 7.5),
];
const rates = (text: R.Table<R.Card | null>): R.Rates => ({ text, other: [], withheld: [] });
const control = (options: R.Control["options"]): R.Control =>
	options === null
		? { support: "unknown", default: [], options: null }
		: { support: "supported", default: [], options };
const option = (value: string, when: R.When = {}): R.ControlOption => ({ value, when, settings: [], profile: null });

const KEY: R.Ref = "acme/acme-neon";
/** A login whose own card is standard only and whose tier support is unknown (the Ultra and Copilot shape). */
const PLAN: R.Ref = "acme-plan/acme-neon";
/** A login with no table of its own. */
const BARE: R.Ref = "acme-bare/acme-neon";
/** A login with no table of its own whose own controls offer priority on `responses` only. */
const TIERS: R.Ref = "acme-tiers/acme-neon";
/** A login with no table of its own, billed by an explicit mode. */
const MODES: R.Ref = "acme-modes/acme-neon";
/** A key stating all four standard prices, and a login with no table of its own that references it. */
const FULL_KEY: R.Ref = "full/full-neon";
const FULL_PLAN: R.Ref = "full-plan/full-neon";
const FULL: Price = [4, 20, 0.4, 5];
/** A key whose standard card is region-guarded, and a login with no table of its own that references it. */
const GEO_KEY: R.Ref = "geo/geo-neon";
const GEO_PLAN: R.Ref = "geo-plan/geo-neon";
/** A key stating a genuine zero input and cache read price and no write price, and a login with no table of its own. */
const ZERO_KEY: R.Ref = "zero/zero-neon";
const ZERO_PLAN: R.Ref = "zero-plan/zero-neon";
/** A login whose own standard card states a genuine zero for all four prices, referencing the key. */
const FREE_PLAN: R.Ref = "acme-free/acme-neon";
/** A login whose own table states its standard price as missing: an explicit null row. */
const EXPLICIT: R.Ref = "acme-explicit/acme-neon";
/** A login whose own table withholds priority, which its own controls offer on `responses`, and has no standard row. */
const WITHHELD: R.Ref = "acme-withheld/acme-neon";

const INCLUDED: R.Table<R.Billing> = [{ when: {}, value: "included" }];
/** A Claude-style login: included or charged per use by an explicit mode, unknown without one. */
const BY_MODE: R.Table<R.Billing> = [
	{ when: { billing_mode: "included" }, value: "included" },
	{ when: { billing_mode: "usage_credits" }, value: "per_use" },
];

function login(
	ref: R.Ref,
	own: R.Table<R.Card | null>,
	tiers: R.Control,
	reference: { ref: R.Ref; text: R.Table<R.Card | null> } = { ref: KEY, text: API_RATES },
	billing: R.Table<R.Billing> = INCLUDED,
): R.Reading {
	const [provider, model] = ref.split("/") as [string, string];
	const base = summary(ref, {
		window: 1_000_000,
		maxOutput: 64_000,
		access: "subscription",
		billing: "reference",
		priceFrom: reference.ref,
		textRates: own,
		// Like the Copilot rows: the subscription reading answers both of Pi's sign-ins.
		pi: [
			{ provider, sign_in: "login", model },
			{ provider, sign_in: "api_key", model },
		],
	});
	return {
		...base,
		controls: { ...base.controls, service_tier: tiers },
		pricing: {
			...base.pricing,
			rates: rates(own),
			billing,
			reference: { status: "known", ref: reference.ref, rates: rates(reference.text) },
		},
	};
}

const keyReading = summary(KEY, { window: 1_000_000, maxOutput: 64_000, billing: "per_use", textRates: API_RATES });
const GEO_RATES: R.Table<R.Card | null> = [
	{
		when: { service_tier: "standard", region: "global" },
		value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": null } },
	},
	{
		when: { service_tier: "standard", region: "europe" },
		value: { input: 2.2, output: 11, cache_read: 0.22, cache_write: { "*": null } },
	},
];
const FULL_RATES: R.Table<R.Card | null> = [
	{ when: { service_tier: "standard" }, value: { input: 4, output: 20, cache_read: 0.4, cache_write: { "*": 5 } } },
];
const ZERO_RATES: R.Table<R.Card | null> = [
	{ when: { service_tier: "standard" }, value: { input: 0, output: 1.5, cache_read: 0, cache_write: { "*": null } } },
];
const FREE_RATES: R.Table<R.Card | null> = [
	{ when: { service_tier: "standard" }, value: { input: 0, output: 0, cache_read: 0, cache_write: { "*": 0 } } },
];
const catalog = catalogOf([
	{ ...keyReading, controls: { ...keyReading.controls, service_tier: control([option("flex"), option("priority")]) } },
	login(PLAN, dated({ service_tier: "standard", batch: false }, [3, 15, 0.15], 15), control(null)),
	login(BARE, [], control(null)),
	login(TIERS, [], control([option("priority", { api: "responses" })])),
	summary(GEO_KEY, { window: 1_000_000, maxOutput: 64_000, billing: "per_use", textRates: GEO_RATES }),
	login(GEO_PLAN, [], control(null), { ref: GEO_KEY, text: GEO_RATES }),
	login(MODES, [], control(null), undefined, BY_MODE),
	summary(FULL_KEY, { window: 1_000_000, maxOutput: 64_000, billing: "per_use", textRates: FULL_RATES }),
	login(FULL_PLAN, [], control(null), { ref: FULL_KEY, text: FULL_RATES }),
	summary(ZERO_KEY, { window: 1_000_000, maxOutput: 64_000, billing: "per_use", textRates: ZERO_RATES }),
	login(ZERO_PLAN, [], control(null), { ref: ZERO_KEY, text: ZERO_RATES }),
	login(FREE_PLAN, FREE_RATES, control(null)),
	login(EXPLICIT, [{ when: { service_tier: "standard" }, value: null }], control(null)),
	login(
		WITHHELD,
		[{ when: { service_tier: "priority" }, value: null }],
		control([option("priority", { api: "responses" })]),
	),
]);

const situation = (at: string, service_tier: string | null = null, extra: Partial<Situation> = {}): Situation => ({
	input_tokens: 0,
	lifetime: null,
	service_tier,
	at,
	api: "responses",
	...extra,
});
type Account = Partial<GatewayRouteAccount> & { ref?: R.Ref };
const account = ({ ref, ...rest }: Account, index: number): GatewayRouteAccount => ({
	access: ref === KEY || ref === GEO_KEY || ref === FULL_KEY ? "key" : "login",
	account: `acct-${index}`,
	answered: ref ? [ref] : [],
	expected: null,
	adds: {},
	billing_mode: null,
	...rest,
});
const gateway = (...accounts: Account[]): Route => ({
	kind: "provimux",
	model: "acme-neon",
	accounts: accounts.map(account),
});
const direct = (ref: R.Ref, login = true): Route => {
	const [provider, id] = ref.split("/") as [string, string];
	return piRoute({ provider, id }, login);
};
const undisclosed: Account = { access: "unknown", account: "undisclosed", adds: null };

const piCost = (values: ShownValues) =>
	valuedModel({ contextWindow: 0, maxTokens: 0, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }, values, {
		short: null,
		long: null,
	}).cost;
const piForm = (price: Price) => ({
	input: price[0] ?? 0,
	output: price[1] ?? 0,
	cacheRead: price[2] ?? 0,
	cacheWrite: price[3] ?? 0,
});

/** No price, no reference valuation, nothing for savings or for Pi's model to count. */
function assertNoValuation(values: ShownValues, label: string): void {
	assert.deepEqual(values.price, card(UNKNOWN), label);
	assert.equal(values.reference_price, null, label);
	assert.deepEqual(savingsPrice(values), card(UNKNOWN), label);
	assert.deepEqual(piCost(values), piForm(UNKNOWN), label);
	assert.equal(values.price_from, null, label);
}

/** The route's own card, the same card as its reference valuation, priced at the login's API reference. */
function assertOwnCard(values: ShownValues, price: Price, label: string): void {
	assert.deepEqual(values.price, card(price), label);
	assert.deepEqual(values.reference_price, card(price), label);
	assert.deepEqual(savingsPrice(values), card(price), label);
	assert.deepEqual(piCost(values), piForm(price), label);
	assert.equal(values.raw_billing, "included", label);
	assert.equal(values.billing, "reference", label);
	assert.equal(values.price_from, KEY, label);
}

/** No price of the route's own; a reference valuation alone, at the reference's rates for this request. */
function assertReferenceOnly(values: ShownValues, valuation: Price, label: string, from: R.Ref = KEY): void {
	assert.deepEqual(values.price, card(UNKNOWN), label);
	assert.deepEqual(values.reference_price, card(valuation), label);
	assert.deepEqual(savingsPrice(values), card(valuation), label);
	assert.deepEqual(piCost(values), piForm(UNKNOWN), label);
	assert.equal(values.raw_billing, "included", label);
	assert.equal(values.billing, "reference", label);
	assert.equal(values.price_from, from, label);
}

/** The reference the route rests on stays known beside a missing valuation. */
function assertKeepsReference(values: ShownValues, label: string): void {
	assert.equal(values.reference?.status, "known", label);
	assert.equal(values.reference?.ref, KEY, label);
}

/** Both paid actions refuse on a direct route whose own card is incomplete, whatever the reference states. */
function assertRefused(route: Route, at: Situation, label: string): void {
	for (const kind of ["summary", "refresh"] as const) {
		const verdict = mayDispatch({
			kind,
			modelDataOn: true,
			data: catalog,
			route,
			marker: null,
			size: 1000,
			carried: null,
			evidence: undefined,
			serviceTier: at.service_tier,
			at: at.at,
			...(at.api ? { api: at.api } : {}),
			...(at.billing_mode !== undefined ? { billingMode: at.billing_mode } : {}),
		});
		assert.equal(verdict.ok, false, `${label} ${kind}`);
	}
}

/** The price is the last part of the `/cache-keeper` line. */
function says(values: ShownValues, price: string, label: string): void {
	const line = describeValues(values);
	assert.ok(line.endsWith(`, ${price}`), `${label}: ${line}`);
}

/** Unknown or no per-token price, never a rate or a counted-at comparison. */
function saysNoRates(values: ShownValues, price: "price unknown" | "no per-token price", label: string): void {
	const line = describeValues(values);
	says(values, price, label);
	assert.doesNotMatch(line, /counted at|per million|\$/, `${label}: ${line}`);
}

describe("several possible entries stay unknown under R8, whatever the reference states", () => {
	it("one login entry on two accounts: the output the reference states is not recovered", () => {
		for (const at of [AT, AFTER]) {
			for (const accounts of [
				[{ ref: PLAN }, { ref: PLAN }],
				[{ ref: PLAN }, { ref: PLAN, adds: { "cache.retention": "1h" } }],
				[{ ref: PLAN }, { ref: PLAN, adds: null }],
				[{ ref: PLAN }, { ref: PLAN }, undisclosed],
				[{ ref: PLAN }, undisclosed],
				[{ ref: PLAN }, { ref: KEY }],
				[{ ref: KEY }, { ref: PLAN }],
				[{ answered: [PLAN, KEY] }],
			]) {
				const label = `${at} ${JSON.stringify(accounts)}`;
				const shown = shownValues(catalog, gateway(...accounts), situation(at));
				assertNoValuation(shown, label);
				assert.equal(shown.reference, null, label);
			}
		}
	});

	it("with input known on every candidate, R8 still shows the dearest whole card", () => {
		const two = shownValues(catalog, gateway({ ref: PLAN }, { ref: PLAN }), situation(BEFORE));
		assertOwnCard(two, STANDARD, "two accounts before the change");
		const tie = shownValues(catalog, gateway({ ref: KEY }, { ref: PLAN }), situation(BEFORE));
		assert.deepEqual(tie.price, card(STANDARD));
		assert.deepEqual(tie.reference_price, card(STANDARD));
		assert.equal(tie.raw_billing, null);
	});

	it("a login with no table of its own on two accounts gets no reference valuation, whatever its mode", () => {
		for (const at of [BEFORE, AT]) {
			for (const ref of [BARE, FULL_PLAN]) {
				assertNoValuation(shownValues(catalog, gateway({ ref }, { ref }), situation(at)), `${ref} ${at}`);
				const withUnknown = gateway({ ref }, undisclosed);
				assertNoValuation(
					shownValues(catalog, withUnknown, situation(at)),
					`${ref} ${at} beside an undisclosed account`,
				);
			}
			// Billed per use, or not known how: no included price to fill, and still no valuation for savings.
			for (const billing_mode of [null, "included", "usage_credits"]) {
				const two = gateway({ ref: MODES, billing_mode }, { ref: MODES, billing_mode });
				assertNoValuation(shownValues(catalog, two, situation(at)), `${billing_mode} ${at}`);
			}
		}
		const tiers = gateway({ ref: TIERS }, { ref: TIERS });
		assertNoValuation(shownValues(catalog, tiers, situation(BEFORE, "priority")), "an offered tier on two accounts");
	});

	it("the same entry answered twice on one account is one candidate", () => {
		const repeated = gateway({ answered: [PLAN, PLAN] });
		assertOwnCard(shownValues(catalog, repeated, situation(BEFORE)), STANDARD, "before");
		assertOwnCard(shownValues(catalog, repeated, situation(AT)), STANDARD_FROM, "from the change");
		const bare = gateway({ answered: [BARE, BARE] });
		assertReferenceOnly(shownValues(catalog, bare, situation(BEFORE)), STANDARD, "no table of its own");
		assertNoValuation(shownValues(catalog, repeated, situation(BEFORE, "priority")), "an unestablished tier");
	});
});

describe("a named tier the login's own controls do not establish stays unknown", () => {
	const routes: [string, Route][] = [
		["gateway", gateway({ ref: PLAN })],
		["direct login", direct(PLAN)],
		["direct key sign-in to the subscription reading", direct(PLAN, false)],
		["gateway, no table of its own", gateway({ ref: BARE })],
		["direct, no table of its own", direct(BARE)],
		["expected, not answered", gateway({ expected: PLAN })],
		["answered login, expected key", gateway({ ref: PLAN, expected: KEY })],
	];
	for (const [label, route] of routes) {
		it(`${label}: flex, priority and an unnamed tier, before and after the change`, () => {
			for (const at of [BEFORE, AT, AFTER]) {
				for (const tier of ["flex", "priority", "ultrafast"]) {
					const shown = shownValues(catalog, route, situation(at, tier));
					assertNoValuation(shown, `${label} ${tier} ${at}`);
					assert.equal(shown.billing, "not_applicable", `${label} ${tier} ${at}`);
				}
			}
		});
	}

	it("an option offered on another API does not count for this one", () => {
		for (const route of [gateway({ ref: TIERS }), direct(TIERS)]) {
			for (const api of ["chat-completions", "messages"]) {
				assertNoValuation(shownValues(catalog, route, situation(BEFORE, "priority", { api })), api);
			}
			assertNoValuation(shownValues(catalog, route, situation(BEFORE, "flex")), "flex is not offered");
		}
	});

	it("a gateway that names the login after a key-first fallback gets no API tier price", () => {
		// The configured key and login: two candidates, the login without priority, so no price.
		assertNoValuation(
			shownValues(catalog, gateway({ ref: KEY }, { ref: PLAN }), situation(BEFORE, "priority")),
			"configured",
		);
		// A receipt that names the login narrows the route to it; its controls still do not offer priority.
		assertNoValuation(shownValues(catalog, gateway({ ref: PLAN }), situation(BEFORE, "priority")), "served");
	});
});

describe("what a route is established to offer keeps its price and valuation", () => {
	it("an API key keeps its own named tiers, before and after the change, direct and through a gateway", () => {
		for (const route of [direct(KEY, false), gateway({ ref: KEY })]) {
			for (const [tier, before, from] of [
				[null, STANDARD, STANDARD_FROM],
				["priority", PRIORITY, PRIORITY_FROM],
				["flex", FLEX, FLEX_FROM],
			] as const) {
				for (const [at, price] of [
					[BEFORE, before],
					[AT, from],
					[AFTER, from],
				] as const) {
					const shown = shownValues(catalog, route, situation(at, tier));
					const label = `${route.kind} ${tier} ${at}`;
					assert.deepEqual(shown.price, card(price), label);
					assert.equal(shown.billing, "per_use", label);
					assert.equal(shown.reference_price, null, label);
					assert.deepEqual(piCost(shown), piForm(price), label);
				}
			}
		}
	});

	it("one identified login keeps its own standard card and its reference", () => {
		for (const route of [gateway({ ref: PLAN }), direct(PLAN), direct(PLAN, false)]) {
			assertOwnCard(shownValues(catalog, route, situation(BEFORE)), STANDARD, `${route.kind} before`);
			assertOwnCard(shownValues(catalog, route, situation(AT)), STANDARD_FROM, `${route.kind} from the change`);
		}
	});

	it("a login's own option, matched with its API, is valued at the reference's rates for that tier", () => {
		for (const route of [gateway({ ref: TIERS }), direct(TIERS)]) {
			assertReferenceOnly(shownValues(catalog, route, situation(BEFORE, "priority")), PRIORITY, "before");
			assertReferenceOnly(shownValues(catalog, route, situation(AT, "priority")), PRIORITY_FROM, "from the change");
			assertReferenceOnly(shownValues(catalog, route, situation(BEFORE)), STANDARD, "standard");
		}
	});

	it("a login with no table of its own is valued at its reference at standard: modes, additions, regions", () => {
		for (const route of [gateway({ ref: BARE }), direct(BARE), direct(BARE, false)]) {
			assertReferenceOnly(shownValues(catalog, route, situation(BEFORE)), STANDARD, `${route.kind} before`);
			assertReferenceOnly(
				shownValues(catalog, route, situation(AT)),
				STANDARD_FROM,
				`${route.kind} from the change`,
			);
		}
		for (const route of [gateway({ ref: FULL_PLAN }), direct(FULL_PLAN)]) {
			assertReferenceOnly(
				shownValues(catalog, route, situation(BEFORE)),
				FULL,
				`${route.kind} four prices`,
				FULL_KEY,
			);
		}
		// An explicit mode decides the billing; included is valued at the reference, and no mode fills the price.
		for (const route of [gateway({ ref: MODES, billing_mode: "included" }), direct(MODES)]) {
			const included = shownValues(catalog, route, situation(BEFORE, null, { billing_mode: "included" }));
			assertReferenceOnly(included, STANDARD, `${route.kind} included`);
		}
		// Charged per use, or not known how: no price, and no reference valuation for savings or the footer either.
		for (const billing_mode of ["usage_credits", null]) {
			for (const route of [direct(MODES), gateway({ ref: MODES, billing_mode })]) {
				const shown = shownValues(catalog, route, situation(BEFORE, null, { billing_mode }));
				const label = `${route.kind} ${billing_mode}`;
				assert.equal(shown.raw_billing, billing_mode === null ? null : "per_use", label);
				assertNoValuation(shown, label);
				assertKeepsReference(shown, label);
			}
		}
		for (const adds of [{ "cache.retention": "1h" }, null]) {
			const shown = shownValues(catalog, gateway({ ref: BARE, adds }), situation(BEFORE));
			assertReferenceOnly(shown, STANDARD, JSON.stringify(adds));
		}
		// The reference's own region rules apply: a named region prices, an unknown one does not.
		for (const route of [gateway({ ref: GEO_PLAN }), direct(GEO_PLAN)]) {
			const global = shownValues(catalog, route, situation(BEFORE, null, { region: "global" }));
			assertReferenceOnly(global, [2, 10, 0.2, null], `${route.kind} global`, GEO_KEY);
			const europe = shownValues(catalog, route, situation(BEFORE, null, { region: "europe" }));
			assertReferenceOnly(europe, [2.2, 11, 0.22, null], `${route.kind} europe`, GEO_KEY);
			for (const region of [null, undefined]) {
				const unknown = shownValues(catalog, route, situation(BEFORE, null, { region }));
				assertNoValuation(unknown, `${route.kind} region ${region}`);
				assert.equal(unknown.billing, "not_applicable");
			}
		}
	});
});

describe("unknown and partial prices keep their guards", () => {
	it("a partial card writes no Pi cost override and leaves the unknown meters unknown", () => {
		const partial = shownValues(catalog, direct(PLAN), situation(AT));
		assert.deepEqual(savingsPrice(partial), card(STANDARD_FROM));
		assert.equal(publishedOverride(catalog, direct(PLAN), AT).cost, undefined);
		assert.equal(publishedOverride(catalog, direct(KEY, false), AT).cost, undefined);
		// No write price is published, so even the full card before the change writes no cost.
		assert.equal(publishedOverride(catalog, direct(PLAN), BEFORE).cost, undefined);
	});

	it("a reference valuation alone writes no Pi cost override; the key's own four prices do", () => {
		for (const at of [BEFORE, AT]) {
			for (const ref of [BARE, TIERS, FULL_PLAN]) {
				assert.equal(publishedOverride(catalog, direct(ref), at).cost, undefined, `${ref} ${at}`);
			}
		}
		assert.deepEqual(publishedOverride(catalog, direct(FULL_KEY, false), BEFORE).cost, piForm(FULL));
	});
});

describe("the /cache-keeper line says the comparison the footer counts with, and nothing more", () => {
	const STANDARD_WORDS = "$3/$15 per million in/out, cache read $0.15, cache write unknown";
	const countedAt = (rates: string, from: R.Ref = KEY) =>
		`counted at ${rates}, the API list price of ${from} (this account is not billed per token)`;

	it("a login with no table of its own is counted at its reference, while its price stays unknown", () => {
		const gatewayLine = describeValues(shownValues(catalog, gateway({ ref: BARE }), situation(BEFORE)));
		assert.equal(
			gatewayLine,
			`${BARE}: subscription, window 1,000,000, output 64,000, cache lifetime unknown, ${countedAt(STANDARD_WORDS)}`,
		);
		for (const route of [
			gateway({ ref: BARE }),
			direct(BARE),
			direct(BARE, false),
			gateway({ answered: [BARE, BARE] }),
		]) {
			const shown = shownValues(catalog, route, situation(BEFORE));
			assertReferenceOnly(shown, STANDARD, `${route.kind} values`);
			says(shown, countedAt(STANDARD_WORDS), `${route.kind} ${JSON.stringify(route)}`);
		}
		for (const route of [gateway({ ref: FULL_PLAN }), direct(FULL_PLAN)]) {
			const words = "$4/$20 per million in/out, cache read $0.4, cache write $5";
			says(shownValues(catalog, route, situation(BEFORE)), countedAt(words, FULL_KEY), `${route.kind} four prices`);
		}
		for (const route of [gateway({ ref: TIERS }), direct(TIERS)]) {
			const words = "$5.4/$27 per million in/out, cache read $0.27, cache write unknown";
			says(shownValues(catalog, route, situation(BEFORE, "priority")), countedAt(words), `${route.kind} own option`);
		}
		for (const route of [gateway({ ref: MODES, billing_mode: "included" }), direct(MODES)]) {
			const included = shownValues(catalog, route, situation(BEFORE, null, { billing_mode: "included" }));
			says(included, countedAt(STANDARD_WORDS), `${route.kind} included by mode`);
		}
		for (const route of [gateway({ ref: GEO_PLAN }), direct(GEO_PLAN)]) {
			const global = shownValues(catalog, route, situation(BEFORE, null, { region: "global" }));
			says(global, countedAt("$2/$10 per million in/out, cache read $0.2, cache write unknown", GEO_KEY), "global");
			const europe = shownValues(catalog, route, situation(BEFORE, null, { region: "europe" }));
			says(
				europe,
				countedAt("$2.2/$11 per million in/out, cache read $0.22, cache write unknown", GEO_KEY),
				"europe",
			);
		}
	});

	it("a genuine zero is said as $0, an absent price as unknown", () => {
		for (const route of [gateway({ ref: ZERO_PLAN }), direct(ZERO_PLAN)]) {
			const shown = shownValues(catalog, route, situation(BEFORE));
			assertReferenceOnly(shown, [0, 1.5, 0, null], `${route.kind} zero reference`, ZERO_KEY);
			const words = "$0/$1.5 per million in/out, cache read $0, cache write unknown";
			says(shown, countedAt(words, ZERO_KEY), `${route.kind} zero reference`);
		}
		// A login's own zero card is its price, never replaced by the reference's dearer rates.
		for (const route of [gateway({ ref: FREE_PLAN }), direct(FREE_PLAN)]) {
			const shown = shownValues(catalog, route, situation(BEFORE));
			assert.deepEqual(shown.price, card([0, 0, 0, 0]), route.kind);
			const words = "$0/$0 per million in/out, cache read $0, cache write $0";
			says(shown, countedAt(words), `${route.kind} own zero card`);
		}
	});

	it("the route's own card keeps its wording", () => {
		for (const route of [gateway({ ref: PLAN }), direct(PLAN)]) {
			says(shownValues(catalog, route, situation(BEFORE)), countedAt(STANDARD_WORDS), `${route.kind} own card`);
		}
		for (const route of [gateway({ ref: KEY }), direct(KEY, false)]) {
			says(shownValues(catalog, route, situation(BEFORE)), STANDARD_WORDS, `${route.kind} key`);
			const priority = shownValues(catalog, route, situation(BEFORE, "priority"));
			says(priority, "$5.4/$27 per million in/out, cache read $0.27, cache write unknown", `${route.kind} priority`);
		}
	});

	it("an absent input or output stays unknown: no partial card is completed or said as zero", () => {
		for (const at of [AT, AFTER]) {
			for (const route of [gateway({ ref: BARE }), direct(BARE), gateway({ ref: PLAN }), direct(PLAN)]) {
				const shown = shownValues(catalog, route, situation(at));
				assert.equal(shown.billing, "reference", `${route.kind} ${at}`);
				saysNoRates(shown, "price unknown", `${route.kind} ${at}`);
			}
			const tier = shownValues(catalog, gateway({ ref: TIERS }), situation(at, "priority"));
			saysNoRates(tier, "price unknown", `own option ${at}`);
		}
	});

	it("billed per use, or billing not established: no fallback to the reference", () => {
		for (const billing_mode of ["usage_credits", null]) {
			for (const route of [direct(MODES), gateway({ ref: MODES, billing_mode })]) {
				const at = situation(BEFORE, null, { billing_mode });
				const shown = shownValues(catalog, route, at);
				const label = `${route.kind} ${billing_mode}`;
				assert.equal(shown.billing, billing_mode === null ? null : "per_use", label);
				assertNoValuation(shown, label);
				saysNoRates(shown, "price unknown", label);
				if (route.kind !== "provimux") assertRefused(route, at, label);
			}
		}
		// The same login included is valued at the reference: the billing, not the fixture, withholds the valuation.
		const included = shownValues(catalog, direct(MODES), situation(BEFORE, null, { billing_mode: "included" }));
		assertReferenceOnly(included, STANDARD, "included");
		// Beside a valuation, a per-use or unestablished line still reads only the route's own card.
		for (const billing of ["per_use", null] as const) {
			saysNoRates({ ...included, billing, price_from: null }, "price unknown", `${billing} beside a valuation`);
		}
	});

	it("several candidates, a tier the login does not offer and an unknown region keep no price", () => {
		for (const at of [BEFORE, AT]) {
			for (const ref of [BARE, FULL_PLAN, ZERO_PLAN]) {
				saysNoRates(
					shownValues(catalog, gateway({ ref }, { ref }), situation(at)),
					"no per-token price",
					`${ref} ${at}`,
				);
				const beside = shownValues(catalog, gateway({ ref }, undisclosed), situation(at));
				assert.doesNotMatch(describeValues(beside), /counted at|per million/, `${ref} ${at} undisclosed`);
			}
			const two = shownValues(catalog, gateway({ ref: PLAN }, { ref: PLAN }), situation(AT));
			assert.doesNotMatch(describeValues(two), /counted at|per million/, `two accounts ${at}`);
			for (const tier of ["flex", "priority", "ultrafast"]) {
				for (const route of [gateway({ ref: BARE }), direct(BARE), gateway({ ref: PLAN }), direct(ZERO_PLAN)]) {
					const label = `${route.kind} ${tier} ${at}`;
					saysNoRates(shownValues(catalog, route, situation(at, tier)), "no per-token price", label);
				}
			}
		}
		for (const api of ["chat-completions", "messages"]) {
			const other = shownValues(catalog, direct(TIERS), situation(BEFORE, "priority", { api }));
			saysNoRates(other, "no per-token price", api);
		}
		for (const route of [gateway({ ref: GEO_PLAN }), direct(GEO_PLAN)]) {
			for (const region of [null, undefined]) {
				const unknown = shownValues(catalog, route, situation(BEFORE, null, { region }));
				saysNoRates(unknown, "no per-token price", `${route.kind} region ${region}`);
			}
		}
	});
});

describe("a missing or withheld price in the login's own table stays missing", () => {
	it("an explicit null row at standard gets no valuation from the reference", () => {
		for (const route of [gateway({ ref: EXPLICIT }), direct(EXPLICIT), direct(EXPLICIT, false)]) {
			for (const at of [BEFORE, AT]) {
				const shown = shownValues(catalog, route, situation(at));
				const label = `${route.kind} ${at}`;
				assertNoValuation(shown, label);
				assertKeepsReference(shown, label);
				assert.equal(shown.raw_billing, "included", label);
				assert.equal(shown.billing, "not_applicable", label);
				saysNoRates(shown, "no per-token price", label);
			}
		}
		for (const at of [BEFORE, AT]) {
			assert.equal(publishedOverride(catalog, direct(EXPLICIT), at).cost, undefined, at);
			assertRefused(direct(EXPLICIT), situation(at), at);
		}
	});

	it("a withheld tier the login offers, and a tier its table has no row for, get no valuation", () => {
		for (const route of [gateway({ ref: WITHHELD }), direct(WITHHELD)]) {
			for (const at of [BEFORE, AT]) {
				for (const tier of ["priority", null]) {
					const shown = shownValues(catalog, route, situation(at, tier));
					const label = `${route.kind} ${tier} ${at}`;
					assertNoValuation(shown, label);
					assertKeepsReference(shown, label);
					assert.equal(shown.billing, "not_applicable", label);
					saysNoRates(shown, "no per-token price", label);
				}
			}
		}
		assertRefused(direct(WITHHELD), situation(BEFORE, "priority"), "priority");
		assert.equal(publishedOverride(catalog, direct(WITHHELD), BEFORE).cost, undefined);
	});

	it("the same tier and date on a login with no table of its own are still valued", () => {
		for (const at of [BEFORE, AT]) {
			const valuation = at === BEFORE ? PRIORITY : PRIORITY_FROM;
			assertReferenceOnly(
				shownValues(catalog, direct(TIERS), situation(at, "priority")),
				valuation,
				`priority ${at}`,
			);
			const standard = at === BEFORE ? STANDARD : STANDARD_FROM;
			assertReferenceOnly(shownValues(catalog, direct(BARE), situation(at)), standard, `standard ${at}`);
		}
	});
});

describe("a Messages gateway values the cache write at the lifetime its Claude block takes", () => {
	// Like the Claude subscription rows: a login with no table of its own, billed by the account's mode, beside an API
	// key writing $10 for 5m and $16 for 1h. BOUND reads markers through its bindings, UNBOUND has only hint regimes.
	const MSG_KEY: R.Ref = "msg/msg-neon";
	const BOUND: R.Ref = "msg-plan/msg-neon";
	const UNBOUND: R.Ref = "msg-bare/msg-neon";
	const MSG_RATES: R.Table<R.Card | null> = [
		{
			when: { service_tier: "standard" },
			value: { input: 8, output: 40, cache_read: 0.2, cache_write: { short: 10, long: 16 } },
		},
	];
	const HINTS: R.Table<string | null> = [
		{ when: { cache_hint: "5m" }, value: "short" },
		{ when: { cache_hint: "1h" }, value: "long" },
		{ when: { cache_hint: "none" }, value: "short" },
	];
	const messagesLogin = (ref: R.Ref, retention?: R.Control): R.Reading => {
		const [provider, model] = ref.split("/") as [string, string];
		const base = summary(ref, {
			window: 1_000_000,
			maxOutput: 128_000,
			short: 300,
			long: 3600,
			access: "subscription",
			priceFrom: MSG_KEY,
			textRates: [],
			billingRules: BY_MODE,
			pi: [{ provider, sign_in: "login", model }],
			...(retention ? { retention, regimes: HINTS } : {}),
		});
		const reference: R.Reference = { status: "known", ref: MSG_KEY, rates: rates(MSG_RATES) };
		return { ...base, pricing: { ...base.pricing, reference } };
	};
	const messages = catalogOf([
		summary(MSG_KEY, { window: 1_000_000, maxOutput: 128_000, billing: "per_use", textRates: MSG_RATES }),
		messagesLogin(BOUND),
		messagesLogin(UNBOUND, control(null)),
	]);
	const block = (ttl: R.ClaudeTtl | null, preserved = true): R.ClaudeBlock => ({
		ttl,
		preserved,
		eligible: preserved ? true : null,
		client_default: null,
	});
	const UNREADABLE = block(null, false);
	const HOUR = { "cache.retention": "1h" as const };
	const at = (claude_block?: R.ClaudeBlock, lifetime: string | null = null, extra: Partial<Situation> = {}) =>
		situation(AT, null, { api: "messages", lifetime, ...(claude_block ? { claude_block } : {}), ...extra });
	const via = (ref: R.Ref, adds: GatewayRouteAccount["adds"], billing_mode: string | null = "included") =>
		gateway({ ref, adds, billing_mode });
	const valued = (write: number | null): Price => [8, 40, 0.2, write];

	it("writes at the hint the gateway sends, and an unreadable rewrite's write stays unknown", () => {
		// The case, its route and request, then the lifetime the route rests on and the write it is valued at.
		const cases: Array<[string, Route, Situation, number | null, number | null]> = [
			["adds 1h to an unmarked block", via(BOUND, HOUR), at(block(null)), 3600, 16],
			["a preserved 5m marker read through its bindings", via(BOUND, HOUR), at(block("5m"), "5m"), 300, 10],
			["a preserved 5m marker without bindings", via(UNBOUND, HOUR), at(block("5m")), 300, 10],
			["a preserved 5m marker, adds unknown", via(UNBOUND, null), at(block("5m")), 300, 10],
			["a preserved 1h marker without bindings", via(UNBOUND, {}), at(block("1h")), 3600, 16],
			["a preserved 1h marker, adds unknown", via(UNBOUND, null), at(block("1h")), 3600, 16],
			["an unreadable marker", via(BOUND, HOUR), at(UNREADABLE), null, null],
			["an unreadable marker without bindings", via(UNBOUND, HOUR), at(UNREADABLE), null, null],
			["adds unknown to an unmarked block", via(BOUND, null), at(block(null)), null, null],
		];
		for (const [label, route, request, lifetime, write] of cases) {
			const shown = shownValues(messages, route, request);
			assert.equal(shown.lifetime_s, lifetime, label);
			assertReferenceOnly(shown, valued(write), label, MSG_KEY);
			const line = describeValues(shown);
			assert.ok(line.includes(`, cache write ${write === null ? "unknown" : `$${write}`}, `), `${label}: ${line}`);
		}
		const unreadable = describeValues(shownValues(messages, via(BOUND, HOUR), at(UNREADABLE)));
		assert.match(
			unreadable,
			/cache lifetime unknown, .*counted at \$8\/\$40 per million in\/out, cache read \$0\.2, /,
		);
		const unbound = describeValues(shownValues(messages, via(UNBOUND, HOUR), at(block("5m"))));
		assert.match(unbound, /, cache 5 min, .*, cache write \$10, the API list price of msg\/msg-neon /);
	});

	it("keeps the account's adds without a Claude block, a direct login's own hint and the billing guards", () => {
		const included = { billing_mode: "included" };
		const cases: Array<[string, Route, Situation, number | null]> = [
			["Messages without a marker, adds 1h", via(BOUND, HOUR), at(), 16],
			["Messages without a marker, adds unknown", via(BOUND, null), at(), null],
			["Responses, adds 1h", via(BOUND, HOUR), at(undefined, null, { api: "responses" }), 16],
			["Responses, adds unknown", via(BOUND, null), at(undefined, null, { api: "responses" }), null],
			["Responses, a carried 5m beside adds 1h", via(BOUND, HOUR), at(undefined, "5m", { api: "responses" }), 10],
			["a direct login's own 1h hint, not the block", direct(UNBOUND), at(block("5m"), "1h", included), 16],
			["a direct login with no hint", direct(UNBOUND), at(UNREADABLE, null, included), 10],
		];
		for (const [label, route, request, write] of cases) {
			assertReferenceOnly(shownValues(messages, route, request), valued(write), label, MSG_KEY);
		}
		for (const marker of [block(null), block("5m"), UNREADABLE]) {
			for (const mode of ["usage_credits", null]) {
				const shown = shownValues(messages, via(UNBOUND, HOUR, mode), at(marker));
				const label = `${mode} ${marker.ttl} ${marker.preserved}`;
				assertNoValuation(shown, label);
				saysNoRates(shown, "price unknown", label);
			}
			const one = { ref: UNBOUND, adds: HOUR, billing_mode: "included" };
			assertNoValuation(shownValues(messages, gateway(one, one), at(marker)), `two accounts ${marker.ttl}`);
		}
	});

	it("values the write at the one account's own mode where the key prices only the included mode", () => {
		// The key's only row states billing_mode included. The account's mode is the one `R.combineRoute` sends, before
		// the situation's, and the block's effective hint still decides the write.
		const ONLY_INCLUDED: R.Table<R.Card | null> = MSG_RATES.map((rule) => ({
			...rule,
			when: { ...rule.when, billing_mode: "included" },
		}));
		const conditioned = (reading: R.Reading): R.Reading => ({
			...reading,
			pricing: { ...reading.pricing, reference: { status: "known", ref: MSG_KEY, rates: rates(ONLY_INCLUDED) } },
		});
		const only = catalogOf([
			summary(MSG_KEY, { window: 1_000_000, maxOutput: 128_000, billing: "per_use", textRates: ONLY_INCLUDED }),
			conditioned(messagesLogin(BOUND)),
			conditioned(messagesLogin(UNBOUND, control(null))),
		]);
		const credits = { billing_mode: "usage_credits" };
		const included = { billing_mode: "included" };
		const twice = { ref: UNBOUND, adds: HOUR, billing_mode: "included" };
		// The case, its route and request, then the lifetime the route rests on and the write it is valued at (or none).
		const cases: Array<[string, Route, Situation, number | null, number | null | "none"]> = [
			["the account's mode alone, adds 1h to an unmarked block", via(BOUND, HOUR), at(block(null)), 3600, 16],
			["the account's mode alone, a preserved 5m marker", via(UNBOUND, HOUR), at(block("5m")), 300, 10],
			["the account's mode alone, a preserved 1h marker", via(UNBOUND, null), at(block("1h")), 3600, 16],
			["the account's mode alone, an unreadable marker", via(BOUND, HOUR), at(UNREADABLE), null, null],
			["the account's mode before the situation's", via(UNBOUND, HOUR), at(block("5m"), null, credits), 300, 10],
			["no account mode, the situation's", via(UNBOUND, HOUR, null), at(block("5m"), null, included), 300, 10],
			["the account's credits", via(UNBOUND, HOUR, "usage_credits"), at(block("5m")), 300, "none"],
			["no mode anywhere", via(UNBOUND, HOUR, null), at(block("5m")), 300, "none"],
			["two accounts", gateway(twice, twice), at(block("5m")), 300, "none"],
		];
		const failures: string[] = [];
		for (const [label, route, request, lifetime, write] of cases) {
			const shown = shownValues(only, route, request);
			try {
				assert.equal(shown.lifetime_s, lifetime, label);
				if (write === "none") assertNoValuation(shown, label);
				else {
					assertReferenceOnly(shown, valued(write), label, MSG_KEY);
					const said = `, cache write ${write === null ? "unknown" : `$${write}`}, `;
					assert.ok(describeValues(shown).includes(said), label);
				}
			} catch {
				failures.push(`${label}: ${shown.lifetime_s}s ${shown.billing} ${JSON.stringify(shown.reference_price)}`);
			}
		}
		assert.deepEqual(failures, []);
	});
});

describe("a gateway values its reference at the billing mode its one account establishes", () => {
	// A login with no table of its own whose reference prices standard only where billing_mode is included, as
	// `R.combineRoute` reads the one account: the mode it states, else the situation's. An included label alone names no
	// mode, several accounts are never read as one, and the guards on tiers, null, partial and own rows stay.
	const MODE_KEY: R.Ref = "mode/mode-neon";
	/** Billed by mode. */
	const BY_ACCOUNT: R.Ref = "mode-plan/mode-neon";
	/** Included whatever the mode. */
	const LABELLED: R.Ref = "mode-label/mode-neon";
	/** Included whatever the mode, with a reference row for each mode. */
	const SPLIT: R.Ref = "mode-split/mode-neon";
	/** Billed by mode, with a standard card of its own. */
	const OWNED: R.Ref = "mode-own/mode-neon";
	/** Billed by mode, its own standard row explicitly null. */
	const WITHDRAWN: R.Ref = "mode-null/mode-neon";
	/** Billed by mode, the reference's included row explicitly null. */
	const NULL_REF: R.Ref = "mode-nullref/mode-neon";
	/** Billed by mode, the reference's included row stating output only. */
	const PARTIAL_REF: R.Ref = "mode-partial/mode-neon";
	const MODE_STANDARD: Price = [4, 25, 0.2, 9];
	const MODE_CREDITS: Price = [5, 30, 0.5, 10];
	const MODE_PARTIAL: Price = [null, 25, null, null];
	const OWN_CARD: Price = [2, 10, 0.1, 3];
	const cardRule = (price: Price | null, when: R.When): R.Rule<R.Card | null> => ({
		when,
		value:
			price === null
				? null
				: { input: price[0], output: price[1], cache_read: price[2], cache_write: { "*": price[3] } },
	});
	const forMode = (price: Price | null, billing_mode: string) =>
		cardRule(price, { service_tier: "standard", billing_mode });
	const INCLUDED_ONLY = [forMode(MODE_STANDARD, "included")];
	const reference = (text: R.Table<R.Card | null>) => ({ ref: MODE_KEY, text });
	const modes = catalogOf([
		summary(MODE_KEY, { window: 1_000_000, maxOutput: 64_000, billing: "per_use", textRates: INCLUDED_ONLY }),
		login(BY_ACCOUNT, [], control(null), reference(INCLUDED_ONLY), BY_MODE),
		login(LABELLED, [], control(null), reference(INCLUDED_ONLY), INCLUDED),
		login(SPLIT, [], control(null), reference([...INCLUDED_ONLY, forMode(MODE_CREDITS, "usage_credits")]), INCLUDED),
		login(
			OWNED,
			[cardRule(OWN_CARD, { service_tier: "standard" })],
			control(null),
			reference(INCLUDED_ONLY),
			BY_MODE,
		),
		login(
			WITHDRAWN,
			[cardRule(null, { service_tier: "standard" })],
			control(null),
			reference(INCLUDED_ONLY),
			BY_MODE,
		),
		login(NULL_REF, [], control(null), reference([forMode(null, "included")]), BY_MODE),
		login(PARTIAL_REF, [], control(null), reference([forMode(MODE_PARTIAL, "included")]), BY_MODE),
	]);
	const one = (ref: R.Ref, billing_mode: string | null) => gateway({ ref, billing_mode });
	const at = (billing_mode?: string | null, service_tier: string | null = null) =>
		situation(AT, service_tier, billing_mode === undefined ? {} : { billing_mode });

	it("reads the one account's mode before the situation's, and never a mode it does not state", () => {
		const both = (ref: R.Ref, first: string | null, second: string | null) =>
			gateway({ ref, billing_mode: first }, { ref, billing_mode: second });
		// The case, its route and request, then the reference valuation, the route's own card, or none.
		const cases: Array<[string, Route, Situation, Price | "own" | null]> = [
			["the account's included alone", one(BY_ACCOUNT, "included"), at(), MODE_STANDARD],
			["the account's included, the situation's null", one(BY_ACCOUNT, "included"), at(null), MODE_STANDARD],
			["the same mode on both", one(BY_ACCOUNT, "included"), at("included"), MODE_STANDARD],
			["no account mode, the situation's included", one(BY_ACCOUNT, null), at("included"), MODE_STANDARD],
			["no account mode, the situation's credits row", one(SPLIT, null), at("usage_credits"), MODE_CREDITS],
			[
				"the account's included before the situation's credits",
				one(BY_ACCOUNT, "included"),
				at("usage_credits"),
				MODE_STANDARD,
			],
			[
				"the account's included row before the situation's",
				one(SPLIT, "included"),
				at("usage_credits"),
				MODE_STANDARD,
			],
			[
				"the account's credits row before the situation's",
				one(SPLIT, "usage_credits"),
				at("included"),
				MODE_CREDITS,
			],
			[
				"the account's credits before the situation's included",
				one(LABELLED, "usage_credits"),
				at("included"),
				null,
			],
			["an unknown account mode before the situation's included", one(LABELLED, "team"), at("included"), null],
			["an unknown account mode alone", one(LABELLED, "team"), at(), null],
			["an unknown account mode, billed by mode", one(BY_ACCOUNT, "team"), at("included"), null],
			["the account's credits alone, an included label", one(LABELLED, "usage_credits"), at(), null],
			["an included label, no mode anywhere", one(LABELLED, null), at(), null],
			["an included label, the situation's null", one(LABELLED, null), at(null), null],
			["billed per use by the account's credits", one(BY_ACCOUNT, "usage_credits"), at("included"), null],
			[
				"the account's included, a tier the login does not offer",
				one(BY_ACCOUNT, "included"),
				at(undefined, "priority"),
				null,
			],
			["the account's included, an explicitly null reference row", one(NULL_REF, "included"), at(), null],
			["the account's included, a partial reference row", one(PARTIAL_REF, "included"), at(), MODE_PARTIAL],
			["the account's included, the login's own null row", one(WITHDRAWN, "included"), at(), null],
			["the account's included, the login's own card", one(OWNED, "included"), at(), "own"],
			["two accounts, both included", both(BY_ACCOUNT, "included", "included"), at(), null],
			["two accounts, an included label", both(LABELLED, "included", "included"), at("included"), null],
			["two accounts, included and credits", both(SPLIT, "included", "usage_credits"), at(), null],
			[
				"included beside an undisclosed account",
				gateway({ ref: BY_ACCOUNT, billing_mode: "included" }, undisclosed),
				at(),
				null,
			],
			["a direct login, the situation's included", direct(BY_ACCOUNT), at("included"), MODE_STANDARD],
			["a direct login, no mode", direct(BY_ACCOUNT), at(), null],
			["a direct included label, no mode", direct(LABELLED), at(), null],
		];
		const failures: string[] = [];
		for (const [label, route, request, want] of cases) {
			const shown = shownValues(modes, route, request);
			const line = describeValues(shown);
			try {
				if (want === "own") {
					assert.deepEqual(shown.price, card(OWN_CARD), label);
					assert.deepEqual(shown.reference_price, card(OWN_CARD), label);
					assert.deepEqual(piCost(shown), piForm(OWN_CARD), label);
					assert.equal(shown.price_from, MODE_KEY, label);
				} else if (want === null) {
					assertNoValuation(shown, label);
					assert.notEqual(shown.billing, "reference", label);
					assert.doesNotMatch(line, /counted at|per million/, label);
				} else {
					assertReferenceOnly(shown, want, label, MODE_KEY);
					if (want[0] !== null) assert.match(line, /counted at .*the API list price of mode\/mode-neon /, label);
				}
			} catch {
				failures.push(`${label}: ${shown.billing} ${JSON.stringify(shown.reference_price)}`);
			}
		}
		assert.deepEqual(failures, []);
	});

	it("the account's mode alone is valued as a direct login stating it", () => {
		const gatewayOnly = shownValues(modes, one(BY_ACCOUNT, "included"), at());
		const directStated = shownValues(modes, direct(BY_ACCOUNT), at("included"));
		for (const field of ["billing", "raw_billing", "price_from", "price", "reference_price"] as const) {
			assert.deepEqual(gatewayOnly[field], directStated[field], field);
		}
		assert.deepEqual(savingsPrice(gatewayOnly), card(MODE_STANDARD));
		assert.deepEqual(piCost(gatewayOnly), piForm(UNKNOWN));
	});
});
