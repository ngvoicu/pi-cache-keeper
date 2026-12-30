// Review regressions verified against readings (`ReadingsClient`, `shown.ts`, `models-overrides.ts`)
// and Pi's real `ModelConfig.load` schema validator.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelConfig } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js";
import { composeModelProvider } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js";
import { planOverrides } from "../src/models-overrides.ts";
import * as R from "../readings/index.ts";
import { publishedOverride } from "../src/published-override.ts";
import {
	accountsRoute,
	describeValues,
	lowerBounds,
	piRoute,
	shownValues,
	tierLifetimes,
	valuedModel,
} from "../src/shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pck-review-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

async function piLoads(
	file: unknown,
): Promise<{ error: string | undefined; window: (provider: string, id: string) => number | undefined }> {
	const path = join(dir, "models.json");
	writeFileSync(path, JSON.stringify(file));
	const config = await ModelConfig.load(path);
	return {
		error: config.getError(),
		window: (provider, id) =>
			composeModelProvider(provider, undefined, config, undefined)
				.getModels()
				.find((model: { id: string }) => model.id === id)?.contextWindow,
	};
}

const AT = "2026-12-01T14:00:00.000Z";
const SITUATION = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };

test("a provider shard returning 503 or malformed 200 is not saved as empty; next refresh recovers it", async () => {
	const cacheDir = mkdtempSync(join(tmpdir(), "pck-shard-retry-"));
	try {
		const snap: R.Snapshot = { contract_version: 3, dataset_version: "A", generated_at: "2026-01-01T00:00:00.000Z" };
		const meta: R.Meta = {
			...snap,
			directory: { providers: ["p"], pi_routes: [{ pi_provider: "p", api_key: ["p"], login: null }] },
		};
		let reads = 0;
		const fetcher = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/meta")) return new Response(JSON.stringify(meta), { status: 200 });
			reads++;
			if (reads === 1) return new Response("{}", { status: 503 });
			if (reads === 2) return new Response("{}", { status: 200 });
			return new Response(
				JSON.stringify({
					meta: snap,
					data: { provider: "p", readings: [summary("p/m", { window: 12_345, maxOutput: 4000 })] },
				}),
				{ status: 200 },
			);
		}) as typeof fetch;

		const client = new R.ReadingsClient({
			agentDir: cacheDir,
			fetch: fetcher,
			now: () => Date.parse(AT),
			offline: () => false,
		});
		const first = await client.ensureProviders(["p"]);
		assert.equal(first.hasProvider("p"), false, "503 is not saved as held");
		const second = await client.ensureProviders(["p"]);
		assert.equal(second.hasProvider("p"), false, "malformed 200 {} is not saved as held");
		const third = await client.ensureProviders(["p"]);
		assert.equal(third.hasProvider("p"), true);
		assert.equal(reads, 3);
		assert.equal(shownValues(third, piRoute({ provider: "p", id: "m" }, false), SITUATION).window, 12_345);
	} finally {
		rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("models.json always loads in Pi: a lifetime of 0 is omitted from models.json while kept inside the extension", async () => {
	const id = "@cf/zai-org/glm-4.7-flash";
	const data = catalogOf([
		summary(`cloudflare-workers-ai/${id}`, { window: 131_072, maxOutput: 8192, short: 0, retention: null }),
	]);
	const route = piRoute({ provider: "cloudflare-workers-ai", id }, false);
	assert.equal(tierLifetimes(data, route, AT).short, 0);

	const user = {
		providers: {
			anthropic: {
				api: "anthropic-messages",
				baseUrl: "https://fixture.invalid",
				models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }],
			},
		},
	};
	const plan = planOverrides(user, {}, [{ provider: "cloudflare-workers-ai", id }], () =>
		publishedOverride(data, route, AT),
	);
	const loaded = await piLoads(plan.file);
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.window("anthropic", "claude-opus-5-5"), 333_333);
	const override = (
		plan.file.providers as Record<string, { modelOverrides: Record<string, Record<string, unknown>> }>
	)["cloudflare-workers-ai"]!.modelOverrides[id]!;
	assert.equal(override.promptCache, undefined, "no lifetime of 0 in models.json");
	assert.equal(override.contextWindow, 131_072);

	const values = shownValues(data, route, SITUATION);
	assert.deepEqual(
		valuedModel(
			{
				contextWindow: 0,
				maxTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				promptCache: undefined as { short?: number; long?: number } | undefined,
			},
			values,
			tierLifetimes(data, route, AT),
		).promptCache,
		{ short: 0 },
	);

	for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const next = planOverrides({}, {}, [{ provider: "p", id: "m" }], () => ({
			contextWindow: bad,
			maxTokens: bad,
			promptCache: { short: bad, long: 3600 },
		}));
		assert.deepEqual(
			next.file.providers,
			{ p: { modelOverrides: { m: { promptCache: { long: 3600 } } } } },
			String(bad),
		);
		assert.equal((await piLoads(next.file)).error, undefined);
	}
});

