// providers.dev's match of Pi's providers (its /api/v1/pi-providers, API 1.11.0): which providers.dev providers a Pi
// model's entry is at, with an API key and with a subscription login (R1). Where the match was never read, or does not
// list a provider or a way in, there is no entry: this extension keeps no table of its own. The fixture is
// providers.dev's answer as built from its data of 2026-11-29.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { emptyStore, fetchDataset, fetchPiProviders, loadStore, saveStore, type Fetch, type PiProviderMap } from "../model-data.ts";
import { datasetOf, piRoute, shownValues } from "../shown.ts";
import { summary } from "./data-fixture.ts";

const answer = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "providers-dev-pi-providers.json"), "utf8"));
const serving = (bodies: Record<string, unknown>, calls: string[] = []): Fetch => async (url) => {
	const path = url.replace("https://providers.dev/api/v1", "");
	calls.push(path);
	const body = bodies[path];
	return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
};
const MATCH = "/pi-providers?limit=200&offset=0";
const read = (): Promise<PiProviderMap> => fetchPiProviders(serving({ [MATCH]: answer }));
const SITUATION = { input_tokens: 0, lifetime: null, service_tier: null, at: "2026-12-01T00:00:00.000Z" };
// The providers.dev providers whose entry of the model R1 reaches, where every provider has one (by the model's id).
const at = (provider: string, subscription: boolean, match: PiProviderMap | undefined) => {
	const ids = new Set([provider, ...Object.values(match ?? {}).flatMap((one) => [...(one.apiKey ?? []), ...(one.login ?? [])])]);
	const data = datasetOf({ providers: Object.fromEntries([...ids].map((id) => [id, [summary(`${id}/m`, { piRef: null })]])), listings: {}, piProviders: match });
	return shownValues(data, piRoute({ provider, id: "m" }, subscription), SITUATION).entries.map((ref) => ref.slice(0, ref.indexOf("/")));
};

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
	// Without the match: no entry (0.11.5 looked them up by Pi's id).
	for (const provider of ["kimi-coding", "qwen-token-plan", "zai-coding-cn", "zai", "minimax"]) assert.deepEqual(at(provider, false, undefined), []);
});

test("the providers covered before keep their entries: the same id, the pairs, and the logins of the table", async () => {
	const match = await read();
	for (const provider of ["anthropic", "openai", "openrouter", "google", "deepseek", "github-copilot", "meta", "xai", "mistral", "amazon-bedrock"]) assert.deepEqual(at(provider, false, match), [provider], provider);
	assert.deepEqual(at("fireworks", false, match), ["fireworks-ai"]);
	assert.deepEqual(at("together", false, match), ["togetherai"]);
	assert.deepEqual(at("vercel-ai-gateway", false, match), ["vercel"]);
	assert.deepEqual(at("ant-ling", false, match), ["bailing"]);
	// The logins, from the match only: 0.11.5's own table (anthropic, meta, openai) is gone.
	for (const [provider, login] of [
		["anthropic", ["claude-subscription"]],
		["meta", ["meta-subscription"]],
		["openai", ["openai-codex", "openai"]],
	] as const) {
		assert.deepEqual(at(provider, true, match), login, provider);
		assert.deepEqual(at(provider, true, undefined), [], `${provider}: the match not read, no entry`);
	}
	assert.deepEqual(at("openai-codex", true, match), ["openai-codex"]);
	assert.deepEqual(at("github-copilot", true, match), ["github-copilot"]);
	// A Grok login is not on providers.dev: no entry, rather than the API's.
	assert.deepEqual(at("xai", true, match), []);
	assert.deepEqual(at("radius", false, match), []);
	// A provider the match does not list (a models.json provider, a providers.dev id a proxy names), or a way in Pi
	// does not offer (a key for the Codex login): no entry.
	assert.deepEqual(at("devin", true, match), []);
	assert.deepEqual(at("my-gateway", false, match), []);
	assert.deepEqual(at("openai-codex", false, match), []);
});

test("a key that reaches either of two providers (R8): the smallest window and lifetime; the price unknown where one of them has none", async () => {
	const match = await read();
	const data = datasetOf({
		providers: {
			minimax: [summary("minimax/MiniMax-M3.1-Flash", { window: 1_000_000, short: 300, cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 }, piRef: null })],
			"minimax-coding-plan": [summary("minimax-coding-plan/MiniMax-M3.1-Flash", { window: 900_000, short: 300, piRef: null })],
		},
		listings: {},
		piProviders: match,
	});
	const shown = shownValues(data, piRoute({ provider: "minimax", id: "MiniMax-M3.1-Flash" }, false), SITUATION);
	assert.deepEqual(shown.entries, ["minimax/MiniMax-M3.1-Flash", "minimax-coding-plan/MiniMax-M3.1-Flash"]);
	assert.equal(shown.window, 900_000);
	assert.equal(shown.lifetime_s, 300);
	assert.deepEqual(shown.price, { input: null, output: null, cache_read: null, cache_write: null }, "a price one of them lacks: unknown");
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
		return match?.zai?.apiKey ?? [];
	};
	const fresh = await fetchDataset(ids, emptyStore(), serving({ "/meta": meta, [MATCH]: answer, ...entries("zai-coding-plan") }));
	assert.deepEqual(Object.keys(fresh.providers), ["zai-coding-plan"]);
	assert.equal(fresh.piProviders?.zai?.apiKey?.[0], "zai-coding-plan");
	assert.equal(fresh.piProvidersError, undefined);
	// The match can't be read: nothing saved, so no provider; something saved, so that.
	const old = serving({ "/meta": meta, ...entries("zai"), ...entries("zai-coding-plan") });
	const none = await fetchDataset(ids, emptyStore(), old);
	assert.deepEqual(Object.keys(none.providers), []);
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
		saveStore(dir, { ...emptyStore(), piProviders: match });
		assert.deepEqual(loadStore(dir).piProviders, match);
		saveStore(dir, { ...emptyStore(), piProviders: { zai: { apiKey: ["zai-coding-plan"], login: null }, bad: { apiKey: "zai", login: null }, "Bad Id": { apiKey: [], login: null } } as never });
		assert.deepEqual(loadStore(dir).piProviders, { zai: { apiKey: ["zai-coding-plan"], login: null } });
		saveStore(dir, emptyStore());
		assert.equal(loadStore(dir).piProviders, undefined);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});
