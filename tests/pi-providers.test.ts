// providers.dev v2 `meta.directory.pi_routes` routing for direct Pi providers (both api_key and login sign-ins).
// Where the directory was never loaded or omits a provider/sign-in, there is no entry: zero hardcoded table.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as R from "../readings/index.ts";
import { piRoute, piRouteProviders, shownValues } from "../shown.ts";
import { catalogOf, summary, type PiProviderMatch } from "./data-fixture.ts";

// Convert the committed Pi provider mapping snapshot into v2 `PiProviderMatch` (`meta.directory.pi_routes`).
const rawAnswer = JSON.parse(
	readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "providers-dev-pi-providers.json"), "utf8"),
) as {
	data: Array<{
		pi_provider: string;
		api_key: { providers: string[] } | null;
		login: { providers: string[] } | null;
	}>;
};
const MATCH: PiProviderMatch = Object.fromEntries(
	rawAnswer.data.map((row) => [
		row.pi_provider,
		{ apiKey: row.api_key ? row.api_key.providers : null, login: row.login ? row.login.providers : null },
	]),
);
const SITUATION = { input_tokens: 0, lifetime: null, service_tier: null, at: "2026-12-01T00:00:00.000Z" };

const at = (provider: string, subscription: boolean, match: PiProviderMatch | undefined) => {
	if (!match)
		return shownValues(
			R.createReadingsCatalog(null, [], true),
			piRoute({ provider, id: "m" }, subscription),
			SITUATION,
		).entries;
	const ids = new Set([
		provider,
		...Object.values(match).flatMap((one) => [...(one.apiKey ?? []), ...(one.login ?? [])]),
	]);
	const snap: R.Snapshot = {
		contract_version: 2,
		dataset_version: "fixture",
		generated_at: "1970-01-01T00:00:00.000Z",
	};
	const meta: R.Meta = {
		...snap,
		directory: {
			providers: [...ids].sort(),
			pi_routes: Object.entries(match).map(([pi_provider, m]) => ({
				pi_provider,
				api_key: m.apiKey,
				login: m.login,
			})),
		},
	};
	const shards: R.ProviderReadings[] = [...ids].map((id) => ({
		provider: id,
		listing: null,
		readings: [summary(`${id}/m`, { piRef: null })],
	}));
	const data = R.createReadingsCatalog(meta, shards, true);
	return shownValues(data, piRoute({ provider, id: "m" }, subscription), SITUATION).entries.map((ref) =>
		ref.slice(0, ref.indexOf("/")),
	);
};

test("directory pi_routes holds all Pi catalog providers and distinguishes null vs empty list", () => {
	assert.equal(Object.keys(MATCH).length, 43);
	const data = catalogOf([], { piProviders: MATCH });
	assert.deepEqual(piRouteProviders(data, "openai-codex", false), null);
	assert.deepEqual(piRouteProviders(data, "openai-codex", true), ["openai-codex"]);
	assert.deepEqual(piRouteProviders(data, "radius", false), []);
	assert.deepEqual(piRouteProviders(data, "radius", true), null);
	assert.deepEqual(piRouteProviders(data, "xai", false), ["xai"]);
	assert.deepEqual(piRouteProviders(data, "xai", true), []);
});

test("Pi providers mapped to distinct or multiple providers.dev providers resolve exclusively through directory pi_routes", () => {
	assert.deepEqual(at("kimi-coding", false, MATCH), ["kimi-code-plan-cn"]);
	assert.deepEqual(at("kimi-coding", true, MATCH), ["kimi-code-plan-cn"]);
	assert.deepEqual(at("qwen-token-plan", false, MATCH), ["alibaba-token-plan"]);
	assert.deepEqual(at("qwen-token-plan-cn", false, MATCH), ["alibaba-token-plan-cn"]);
	assert.deepEqual(at("qwen-token-plan-individual", false, MATCH), ["alibaba-token-plan"]);
	assert.deepEqual(at("qwen-token-plan-individual-cn", false, MATCH), ["alibaba-token-plan-cn"]);
	assert.deepEqual(at("zai-coding-cn", false, MATCH), ["zhipuai-coding-plan"]);
	assert.deepEqual(at("zai", false, MATCH), ["zai-coding-plan"]);
	assert.deepEqual(at("minimax", false, MATCH), ["minimax", "minimax-coding-plan"]);
	assert.deepEqual(at("minimax-cn", false, MATCH), ["minimax-cn", "minimax-cn-coding-plan"]);
	for (const provider of ["kimi-coding", "qwen-token-plan", "zai-coding-cn", "zai", "minimax"]) {
		assert.deepEqual(at(provider, false, undefined), []);
	}
});

