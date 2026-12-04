// The review of the rewrite, its cases with the model data: the record of what this extension wrote into models.json,
// shared by every Pi window; turning model data off and on in the settings menu. The harness is model-data-flow's.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Settings, models.json and the saved data are read from the agent directory, so it is set before the extension loads.
const dir = mkdtempSync(join(tmpdir(), "pck-review-data-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
const storePath = join(dir, "cache-keeper-models.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
const { default: cacheKeeper } = await import("../index.ts");
const { resetProcessModelData, summary, OPENAI_RETENTION } = await import("./data-fixture.ts");
const { DATA_READING } = await import("../model-data.ts");

interface FakeModel {
	provider: string;
	id: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	promptCache?: { short?: number; long?: number };
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
const priced = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
// pi's models before any override, as its catalog and the proxy extension give them.
const catalog: FakeModel[] = [
	{ provider: "openai-codex", id: "gpt-6.1-sol", baseUrl: "https://chatgpt.com/backend-api", contextWindow: 500_000, maxTokens: 128_000, cost: priced },
	{ provider: "anthropic", id: "claude-opus-5-5", baseUrl: "https://api.anthropic.com", contextWindow: 1_000_000, maxTokens: 128_000, promptCache: { short: 300, long: 3600 }, cost: priced },
	{ provider: "provimux", id: "gpt-6.1-sol", baseUrl: "http://127.0.0.1:18517/backend-api/", contextWindow: 500_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "claude-opus-5-5", baseUrl: "http://127.0.0.1:18517/backend-api/", contextWindow: 1_000_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "devin/claude-opus-5-5", baseUrl: "http://127.0.0.1:18517/backend-api/", contextWindow: 1_000_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "devin/swe-2", baseUrl: "http://127.0.0.1:18517/backend-api/", contextWindow: 262_000, maxTokens: 128_000, cost: priced },
];

// What providers.dev publishes (the API's shape, cut to what is read): the Claude login an hour on both tiers, counted
// at the API list price; the API key 5 minutes and an hour; the Codex login 5 minutes, no long tier; OpenAI's key 30
// minutes and 12 hours; Devin's login 5 minutes at a reference price; SWE-2 with a window only and no per-token price.
const ENTRIES = [
	summary("anthropic/claude-opus-5-5", { window: 1_000_000, maxOutput: 128_000, short: 300, long: 3600, cost: priced }),
	summary("claude-subscription/claude-opus-5-5", { window: 1_000_000, maxOutput: 128_000, short: 3600, long: 3600, cost: priced, access: "subscription", billing: "reference", priceFrom: "anthropic/claude-opus-5-5", piRef: null }),
	summary("openai-codex/gpt-6.1-sol", { window: 922_000, short: 300, cost: priced, access: "subscription", billing: "reference", priceFrom: "openai/gpt-6.1-sol", retention: null }),
	summary("openai/gpt-6.1-sol", { window: 922_000, maxOutput: 128_000, short: 1800, long: 43_200, cost: priced, retention: OPENAI_RETENTION }),
	summary("devin/claude-opus-5-5", { window: 1_000_000, short: 300, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, access: "subscription", billing: "reference", priceFrom: "anthropic/claude-opus-5-5", piRef: null, retention: null }),
	summary("devin/swe-2", { window: 300_499, access: "subscription", billing: "not_applicable", piRef: null, retention: null }),
];
// providers.dev's match of Pi's providers.
const way = (providers: string[] | null) => (providers === null ? null : { providers, match: "fixture" });
const MATCH = {
	meta: { dataset_version: "d1" },
	next_offset: null,
	data: [
		{ pi_provider: "anthropic", api_key: way(["anthropic"]), login: way(["claude-subscription"]) },
		{ pi_provider: "openai-codex", api_key: null, login: way(["openai-codex"]) },
		{ pi_provider: "openai", api_key: way(["openai"]), login: way(["openai-codex", "openai"]) },
		{ pi_provider: "zai", api_key: way(["zai-coding-plan"]), login: null },
		{ pi_provider: "minimax", api_key: way(["minimax", "minimax-coding-plan"]), login: null },
		{ pi_provider: "radius", api_key: way([]), login: null },
	],
};

// What a proxy extension says about its models: the entries its gateway named, the logins first, API keys when they fail.
const login = (entry: string) => ({ provider: entry.slice(0, entry.indexOf("/")), model: entry.slice(entry.indexOf("/") + 1), subscription: true, entry });
const key = (entry: string) => ({ provider: entry.slice(0, entry.indexOf("/")), model: entry.slice(entry.indexOf("/") + 1), subscription: false, entry });
const ROUTES = {
	provider: "provimux",
	models: {
		"gpt-6.1-sol": { upstreams: [login("openai-codex/gpt-6.1-sol")], fallbacks: [key("openai/gpt-6.1-sol")] },
		"claude-opus-5-5": { upstreams: [login("claude-subscription/claude-opus-5-5")] },
		"devin/claude-opus-5-5": { upstreams: [login("devin/claude-opus-5-5")] },
		"devin/swe-2": { upstreams: [login("devin/swe-2")] },
	},
};
// And a gateway that names no entry (plain CLIProxyAPI, or a pi-provimux that does not say).
const UNNAMED = { provider: "provimux", models: { "gpt-6.1-sol": { upstreams: [{ provider: "openai-codex", subscription: true }] } } };

function harness(options: { online?: boolean; extension?: typeof cacheKeeper; piProviders?: unknown | null } = {}) {
	const state = { online: options.online ?? true, idle: true };
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const requests: Array<{ url: string; headers: Record<string, string> }> = [];
	const selected: string[] = [];
	const refreshed: string[][] = [];

	// What pi does with models.json: an override replaces a field, and the parts of promptCache and cost merge.
	const effective = (): FakeModel[] => {
		let file: { providers?: Record<string, { modelOverrides?: Record<string, Partial<FakeModel>> }> } = {};
		try {
			file = JSON.parse(readFileSync(modelsPath, "utf8"));
		} catch {
			// No models.json, or one pi reads and JSON.parse does not.
		}
		return catalog.map((model) => {
			const override = file.providers?.[model.provider]?.modelOverrides?.[model.id] ?? {};
			return { ...model, ...override, promptCache: override.promptCache ? { ...model.promptCache, ...override.promptCache } : model.promptCache, cost: { ...model.cost, ...override.cost } };
		});
	};
	let registered = effective();
	const branch: unknown[] = [];
	let current: FakeModel | undefined = registered.find((model) => model.provider === "provimux" && model.id === "gpt-6.1-sol");

	globalThis.fetch = (async (input: string, init: { headers: Record<string, string> }) => {
		const url = String(input);
		requests.push({ url, headers: init.headers });
		if (!state.online) throw new Error("offline");
		const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
		// This extension asks nobody but providers.dev.
		assert.ok(url.startsWith("https://providers.dev/"), `asked ${url}`);
		if (url === "https://providers.dev/api/v1/meta") return json({ meta: { dataset_version: "d1" }, data: {} });
		// providers.dev's match of Pi's providers (null: a list without any, which is not the match).
		if (url.startsWith("https://providers.dev/api/v1/pi-providers?")) return json(options.piProviders === null ? { meta: {}, next_offset: null, data: [] } : (options.piProviders ?? MATCH));
		if (url.startsWith("https://providers.dev/api/v1/listings/")) return { ok: false, status: 404, json: async () => ({}) };
		const provider = new URL(url).searchParams.get("provider");
		return json({ meta: { dataset_version: "d1" }, next_offset: null, data: ENTRIES.filter((entry) => entry.provider === provider) });
	}) as never;

	// pi's bus between extensions: a proxy extension's events reach this one.
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const emitted: string[] = [];
	const pi = {
		events: {
			on: (channel: string, handler: (data: unknown) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
				return () => {};
			},
			emit: (channel: string, data: unknown) => {
				emitted.push(channel);
				for (const handler of listeners.get(channel) ?? []) handler(data);
			},
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) => commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "high",
		setThinkingLevel: () => {},
		setModel: async (model: FakeModel) => {
			selected.push(`${model.provider}/${model.id}`);
			current = model;
			return true;
		},
	};
	resetProcessModelData();
	(options.extension ?? cacheKeeper)(pi as never);

	const ctx = {
		hasUI: true,
		mode: "print",
		cwd: dir,
		get model() {
			return current;
		},
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		sessionManager: { getBranch: () => branch, getSessionId: () => "s1", getSessionFile: () => undefined },
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (message: string) => notices.push(message),
		},
		modelRegistry: {
			getAvailable: () => registered,
			find: (provider: string, id: string) => registered.find((model) => model.provider === provider && model.id === id),
			getProviderDisplayName: (provider: string) => (provider === "provimux" ? "Provimux" : provider),
			// Every provider here is signed in to; pi marks the Claude and ChatGPT logins as subscriptions.
			isUsingOAuth: () => true,
			getProvider: (provider: string) => ({ auth: { oauth: { isSubscription: provider === "anthropic" || provider === "openai-codex" } } }),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "proxy-key" }),
			refresh: async (options: { providers: string[]; allowNetwork: boolean }) => {
				assert.equal(options.allowNetwork, false);
				refreshed.push([...options.providers].sort());
				registered = effective();
			},
		},
	};
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	const overrides = () => (existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")).providers : undefined);
	// What pi does when it reads models.json again (at a restart, or when /model opens).
	const reload = () => {
		registered = effective();
	};
	// What pi does when the user picks a model.
	const select = (provider: string, id: string) => {
		current = registered.find((model) => model.provider === provider && model.id === id) ?? ({ provider, id, cost: priced, contextWindow: 1, maxTokens: 1 } as FakeModel);
		handlers.get("model_select")!({}, ctx);
	};
	return { pi, handlers, commands, statuses, notices, requests, selected, refreshed, state, ctx, settle, overrides, reload, branch, select, emit: pi.events.emit, emitted, model: () => current };
}


test.after(() => rmSync(dir, { recursive: true }));

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
// Pi's settings menu, as /cache-keeper-settings builds it, drawn with Pi's theme; its "Model data" row switched.
const theme = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
theme.initTheme("dark", false);
type Menu = { render: (width: number) => string[]; handleInput: (key: string) => void };
async function switchModelData(h: ReturnType<typeof harness>) {
	let menu: Menu | undefined;
	(h.ctx.ui as Record<string, unknown>).custom = async (build: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Menu) => {
		menu = build({ requestRender: () => {} }, { fg: (_c: string, text: string) => text, bold: (text: string) => text }, null, () => {});
	};
	await h.commands.get("cache-keeper-settings")!("", h.ctx);
	assert.ok(menu, "Pi's settings menu");
	for (let i = 0; i < 24; i++) {
		const lines = menu.render(200).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		if (lines.split("\n").some((line) => line.includes("→") && line.includes("Model data"))) {
			menu.handleInput(" ");
			return;
		}
		menu.handleInput("\x1b[B");
	}
	assert.fail("no Model data row");
}

// The review's three windows: A and B started before either fetched; the user defines claude-opus-5-5 with its own
// window (models[]) and sets maxTokens 9,000 as an override. A refreshes, then B refreshes with its older copy of the
// record, then a third window starts with model data off. The record is read and merged under the settings lock, so
// B keeps A's entries, and the third takes back every value this extension wrote, and nothing of the user's.
test("the ownership record is merged under the settings lock: a window refreshing later keeps another's entries, and one started with model data off takes them all back, the user's values untouched", async () => {
	rmSync(storePath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	process.env.PI_OFFLINE = "1";
	const a = harness();
	const b = harness();
	for (const w of [a, b]) w.handlers.get("session_start")!({}, w.ctx);
	delete process.env.PI_OFFLINE;
	const user = { providers: { anthropic: { models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }], modelOverrides: { "claude-opus-5-5": { maxTokens: 9000 } } } } };
	writeFileSync(modelsPath, JSON.stringify(user));
	await a.commands.get("cache-keeper-refresh")!("", a.ctx);
	const afterA = read(storePath).written;
	assert.ok(afterA.anthropic?.["claude-opus-5-5"] && afterA["openai-codex"]?.["gpt-6.1-sol"], JSON.stringify(afterA));
	const opus = read(modelsPath).providers.anthropic;
	assert.equal(opus.modelOverrides["claude-opus-5-5"].maxTokens, 9000, "the user's override stays");
	assert.equal(opus.modelOverrides["claude-opus-5-5"].contextWindow, undefined, "no override over the user's own window (models[])");
	await b.commands.get("cache-keeper-refresh")!("", b.ctx);
	assert.deepEqual(read(storePath).written, afterA, "B's refresh keeps what A wrote as this extension's");
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const { default: off } = await import(`../index.ts?off-windows=${Date.now()}`);
	const c = harness({ extension: off });
	c.handlers.get("session_start")!({}, c.ctx);
	await c.settle();
	assert.deepEqual(read(modelsPath).providers, { anthropic: user.providers.anthropic }, "every value this extension wrote is gone; the user's stay");
	assert.deepEqual(read(storePath).written, {});
	assert.equal(c.requests.length, 0, "nothing fetched");
	for (const w of [a, b, c]) w.handlers.get("session_shutdown")!({}, w.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	rmSync(modelsPath, { force: true });
});

// The review's toggle replay: a session started with model data off; the user turns it on in the settings menu. The
// data is fetched, and the proxy extensions are asked for their routes, so a gateway's model has its values in this
// session (before: only at the next start).
test("turning model data on in the menu fetches and asks the proxy extensions for their routes: a gateway's model has its values in the same session", async () => {
	rmSync(storePath, { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const { default: offAtStart } = await import(`../index.ts?toggle=${Date.now()}`);
	const h = harness({ extension: offAtStart });
	h.ctx.mode = "tui";
	h.pi.events.on("model-upstreams:request", () => h.pi.events.emit("model-upstreams", ROUTES));
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	assert.equal(h.requests.length, 0);
	assert.ok(!h.emitted.includes("model-upstreams:request"), "off: the proxies are not asked");
	await switchModelData(h);
	await h.settle();
	assert.equal(read(settingsPath).cacheKeeper.modelData, true);
	assert.ok(h.emitted.includes("model-upstreams:request"), "on: the proxies are asked");
	assert.ok(h.requests.length > 0, "on: providers.dev is read");
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub or api, counted at $2/$10 per M", "the gateway's model has its values now");
	h.handlers.get("session_shutdown")!({}, h.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

// The review's in-flight replay: a refresh is out (providers.dev's /meta has not answered) when the user turns model
// data off. That request is aborted, none starts after it, and nothing is written.
test("turning model data off in the menu aborts the catalog requests in flight and starts no new one", async () => {
	rmSync(storePath, { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	const h = harness();
	h.ctx.mode = "tui";
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const served = globalThis.fetch;
	const signals: AbortSignal[] = [];
	globalThis.fetch = (async (url: string, init: { signal?: AbortSignal; headers: Record<string, string> }) => {
		if (init?.signal) signals.push(init.signal);
		if (String(url).endsWith("/meta")) await held;
		return served(url as never, init as never);
	}) as never;
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	assert.equal(h.requests.length, 0, "/meta is out, not yet answered");
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, false);
	assert.ok(signals[0]?.aborted, "the request in flight is aborted");
	release();
	await h.settle();
	assert.deepEqual(h.requests.map((request) => new URL(request.url).pathname), ["/api/v1/meta"], "no request starts after it");
	assert.equal(existsSync(modelsPath), false, "nothing written");
	h.handlers.get("session_shutdown")!({}, h.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

// The second review's rapid toggle: /meta is out (an abort-aware fetch), the user turns model data off and at once on
// again. The aborted refresh is let go, never reused: turning it on starts a new one, which reads providers.dev and saves
// the data; nothing is said of the aborted one as a failure.
test("off then on before the first refresh settles: the aborted refresh is let go, a new one starts and saves the data, and no failure is said", async () => {
	rmSync(storePath, { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	const h = harness();
	h.ctx.mode = "tui";
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const served = globalThis.fetch;
	let metas = 0;
	globalThis.fetch = (async (url: string, init: { signal?: AbortSignal; headers: Record<string, string> }) => {
		if (String(url).endsWith("/meta") && metas++ === 0) {
			await Promise.race([held, new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }))]);
		}
		return served(url as never, init as never);
	}) as never;
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, false);
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, true);
	release();
	await h.settle();
	assert.deepEqual(h.notices.filter((one) => /could not fetch/.test(one)), [], "the aborted refresh is no failure");
	assert.ok(existsSync(storePath), "the new refresh saved the data");
	assert.ok(h.requests.some((request) => request.url.includes("/entries?")), "the new refresh read providers.dev");
	assert.doesNotMatch(h.statuses.get("cache-keeper") ?? "", /fetch failed/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
	globalThis.fetch = served;
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});
