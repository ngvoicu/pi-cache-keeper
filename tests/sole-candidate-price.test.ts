// One identified entry keeps every price it states, even where its input price is unknown: the route shows that
// entry's own card, its reference with it, and the model Keeper values carries the known rates. Several possible
// entries stay under R8: the whole card of the dearest, unknown where one has no input price. Offline, on the pinned
// examples and synthetic readings only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import * as R from "../readings/index.ts";
import { piRoute, type Route, type Situation, shownValues, tierLifetimes, valuedModel } from "../src/shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

type Price = readonly [number | null, number | null, number | null, number | null];
const UNKNOWN: Price = [null, null, null, null];
const card = (price: Price) => ({ input: price[0], output: price[1], cache_read: price[2], cache_write: price[3] });

function forecast(account: string, answered: R.Ref[], extra: Partial<R.AccountForecast> = {}): R.AccountForecast {
	return {
		gateway_protocol: 3,
		account,
		model: "m",
		answered,
		expected: null,
		adds: {},
		billing_mode: null,
		...extra,
	};
}
const named = (account: string, ...answered: R.Ref[]): R.RouteAccount => ({ forecast: forecast(account, answered) });

describe("the pinned examples whose input price is unknown", () => {
	type Case = { id: string; route: { provider: string; model: string }; facts: Record<string, unknown> };
	const raw = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")) as {
		contract_version: 3;
		dataset_version: string;
		generated_at: string;
		directory: R.Meta["directory"];
		providers: R.ProviderReadings[];
		cases: (Case & { expect: { price?: Price } })[];
	};
	const { contract_version, dataset_version, generated_at, directory } = raw;
	const catalog = R.createReadingsCatalog(
		R.parseMeta({ contract_version, dataset_version, generated_at, directory }),
		raw.providers.map((shard) => R.parseProviderReadings(shard, shard.provider)),
		true,
	);
	const vector = (id: string) => {
		const found = raw.cases.find((one) => one.id === id)!;
		const ref = `${found.route.provider}/${found.route.model}` as R.Ref;
		const price = found.expect.price!;
		// Each states at least one price beside an unknown input price, so none of these checks can pass on all-null.
		assert.equal(price[0], null, id);
		assert.ok(
			price.some((rate) => rate !== null),
			id,
		);
		return { ref, facts: found.facts, price, reading: catalog.lookup(ref)! };
	};

	for (const id of ["gemini-batch-unknown-200k", "gemini-batch-unknown-200001", "unsupported-image-condition"]) {
		it(`${id}: one account keeps the entry's own card and reference, through combineRoute`, () => {
			const { ref, facts, price, reading } = vector(id);
			const evaluated = R.evaluateReading(reading, facts, generated_at);
			assert.deepEqual(evaluated.price, price);
			const one = R.combineRoute(catalog, [named("a", ref)], { facts });
			assert.deepEqual(one.price, price);
			assert.deepEqual(one.reference, evaluated.reference);
			assert.equal(one.billing, evaluated.billing);
			assert.deepEqual(one.entries, [ref]);
			assert.equal(one.ambiguous, false);
			// The same entry answered twice within one account is still one candidate.
			const repeated = R.combineRoute(catalog, [named("a", ref, ref)], { facts });
			assert.deepEqual(repeated.price, price);
			assert.equal(repeated.ambiguous, false);
			// The same entry on two accounts is two candidates (R8): no input price, so no price at all.
			const twoAccounts = R.combineRoute(catalog, [named("a", ref), named("b", ref)], { facts });
			assert.deepEqual(twoAccounts.price, UNKNOWN);
			assert.equal(twoAccounts.reference, null);
			assert.deepEqual(twoAccounts.entries, [ref]);
			assert.equal(twoAccounts.ambiguous, true);
		});
	}

	it("a stated zero stays 0 and an unknown rate stays null", () => {
		const { ref, facts } = vector("unsupported-image-condition");
		const route = R.combineRoute(catalog, [named("a", ref)], { facts });
		assert.equal(route.price[0], null);
		assert.ok(Object.is(route.price[1], 0));
		assert.equal(route.price[2], null);
	});
});

/**
 * A dated change like a provider withdrawing its input and cache-read prices from a day on: `acme/acme-dated` is an
 * API key's entry with a priority card, `acme-plan/acme-dated` a login's, its API reference `acme/acme-dated`, its
 * own card standard only. Before the day both state four prices (no write price), from it the output alone.
 */
const KEY: R.Ref = "acme/acme-dated";
const PLAN: R.Ref = "acme-plan/acme-dated";
const BEFORE = "2027-01-11T23:59:59.999Z";
const AT = "2027-01-12T00:00:00.000Z";
const dated = (tier: string, before: [number, number, number], output: number): R.Rule<R.Card | null>[] => [
	{
		when: { service_tier: tier, batch: false, date_range: { from: "2027-01-12", until: null } },
		value: { input: null, output, cache_read: null, cache_write: { "*": null } },
	},
	{
		when: { service_tier: tier, batch: false },
		value: { input: before[0], output: before[1], cache_read: before[2], cache_write: { "*": null } },
	},
];
const catalog = catalogOf([
	summary(KEY, {
		window: 1_000_000,
		maxOutput: 64_000,
		billing: "per_use",
		textRates: [...dated("standard", [3, 15, 0.15], 15), ...dated("priority", [5.4, 27, 0.27], 27)],
	}),
	summary(PLAN, {
		window: 1_000_000,
		maxOutput: 64_000,
		access: "subscription",
		billing: "reference",
		priceFrom: KEY,
		textRates: dated("standard", [3, 15, 0.15], 15),
	}),
]);
const situation = (at: string, service_tier: string | null = null): Situation => ({
	input_tokens: 0,
	lifetime: null,
	service_tier,
	at,
});
const gateway = (...accounts: { access: "key" | "login"; ref: R.Ref }[]): Route => ({
	kind: "provimux",
	model: "acme-dated",
	accounts: accounts.map(({ access, ref }, index) => ({
		access,
		account: `acct-${index}`,
		answered: [ref],
		expected: null,
		adds: {},
		billing_mode: null,
	})),
});
const directKey = piRoute({ provider: "acme", id: "acme-dated" }, false);
const directLogin = piRoute({ provider: "acme-plan", id: "acme-dated" }, true);

