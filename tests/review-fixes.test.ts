// The review of the rewrite (cases replayed as the review recorded them): what the reading gives and what is saved.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// Pi's own reading of models.json, as Pi loads it at its start: a value its schema rejects makes it refuse the file.
import { ModelConfig } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js";
import { composeModelProvider } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js";
import { DATA_READING, emptyStore, fetchDataset, heldListing, heldSummary, planOverrides, type DataStore, type Fetch } from "../model-data.ts";
import { accountsRoute, datasetOf, describeValues, lowerBounds, piRoute, publishedOverride, shownValues, tierLifetimes, valuedModel } from "../shown.ts";
import { summary } from "./data-fixture.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "pck-review-"));
test.after(() => rmSync(dir, { recursive: true }));
/** models.json as Pi loads it: the error it gives (none: the file loads), and its window for a model. */
async function piLoads(file: unknown): Promise<{ error: string | undefined; window: (provider: string, id: string) => number | undefined }> {
	const path = join(dir, "models.json");
	writeFileSync(path, JSON.stringify(file));
	const config = await ModelConfig.load(path);
	return {
		error: config.getError(),
		window: (provider, id) => composeModelProvider(provider, undefined, config, undefined).getModels().find((model: { id: string }) => model.id === id)?.contextWindow,
	};
}

const AT = "2026-12-01T14:00:00.000Z";
const SITUATION = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };

// The review's listings replay: the listing answered 503 once, then normally. A 503 is no published "none": it is not
// saved as one, and the next ordinary refresh of the same dataset reads the listing again, which gives the window.
test("a listing that could not be read (503) is not saved as none published: the next refresh of the same dataset reads it, and the window comes back", async () => {
	let reads = 0;
	const fetcher: Fetch = async (url: string) => {
		const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as never;
		if (url.includes("/meta")) return ok({ meta: { dataset_version: "A" } });
		if (url.includes("/pi-providers")) return ok({ data: [{ pi_provider: "p", api_key: { providers: ["p"] }, login: null }], next_offset: null });
		if (url.includes("/entries")) return ok({ data: [summary("p/m")], next_offset: null, meta: { dataset_version: "A" } });
		if (reads++ === 0) return { ok: false, status: 503, json: async () => ({}) } as never;
		return ok({ data: { provider: "p", models: [{ id: "m", entry: { provider: "p", model: "m" }, max_input: 12_345, max_output: 4000 } ] } });
	};
	const saved = emptyStore();
	const first = await fetchDataset(["p"], saved, fetcher);
	assert.deepEqual(first.listings, {}, "not held: neither a listing nor none");
	const after: DataStore = { ...saved, providers: first.providers, listings: first.listings, datasetVersion: first.datasetVersion, reading: DATA_READING, checkedAt: 1 };
	const second = await fetchDataset(["p"], after, fetcher);
	assert.equal(reads, 2, "the listing is read again");
	assert.equal(second.downloaded, true);
	const recovered: DataStore = { ...after, piProviders: second.piProviders, providers: second.providers, listings: second.listings };
	assert.equal(shownValues(datasetOf(recovered), piRoute({ provider: "p", id: "m" }, false), SITUATION).window, 12_345);
	// A 404 is the answer "none published": held as none, and not read again for the same dataset.
	let missing = 0;
	const none: Fetch = async (url: string, init) => (url.includes("/listings/") ? (missing++, { ok: false, status: 404, json: async () => ({}) } as never) : fetcher(url, init));
	const held = await fetchDataset(["p"], emptyStore(), none);
	assert.deepEqual(held.listings, { p: null });
	await fetchDataset(["p"], { ...emptyStore(), providers: held.providers, listings: held.listings, datasetVersion: "A", reading: DATA_READING }, none);
	assert.equal(missing, 1);
});

