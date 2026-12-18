import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readingsCachePath } from "../readings/index.ts";
import { summary as entry, wireOf } from "./data-fixture.ts";
import { dir, inWindow, lineOf, until, writeDefaults } from "./session-runtime.ts";

process.env.ANTHROPIC_API_KEY = "sk-fixture";

const MODEL = "claude-sonnet-4-6";
/** The entry publishes the 1-hour cache on Messages: Keeper writes the switch that lets Pi's long tier ask it. */
const LONG_CACHE = { supportsLongCacheRetention: true };
let dataset: { version: string; generatedAt: string; window: number | null } = {
	version: "d1",
	generatedAt: "1970-01-01T00:00:00.000Z",
	window: 400_000,
};
const asked: string[] = [];
const providersDev = (async (input: string) => {
	const url = String(input);
	asked.push(url);
	assert.ok(url.startsWith("https://providers.dev/api/v3/"), `asked ${url}`);
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	const snap = { contract_version: 3, dataset_version: dataset.version, generated_at: dataset.generatedAt };
	if (url === "https://providers.dev/api/v3/meta") {
		return json({
			...snap,
			directory: {
				providers: ["anthropic", "claude-subscription"],
				pi_routes: [{ pi_provider: "anthropic", api_key: ["anthropic"], login: ["claude-subscription"] }],
			},
		});
	}
	const prov = decodeURIComponent(url.slice("https://providers.dev/api/v3/readings/".length));
	return json({
		meta: snap,
		data: {
			provider: prov,
			readings: prov === "anthropic" ? [wireOf(entry(`anthropic/${MODEL}`, { window: dataset.window }))] : [],
		},
	});
}) as typeof fetch;

const modelsFile = () =>
	existsSync(join(dir, "models.json")) ? JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) : {};
test("a first catalog supplies the compaction threshold, and a removed window takes effect after a restart", async () => {
	writeDefaults({
		modelData: true,
		keepWarmMinutes: 0,
		compactAtPercent: 90,
		compactAtTokens: 0,
		compactBeforeExpiry: false,
	});
	globalThis.fetch = providersDev;
	const result = await inWindow(
		async (w) => {
			await until(
				() => modelsFile().providers?.anthropic?.modelOverrides?.[MODEL]?.contextWindow === 400_000,
				"the 400k override on disk",
			);
			assert.equal(w.runtime.session.model.contextWindow, 1_000_000);
			assert.ok(
				asked.some((url) => url.endsWith("/api/v3/readings/anthropic")),
				`fetched: ${asked.join(", ")}`,
			);
			assert.deepEqual(
				modelsFile().providers?.anthropic?.modelOverrides?.[MODEL],
				{ contextWindow: 400_000, compat: LONG_CACHE },
				"providers.dev's window replaces Pi's, with the cache switch its 1-hour cache sets; nothing else is published",
			);
			await w.answer();
			const menu = await w.menu();
			menu.set("Compact when the context is", "80% · this session");
			await menu.close();
			assert.match(
				lineOf(await w.status(), "compact when full") ?? "",
				/^compact when full: at 80% \(this session\) of the window: 320k of 400k tokens on anthropic\/claude-sonnet-4-6/,
			);

			// The next catalog publishes no window. The process still calculates its threshold on the 400k window.
			dataset = { version: "d2", generatedAt: "1970-01-01T00:00:01.000Z", window: null };
			assert.match(await w.refreshData(), /Restart Pi to use them$/);
			assert.deepEqual(
				modelsFile().providers?.anthropic?.modelOverrides?.[MODEL],
				{ compat: LONG_CACHE },
				"no window is pinned in models.json",
			);
			const saved = JSON.parse(readFileSync(readingsCachePath(dir), "utf8"));
			assert.equal(saved.format, 2);
			assert.equal(saved.snapshot.contract_version, 3);
			assert.equal(
				saved.providers.anthropic.body.data.readings[0].limits?.input_window,
				undefined,
				"the answer, held as received",
			);
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /320k of 400k/);
		},
		{ persisted: true, noData: true },
	);
	assert.deepEqual(result.thrown, []);
	const next = await inWindow(
		async (w) => {
			assert.match(
				lineOf(await w.status(), "compact when full") ?? "",
				/providers\.dev publishes no window for the current model, so this extension compacts nothing on it/,
			);
		},
		{ keepSavedData: true },
	);
	assert.deepEqual(next.thrown, []);
});
