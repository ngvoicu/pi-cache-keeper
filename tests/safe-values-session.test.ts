// providers.dev's values in Pi's real session runtime, with settings per session: the window providers.dev publishes is
// written into models.json in place of Pi's, and is the one a session's own compactAtPercent is taken of; once
// providers.dev no longer publishes it, the extension's earlier write is taken back, and the session's setting applies to
// Pi's own window again.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { summary as entry } from "./data-fixture.ts";
import { dir, inWindow, lineOf, until, writeDefaults, type Any } from "./session-runtime.ts";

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
// The refresh is taken up by Pi once it has read models.json again and the extension has selected the session's model
// anew: then the session's model has the window. That takes real I/O, so no fixed number of turns of the event loop.
const windowIs = (w: { runtime: Any }, tokens: number) => () => w.runtime.session.model?.contextWindow === tokens;

test("a session's own compactAtPercent is taken of the window providers.dev publishes, written into models.json; once it publishes none, the extension's write is taken back and the session's setting holds on Pi's window", async () => {
	writeDefaults({ modelData: true, keepWarmMinutes: 0, compactAtPercent: 90, compactAtTokens: 0, compactBeforeExpiry: false });
	globalThis.fetch = providersDev;
	const result = await inWindow(
		async (w) => {
			await until(windowIs(w, 400_000), "the session's model to carry the 400k window");
			assert.ok(asked.some((url) => url.includes("/entries?provider=anthropic")), `fetched: ${asked.join(", ")}`);
			assert.deepEqual(modelsFile().providers?.anthropic?.modelOverrides?.[MODEL], { contextWindow: 400_000 }, "providers.dev's window replaces Pi's; nothing else is published");
			await w.answer();
			const menu = await w.menu();
			menu.set("Compact when the context is", "80% · this session");
			await menu.close();
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /^compact when full: at 80% \(this session\) of the window: 320k of 400k tokens on anthropic\/claude-sonnet-4-6/);

			// The next dataset publishes no window: the extension's own earlier value is taken out of models.json, so Pi's
			// window is back for Pi; the extension's own compaction has no window to count from.
			dataset = { version: "d2", window: null };
			const runner: Any = w.runtime.session.extensionRunner;
			await runner.getCommand("cache-keeper-refresh").handler("", runner.createCommandContext());
			await until(windowIs(w, 1_000_000), "the session's model to carry Pi's own 1000k window again");
			assert.equal(modelsFile().providers?.anthropic?.modelOverrides?.[MODEL], undefined, "no window is pinned in models.json");
			const store = JSON.parse(readFileSync(join(dir, "cache-keeper-models.json"), "utf8"));
			assert.equal(store.reading, 7);
			assert.equal(store.providers.anthropic[0].safe.input_window.value, null, "the answer, held as received");
			assert.match(lineOf(await w.status(), "compact when full") ?? "", /^compact when full: at 80% \(this session\) of the window, but providers\.dev publishes no window for the current model, so this extension compacts nothing on it/);
		},
		{ persisted: true, noData: true },
	);
	assert.deepEqual(result.thrown, []);
});