test("same-id, aliased, and subscription login routes resolve strictly from meta.directory.pi_routes", () => {
	for (const provider of [
		"anthropic",
		"openai",
		"openrouter",
		"google",
		"deepseek",
		"github-copilot",
		"meta",
		"xai",
		"mistral",
		"amazon-bedrock",
	]) {
		assert.deepEqual(at(provider, false, MATCH), [provider], provider);
	}
	assert.deepEqual(at("fireworks", false, MATCH), ["fireworks-ai"]);
	assert.deepEqual(at("together", false, MATCH), ["togetherai"]);
	assert.deepEqual(at("vercel-ai-gateway", false, MATCH), ["vercel"]);
	assert.deepEqual(at("ant-ling", false, MATCH), ["bailing"]);
	for (const [provider, login] of [
		["anthropic", ["claude-subscription"]],
		["meta", ["meta-subscription"]],
		["openai", ["openai-codex", "openai"]],
	] as const) {
		assert.deepEqual(at(provider, true, MATCH), login, provider);
		assert.deepEqual(at(provider, true, undefined), []);
	}
	assert.deepEqual(at("openai-codex", true, MATCH), ["openai-codex"]);
	assert.deepEqual(at("github-copilot", true, MATCH), ["github-copilot"]);
	assert.deepEqual(at("xai", true, MATCH), []);
	assert.deepEqual(at("radius", false, MATCH), []);
	assert.deepEqual(at("devin", true, MATCH), []);
	assert.deepEqual(at("my-gateway", false, MATCH), []);
	assert.deepEqual(at("openai-codex", false, MATCH), []);
});

test("a key reaching two providers takes smallest window and lifetime; price is unknown when one lacks a price", () => {
	const data = catalogOf(
		[
			summary("minimax/MiniMax-M3.1-Flash", {
				window: 1_000_000,
				short: 300,
				cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
				piRef: null,
			}),
			summary("minimax-coding-plan/MiniMax-M3.1-Flash", { window: 900_000, short: 300, piRef: null }),
		],
		{ piProviders: MATCH },
	);
	const shown = shownValues(data, piRoute({ provider: "minimax", id: "MiniMax-M3.1-Flash" }, false), SITUATION);
	assert.deepEqual(shown.entries, ["minimax/MiniMax-M3.1-Flash", "minimax-coding-plan/MiniMax-M3.1-Flash"]);
	assert.equal(shown.window, 900_000);
	assert.equal(shown.lifetime_s, 300);
	assert.deepEqual(shown.price, { input: null, output: null, cache_read: null, cache_write: null });
});

test("v2 meta validation rejects malformed pi_routes and ReadingsClient persists valid pi_routes to disk", async () => {
	assert.throws(() =>
		R.parseMeta({
			contract_version: 2,
			dataset_version: "d1",
			generated_at: "2026-12-01T00:00:00.000Z",
			directory: {
				providers: ["zai-coding-plan"],
				pi_routes: [{ pi_provider: "zai", api_key: ["Bad Id"], login: null }],
			},
		}),
	);
	const dir = mkdtempSync(join(tmpdir(), "pck-match-"));
	try {
		const snap: R.Snapshot = { contract_version: 2, dataset_version: "d1", generated_at: "2026-12-01T00:00:00.000Z" };
		const meta: R.Meta = {
			...snap,
			directory: {
				providers: ["zai-coding-plan"],
				pi_routes: [{ pi_provider: "zai", api_key: ["zai-coding-plan"], login: null }],
			},
		};
		const fetchImpl = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/meta")) return new Response(JSON.stringify(meta), { status: 200 });
			return new Response(
				JSON.stringify({ meta: snap, data: { provider: "zai-coding-plan", listing: null, readings: [] } }),
				{ status: 200 },
			);
		}) as typeof fetch;
		const client = new R.ReadingsClient({
			agentDir: dir,
			fetch: fetchImpl,
			now: () => Date.parse(snap.generated_at),
			offline: () => false,
		});
		await client.ensureProviders(["zai-coding-plan"]);
		const reloaded = new R.ReadingsClient({
			agentDir: dir,
			offline: () => true,
			now: () => Date.parse(snap.generated_at),
		});
		assert.deepEqual(piRouteProviders(reloaded.getCatalog(), "zai", false), ["zai-coding-plan"]);
		assert.deepEqual(piRouteProviders(reloaded.getCatalog(), "zai", true), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
