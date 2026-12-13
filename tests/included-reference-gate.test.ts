// An included subscription login is kept warm, and summarized from its cache, only at a rate table of its own. Its
// API reference is a comparison the footer counts savings at, never a price the gate spends on: a login with no text
// table of its own, only a reference that states all four prices, is refused (`REFUSED.price`, halting) for a
// keep-warm refresh and a cached summary alike, whether its plan includes every request or an explicit billing mode
// does, directly and through a gateway, while its reference valuation stays. The same login with the same four rates
// as a card of its own is quoted at that card, and a tier its own table does not price is refused although the
// reference prices it. Offline, on synthetic readings that publish a measured 5-minute lifetime, a window and an
// output limit, so the price is the only thing missing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mayDispatch, REFUSED, type DispatchInput, type PaidKind } from "../dispatch.ts";
import type * as R from "../readings/index.ts";
import { piRoute, savingsPrice, shownValues, type Route, type Situation } from "../shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

const AT = "2026-12-13T12:00:00.000Z";
const MODEL = "acme-neon";
const KEY: R.Ref = `acme/${MODEL}`;
const MARKER = "a.aaaaaaaaaaaaaaaaaaaa";
const KINDS: readonly PaidKind[] = ["refresh", "summary"];

const FULL = { input: 4, output: 20, cache_read: 0.4, cache_write: 5 };
const PRIORITY = { input: 8, output: 40, cache_read: 0.8, cache_write: 10 };
const UNKNOWN = { input: null, output: null, cache_read: null, cache_write: null };
const row = (service_tier: string, card: typeof FULL): R.Rule<R.Card | null> => ({
	when: { service_tier },
	value: { ...card, cache_write: { "*": card.cache_write } },
});
/** The API key's own table: all four prices at standard and at priority. */
const API_RATES: R.Table<R.Card | null> = [row("standard", FULL), row("priority", PRIORITY)];
/** A login's card of its own: the same four prices, at standard only. */
const OWN_RATES: R.Table<R.Card | null> = [row("standard", FULL)];
const rates = (text: R.Table<R.Card | null>): R.Rates => ({ text, other: [], withheld: [] });

const INCLUDED: R.Table<R.Billing> = [{ when: {}, value: "included" }];
/** A Claude-style login: included or charged per use by an explicit mode, unknown without one. */
const BY_MODE: R.Table<R.Billing> = [
	{ when: { billing_mode: "included" }, value: "included" },
	{ when: { billing_mode: "usage_credits" }, value: "per_use" },
];

function login(ref: R.Ref, own: R.Table<R.Card | null>, billing: R.Table<R.Billing>): R.Reading {
	const [provider, model] = ref.split("/") as [string, string];
	const base = summary(ref, {
		window: 1_000_000,
		maxOutput: 64_000,
		short: 300,
		retention: null,
		source: { short: "measured" },
		access: "subscription",
		billing: "reference",
		priceFrom: KEY,
		textRates: own,
		pi: [{ provider, sign_in: "login", model }],
	});
	return {
		...base,
		pricing: {
			...base.pricing,
			rates: rates(own),
			billing,
			reference: { status: "known", ref: KEY, rates: rates(API_RATES) },
		},
	};
}

/** A plan with no text table of its own, and the same plan with a card of its own; billed as included. */
interface Plan {
	label: string;
	bare: R.Ref;
	carded: R.Ref;
	billingMode: string | null;
}
const PLANS: readonly Plan[] = [
	{ label: "included by its plan", bare: "acme-plan/acme-neon", carded: "acme-card/acme-neon", billingMode: null },
	{
		label: "included by its billing mode",
		bare: "acme-modes/acme-neon",
		carded: "acme-modes-card/acme-neon",
		billingMode: "included",
	},
];
const catalog = catalogOf([
	summary(KEY, { window: 1_000_000, maxOutput: 64_000, short: 300, retention: null, textRates: API_RATES }),
	...PLANS.flatMap(({ bare, carded, billingMode }) => {
		const billing = billingMode === null ? INCLUDED : BY_MODE;
		return [login(bare, [], billing), login(carded, OWN_RATES, billing)];
	}),
]);

