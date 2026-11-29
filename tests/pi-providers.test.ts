// providers.dev's match of Pi's providers (its /api/v1/pi-providers, API 1.11.0): which providers.dev providers a Pi
// model is looked up at, with an API key and with a subscription login; this extension's own table where the match
// was never read. The fixture is providers.dev's answer as built from its data of 2026-11-29.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	emptyStore,
	fetchDataset,
	fetchPiProviders,
	findFacts,
	loadStore,
	lookupsFor,
	providerNote,
	providersOf,
	saveStore,
	type Fetch,
	type PiProviderMap,
} from "../model-data.ts";

const answer = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "providers-dev-pi-providers.json"), "utf8"));
const serving = (bodies: Record<string, unknown>, calls: string[] = []): Fetch => async (url) => {
	const path = url.replace("https://providers.dev/api/v1", "");
	calls.push(path);
	const body = bodies[path];
	return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
};
const MATCH = "/pi-providers?limit=200&offset=0";
const read = (): Promise<PiProviderMap> => fetchPiProviders(serving({ [MATCH]: answer }));
const at = (provider: string, subscription: boolean, match: PiProviderMap | undefined) => lookupsFor({ provider, id: "m" }, { subscription }, match).map((one) => one.provider);

test("the match is read whole: every provider of Pi's catalog, each way in as a list of ids, or none", async () => {
	const match = await read();
	assert.equal(Object.keys(match).length, 43);
	assert.deepEqual(match["openai-codex"], { apiKey: null, login: ["openai-codex"] });
	assert.deepEqual(match.radius, { apiKey: [], login: null });
	assert.deepEqual(match.xai, { apiKey: ["xai"], login: [] });
});

test("the five Pi providers providers.dev has no provider of the same id for, and the two whose id is not the provider they are", async () => {
	const match = await read();
	// Not covered before: looked up by Pi's id, they found nothing.
	assert.deepEqual(at("kimi-coding", false, match), ["kimi-code-plan-cn"]);
	assert.deepEqual(at("kimi-coding", true, match), ["kimi-code-plan-cn"]);
	assert.deepEqual(at("qwen-token-plan", false, match), ["alibaba-token-plan"]);
	assert.deepEqual(at("qwen-token-plan-cn", false, match), ["alibaba-token-plan-cn"]);
	assert.deepEqual(at("qwen-token-plan-individual", false, match), ["alibaba-token-plan"]);
	assert.deepEqual(at("qwen-token-plan-individual-cn", false, match), ["alibaba-token-plan-cn"]);
	assert.deepEqual(at("zai-coding-cn", false, match), ["zhipuai-coding-plan"]);
	// Found the wrong entry before: Pi's zai is Z.AI's coding endpoint; Pi's minimax takes either MiniMax key.
	assert.deepEqual(at("zai", false, match), ["zai-coding-plan"]);
	assert.deepEqual(at("minimax", false, match), ["minimax", "minimax-coding-plan"]);
	assert.deepEqual(at("minimax-cn", false, match), ["minimax-cn", "minimax-cn-coding-plan"]);
	// Without the match, by Pi's id, as before.
	for (const provider of ["kimi-coding", "qwen-token-plan", "zai-coding-cn", "zai", "minimax"]) assert.deepEqual(at(provider, false, undefined), [provider]);
});

test("the providers covered before keep their entries: the same id, the pairs, and the logins of the table", async () => {
	const match = await read();
	for (const provider of ["anthropic", "openai", "openrouter", "google", "deepseek", "github-copilot", "meta", "xai", "mistral", "amazon-bedrock"]) assert.deepEqual(at(provider, false, match), [provider], provider);
	assert.deepEqual(at("fireworks", false, match), ["fireworks-ai"]);
	assert.deepEqual(at("together", false, match), ["togetherai"]);
	assert.deepEqual(at("vercel-ai-gateway", false, match), ["vercel"]);
	assert.deepEqual(at("ant-ling", false, match), ["bailing"]);
	// The logins: the built-in table's three, the same from the match; and the ones it did not have.
	for (const [provider, login] of [
		["anthropic", ["claude-subscription"]],
		["meta", ["meta-subscription"]],
		["openai", ["openai-codex", "openai"]],
	] as const) {
		assert.deepEqual(at(provider, true, match), login, provider);
		assert.deepEqual(at(provider, true, undefined), login, `${provider}, table`);
	}
	assert.deepEqual(at("openai-codex", true, match), ["openai-codex"]);
	assert.deepEqual(at("github-copilot", true, match), ["github-copilot"]);
	// A Grok login is not on providers.dev: no entry, rather than the API's (the table looked up xai).
	assert.deepEqual(at("xai", true, match), []);
	assert.deepEqual(at("xai", true, undefined), ["xai"]);
	assert.deepEqual(at("radius", false, match), []);
	// Not known whether a login or a key: both.
	assert.deepEqual(lookupsFor({ provider: "anthropic", id: "m" }, { upstreams: [{ provider: "anthropic" }] }, match).map((one) => one.provider), ["claude-subscription", "anthropic"]);
	// A provider the match does not list (a models.json provider, a providers.dev id a proxy names): the table's answer.
	assert.deepEqual(providersOf("devin", true, match), { providers: ["devin"], from: "unlisted" });
	assert.deepEqual(providersOf("my-gateway", false, match), { providers: ["my-gateway"], from: "unlisted" });
	// A way in Pi does not offer (a key for the Codex login): the table's answer too.
	assert.deepEqual(providersOf("openai-codex", false, match), { providers: ["openai-codex"], from: "unlisted" });
});