test("a value the user set in a models[] definition is never hidden by an override, and prior extension writes are taken back", async () => {
	const user = {
		providers: {
			anthropic: {
				api: "anthropic-messages",
				baseUrl: "https://fixture.invalid",
				models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }],
			},
		},
	};
	const published = {
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		promptCache: { short: 300, long: 3600 },
	};
	const plan = planOverrides(user, {}, [{ provider: "anthropic", id: "claude-opus-5-5" }], () => published);
	const loaded = await piLoads(plan.file);
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.window("anthropic", "claude-opus-5-5"), 333_333);
	const override = (plan.file.providers as Record<string, { modelOverrides: Record<string, Record<string, unknown>> }>)
		.anthropic!.modelOverrides["claude-opus-5-5"]!;
	assert.deepEqual(Object.keys(override).sort(), ["cost", "promptCache"]);

	const earlier = structuredClone(user) as Record<string, any>;
	earlier.providers.anthropic.modelOverrides = { "claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 } };
	const again = planOverrides(
		earlier,
		{ anthropic: { "claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 } } },
		[{ provider: "anthropic", id: "claude-opus-5-5" }],
		() => published,
	);
	assert.equal((await piLoads(again.file)).window("anthropic", "claude-opus-5-5"), 333_333);
	assert.equal(again.written.anthropic?.["claude-opus-5-5"]?.contextWindow, undefined);
});

test("dated introductory price via date_range: $0.75/$3.75 in Dec 2026, $1.5/$7.5 from Jan 2027", () => {
	const gemini = summary("google/gemini-3.8-flash", {
		window: 1_000_000,
		maxOutput: 65_536,
		textRates: [
			{
				when: { date_range: { from: null, until: "2026-12-31" } },
				value: { input: 0.75, output: 3.75, cache_read: null, cache_write: {} },
			},
			{
				when: { date_range: { from: "2027-01-01", until: null } },
				value: { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: {} },
			},
		],
	});
	const data = catalogOf([gemini], { generatedAt: "2026-11-01T00:00:00.000Z" });
	const route = piRoute({ provider: "google", id: "gemini-3.8-flash" }, false);
	assert.deepEqual(shownValues(data, route, { ...SITUATION, at: "2026-12-01T12:00:00.000Z" }).price, {
		input: 0.75,
		output: 3.75,
		cache_read: null,
		cache_write: null,
	});
	assert.deepEqual(shownValues(data, route, { ...SITUATION, at: "2027-01-01T12:00:00.000Z" }).price, {
		input: 1.5,
		output: 7.5,
		cache_read: 0.15,
		cache_write: null,
	});
	assert.equal(publishedOverride(data, route, "2026-12-01T12:00:00.000Z").cost, undefined);
});

test("a lower bound is described as one: window at least 999,500", () => {
	const route = accountsRoute({ id: "claude-haiku-5-5" }, [
		{ subscription: true, answered: [], expected: "devin/claude-haiku-5-5", adds: {} },
	]);
	const bounded = catalogOf([
		summary("devin/claude-haiku-5-5", {
			access: "subscription",
			window: 999_500,
			maxOutput: 128_000,
			short: 300,
			atLeast: { window: true },
		}),
	]);
	const values = shownValues(bounded, route, SITUATION);
	assert.equal(values.window, 999_500);
	assert.match(
		describeValues(values, lowerBounds(bounded, route, values)),
		/^devin\/claude-haiku-5-5: subscription, window at least 999,500, output 128,000, /,
	);

	const exact = catalogOf([
		summary("devin/claude-haiku-5-5", { access: "subscription", window: 999_500, maxOutput: 128_000, short: 300 }),
	]);
	const ev = shownValues(exact, route, SITUATION);
	assert.match(describeValues(ev, lowerBounds(exact, route, ev)), /, window 999,500, /);
});