/** The login reached directly, and through a gateway whose one account at the top priority answered with it. */
function routes(ref: R.Ref, billingMode: string | null): [string, Route, Partial<DispatchInput>][] {
	const [provider, model] = ref.split("/") as [string, string];
	const direct = piRoute({ provider, id: model }, true);
	const viaGateway: Route = {
		kind: "provimux",
		model: MODEL,
		accounts: [
			{ access: "login", account: MARKER, answered: [ref], expected: null, adds: {}, billing_mode: billingMode },
		],
	};
	const gateway: DispatchInput["gateway"] = {
		model: MODEL,
		rows: [{ account: MARKER, priority: 5, subscription: true, answered: [], expected: ref, adds: {}, billingMode }],
		answer: { marker: MARKER, entry: ref },
	};
	return [
		["direct", direct, { route: direct, ...(billingMode !== null ? { billingMode } : {}) }],
		["gateway", viaGateway, { route: piRoute({ provider: "provimux", id: MODEL }, false), gateway }],
	];
}

const input = (kind: PaidKind, change: Partial<DispatchInput>, serviceTier: string | null = null): DispatchInput => ({
	kind,
	modelDataOn: true,
	data: catalog,
	route: piRoute({ provider: "acme", id: MODEL }, false),
	marker: null,
	size: 200_000,
	carried: null,
	evidence: undefined,
	serviceTier,
	at: AT,
	...change,
});
const situation = (billingMode: string | null, service_tier: string | null = null): Situation => ({
	input_tokens: 200_000,
	lifetime: null,
	service_tier,
	at: AT,
	...(billingMode !== null ? { billing_mode: billingMode } : {}),
});
const REFUSED_PRICE = { ok: false, reason: REFUSED.price, halt: true };

describe("an included login with no price table of its own is not kept warm at its API reference", () => {
	for (const plan of PLANS) {
		it(`${plan.label}: a card of its own is quoted at that card, for a refresh and a summary`, () => {
			for (const [where, route, change] of routes(plan.carded, plan.billingMode)) {
				const shown = shownValues(catalog, route, situation(plan.billingMode));
				assert.deepEqual(shown.price, FULL, where);
				assert.equal(shown.raw_billing, "included", where);
				for (const kind of KINDS) {
					const verdict = mayDispatch(input(kind, change));
					assert.ok(verdict.ok, `${where} ${kind}: ${verdict.ok ? "" : verdict.reason}`);
					assert.equal(verdict.quote.entry, plan.carded, `${where} ${kind}`);
					assert.deepEqual(verdict.quote.price, FULL, `${where} ${kind}`);
					assert.equal(verdict.quote.lifetime.seconds, 300, `${where} ${kind}`);
				}
			}
		});

		it(`${plan.label}: only the API reference's four prices, both paid actions are refused on the price`, () => {
			for (const [where, route, change] of routes(plan.bare, plan.billingMode)) {
				const shown = shownValues(catalog, route, situation(plan.billingMode));
				// Everything but the price is published, and the reference states a complete card for this request.
				assert.deepEqual(shown.entries, [plan.bare], where);
				assert.deepEqual([shown.lifetime_s, shown.window, shown.max_output], [300, 1_000_000, 64_000], where);
				assert.deepEqual([shown.raw_billing, shown.billing], ["included", "reference"], where);
				assert.equal(shown.price_from, KEY, where);
				assert.deepEqual(shown.price, UNKNOWN, where);
				assert.deepEqual(shown.reference_price, FULL, where);
				assert.deepEqual(savingsPrice(shown), FULL, where);
				for (const kind of KINDS) {
					assert.deepEqual(mayDispatch(input(kind, change)), REFUSED_PRICE, `${where} ${kind}`);
				}
			}
		});

		it(`${plan.label}: a tier its own table does not price is refused, though the reference prices it`, () => {
			for (const ref of [plan.carded, plan.bare]) {
				for (const [where, route, change] of routes(ref, plan.billingMode)) {
					const shown = shownValues(catalog, route, situation(plan.billingMode, "priority"));
					assert.deepEqual(shown.price, UNKNOWN, `${ref} ${where}`);
					for (const kind of KINDS) {
						const verdict = mayDispatch(input(kind, change, "priority"));
						assert.deepEqual(verdict, REFUSED_PRICE, `${ref} ${where} ${kind}`);
					}
				}
			}
		});
	}
});