// The review's schema case: providers.dev publishes 0 s for the short cache of Cloudflare's GLM 4.7 Flash (measured: no
// cache to rely on). Pi's schema takes only a lifetime above 0, and a file it rejects loses every provider in it.
test("models.json always loads in Pi: a lifetime of 0 is not written (the extension keeps it), and the file Pi loads keeps the user's provider", async () => {
	const cf = fixture("cloudflare-glm-4.7-flash.json");
	const held: DataStore = {
		...emptyStore(),
		reading: DATA_READING,
		providers: { "cloudflare-workers-ai": cf.entries.map(heldSummary) },
		listings: { "cloudflare-workers-ai": cf.listings[0] ? heldListing(cf.listings[0]) : null },
		piProviders: { "cloudflare-workers-ai": { apiKey: cf.pi_provider.api_key.providers, login: null } },
	};
	const data = datasetOf(held);
	const id = "@cf/zai-org/glm-4.7-flash";
	const route = piRoute({ provider: "cloudflare-workers-ai", id }, false);
	assert.equal(tierLifetimes(data, route, AT).short, 0, "providers.dev publishes 0 s");
	const user = { providers: { anthropic: { api: "anthropic-messages", baseUrl: "https://fixture.invalid", models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }] } } };
	const plan = planOverrides(user, {}, [{ provider: "cloudflare-workers-ai", id }], () => publishedOverride(data, route, AT));
	const loaded = await piLoads(plan.file);
	assert.equal(loaded.error, undefined, "Pi loads the file");
	assert.equal(loaded.window("anthropic", "claude-opus-5-5"), 333_333, "the user's provider is still there");
	const override = (plan.file.providers as Record<string, { modelOverrides: Record<string, Record<string, unknown>> }>)["cloudflare-workers-ai"].modelOverrides[id];
	assert.equal(override.promptCache, undefined, "no lifetime of 0 in the file");
	assert.equal(override.contextWindow, 131_072, "the other values are written");
	// Inside the extension the 0 s stays: it is shown and decided on (nothing kept warm).
	const values = shownValues(data, route, SITUATION);
	assert.deepEqual(valuedModel({ contextWindow: 0, maxTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, promptCache: undefined as { short?: number; long?: number } | undefined }, values, tierLifetimes(data, route, AT)).promptCache, { short: 0 });
	// A window, an output limit or a lifetime that is not above 0 or not a number is never written either.
	for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const next = planOverrides({}, {}, [{ provider: "p", id: "m" }], () => ({ contextWindow: bad, maxTokens: bad, promptCache: { short: bad, long: 3600 } }));
		assert.deepEqual(next.file.providers, { p: { modelOverrides: { m: { promptCache: { long: 3600 } } } } }, String(bad));
		assert.equal((await piLoads(next.file)).error, undefined);
	}
});

