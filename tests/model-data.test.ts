import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DATA_READING,
	emptyStore,
	fetchDataset,
	heldSummary,
	loadStore,
	parseAnsweredEvent,
	parseUpstreamsEvent,
	planOverrides,
	readModelsFile,
	saveStore,
	writeModelsFile,
	type DataStore,
	type Fetch,
	type Written,
} from "../model-data.ts";
import { carriedLifetime, datasetOf, defaultLifetimeMs, endpointOf, gatewayRoute, longOption, piRoute, profileOf, publishedOverride, shownValues, tierLifetimes } from "../shown.ts";
import { MOONSHOT_RETENTION, OPENAI_RETENTION, store, summary } from "./data-fixture.ts";

const EXAMPLES = JSON.parse(readFileSync(new URL("./fixtures/reading-examples.json", import.meta.url), "utf8")) as { dataset: { summaries: Array<Record<string, unknown>>; listings: Array<Record<string, unknown>> } };
const AT = "2027-01-10T06:00:00.000Z";
const held = (s: Record<string, unknown>) => datasetOf(s as unknown as DataStore);

test("models.json: the user's values are never touched, this extension's own are updated and removed again", () => {
	const user = {
		providers: {
			ollama: { baseUrl: "http://localhost:11434/v1", models: [{ id: "llama" }] },
			p: { modelOverrides: { m: { name: "Mine", contextWindow: 111 }, other: { promptCache: { long: 9 } } } },
		},
	};
	const want = (values: Record<string, Written>) => (provider: string, id: string) => values[`${provider}/${id}`] ?? {};
	const models = [{ provider: "p", id: "m" }, { provider: "p", id: "other" }, { provider: "q", id: "n" }];
	const first = planOverrides(user, {}, models, want({
		"p/m": { contextWindow: 922_000, promptCache: { short: 300 } },
		"p/other": { promptCache: { short: 300, long: 3600 } },
		"q/n": { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
	}));
	// The user's window and long lifetime stay; only the free fields are filled.
	assert.deepEqual(first.file, {
		providers: {
			ollama: user.providers.ollama,
			p: { modelOverrides: { m: { name: "Mine", contextWindow: 111, promptCache: { short: 300 } }, other: { promptCache: { long: 9, short: 300 } } } },
			q: { modelOverrides: { n: { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } } },
		},
	});
	assert.deepEqual(first.written, {
		p: { m: { promptCache: { short: 300 } }, other: { promptCache: { short: 300 } } },
		q: { n: { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } },
	});
	const keys = (changed: Array<{ provider: string; id: string }>) => changed.map((one) => `${one.provider}/${one.id}`).sort();
	assert.deepEqual(keys(first.changed), ["p/m", "p/other", "q/n"]);
	assert.equal((user.providers.p.modelOverrides.m as Record<string, unknown>).promptCache, undefined, "the object passed in is not changed");

	// Nothing new: nothing changes.
	const again = planOverrides(first.file, first.written, models, (provider, id, owned) => owned);
	assert.deepEqual(again.changed, []);
	assert.deepEqual(again.file, first.file);
	assert.deepEqual(again.written, first.written);

	// The user takes over a value this extension wrote: it is theirs from then on.
	const edited = structuredClone(first.file) as typeof first.file & { providers: { q: { modelOverrides: { n: { contextWindow: number } } } } };
	edited.providers.q.modelOverrides.n.contextWindow = 7;
	let seenOwned: Written | undefined;
	const afterEdit = planOverrides(edited, first.written, models, (provider, id, owned) => {
		if (provider === "q") seenOwned = owned;
		return provider === "q" ? { contextWindow: 9 } : owned;
	});
	assert.equal(seenOwned?.contextWindow, undefined);
	assert.deepEqual((afterEdit.file.providers as typeof edited.providers).q, { modelOverrides: { n: { contextWindow: 7 } } }, "the edited window stays, the price is no longer wanted and goes");
	assert.equal(afterEdit.written.q, undefined);

	// The data is gone, or the model is: this extension's values go, the user's and everything else stay.
	const cleared = planOverrides(first.file, first.written, [{ provider: "p", id: "m" }], () => ({}));
	assert.deepEqual(cleared.file, user);
	assert.deepEqual(cleared.written, {});
	assert.deepEqual(keys(cleared.changed), ["p/m", "p/other", "q/n"]);

	// A file without a providers key does not gain an empty one.
	assert.deepEqual(planOverrides({}, {}, models, () => ({})).file, {});
	assert.deepEqual(planOverrides({}, {}, [{ provider: "p", id: "m" }], () => ({ maxTokens: 1 })).file, { providers: { p: { modelOverrides: { m: { maxTokens: 1 } } } } });
});

test("the saved data and models.json are read and written in pi's folder, and models.json keeps its permissions; answers saved by another reading are not read", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-data-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.deepEqual(loadStore(dir), emptyStore());
		const one = summary("openai/m", { window: 1 });
		const saved: DataStore = { ...emptyStore(), checkedAt: 5, datasetVersion: "v1", generatedAt: "2027-01-01T00:00:00.000Z", reading: DATA_READING, providers: { openai: [one] }, listings: { openai: null }, written: { p: { m: { maxTokens: 2 } } } };
		saveStore(dir, saved);
		assert.deepEqual(loadStore(dir), saved);
		// A store saved by 0.11.5 or earlier holds values worked out from the answers (`reading` 5 or none): they are not
		// read; what this extension wrote into models.json and the routes are kept, and the answers are fetched again.
		const earlier = { ...saved, reading: 5, providers: { openai: { m: { window: 1 } } } };
		writeFileSync(join(dir, "cache-keeper-models.json"), JSON.stringify(earlier));
		const loaded = loadStore(dir);
		assert.equal(loaded.reading, undefined);
		assert.deepEqual(loaded.providers, {});
		assert.deepEqual(loaded.listings, {});
		assert.deepEqual(loaded.written, saved.written);
		// A summary the rules can't read is not loaded.
		writeFileSync(join(dir, "cache-keeper-models.json"), JSON.stringify({ ...saved, providers: { openai: [one, { ref: "openai/x" }] } }));
		assert.deepEqual(loadStore(dir).providers, { openai: [one] });
		writeFileSync(join(dir, "cache-keeper-models.json"), "{ cut short");
		assert.deepEqual(loadStore(dir), emptyStore());
		writeFileSync(join(dir, "cache-keeper-models.json"), JSON.stringify({ version: 2, providers: { a: {} } }));
		assert.deepEqual(loadStore(dir), emptyStore(), "another version's file is not read");

		assert.deepEqual(readModelsFile(dir), {});
		writeFileSync(join(dir, "models.json"), '{ "providers": {} }');
		chmodSync(join(dir, "models.json"), 0o600);
		writeModelsFile(dir, { providers: { p: { apiKey: "secret" } } });
		assert.equal(statSync(join(dir, "models.json")).mode & 0o777, 0o600);
		assert.deepEqual(readModelsFile(dir), { providers: { p: { apiKey: "secret" } } });
		writeFileSync(join(dir, "models.json"), '{ // a comment\n "providers": {} }');
		assert.throws(() => readModelsFile(dir));
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("providers.dev is asked once whether the dataset changed and for its match of Pi's providers, then per provider its summaries page by page and its listing; the answers are held as received, cut to what the rules read; a failure keeps the saved data", async () => {
	const calls: string[] = [];
	const MATCH = "/pi-providers?limit=200&offset=0";
	const large = EXAMPLES.dataset.summaries.find((one) => one.ref === "acme/acme-large")!;
	const pages: Record<string, unknown> = {
		"/meta": { meta: { dataset_version: "v2", generated_at: AT }, data: {} },
		[MATCH]: { meta: { dataset_version: "v2" }, next_offset: null, data: [{ pi_provider: "acme", api_key: { providers: ["acme"], match: "same_id" }, login: null }] },
		"/entries?provider=acme&limit=200&offset=0": { meta: { dataset_version: "v2" }, next_offset: 200, data: [{ ...large, extra: "not read", safe: { ...(large.safe as object), price: { source: "x", sources: [{ source: "x", tiers: [] }, { source: "y", tiers: [] }] } } }] },
		"/entries?provider=acme&limit=200&offset=200": { meta: { dataset_version: "v2" }, next_offset: null, data: [{ no: "model" }] },
		"/listings/acme": { meta: { dataset_version: "v2" }, data: { provider: "acme", basis: "documented", models: [{ id: "acme-large", entry: { provider: "acme", model: "acme-large" }, context_window: 1, max_input: null, max_output: 2, input_modalities: ["text"], reasoning: null, sources: {} }] } },
		"/entries?provider=nope&limit=200&offset=0": { meta: { dataset_version: "v2" }, next_offset: null, data: [] },
	};
	const fetchImpl: Fetch = async (url, init) => {
		calls.push(url.replace("https://providers.dev/api/v1", ""));
		assert.equal(init.headers.accept, "application/json");
		assert.equal(Object.keys(init.headers).some((name) => name.toLowerCase() === "authorization"), false, "no credentials go to providers.dev");
		const body = pages[url.replace("https://providers.dev/api/v1", "")];
		return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
	};
	const fresh = await fetchDataset(["acme", "nope"], emptyStore(), fetchImpl);
	assert.equal(fresh.downloaded, true);
	assert.equal(fresh.datasetVersion, "v2");
	assert.equal(fresh.generatedAt, AT);
	assert.equal(fresh.providers.acme.length, 1, "a summary without a model is not held");
	const one = fresh.providers.acme[0] as Record<string, unknown> & { safe: { price: { sources: unknown[] } } };
	assert.equal(one.extra, undefined, "cut to the fields the rules read");
	assert.deepEqual(one.safe.price.sources, [{ source: "x", tiers: [] }], "the safe price keeps the statement it names");
	assert.deepEqual(fresh.listings.acme, { provider: "acme", models: [{ id: "acme-large", entry: { provider: "acme", model: "acme-large" }, context_window: 1, max_input: null, max_output: 2, input_modalities: ["text"], reasoning: null }] });
	assert.deepEqual(fresh.providers.nope, [], "a provider providers.dev does not know is remembered as empty");
	assert.equal(fresh.listings.nope, null, "and without a listing");
	assert.deepEqual(calls.slice(0, 2), ["/meta", MATCH]);
	assert.deepEqual(fresh.piProviders, { acme: { apiKey: ["acme"], login: null } });
	// What is held reads as the answers do.
	const route = { kind: "pi_key", pi_provider: "acme", pi_model: "acme-large" } as const;
	const situation = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };
	assert.deepEqual(shownValues(held({ providers: fresh.providers, listings: fresh.listings, piProviders: fresh.piProviders }), route, situation).price, { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 });

	// The same dataset and every provider held: two small requests.
	const saved: DataStore = { ...emptyStore(), datasetVersion: "v2", reading: DATA_READING, providers: fresh.providers, listings: fresh.listings };
	calls.length = 0;
	const unchanged = await fetchDataset(["acme", "nope"], saved, fetchImpl);
	assert.equal(unchanged.downloaded, false);
	assert.deepEqual(calls, ["/meta", MATCH]);
	assert.deepEqual(unchanged.providers, fresh.providers);
	// A provider that is not held yet, an older dataset, or a forced refresh: download.
	assert.equal((await fetchDataset(["acme"], { ...saved, datasetVersion: "v1" }, fetchImpl)).downloaded, true);
	assert.equal((await fetchDataset(["acme"], saved, fetchImpl, { force: true })).downloaded, true);
	assert.equal((await fetchDataset(["acme", "nope"], { ...saved, listings: {} }, fetchImpl)).downloaded, true, "a listing not held");
	// Answers held by an earlier reading: downloaded again.
	assert.equal((await fetchDataset(["acme", "nope"], { ...saved, reading: 5 }, fetchImpl)).downloaded, true);
	await assert.rejects(fetchDataset(["acme", "gone"], saved, fetchImpl), /answered 404/);
	await assert.rejects(fetchDataset(["acme"], saved, async () => { throw new Error("offline"); }), /offline/);
});

test("a proxy extension's events: every model's route with the entries it named, and what answered a request; what cannot be read is not known; figures are not read", () => {
	const login = { provider: "claude-subscription", model: "claude-opus-5-5", subscription: true, entry: "claude-subscription/claude-opus-5-5" };
	const key = { provider: "anthropic", model: "claude-opus-5-5", subscription: false, entry: "anthropic/claude-opus-5-5" };
	assert.deepEqual(
		parseUpstreamsEvent({
			provider: "provimux",
			figures: { state: "held", entries: {} },
			models: {
				"claude-opus-5-5": { upstreams: [login], fallbacks: [key] },
				"gpt-6.1-sol": { upstreams: [{ provider: "openai-codex", subscription: true, extra: 1 }], fallbacks: [] },
				// One upstream that cannot be read: the model's source is not known.
				odd: { upstreams: [login, { subscription: true }] },
				// An entry that can't be read is none.
				named: { upstreams: [{ provider: "anthropic", entry: 7 }, { provider: "anthropic", entry: null }] },
				junk: "x",
			},
		}),
		{
			provider: "provimux",
			models: {
				"claude-opus-5-5": { upstreams: [login], fallbacks: [key] },
				"gpt-6.1-sol": { upstreams: [{ provider: "openai-codex", subscription: true }] },
				odd: { upstreams: [] },
				named: { upstreams: [{ provider: "anthropic", entry: null }, { provider: "anthropic", entry: null }] },
			},
		},
	);
	assert.equal(parseUpstreamsEvent({ provider: "provimux" }), undefined);
	assert.equal(parseUpstreamsEvent("x"), undefined);
	assert.deepEqual(parseAnsweredEvent({ provider: "provimux", model: "claude-opus-5-5", upstreams: [key] }), { provider: "provimux", model: "claude-opus-5-5", upstreams: [key] });
	// An empty list says this answer's route is unknown: kept, not dropped.
	assert.deepEqual(parseAnsweredEvent({ provider: "provimux", model: "claude-opus-5-5", upstreams: [] }), { provider: "provimux", model: "claude-opus-5-5", upstreams: [] });
	assert.equal(parseAnsweredEvent({ provider: "provimux", model: "claude-opus-5-5" }), undefined, "no list: not a report");
});

test("a route reaches only the entries named: Pi's own provider by providers.dev's match (none read yet: no entry, no table); a proxy's model by the entries it named, never by its name", () => {
	const at = AT;
	const situation = { input_tokens: 0, lifetime: null, service_tier: null, at };
	const data = held(store([summary("anthropic/claude-opus-5-5", { window: 1_000_000, short: 300, long: 3600 }), summary("claude-subscription/claude-opus-5-5", { window: 1_000_000, short: 3600, long: 3600, access: "subscription", piRef: null })], { piProviders: { anthropic: { apiKey: ["anthropic"], login: ["claude-subscription"] } } }));
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	assert.deepEqual(shownValues(data, piRoute(model, false), situation).entries, ["anthropic/claude-opus-5-5"]);
	assert.deepEqual(shownValues(data, piRoute(model, true), situation).entries, ["claude-subscription/claude-opus-5-5"], "Pi's login: the match's login provider, by the model's id");
	assert.deepEqual(shownValues(data, piRoute({ provider: "meta", id: "claude-opus-5-5" }, true), situation).entries, [], "a Pi provider the match does not list: no entry");
	const unmatched = held(store([summary("anthropic/claude-opus-5-5", { short: 300 })], { piProviders: {} }));
	assert.deepEqual(shownValues({ ...unmatched, pi_providers: [] }, piRoute(model, false), situation).entries, [], "the match never read: no entry, no table of this extension's");
	// Behind a proxy: the entries it named for its accounts; several, R8; none named, nothing.
	const login = { provider: "claude-subscription", subscription: true, entry: "claude-subscription/claude-opus-5-5" };
	const key = { provider: "anthropic", subscription: false, entry: "anthropic/claude-opus-5-5" };
	assert.deepEqual(shownValues(data, gatewayRoute({ id: "opus" }, [login]), situation).lifetime_s, 3600);
	const both = shownValues(data, gatewayRoute({ id: "opus" }, [login, key]), situation);
	assert.deepEqual([both.entries, both.lifetime_s], [["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"], 300], "the smallest lifetime of the two");
	assert.deepEqual(shownValues(data, gatewayRoute({ id: "claude-opus-5-5" }, [{ provider: "anthropic", subscription: false }]), situation).entries, [], "an upstream that names no entry: none, never one by the model's name");
	assert.deepEqual(shownValues(data, gatewayRoute({ id: "claude-opus-5-5" }, []), situation).window, null);
	assert.deepEqual(tierLifetimes(data, gatewayRoute({ id: "opus" }, [key]), at), { short: 300, long: 3600 });
});

test("what models.json gets: what providers.dev publishes for the model's route, whenever it is published, and nothing else; a price tier per size it publishes one at", () => {
	const at = AT;
	const tiered = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }] };
	const data = held(store([summary("anthropic/claude-sonnet-5-5", { window: 1_000_000, maxOutput: 64_000, short: 300, long: 3600, cost: tiered }), summary("anthropic/bare", {}), summary("anthropic/short-only", { short: 0, maxOutput: 8_192 })]));
	const route = (id: string) => piRoute({ provider: "anthropic", id }, false);
	assert.deepEqual(publishedOverride(data, route("claude-sonnet-5-5"), at), {
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		promptCache: { short: 300, long: 3600 },
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }] },
	});
	assert.deepEqual(publishedOverride(data, route("bare"), at), {}, "nothing published: nothing written, so Pi's own value stays");
	assert.deepEqual(publishedOverride(data, route("short-only"), at), { maxTokens: 8_192, promptCache: { short: 0 } }, "a lifetime of 0 is a value: no cache to rely on");
	assert.deepEqual(publishedOverride(data, route("no-entry"), at), {}, "no entry");
	// A price whose cache parts are not published: written with 0 for them (Pi's cost needs a number).
	const partial = held(store([{ ...summary("groq/q", { cost: { input: 0.8, output: 4, cacheRead: 0, cacheWrite: 0 } }), price_at_publication: { rates: [{ meter: "text.input", lifetime_s: null, lifetime_value: null, amount: 0.8, currency: "USD", unit: { name: "token", quantity: 1_000_000 } }, { meter: "text.output", lifetime_s: null, lifetime_value: null, amount: 4, currency: "USD", unit: { name: "token", quantity: 1_000_000 } }], next_change: null, tiers: [], service_tiers: [] } }]));
	assert.deepEqual(publishedOverride(partial, piRoute({ provider: "groq", id: "q" }, false), at).cost, { input: 0.8, output: 4, cacheRead: 0, cacheWrite: 0 });
	assert.deepEqual(shownValues(partial, piRoute({ provider: "groq", id: "q" }, false), { input_tokens: 0, lifetime: null, service_tier: null, at }).price, { input: 0.8, output: 4, cache_read: null, cache_write: null }, "and unknown in what is shown and counted");
	// The 1-hour write is counted at its own published price for a request that carries the long option (R5).
	const claude = held(store([summary("anthropic/opus", { cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, longWrite: 10 })]));
	const opus = piRoute({ provider: "anthropic", id: "opus" }, false);
	assert.equal(shownValues(claude, opus, { input_tokens: 0, lifetime: null, service_tier: null, at }).price.cache_write, 6.25);
	assert.equal(shownValues(claude, opus, { input_tokens: 0, lifetime: "1h", service_tier: null, at }).price.cache_write, 10);
});

