// The limits a route's estimate takes from a provider's listing: `combineRoute(...).from_listing` names each combined
// limit a listing gave, the mark the footer and `/cache-keeper` show as "(the provider's listing)". Offline, on
// synthetic readings only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as R from "../readings/index.ts";
import { catalogOf, summary } from "./data-fixture.ts";

const LISTED: R.Ref = "acme/listed";
const STATED: R.Ref = "acme/stated";
const LISTED_OUTPUT: R.Ref = "acme/listed-output";
const catalog = catalogOf([
	summary(LISTED, { window: 100_000, maxOutput: 8_000, limitSource: "listing" }),
	summary(STATED, { window: 200_000, maxOutput: 16_000 }),
	summary(LISTED_OUTPUT, { window: null, maxOutput: 4_000, limitSource: "listing" }),
]);

const account = (name: string, ref: R.Ref): R.RouteAccount => ({
	forecast: {
		gateway_protocol: 3,
		account: name,
		model: "m",
		answered: [ref],
		expected: null,
		adds: {},
		billing_mode: null,
	},
});
const route = (...accounts: R.RouteAccount[]) => R.combineRoute(catalog, accounts, { facts: {} });

describe("combineRoute from_listing", () => {
	it("names both limits a listing gives, and neither where providers.dev states them", () => {
		const listed = route(account("a", LISTED));
		assert.equal(listed.input_window, 100_000);
		assert.equal(listed.max_output, 8_000);
		assert.deepEqual(listed.from_listing, ["input_window", "max_output"]);

		const stated = route(account("a", STATED));
		assert.equal(stated.input_window, 200_000);
		assert.deepEqual(stated.from_listing, []);
	});

	it("leaves out a limit the listing does not state", () => {
		const outputOnly = route(account("a", LISTED_OUTPUT));
		assert.equal(outputOnly.input_window, null);
		assert.equal(outputOnly.max_output, 4_000);
		assert.deepEqual(outputOnly.from_listing, ["max_output"]);
	});

	it("names the tightest limits of several accounts when a listing gives them, in either order", () => {
		for (const accounts of [
			[account("a", LISTED), account("b", STATED)],
			[account("a", STATED), account("b", LISTED)],
		]) {
			const both = route(...accounts);
			assert.equal(both.input_window, 100_000);
			assert.equal(both.max_output, 8_000);
			assert.deepEqual(both.from_listing, ["input_window", "max_output"]);
		}
	});

	it("names no limit the route leaves unknown, even where a listing gives one account's", () => {
		for (const accounts of [[], [{ forecast: null }], [account("a", LISTED), { forecast: null }]]) {
			const unknown = route(...accounts);
			assert.equal(unknown.input_window, null);
			assert.equal(unknown.max_output, null);
			assert.deepEqual(unknown.from_listing, []);
		}
	});
});
