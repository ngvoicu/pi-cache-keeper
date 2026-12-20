// Model-data ownership record merged under settings lock across multiple windows, toggling modelData off/on
// in the settings menu (with provimux:bridge:v5 discovery), and aborting in-flight fetches cleanly.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-review-data-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
const overridesPath = join(dir, "cache-keeper-overrides.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));

import type { ModelRouteView } from "../index.ts";
import * as R from "../readings/index.ts";
const { createCacheKeeperExtension, PROVIMUX_BRIDGE_CHANNEL } = await import("../index.ts");
const { createFakeProvimuxBridge, OPENAI_RETENTION, resetProcessModelData, summary } = await import(
	"./data-fixture.ts"
);
const cachePath = R.readingsCachePath(dir);

interface FakeModel {
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	promptCache?: { short?: number; long?: number };
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
const priced = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const catalog: FakeModel[] = [
	{
		provider: "openai-codex",
		id: "gpt-6.1-sol",
		api: "openai-codex-responses",
		baseUrl: "https://chatgpt.com/backend-api",
		contextWindow: 500_000,
		maxTokens: 128_000,
		cost: priced,
	},
	{
		provider: "anthropic",
		id: "claude-opus-5-5",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		promptCache: { short: 300, long: 3600 },
		cost: priced,
	},
	{
		provider: "provimux",
		id: "gpt-6.1-sol",
		api: "provimux-codex-responses",
		baseUrl: "http://127.0.0.1:18517/backend-api/",
		contextWindow: 500_000,
		maxTokens: 128_000,
		cost: priced,
	},
	{
		provider: "provimux",
		id: "claude-opus-5-5",
		api: "anthropic-messages",
		baseUrl: "http://127.0.0.1:18517/backend-api/",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: priced,
	},
];

const ENTRIES = [
	summary("anthropic/claude-opus-5-5", {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 300,
		long: 3600,
		cost: priced,
	}),
	summary("claude-subscription/claude-opus-5-5", {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 3600,
		long: 3600,
		cost: priced,
		access: "subscription",
		billing: "reference",
		priceFrom: "anthropic/claude-opus-5-5",
		piRef: null,
	}),
	summary("openai-codex/gpt-6.1-sol", {
		window: 922_000,
		short: 300,
		cost: priced,
		access: "subscription",
		billing: "reference",
		priceFrom: "openai/gpt-6.1-sol",
		retention: null,
	}),
	summary("openai/gpt-6.1-sol", {
		window: 922_000,
		maxOutput: 128_000,
		short: 1800,
		long: 43_200,
		cost: priced,
		retention: OPENAI_RETENTION,
	}),
];
const SNAP: R.Snapshot = { contract_version: 3, dataset_version: "d1", generated_at: "2026-01-01T00:00:00.000Z" };
const META: R.Meta = {
	...SNAP,
	directory: {
		providers: ["anthropic", "claude-subscription", "openai", "openai-codex"],
		pi_routes: [
			{ pi_provider: "anthropic", api_key: ["anthropic"], login: ["claude-subscription"] },
			{ pi_provider: "openai-codex", api_key: null, login: ["openai-codex"] },
			{ pi_provider: "openai", api_key: ["openai"], login: ["openai-codex", "openai"] },
		],
	},
};

const ROUTES: Record<string, ModelRouteView> = {
	"gpt-6.1-sol": {
		modelId: "gpt-6.1-sol",
		ownedBy: "openai",
		registeredApi: "provimux-codex-responses",
		accounts: [
			{
				provider: "openai-codex",
				kind: "oauth",
				priority: 10,
				host: null,
				keeperPin: ["messages", "responses"] as const,
				forecast: {
					gateway_protocol: 3,
					account: "a.codex",
					model: "gpt-6.1-sol",
					answered: ["openai-codex/gpt-6.1-sol"],
					expected: "openai-codex/gpt-6.1-sol",
					adds: {},
					billing_mode: null,
				},
			},
			{
				provider: "openai",
				kind: "apikey",
				priority: 1,
				host: null,
				keeperPin: ["messages", "responses"] as const,
				forecast: {
					gateway_protocol: 3,
					account: "a.openai",
					model: "gpt-6.1-sol",
					answered: ["openai/gpt-6.1-sol"],
					expected: "openai/gpt-6.1-sol",
					adds: {},
					billing_mode: null,
				},
			},
		],
	},
};

function harness(options: { instanceScope?: string; withBridge?: boolean } = {}) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const requests: Array<{ url: string; headers: Headers }> = [];

	const effective = (): FakeModel[] => {
		let file: { providers?: Record<string, { modelOverrides?: Record<string, Partial<FakeModel>> }> } = {};
		try {
			file = JSON.parse(readFileSync(modelsPath, "utf8"));
		} catch {}
		return catalog
			.filter((model) => options.withBridge || model.provider !== "provimux")
			.map((model) => {
				const override = file.providers?.[model.provider]?.modelOverrides?.[model.id] ?? {};
				return {
					...model,
					...override,
					promptCache: override.promptCache
						? { ...model.promptCache, ...override.promptCache }
						: model.promptCache,
					cost: { ...model.cost, ...override.cost },
				};
			});
	};
	let registered = effective();
	const branch: unknown[] = [];
	let current: FakeModel | undefined = registered.find((m) => m.provider === "provimux" && m.id === "gpt-6.1-sol");

	const makeFetch = (): typeof fetch =>
		(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			requests.push({ url, headers: new Headers(init?.headers) });
			assert.ok(url.startsWith("https://providers.dev/api/v3/"), `asked ${url}`);
			if (url === "https://providers.dev/api/v3/meta") return new Response(JSON.stringify(META), { status: 200 });
			const prov = decodeURIComponent(url.slice("https://providers.dev/api/v3/readings/".length));
			return new Response(
				JSON.stringify({
					meta: SNAP,
					data: { provider: prov, readings: ENTRIES.filter((e) => e.provider === prov) },
				}),
				{ status: 200 },
			);
		}) as typeof fetch;
	globalThis.fetch = makeFetch();

	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const emitted: string[] = [];
	const events = {
		on: (channel: string, handler: (data: unknown) => void) => {
			listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
			return () => {
				listeners.set(
					channel,
					(listeners.get(channel) ?? []).filter((fn) => fn !== handler),
				);
			};
		},
		emit: (channel: string, data: unknown) => {
			emitted.push(channel);
			for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
		},
	};
	const hostClient = options.withBridge
		? new R.ReadingsClient({
				agentDir: dir,
				cachePath: R.readingsCachePath(dir, "providers-dev-readings.json"),
				fetch: (i, init) => globalThis.fetch(i, init),
				offline: () => false,
			})
		: undefined;
	const bridge = options.withBridge
		? createFakeProvimuxBridge(events, {
				agentDir: dir,
				instanceScope: options.instanceScope,
				routes: ROUTES,
				client: hostClient,
			})
		: undefined;

	const pi = {
		events,
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) =>
			commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "high",
		setThinkingLevel: () => {},
		setModel: async (model: FakeModel) => {
			current = model;
			return true;
		},
	};
	resetProcessModelData(dir, options.instanceScope);
	createCacheKeeperExtension({ agentDir: dir, instanceScope: options.instanceScope })(pi as never);

	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		get model() {
			return current;
		},
		isIdle: () => true,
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
			find: (provider: string, id: string) =>
				registered.find((model) => model.provider === provider && model.id === id),
			getProviderDisplayName: (provider: string) => (provider === "provimux" ? "Provimux" : provider),
			isUsingOAuth: () => true,
			getProvider: (provider: string) => ({
				auth: { oauth: { isSubscription: provider === "anthropic" || provider === "openai-codex" } },
			}),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "proxy-key" }),
			refresh: async () => {
				registered = effective();
			},
		},
	};
	const settle = async () => {
		for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	return { pi, handlers, commands, statuses, notices, requests, ctx, settle, emitted, bridge };
}