// The review's case: the user defines claude-opus-5-5 under providers.anthropic.models[] with a 333,333 window.
// providers.dev's 1,000,000 written as an override would hide it.
test("a value the user set in a models[] definition is the user's: no override hides it, and one written before is taken back", async () => {
	const user = { providers: { anthropic: { api: "anthropic-messages", baseUrl: "https://fixture.invalid", models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }] } } };
	const published = { contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, promptCache: { short: 300, long: 3600 } };
	const plan = planOverrides(user, {}, [{ provider: "anthropic", id: "claude-opus-5-5" }], () => published);
	const loaded = await piLoads(plan.file);
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.window("anthropic", "claude-opus-5-5"), 333_333, "the user's window stays in effect");
	const override = (plan.file.providers as Record<string, { modelOverrides: Record<string, Record<string, unknown>> }>).anthropic.modelOverrides["claude-opus-5-5"];
	assert.deepEqual(Object.keys(override).sort(), ["cost", "promptCache"], "only what the user did not set");
	// Written by an earlier version over the user's definition: taken back.
	const earlier = structuredClone(user) as Record<string, any>;
	earlier.providers.anthropic.modelOverrides = { "claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 } };
	const again = planOverrides(earlier, { anthropic: { "claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 } } }, [{ provider: "anthropic", id: "claude-opus-5-5" }], () => published);
	assert.equal((await piLoads(again.file)).window("anthropic", "claude-opus-5-5"), 333_333);
	assert.equal(again.written.anthropic["claude-opus-5-5"].contextWindow, undefined);
});

// The review's R4 case: Gemini 3.8 Flash publishes its list price ($1.5/$7.5) from 1 January 2027 and an introductory
// $0.75/$3.75 until then (pricing.introductory). The store keeps it, and 1 December 2026 reads the introductory price.
test("the introductory price before list_from: Gemini 3.8 Flash on 2026-12-01 is $0.75/$3.75, with no cache price; from 2027-01-01 the list price", () => {
	const gemini = fixture("google-gemini-3.8-flash.json");
	const kept = heldSummary(gemini.entry);
	assert.deepEqual((kept.pricing as Record<string, unknown>).introductory, { list_from: "2027-01-01", until: "2026-12-31", price_in: 0.75, price_out: 3.75 });
	const held: DataStore = { ...emptyStore(), reading: DATA_READING, providers: { google: [kept] }, listings: { google: null }, piProviders: { google: { apiKey: ["google"], login: null } } };
	const route = piRoute({ provider: "google", id: "gemini-3.8-flash" }, false);
	const december = shownValues(datasetOf(held), route, { ...SITUATION, at: "2026-12-01T12:00:00.000Z" }).price;
	assert.deepEqual(december, { input: 0.75, output: 3.75, cache_read: null, cache_write: null });
	assert.deepEqual(shownValues(datasetOf(held), route, { ...SITUATION, at: "2027-01-01T12:00:00.000Z" }).price, { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: null });
	// models.json gets the price in effect now.
	assert.deepEqual(publishedOverride(datasetOf(held), route, "2026-12-01T12:00:00.000Z").cost, { input: 0.75, output: 3.75, cacheRead: 0, cacheWrite: 0 });
});

// The review's case: devin/claude-haiku-5-5 publishes its window as a lower bound (safe.input_window.at_least: 999,500
// at least). /cache-keeper says so, and the value itself is the one used.
test("a lower bound is said as one: window at least 999,500", () => {
	const devin = fixture("devin-claude-haiku-5-5.json");
	const held: DataStore = { ...emptyStore(), reading: DATA_READING, providers: { devin: [heldSummary(devin.entry)] }, listings: { devin: null } };
	const data = datasetOf(held);
	const route = accountsRoute({ id: "claude-haiku-5-5" }, [{ subscription: true, answered: [], expected: "devin/claude-haiku-5-5", adds: {} }]);
	const values = shownValues(data, route, SITUATION);
	assert.equal(values.window, 999_500);
	assert.match(describeValues(values, lowerBounds(data, route, values)), /^devin\/claude-haiku-5-5: subscription, window at least 999,500, output 128,000, /);
	// An exact value is said as it is.
	const exact = structuredClone(devin.entry);
	exact.safe.input_window.at_least = false;
	const plain = datasetOf({ ...held, providers: { devin: [heldSummary(exact)] } });
	assert.match(describeValues(shownValues(plain, route, SITUATION), lowerBounds(plain, route, shownValues(plain, route, SITUATION))), /, window 999,500, /);
});

// The second review's listing case: the listing answers HTTP 200 with `{}` (no listing in it). Only a 404 is "none
// published": this one is not held, and the next ordinary refresh of the same dataset reads it again.
test("a listing answer that is not a listing (200 with {}) is not saved as none: it is read again and the window comes back", async () => {
	let reads = 0;
	const fetcher: Fetch = async (url: string) => {
		const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as never;
		if (url.includes("/meta")) return ok({ meta: { dataset_version: "A" } });
		if (url.includes("/pi-providers")) return ok({ data: [{ pi_provider: "p", api_key: { providers: ["p"] }, login: null }], next_offset: null });
		if (url.includes("/entries")) return ok({ data: [summary("p/m")], next_offset: null, meta: { dataset_version: "A" } });
		if (reads++ === 0) return ok({});
		return ok({ data: { provider: "p", models: [{ id: "m", entry: { provider: "p", model: "m" }, max_input: 12_345, max_output: 4000 }] } });
	};
	const first = await fetchDataset(["p"], emptyStore(), fetcher);
	assert.deepEqual(first.listings, {}, "not held");
	const after: DataStore = { ...emptyStore(), providers: first.providers, listings: first.listings, datasetVersion: "A", reading: DATA_READING, checkedAt: 1 };
	const second = await fetchDataset(["p"], after, fetcher);
	assert.equal(reads, 2);
	assert.equal(shownValues(datasetOf({ ...after, piProviders: second.piProviders, providers: second.providers, listings: second.listings }), piRoute({ provider: "p", id: "m" }, false), SITUATION).window, 12_345);
});