describe("one identified entry across a dated change that withdraws its input price", () => {
	it("a key keeps its output, direct and through a gateway, and Keeper values the model with it", () => {
		assert.deepEqual(shownValues(catalog, directKey, situation(BEFORE)).price, card([3, 15, 0.15, null]));
		for (const route of [directKey, gateway({ access: "key", ref: KEY })]) {
			const shown = shownValues(catalog, route, situation(AT));
			assert.deepEqual(shown.entries, [KEY]);
			assert.deepEqual(shown.price, card([null, 15, null, null]));
			assert.equal(shown.billing, "per_use");
			assert.equal(shown.reference, null);
			assert.equal(shown.reference_price, null);
			const valued = valuedModel(
				{ contextWindow: 0, maxTokens: 0, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
				shown,
				tierLifetimes(catalog, route, AT),
			);
			assert.deepEqual(valued.cost, { input: 0, output: 15, cacheRead: 0, cacheWrite: 0 });
			const priority = shownValues(catalog, route, situation(AT, "priority"));
			assert.deepEqual(priority.price, card([null, 27, null, null]));
		}
	});

	it("a login keeps its own card's output, valued at its API reference", () => {
		const raw = R.combineRoute(catalog, [named("a", PLAN)], {
			facts: { at: AT, service_tier: "standard", batch: false, input_tokens: 0, cache_hint: "none" },
		});
		assert.deepEqual(raw.price, [null, 15, null, null]);
		assert.equal(raw.reference?.status === "known" ? raw.reference.ref : null, KEY);
		assert.equal(raw.billing, "included");
		for (const route of [directLogin, gateway({ access: "login", ref: PLAN })]) {
			const shown = shownValues(catalog, route, situation(AT));
			assert.deepEqual(shown.price, card([null, 15, null, null]));
			assert.equal(shown.raw_billing, "included");
			assert.equal(shown.billing, "reference");
			assert.equal(shown.price_from, KEY);
		}
	});
});

describe("several possible entries stay under R8 at the boundary", () => {
	const facts = (at: string, service_tier = "standard") => ({
		at,
		service_tier,
		batch: false,
		input_tokens: 0,
		cache_hint: "none",
	});

	it("no winner where any candidate lacks an input price, or nothing is known of one", () => {
		const cases: [string, R.RouteAccount[]][] = [
			["one entry on two accounts", [named("a", KEY), named("b", KEY)]],
			["two logins naming one entry", [named("a", PLAN), named("b", PLAN)]],
			[
				"one entry on two accounts with different additions",
				[named("a", KEY), { forecast: forecast("b", [KEY], { adds: { "cache.retention": "1h" } }) }],
			],
			["a key and a login", [named("a", KEY), named("b", PLAN)]],
			["two entries answered on one account", [named("a", KEY, PLAN)]],
			["beside an undisclosed account", [named("a", KEY), { forecast: null }]],
			["beside an account that names none", [named("a", KEY), named("b")]],
			["beside an entry not held", [named("a", KEY), named("b", "acme/not-held" as R.Ref)]],
		];
		for (const [label, accounts] of cases) {
			const route = R.combineRoute(catalog, accounts, { facts: facts(AT) });
			assert.deepEqual(route.price, UNKNOWN, label);
			assert.equal(route.reference, null, label);
			assert.equal(route.ambiguous, true, label);
		}
		// Two key accounts naming one entry: no API reference to fall back on, so Keeper shows no price either.
		const twoKeys = shownValues(
			catalog,
			gateway({ access: "key", ref: KEY }, { access: "key", ref: KEY }),
			situation(AT),
		);
		assert.deepEqual(twoKeys.price, card(UNKNOWN));
	});

	it("an undisclosed, unnamed or unheld sole account and an empty route have no winner either", () => {
		const cases: [string, R.RouteAccount[], boolean][] = [
			["undisclosed", [{ forecast: null }], true],
			["names none", [named("a")], true],
			["not held", [named("a", "acme/not-held" as R.Ref)], true],
			["no accounts", [], false],
		];
		for (const [label, accounts, ambiguous] of cases) {
			const route = R.combineRoute(catalog, accounts, { facts: facts(AT) });
			assert.deepEqual(route.price, UNKNOWN, label);
			assert.equal(route.reference, null, label);
			assert.equal(route.ambiguous, ambiguous, label);
		}
	});

	it("before the change, the whole card of the dearest; on a full tie, the first ref in code-point order", () => {
		const tie = R.combineRoute(catalog, [named("a", KEY), named("b", PLAN)], { facts: facts(BEFORE) });
		// Equal input and output: "acme-plan/…" sorts before "acme/…" ("-" before "/"), so the login's card and reference.
		assert.deepEqual(tie.price, [3, 15, 0.15, null]);
		assert.equal(tie.reference?.status === "known" ? tie.reference.ref : null, KEY);
		assert.equal(tie.billing, null);
		assert.equal(tie.ambiguous, true);
		// The login has no priority card: one candidate without an input price leaves the route unpriced.
		const priority = R.combineRoute(catalog, [named("a", KEY), named("b", PLAN)], {
			facts: facts(BEFORE, "priority"),
		});
		assert.deepEqual(priority.price, UNKNOWN);
	});
});