test.after(() => rmSync(dir, { recursive: true, force: true }));

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const theme = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
theme.initTheme("dark", false);
type Menu = { render: (width: number) => string[]; handleInput: (key: string) => void };
async function switchModelData(h: ReturnType<typeof harness>) {
	let menu: Menu | undefined;
	(h.ctx.ui as Record<string, unknown>).custom = async (
		build: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Menu,
	) => {
		menu = build(
			{ requestRender: () => {} },
			{ fg: (_c: string, text: string) => text, bold: (text: string) => text },
			null,
			() => {},
		);
	};
	await h.commands.get("cache-keeper-settings")!("", h.ctx);
	assert.ok(menu, "Pi's settings menu");
	for (let i = 0; i < 24; i++) {
		const lines = menu
			.render(200)
			.join("\n")
			.replace(/\x1b\[[0-9;]*m/g, "");
		if (lines.split("\n").some((line) => line.includes("→") && line.includes("Model data"))) {
			menu.handleInput(" ");
			return;
		}
		menu.handleInput("\x1b[B");
	}
	assert.fail("no Model data row");
}

test("the ownership record is merged under the settings lock across windows, and modelData:false removes only extension writes", async () => {
	rmSync(cachePath, { force: true });
	rmSync(overridesPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	process.env.PI_OFFLINE = "1";
	const a = harness({ instanceScope: "win-a" });
	const b = harness({ instanceScope: "win-b" });
	for (const w of [a, b]) w.handlers.get("session_start")!({}, w.ctx);
	delete process.env.PI_OFFLINE;
	const user = {
		providers: {
			anthropic: {
				models: [{ id: "claude-opus-5-5", contextWindow: 333_333, maxTokens: 4096 }],
				modelOverrides: { "claude-opus-5-5": { maxTokens: 9000 } },
			},
		},
	};
	writeFileSync(modelsPath, JSON.stringify(user));
	await a.commands.get("cache-keeper-refresh")!("", a.ctx);
	const afterA = read(overridesPath).written;
	assert.ok(afterA.anthropic?.["claude-opus-5-5"] && afterA["openai-codex"]?.["gpt-6.1-sol"], JSON.stringify(afterA));
	const opus = read(modelsPath).providers.anthropic;
	assert.equal(opus.modelOverrides["claude-opus-5-5"].maxTokens, 9000);
	assert.equal(opus.modelOverrides["claude-opus-5-5"].contextWindow, undefined);
	await b.commands.get("cache-keeper-refresh")!("", b.ctx);
	assert.deepEqual(read(overridesPath).written, afterA);

	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const c = harness({ instanceScope: "win-c" });
	c.handlers.get("session_start")!({}, c.ctx);
	await c.settle();
	assert.deepEqual(read(modelsPath).providers, { anthropic: user.providers.anthropic });
	assert.deepEqual(read(overridesPath).written, {});
	assert.equal(c.requests.length, 0);
	for (const w of [a, b, c]) w.handlers.get("session_shutdown")!({}, w.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	rmSync(modelsPath, { force: true });
});

test("turning model data on in the menu fetches the gateway's readings via provimux:bridge:v5, Pi's own from providers.dev, and updates gateway footer in the same session", async () => {
	rmSync(cachePath, { force: true });
	rmSync(R.readingsCachePath(dir, "providers-dev-readings.json"), { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const h = harness({ instanceScope: "toggle", withBridge: true });
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	assert.equal(h.requests.length, 0);
	await switchModelData(h);
	await h.settle();
	assert.equal(read(settingsPath).cacheKeeper.modelData, true);
	assert.ok(h.emitted.includes(PROVIMUX_BRIDGE_CHANNEL));
	assert.ok(h.requests.length > 0);
	// Pi's own providers' models read providers.dev's readings into this extension's file, paired or not.
	assert.deepEqual(Object.keys((read(cachePath) as R.ReadingsDiskCache).providers).sort(), [
		"anthropic",
		"claude-subscription",
		"openai-codex",
	]);
	assert.equal(
		h.statuses.get("cache-keeper"),
		"short 5m · long unknown · sub or api $2/$10 per M, billing not established",
	);
	h.handlers.get("session_shutdown")!({}, h.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

test("turning model data off in the menu aborts in-flight /meta request and writes nothing", async () => {
	rmSync(cachePath, { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	const h = harness({ instanceScope: "abort" });
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const served = globalThis.fetch;
	const signals: AbortSignal[] = [];
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		if (init?.signal) signals.push(init.signal);
		if (String(url).endsWith("/meta")) await held;
		return served(url, init);
	}) as typeof fetch;
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	assert.equal(h.requests.length, 0);
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, false);
	release();
	await h.settle();
	assert.equal(existsSync(modelsPath), false, "nothing written after turning modelData off");
	assert.equal(existsSync(cachePath), false, "shouldCommit prevents writing the cache after modelData off");
	h.handlers.get("session_shutdown")!({}, h.ctx);
	globalThis.fetch = served;
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

test("off then on before the first refresh settles: aborted refresh is not reported as a failure and new refresh saves the cache", async () => {
	rmSync(cachePath, { force: true });
	rmSync(modelsPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	const h = harness({ instanceScope: "rapid" });
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	const served = globalThis.fetch;
	let metas = 0;
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		if (String(url).endsWith("/meta") && metas++ === 0) {
			await Promise.race([
				held,
				new Promise((_, reject) =>
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
				),
			]);
		}
		return served(url, init);
	}) as typeof fetch;
	h.handlers.get("session_start")!({}, h.ctx);
	await h.settle();
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, false);
	await switchModelData(h);
	assert.equal(read(settingsPath).cacheKeeper.modelData, true);
	release();
	await h.settle();
	assert.deepEqual(
		h.notices.filter((one) => /could not fetch/.test(one)),
		[],
	);
	assert.ok(existsSync(cachePath), "cache saved by new refresh");
	assert.ok(h.requests.some((r) => r.url.includes("/api/v3/readings/")));
	assert.doesNotMatch(h.statuses.get("cache-keeper") ?? "", /fetch failed/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
	globalThis.fetch = served;
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});