test("a key that reaches either of two providers: the values they share, or the smaller", async () => {
	const match = await read();
	const providers = {
		minimax: { "MiniMax-M3.1-Flash": { window: 1_000_000, short: 300, cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 } } },
		"minimax-coding-plan": { "MiniMax-M3.1-Flash": { window: 1_000_000, short: 300 } },
	};
	const found = findFacts(lookupsFor({ provider: "minimax", id: "MiniMax-M3.1-Flash" }, { subscription: false }, match), providers);
	assert.deepEqual(found.refs, ["minimax/MiniMax-M3.1-Flash", "minimax-coding-plan/MiniMax-M3.1-Flash"]);
	assert.equal(found.facts.window, 1_000_000);
	assert.equal(found.facts.short, 300);
	assert.equal(found.facts.cost, undefined, "a price one of them lacks is not used");
	assert.deepEqual(found.unsure, ["price"]);
});

test("what /cache-keeper says of the provider a model is looked up at", async () => {
	const match = await read();
	assert.equal(providerNote("zai", false, match), "Pi's zai with an API key is zai-coding-plan on providers.dev");
	assert.equal(providerNote("anthropic", true, match), "Pi's anthropic with a subscription login is claude-subscription on providers.dev");
	assert.equal(providerNote("minimax", false, match), "Pi's minimax with an API key is minimax or minimax-coding-plan on providers.dev (one of them; which one is not known, so the values they share, or the smaller, are used)");
	assert.equal(providerNote("radius", false, match), "Pi's radius with an API key is not on providers.dev");
	assert.equal(providerNote("anthropic", true, undefined), "Pi's anthropic with a subscription login is looked up as claude-subscription (this extension's own table: providers.dev's match of Pi's providers has not been read yet)");
	assert.equal(providerNote("my-gateway", false, match), "Pi's my-gateway with an API key is looked up as my-gateway: providers.dev's match of Pi's providers does not list it");
});

test("reading the match: an item that can't be read is left out, a list without any is not the match, pages are followed", async () => {
	const page = (data: unknown[], next: number | null) => ({ meta: {}, next_offset: next, data });
	const calls: string[] = [];
	const map = await fetchPiProviders(
		serving(
			{
				[MATCH]: page([{ pi_provider: "zai", api_key: { providers: ["zai-coding-plan"] }, login: null }, { pi_provider: "Bad Id", api_key: null, login: null }, { pi_provider: "odd", api_key: { providers: ["x\u001b"] }, login: null }, "no"], 1),
				"/pi-providers?limit=200&offset=1": page([{ pi_provider: "kimi-coding", api_key: { providers: ["kimi-code-plan-cn"] }, login: { providers: ["kimi-code-plan-cn"] } }], null),
			},
			calls,
		),
	);
	assert.deepEqual(map, { zai: { apiKey: ["zai-coding-plan"], login: null }, "kimi-coding": { apiKey: ["kimi-code-plan-cn"], login: ["kimi-code-plan-cn"] } });
	assert.equal(calls.length, 2);
	await assert.rejects(fetchPiProviders(serving({ [MATCH]: page([], null) })), /listed none of Pi's providers/);
	await assert.rejects(fetchPiProviders(serving({})), /answered 404/);
	await assert.rejects(fetchPiProviders(serving({ [MATCH]: { data: "no" } })), /without a list/);
});

test("the match comes with the dataset; when it can't be read, the saved one decides what is fetched, and the data is fetched as usual", async () => {
	const meta = { meta: { dataset_version: "v1" }, data: {} };
	const entries = (provider: string) => ({ [`/entries?provider=${provider}&limit=200&offset=0`]: { meta: {}, next_offset: null, data: [] } });
	const asked: Array<PiProviderMap | undefined> = [];
	const ids = (match: PiProviderMap | undefined) => {
		asked.push(match);
		return lookupsFor({ provider: "zai", id: "glm-5.4" }, { subscription: false }, match).map((one) => one.provider);
	};
	const fresh = await fetchDataset(ids, emptyStore(), serving({ "/meta": meta, [MATCH]: answer, ...entries("zai-coding-plan") }));
	assert.deepEqual(Object.keys(fresh.providers), ["zai-coding-plan"]);
	assert.equal(fresh.piProviders?.zai?.apiKey?.[0], "zai-coding-plan");
	assert.equal(fresh.piProvidersError, undefined);
	// An older providers.dev (no such path): nothing saved, so the table; something saved, so that.
	const old = serving({ "/meta": meta, ...entries("zai"), ...entries("zai-coding-plan") });
	const none = await fetchDataset(ids, emptyStore(), old);
	assert.deepEqual(Object.keys(none.providers), ["zai"]);
	assert.equal(none.piProviders, undefined);
	assert.match(none.piProvidersError ?? "", /answered 404/);
	const kept = await fetchDataset(ids, { ...emptyStore(), piProviders: fresh.piProviders }, old);
	assert.deepEqual(Object.keys(kept.providers), ["zai-coding-plan"]);
	assert.equal(asked.at(-1), fresh.piProviders);
	// Offline: nothing at all, as before.
	await assert.rejects(fetchDataset(ids, emptyStore(), async () => { throw new Error("offline"); }), /offline/);
});

test("the match is saved with the data and loaded again; one saved wrong is read as far as it reads", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-match-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const match = await read();
		saveStore({ ...emptyStore(), piProviders: match });
		assert.deepEqual(loadStore().piProviders, match);
		saveStore({ ...emptyStore(), piProviders: { zai: { apiKey: ["zai-coding-plan"], login: null }, bad: { apiKey: "zai", login: null }, "Bad Id": { apiKey: [], login: null } } as never });
		assert.deepEqual(loadStore().piProviders, { zai: { apiKey: ["zai-coding-plan"], login: null } });
		saveStore(emptyStore());
		assert.equal(loadStore().piProviders, undefined);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});