test("the request's lifetime: read at the places the control names; its tier, its default and the long option as providers.dev states them, for the request's endpoint", () => {
	const at = AT;
	const data = held(store([summary("anthropic/c", { short: 300, long: 3600 }), summary("openai/g", { short: 1800, long: 43_200, retention: OPENAI_RETENTION }), summary("moonshotai/k", { short: 300, long: 3600, retention: MOONSHOT_RETENTION }), summary("groq/q", { short: 60, retention: null })]));
	const c = piRoute({ provider: "anthropic", id: "c" }, false);
	const g = piRoute({ provider: "openai", id: "g" }, false);
	const kimi = piRoute({ provider: "moonshotai", id: "k" }, false);
	const q = piRoute({ provider: "groq", id: "q" }, false);
	// Anthropic: cache_control.ttl of each content block.
	assert.equal(carriedLifetime(data, c, { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] }), "1h");
	assert.equal(carriedLifetime(data, c, { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] }), null, "none carried: the default stands");
	assert.equal(carriedLifetime(data, c, { system: [{ type: "text", cache_control: { ttl: "1h" } }], messages: [{ content: [{ cache_control: { ttl: "5m" } }] }] }), undefined, "two values: not one lifetime");
	// OpenAI: the conversation's prompt_cache_options.ttl, and a breakpoint's own.
	assert.equal(carriedLifetime(data, g, { prompt_cache_options: { ttl: "12h" }, input: [] }), "12h");
	assert.equal(carriedLifetime(data, g, { prompt_cache_retention: "24h", input: [] }), null, "a field the control does not name carries nothing");
	assert.equal(carriedLifetime(data, q, { prompt_cache_retention: "24h" }), null, "no control: nothing carried");
	assert.equal(carriedLifetime(data, piRoute({ provider: "none", id: "x" }, false), {}), undefined, "no entry");
	assert.deepEqual([profileOf(data, g, "12h"), profileOf(data, g, "30m"), profileOf(data, g, null), profileOf(data, g, "24h")], ["long", "short", "short", undefined]);
	assert.deepEqual([defaultLifetimeMs(data, c), defaultLifetimeMs(data, g), defaultLifetimeMs(data, q)], [300_000, 1_800_000, undefined], "row 16: the default's seconds; none stated, none");
	assert.deepEqual(tierLifetimes(data, g, at), { short: 1800, long: 43_200 });
	assert.deepEqual(tierLifetimes(data, g, at, { tier: "long", value: "24h" }), { short: 1800, long: null }, "a value no option names selects nothing");
	assert.deepEqual(tierLifetimes(data, q, at), { short: 60, long: null }, "no long option: no long lifetime");
	// Row 15: the long option, for the request's endpoint.
	const openai = { api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
	assert.equal(endpointOf(openai), "/v1/responses");
	assert.equal(endpointOf({ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }), "/v1/messages");
	assert.equal(endpointOf({ api: "anthropic-messages", baseUrl: "https://api.moonshot.ai/anthropic" }), "/anthropic/v1/messages");
	assert.equal(endpointOf({ api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1/" }), "/v1/chat/completions");
	assert.equal(endpointOf({ api: "bedrock-converse-stream", baseUrl: "https://x" }), undefined);
	assert.deepEqual(longOption(data, g, "/v1/responses"), { value: "12h", settings: [{ path: "/prompt_cache_options/ttl", scope: "request", value: "12h" }] });
	assert.equal(longOption(data, g, "/v1/chat/completions"), null, "12h holds on the Responses API only");
	assert.equal(longOption(data, g), null, "with no endpoint, only an option for every request: the reader's");
	assert.deepEqual(longOption(data, kimi, "/v1/chat/completions"), { value: "1h", settings: [{ path: "/prompt_cache_options/mode", scope: "request", value: "implicit" }, { path: "/prompt_cache_options/ttl", scope: "request", value: "1h" }] });
	assert.deepEqual(longOption(data, kimi, "/anthropic/v1/messages")?.settings.map((one) => one.path), ["/cache_control/type", "/cache_control/ttl"]);
	assert.deepEqual(longOption(data, c), { value: "1h", settings: [] });
	assert.equal(longOption(data, q), null);
});

test("a summary is cut to the fields the rules read, each as received", () => {
	const full: Record<string, unknown> = { ...summary("acme/x", { short: 300 }), canonical_id: "acme/x", api_twin: "acme/y", counted_price: {}, evaluation_count: 3 };
	const cut = heldSummary(full);
	assert.deepEqual(Object.keys(cut).sort(), ["access", "cache_lifetime", "model", "name", "pi", "price_at_publication", "price_from", "pricing", "provider", "ref", "request_controls", "safe"]);
	assert.deepEqual(cut.price_at_publication, full.price_at_publication);
	assert.deepEqual(cut.request_controls, full.request_controls);
});
