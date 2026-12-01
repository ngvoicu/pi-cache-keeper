// providers.dev's worked examples of its reading rules (https://providers.dev/reading-examples.json, copied into
// tests/fixtures/reading-examples.json): every example's values, from this extension's copy of the reference reader,
// from shownValues (what the footer, keep-warm and compaction read), and from the answers as the store holds them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

process.env.PI_CODING_AGENT_DIR ??= "/nonexistent-pi-cache-keeper-tests";
const { read } = await import("../reading.ts");
const { datasetOf, describeValues, longOption, shownValues } = await import("../shown.ts");
const { heldListing, heldSummary } = await import("../model-data.ts");

interface Example {
	id: string;
	rules: string[];
	says: string;
	route: never;
	situation: never;
	values: Record<string, unknown>;
}
const EXAMPLES = JSON.parse(readFileSync(new URL("./fixtures/reading-examples.json", import.meta.url), "utf8")) as {
	version: number;
	dataset: { meta: unknown; summaries: Array<Record<string, unknown>>; listings: Array<Record<string, unknown>>; pi_providers: Array<Record<string, unknown>> };
	examples: Example[];
};
const SHOWN = ["entries", "access", "billing", "price_from", "price", "window", "max_output", "lifetime_s", "long_retention", "from_listing"] as const;

test("the worked examples are the copy this extension is tested against: version 1, 25 examples", () => {
	assert.equal(EXAMPLES.version, 1);
	assert.ok(EXAMPLES.examples.length >= 25);
});

for (const example of EXAMPLES.examples) {
	test(`worked example ${example.id} (${example.rules.join(", ")}): ${example.says}`, () => {
		// The reader gives every value of the example.
		assert.deepEqual(read(EXAMPLES.dataset, example.route, example.situation), example.values);
		// shownValues gives the values this extension reads, exactly as the example states them.
		const shown = shownValues(EXAMPLES.dataset, example.route, example.situation);
		assert.deepEqual(Object.keys(shown).sort(), [...SHOWN].sort());
		for (const field of SHOWN) assert.deepEqual(shown[field], example.values[field], field);
		// The long option with no endpoint is the reader's.
		const long = longOption(EXAMPLES.dataset, example.route);
		assert.deepEqual(long ? { value: long.value } : null, example.values.long_retention);
		assert.equal(typeof describeValues(shown), "string");
	});
}

test("the answers as the store holds them (cut to the fields the rules read) give every example's values", () => {
	const byProvider: Record<string, unknown[]> = {};
	for (const one of EXAMPLES.dataset.summaries) (byProvider[one.provider as string] ??= []).push(heldSummary(one));
	const listings: Record<string, unknown> = {};
	for (const one of EXAMPLES.dataset.listings) listings[one.provider as string] = heldListing(one);
	const piProviders = Object.fromEntries(
		EXAMPLES.dataset.pi_providers.map((one) => {
			const way = (value: unknown) => (value && typeof value === "object" ? (value as { providers: string[] }).providers : null);
			return [one.pi_provider as string, { apiKey: way(one.api_key), login: way(one.login) }];
		}),
	);
	const held = datasetOf({ providers: byProvider, listings, piProviders });
	for (const example of EXAMPLES.examples) {
		const shown = shownValues(held, example.route, example.situation);
		for (const field of SHOWN) assert.deepEqual(shown[field], example.values[field], `${example.id}: ${field}`);
	}
});
