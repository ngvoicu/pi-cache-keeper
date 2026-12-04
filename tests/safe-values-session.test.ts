import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { summary as entry } from "./data-fixture.ts";
import { dir, inWindow, lineOf, until, writeDefaults } from "./session-runtime.ts";

process.env.ANTHROPIC_API_KEY = "sk-fixture";

const MODEL = "claude-sonnet-4-6";
let dataset: { version: string; window: number | null } = { version: "d1", window: 400_000 };
const asked: string[] = [];
const providersDev = (async (input: string) => {
	const url = String(input);
	asked.push(url);
	assert.ok(url.startsWith("https://providers.dev/api/v1/"), `asked ${url}`);
	const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	if (url.endsWith("/meta")) return json({ meta: { dataset_version: dataset.version }, data: {} });
	if (url.includes("/pi-providers")) return json({ meta: { dataset_version: dataset.version }, next_offset: null, data: [{ pi_provider: "anthropic", api_key: { providers: ["anthropic"] }, login: { providers: ["claude-subscription"] } }] });
	if (url.includes("/listings/")) return new Response("{}", { status: 404 });
	const provider = new URL(url).searchParams.get("provider");
	return json({ meta: { dataset_version: dataset.version }, next_offset: null, data: provider === "anthropic" ? [entry(`anthropic/${MODEL}`, { window: dataset.window })] : [] });
}) as typeof fetch;

const modelsFile = () => (existsSync(join(dir, "models.json")) ? JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) : {});
test("a first catalog supplies the compaction threshold, and a removed window takes effect after a restart", async () => {
	writeDefaults({ modelData: true, keepWarmMinutes: 0, compactAtPercent: 90, compactAtTokens: 0, compactBeforeExpiry: false });
	globalThis.fetch = providersDev;
	const result = await inWindow(
		async (w) => {
			await until(() => modelsFile().providers?.anthropic?.modelOverrides?.[MODEL]?.contextWindow === 400_000, "the 400k override on disk");
			assert.equal(w.runtime.session.model.contextWindow, 1_000_000);
			assert.ok(asked.some((url) => url.includes("/entries?provider=anthropic")), `fetched: ${asked.join(", ")}`);
			assert.deepEqual(modelsFile().providers?.anthropic?.modelOverrides?.[MODEL], { contextWindow: 400_000 }, "providers.dev's window replaces Pi's; nothing else is published");
			await w.answer();
			const menu = await w.menu();
			menu.set("Compact when the context is", "80% · this session");
			await menu.close();
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /^compact when full: at 80% \(this session\) of the window: 320k of 400k tokens on anthropic\/claude-sonnet-4-6/);

			// The next catalog publishes no window. The process still calculates its threshold on the 400k window.
			dataset = { version: "d2", window: null };
			assert.match(await w.refreshData(), /Restart Pi to use them$/);
			assert.equal(modelsFile().providers?.anthropic?.modelOverrides?.[MODEL], undefined, "no window is pinned in models.json");
			const store = JSON.parse(readFileSync(join(dir, "cache-keeper-models.json"), "utf8"));
			assert.equal(store.reading, 7);
			assert.equal(store.providers.anthropic[0].safe.input_window.value, null, "the answer, held as received");
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /320k of 400k/);
		},
		{ persisted: true, noData: true },
	);
	assert.deepEqual(result.thrown, []);
	const next = await inWindow(
		async (w) => {
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /providers\.dev publishes no window for the current model, so this extension compacts nothing on it/);
		},
		{ keepSavedData: true },
	);
	assert.deepEqual(next.thrown, []);
});
