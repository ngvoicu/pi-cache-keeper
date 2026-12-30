// End-to-end model-data flow against ReadingsClient + provimux:bridge:v5:
// fetches per-provider shards, writes models.json overrides only for direct Pi models (never gateway models),
// uses shared host ReadingsClient when paired (zero cache-keeper-readings.json written), handles PI_OFFLINE,
// comments in models.json, /cache-keeper-refresh, modelData:false removal, and /cache-keeper explanations.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-flow-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
const overridesPath = join(dir, "cache-keeper-overrides.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));

import { resetProfileRuntime, type ModelRouteView } from "../index.ts";
import { adoptLegacyRecord, legacyRecordPath } from "../src/legacy-record.ts";
import * as R from "../readings/index.ts";
const { createCacheKeeperExtension } = await import("../index.ts");
const { createFakeProvimuxBridge, OPENAI_RETENTION, resetProcessModelData, summary } = await import(
	"./data-fixture.ts"
);
const cachePath = R.readingsCachePath(dir);
const sharedCachePath = R.readingsCachePath(dir, "providers-dev-readings.json");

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
	{
		provider: "provimux",
		id: "devin/claude-opus-5-5",
		api: "anthropic-messages",
		baseUrl: "http://127.0.0.1:18517/backend-api/",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: priced,
	},
	{
		provider: "provimux",
		id: "devin/swe-2",
		api: "anthropic-messages",
		baseUrl: "http://127.0.0.1:18517/backend-api/",
		contextWindow: 262_000,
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
	summary("devin/claude-opus-5-5", {
		window: 1_000_000,
		short: 300,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		access: "subscription",
		billing: "reference",
		priceFrom: "anthropic/claude-opus-5-5",
		piRef: null,
		retention: null,
	}),
	summary("devin/swe-2", {
		window: 300_499,
		access: "subscription",
		billing: "not_applicable",
		piRef: null,
		retention: null,
	}),
];
const SNAP: R.Snapshot = { contract_version: 3, dataset_version: "d1", generated_at: "2026-01-01T00:00:00.000Z" };
const DEFAULT_PI_ROUTES: R.PiWay[] = [
	{ pi_provider: "anthropic", api_key: ["anthropic"], login: ["claude-subscription"] },
	{ pi_provider: "openai-codex", api_key: null, login: ["openai-codex"] },
	{ pi_provider: "openai", api_key: ["openai"], login: ["openai-codex", "openai"] },
	{ pi_provider: "zai", api_key: ["zai-coding-plan"], login: null },
	{ pi_provider: "minimax", api_key: ["minimax", "minimax-coding-plan"], login: null },
	{ pi_provider: "radius", api_key: [], login: null },
];

const mkAcc = (
	account: string,
	priority: number,
	kind: "oauth" | "apikey",
	entry: R.Ref | null,
	provider?: string,
) => ({
	provider: provider ?? (entry ? entry.slice(0, entry.indexOf("/")) : "provimux"),
	kind,
	priority,
	host: null,
	keeperPin: ["messages", "responses"] as const,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: entry ? entry.slice(entry.indexOf("/") + 1) : "m",
		answered: entry ? [entry] : [],
		expected: entry,
		adds: {},
		billing_mode: null,
	},
});

const ROUTES: Record<string, ModelRouteView> = {
	"gpt-6.1-sol": {
		modelId: "gpt-6.1-sol",
		ownedBy: "openai",
		registeredApi: "provimux-codex-responses",
		accounts: [
			mkAcc("a.codex", 10, "oauth", "openai-codex/gpt-6.1-sol"),
			mkAcc("a.openai", 1, "apikey", "openai/gpt-6.1-sol"),
		],
	},
	"claude-opus-5-5": {
		modelId: "claude-opus-5-5",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [mkAcc("a.claude", 10, "oauth", "claude-subscription/claude-opus-5-5")],
	},
	"devin/claude-opus-5-5": {
		modelId: "devin/claude-opus-5-5",
		ownedBy: "devin",
		registeredApi: "anthropic-messages",
		accounts: [mkAcc("a.devin", 10, "oauth", "devin/claude-opus-5-5")],
	},
	"devin/swe-2": {
		modelId: "devin/swe-2",
		ownedBy: "devin",
		registeredApi: "anthropic-messages",
		accounts: [mkAcc("a.devin2", 10, "oauth", "devin/swe-2")],
	},
};

function harness(
	options: {
		online?: boolean;
		routes?: Record<string, ModelRouteView>;
		withBridge?: boolean;
		piRoutes?: R.PiWay[];
		models?: FakeModel[];
	} = {},
) {
	const state = { online: options.online ?? true, idle: true };
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const requests: Array<{ url: string; headers: Headers }> = [];
	const selected: string[] = [];
	const refreshed: string[][] = [];

	const effective = (): FakeModel[] => {
		let file: { providers?: Record<string, { modelOverrides?: Record<string, Partial<FakeModel>> }> } = {};
		try {
			file = JSON.parse(readFileSync(modelsPath, "utf8"));
		} catch {}
		return (options.models ?? catalog)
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
	let current: FakeModel | undefined =
		registered.find((m) => m.provider === "provimux" && m.id === "gpt-6.1-sol") ?? registered[0];

	const metaBody: R.Meta = {
		...SNAP,
		directory: {
			providers: ["anthropic", "claude-subscription", "devin", "openai", "openai-codex"],
			pi_routes: options.piRoutes ?? DEFAULT_PI_ROUTES,
		},
	};
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, headers: new Headers(init?.headers) });
		if (!state.online) throw new Error("offline");
		assert.ok(url.startsWith("https://providers.dev/api/v3/"), `asked ${url}`);
		if (url === "https://providers.dev/api/v3/meta") return new Response(JSON.stringify(metaBody), { status: 200 });
		const prov = decodeURIComponent(url.slice("https://providers.dev/api/v3/readings/".length));
		return new Response(
			JSON.stringify({
				meta: SNAP,
				data: { provider: prov, readings: ENTRIES.filter((e) => e.provider === prov) },
			}),
			{ status: 200 },
		);
	}) as typeof fetch;

	const listeners = new Map<string, Array<(data: unknown) => void>>();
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
			for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
		},
	};
	const hostClient = options.withBridge
		? new R.ReadingsClient({
				agentDir: dir,
				cachePath: sharedCachePath,
				fetch: (i, init) => globalThis.fetch(i, init),
			})
		: undefined;
	const bridge = options.withBridge
		? createFakeProvimuxBridge(events, { agentDir: dir, routes: options.routes ?? ROUTES, client: hostClient })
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
			selected.push(`${model.provider}/${model.id}`);
			current = model;
			return true;
		},
	};
	resetProcessModelData();
	createCacheKeeperExtension({ agentDir: dir })(pi as never);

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
			find: (provider: string, id: string) =>
				registered.find((model) => model.provider === provider && model.id === id),
			getProviderDisplayName: (provider: string) => (provider === "provimux" ? "Provimux" : provider),
			isUsingOAuth: () => true,
			getProvider: (provider: string) => ({
				auth: { oauth: { isSubscription: provider === "anthropic" || provider === "openai-codex" } },
			}),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "proxy-key" }),
			refresh: async (opts: { providers: string[]; allowNetwork: boolean }) => {
				refreshed.push([...opts.providers].sort());
				registered = effective();
			},
		},
	};
	const settle = async () => {
		for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	const overrides = () =>
		existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")).providers : undefined;
	const reload = () => {
		registered = effective();
	};
	const select = (provider: string, id: string) => {
		current =
			registered.find((m) => m.provider === provider && m.id === id) ??
			({
				provider,
				id,
				api: "anthropic-messages",
				baseUrl: "",
				cost: priced,
				contextWindow: 1,
				maxTokens: 1,
			} as FakeModel);
		handlers.get("model_select")!({}, ctx);
	};
	return {
		handlers,
		commands,
		statuses,
		notices,
		requests,
		selected,
		refreshed,
		state,
		ctx,
		settle,
		overrides,
		reload,
		select,
		bridge,
		model: () => current,
	};
}

test.after(() => rmSync(dir, { recursive: true, force: true }));

const shardsIn = (path: string): string[] =>
	Object.keys((JSON.parse(readFileSync(path, "utf8")) as R.ReadingsDiskCache).providers).sort();

const providersAsked = (h: ReturnType<typeof harness>) =>
	[
		...new Set(
			h.requests
				.map((r) =>
					r.url.includes("/api/v3/readings/") ? decodeURIComponent(r.url.split("/api/v3/readings/")[1]!) : null,
				)
				.filter((x): x is string => x !== null),
		),
	].sort();

test("paired session start reads the gateway's models through the provimux bridge and Pi's own from providers.dev into cache-keeper-readings.json, writes overrides only for direct models", async () => {
	const h = harness({ withBridge: true });
	assert.equal(h.requests.length, 0);
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
	await h.settle();

	for (const request of h.requests) assert.equal(request.headers.has("authorization"), false);
	assert.ok(providersAsked(h).includes("claude-subscription"));
	assert.ok(providersAsked(h).includes("devin"));
	assert.ok(providersAsked(h).includes("openai"));
	assert.ok(providersAsked(h).includes("openai-codex"));
	// Each source holds its own models' shards: the gateway's (through pi-provimux's host), and Pi's own providers'.
	assert.deepEqual(shardsIn(sharedCachePath), ["claude-subscription", "devin", "openai", "openai-codex"]);
	assert.deepEqual(shardsIn(cachePath), ["anthropic", "claude-subscription", "openai-codex"]);

	assert.deepEqual(h.overrides(), {
		"openai-codex": {
			modelOverrides: { "gpt-6.1-sol": { contextWindow: 922_000, promptCache: { short: 300 }, cost: priced } },
		},
		anthropic: {
			modelOverrides: {
				"claude-opus-5-5": {
					contextWindow: 1_000_000,
					maxTokens: 128_000,
					promptCache: { short: 3600 },
					cost: priced,
					// Its entry publishes the 1-hour cache on Messages: Pi's long tier may ask it (published-override.ts).
					compat: { supportsLongCacheRetention: true },
				},
			},
		},
	});
	assert.deepEqual(h.refreshed, []);
	assert.deepEqual(h.selected, []);
	assert.equal(
		h.statuses.get("cache-keeper"),
		"short 5m · long unknown · sub or api $2/$10 per M, billing not established",
	);
	assert.match(h.notices.join("\n"), /Model data from https:\/\/providers\.dev: 2 models updated/);
	assert.deepEqual(Object.keys(JSON.parse(readFileSync(overridesPath, "utf8")).written).sort(), [
		"anthropic",
		"openai-codex",
	]);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("next session start reuses fresh shared cache with zero network requests and updates footer on model_select", async () => {
	const h = harness({ withBridge: true });
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	assert.deepEqual(h.requests, []);
	assert.equal(
		h.statuses.get("cache-keeper"),
		"short 5m · long unknown · sub or api $2/$10 per M, billing not established",
	);
	h.select("openai-codex", "gpt-6.1-sol");
	assert.equal(h.statuses.get("cache-keeper"), "cache 5m · sub, counted at $2/$10 per M");
	h.select("provimux", "devin/swe-2");
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub, no per-token price");
	h.select("openai-codex", "unknown-model");
	assert.equal(
		h.statuses.get("cache-keeper"),
		"cache lifetime unknown · sub or api, price unknown · providers.dev: no data for this model",
	);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("standalone /cache-keeper-refresh fetches again, keeps user edits, reports failures and recovers", async () => {
	rmSync(cachePath, { force: true });
	const h = harness({ withBridge: false });
	h.select("openai-codex", "gpt-6.1-sol");
	const file = JSON.parse(readFileSync(modelsPath, "utf8"));
	file.providers["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow = 400_000;
	delete file.providers.anthropic.modelOverrides["claude-opus-5-5"].promptCache;
	writeFileSync(modelsPath, JSON.stringify(file));
	h.reload();
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.ok(existsSync(cachePath), "standalone saves cache-keeper-readings.json");
	assert.equal(h.overrides()["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow, 400_000);
	assert.deepEqual(h.overrides().anthropic.modelOverrides["claude-opus-5-5"].promptCache, { short: 3600 });
	assert.match(
		h.notices.at(-1)!,
		/1 model updated in .*models\.json[\s\S]*Next start: openai-codex\/gpt-6\.1-sol: subscription, window 922,000, output limit unknown, cache 5 min[\s\S]*\nRestart Pi to use them$/,
	);

	const before = readFileSync(modelsPath, "utf8");
	h.state.online = false;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /could not fetch the model data from providers\.dev:.*offline/);
	assert.equal(readFileSync(modelsPath, "utf8"), before);
	assert.match(
		h.statuses.get("cache-keeper")!,
		/^⚠ providers\.dev refresh failed: data .* old · cache 5m · sub, counted at \$2\/\$10 per M$/,
	);

	h.state.online = true;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.equal(h.statuses.get("cache-keeper"), "cache 5m · sub, counted at $2/$10 per M");

	h.notices.length = 0;
	await h.commands.get("cache-keeper-refresh")!("now", h.ctx);
	assert.equal(h.notices[0], '/cache-keeper-refresh takes no arguments, so "now" was ignored.');
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("modelData:false removes only extension overrides and fetches nothing", async () => {
	const before = JSON.parse(readFileSync(modelsPath, "utf8"));
	before.providers.anthropic.modelOverrides["claude-user-only"] = { contextWindow: 123_000 };
	writeFileSync(modelsPath, JSON.stringify(before));
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const h = harness({ withBridge: true });
	h.select("openai-codex", "gpt-6.1-sol");
	h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
	await h.settle();
	const after = JSON.parse(readFileSync(modelsPath, "utf8"));
	assert.deepEqual(after.providers["openai-codex"].modelOverrides["gpt-6.1-sol"], { contextWindow: 400_000 });
	assert.equal(after.providers.anthropic.modelOverrides["claude-opus-5-5"], undefined);
	assert.deepEqual(after.providers.anthropic.modelOverrides["claude-user-only"], { contextWindow: 123_000 });
	assert.deepEqual(JSON.parse(readFileSync(overridesPath, "utf8")).written, {});
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.deepEqual(h.requests, []);
	assert.match(
		h.notices.find((one) => one.startsWith("Nothing was fetched"))!,
		/^Nothing was fetched: model data from providers\.dev is off\./,
	);
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
	h.handlers.get("session_shutdown")!({}, h.ctx);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

test("nothing is fetched in PI_OFFLINE mode or without UI, and models.json with comments is left untouched", async () => {
	rmSync(cachePath, { force: true });
	process.env.PI_OFFLINE = "1";
	const offline = harness({ withBridge: false });
	offline.handlers.get("session_start")!({ reason: "startup" }, offline.ctx);
	await offline.settle();
	assert.deepEqual(offline.requests, []);
	assert.equal(
		offline.statuses.get("cache-keeper"),
		"cache lifetime unknown · sub or api, price unknown · providers.dev: no data (PI_OFFLINE)",
	);
	delete process.env.PI_OFFLINE;

	const print = harness({ withBridge: false });
	print.handlers.get("session_start")!({ reason: "startup" }, { ...print.ctx, hasUI: false });
	await print.settle();
	assert.deepEqual(print.requests, []);

	const commented = '{ // mine\n "providers": {} }';
	writeFileSync(modelsPath, commented);
	const h = harness({ withBridge: false });
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /models\.json is not plain JSON .* so it is left as it is/);
	assert.equal(readFileSync(modelsPath, "utf8"), commented);
	for (const w of [offline, print, h]) w.handlers.get("session_shutdown")!({}, w.ctx);
});

test("providers.dev unreachable from cold start reports fetch failed without startup toast, and recovers on refresh", async () => {
	rmSync(cachePath, { force: true });
	writeFileSync(modelsPath, "{}");
	const h = harness({ online: false, withBridge: false });
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	assert.equal(
		h.statuses.get("cache-keeper"),
		"⚠ providers.dev: no data, fetch failed · cache lifetime unknown · sub or api, price unknown",
	);
	assert.equal(h.notices.length, 0);
	h.state.online = true;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.doesNotMatch(h.statuses.get("cache-keeper")!, /fetch failed|refresh failed/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("/cache-keeper explains Pi provider mappings from meta.directory.pi_routes", async () => {
	const line = async (h: ReturnType<typeof harness>) => {
		h.notices.length = 0;
		await h.commands.get("cache-keeper")!("", h.ctx);
		return /model data from providers\.dev: (.*)/.exec(h.notices.at(-1)!)![1]!;
	};
	rmSync(cachePath, { force: true });
	writeFileSync(modelsPath, "{}");
	const h = harness({ withBridge: false });
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	h.select("anthropic", "claude-opus-5-5");
	assert.match(
		await line(h),
		/^claude-subscription\/claude-opus-5-5: subscription, [^;]*; Pi's anthropic with a subscription login is claude-subscription on providers\.dev \(dataset d1, checked /,
	);
	h.ctx.modelRegistry.isUsingOAuth = () => false;
	h.select("zai", "glm-5.4");
	assert.match(await line(h), /; Pi's zai with an API key is zai-coding-plan on providers\.dev \(/);
	h.select("minimax", "some-model");
	assert.match(await line(h), /; Pi's minimax with an API key is minimax or minimax-coding-plan on providers\.dev \(/);
	h.select("radius", "some-model");
	assert.match(
		await line(h),
		/; providers\.dev's match of Pi's providers has no provider for Pi's radius with an API key \(/,
	);
	h.select("my-gateway", "some-model");
	assert.match(
		await line(h),
		/^no providers\.dev entry for this model: [^;]*; providers\.dev's match of Pi's providers has no provider for Pi's my-gateway with an API key \(/,
	);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("refresh and modelData:false leave both models.json and cache-keeper-overrides.json untouched when the record cannot be read", async () => {
	rmSync(cachePath, { force: true });
	rmSync(overridesPath, { force: true });
	writeFileSync(modelsPath, "{}");
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));

	// Seed a valid overrides file via a normal refresh.
	const h = harness({ withBridge: false });
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	const seededModels = readFileSync(modelsPath, "utf8");
	const seededOverrides = readFileSync(overridesPath, "utf8");
	assert.ok(Object.keys(JSON.parse(seededOverrides).written).length > 0);

	const canonicalOverridesPath = realpathSync(overridesPath);

	// 1. Simulated EIO on cache-keeper-overrides.json during refresh preserves both files byte-for-byte.
	const realRead = fs.readFileSync;
	const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
		if (target === canonicalOverridesPath) throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
		return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
	});
	syncBuiltinESMExports();
	try {
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.match(h.notices.at(-1)!, /cache-keeper-overrides\.json could not be read \(simulated EIO\)/);
		assert.equal(readFileSync(modelsPath, "utf8"), seededModels);
		assert.equal((realRead as typeof fs.readFileSync)(overridesPath, "utf8"), seededOverrides);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
	}

	// 2. Corrupt JSON and unknown schema version on cache-keeper-overrides.json preserve both files during refresh.
	for (const bad of ['{"version":1,"written":{', JSON.stringify({ version: 2, written: {} }), "[]"]) {
		writeFileSync(overridesPath, bad);
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.match(h.notices.at(-1)!, /cache-keeper-overrides\.json could not be read/);
		assert.equal(readFileSync(modelsPath, "utf8"), seededModels);
		assert.equal(readFileSync(overridesPath, "utf8"), bad);
	}

	// 3. modelData:false startup check does not touch either file when cache-keeper-overrides.json has an unknown version,
	// or when an EIO hits inside removeOverrides after the initial check passed.
	const futureRecord = JSON.stringify({
		version: 2,
		written: { anthropic: { "claude-opus-5-5": { maxTokens: 128_000 } } },
	});
	writeFileSync(overridesPath, futureRecord);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	const off = harness({ withBridge: false });
	off.handlers.get("session_start")!({ reason: "reload" }, off.ctx);
	await off.settle();
	assert.equal(readFileSync(modelsPath, "utf8"), seededModels);
	assert.equal(readFileSync(overridesPath, "utf8"), futureRecord);
	off.handlers.get("session_shutdown")!({}, off.ctx);

	writeFileSync(overridesPath, seededOverrides);
	const offEio = harness({ withBridge: false });
	let reads = 0;
	const removeStub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
		if (target === canonicalOverridesPath && ++reads >= 2) {
			throw Object.assign(new Error("simulated EIO on remove"), { code: "EIO" });
		}
		return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
	});
	syncBuiltinESMExports();
	try {
		offEio.handlers.get("session_start")!({ reason: "reload" }, offEio.ctx);
		await offEio.settle();
		assert.equal(reads, 2, "removeOverrides actually read overridesPath and hit EIO");
		assert.equal(readFileSync(modelsPath, "utf8"), seededModels);
		assert.equal((realRead as typeof fs.readFileSync)(overridesPath, "utf8"), seededOverrides);
		offEio.handlers.get("session_shutdown")!({}, offEio.ctx);
	} finally {
		removeStub.mock.restore();
		syncBuiltinESMExports();
	}

	// 4. Restore valid overrides and verify recovery succeeds cleanly.
	writeFileSync(overridesPath, seededOverrides);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	h.notices.length = 0;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.doesNotMatch(h.notices.at(-1)!, /could not/);
	assert.equal(readFileSync(overridesPath, "utf8"), seededOverrides);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("0.12.4 upgrade adopts legacy record at startup, updates/removes adopted values on refresh, preserves hand edits and unrecorded values, and supports hand-back", async (t) => {
	const legacyPath = legacyRecordPath(dir);
	t.after(() => {
		rmSync(legacyPath, { force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	});
	rmSync(cachePath, { force: true });
	rmSync(overridesPath, { force: true });
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));

	// Models include direct openai-codex, direct openai (ChatGPT sign-in -> 2 entries), and anthropic.
	const upgradeModels: FakeModel[] = [
		...catalog,
		{
			provider: "openai",
			id: "gpt-6.1-sol",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			contextWindow: 500_000,
			maxTokens: 128_000,
			cost: priced,
		},
	];

	// State left by 0.12.4 plus one hand edit and one unrecorded (Cause 2) value.
	const initialModels = {
		providers: {
			"openai-codex": {
				modelOverrides: {
					"gpt-6.1-sol": { contextWindow: 400_000, promptCache: { short: 150 } },
				},
			},
			openai: {
				modelOverrides: {
					"gpt-6.1-sol": { promptCache: { short: 150 } },
				},
			},
			anthropic: {
				modelOverrides: {
					// Unrecorded value (absent from legacy written): stays untouched until deleted.
					"claude-opus-5-5": { contextWindow: 922_000 },
				},
			},
		},
	};
	const modelsBefore = `${JSON.stringify(initialModels, null, 2)}\n`;
	writeFileSync(modelsPath, modelsBefore);
	writeFileSync(
		legacyPath,
		JSON.stringify({
			version: 1,
			reading: 7,
			written: {
				"openai-codex": {
					"gpt-6.1-sol": { contextWindow: 922_000, promptCache: { short: 150 } },
				},
				openai: {
					"gpt-6.1-sol": { promptCache: { short: 150 } },
				},
			},
		}),
	);

	// Startup adopts matching legacy values without modifying models.json, then removes cache-keeper-models.json.
	resetProfileRuntime(dir);
	const h = harness({ withBridge: false, models: upgradeModels });
	assert.equal(existsSync(legacyPath), false, "legacy file removed at startup");
	assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, "models.json untouched at startup");
	assert.deepEqual(JSON.parse(readFileSync(overridesPath, "utf8")), {
		version: 1,
		written: {
			"openai-codex": { "gpt-6.1-sol": { promptCache: { short: 150 } } },
			openai: { "gpt-6.1-sol": { promptCache: { short: 150 } } },
		},
	});

	// On ChatGPT sign-in, openai reaches both openai-codex and openai entries -> no lifetime written, old 150s removed.
	h.ctx.modelRegistry.getProvider = (provider: string) => ({
		auth: {
			oauth: { isSubscription: provider === "anthropic" || provider === "openai-codex" || provider === "openai" },
		},
	});
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);

	const afterRefresh = h.overrides();
	assert.equal(
		afterRefresh["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow,
		400_000,
		"hand edit preserved",
	);
	assert.deepEqual(
		afterRefresh["openai-codex"].modelOverrides["gpt-6.1-sol"].promptCache,
		{ short: 300 },
		"adopted stale lifetime updated to published 300s",
	);
	assert.equal(
		afterRefresh.openai.modelOverrides["gpt-6.1-sol"].promptCache,
		undefined,
		"adopted lifetime removed when two entries may serve the route",
	);
	assert.equal(
		afterRefresh.anthropic.modelOverrides["claude-opus-5-5"].contextWindow,
		922_000,
		"unrecorded Cause-2 value stays untouched",
	);

	// A second refresh moves nothing.
	const stableModels = readFileSync(modelsPath, "utf8");
	h.notices.length = 0;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.equal(readFileSync(modelsPath, "utf8"), stableModels);
	assert.match(h.notices.at(-1)!, /no model's values changed/);

	// Handing an unrecorded value back: delete the field from models.json and run /cache-keeper-refresh.
	const edited = JSON.parse(readFileSync(modelsPath, "utf8"));
	delete edited.providers.anthropic.modelOverrides["claude-opus-5-5"].contextWindow;
	writeFileSync(modelsPath, JSON.stringify(edited, null, 2));
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.equal(h.overrides().anthropic.modelOverrides["claude-opus-5-5"].contextWindow, 1_000_000);
	assert.equal(
		JSON.parse(readFileSync(overridesPath, "utf8")).written.anthropic["claude-opus-5-5"].contextWindow,
		1_000_000,
	);
	h.handlers.get("session_shutdown")!({}, h.ctx);

	// With modelData:false after a 0.12.4 upgrade, adopted values are removed while hand edits stay.
	rmSync(overridesPath, { force: true });
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				"openai-codex": {
					modelOverrides: {
						"gpt-6.1-sol": { contextWindow: 400_000, promptCache: { short: 150 } },
					},
				},
			},
		}),
	);
	writeFileSync(
		legacyPath,
		JSON.stringify({
			version: 1,
			written: {
				"openai-codex": {
					"gpt-6.1-sol": { contextWindow: 922_000, promptCache: { short: 150 } },
				},
			},
		}),
	);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	resetProfileRuntime(dir);
	const off = harness({ withBridge: false, models: upgradeModels });
	off.handlers.get("session_start")!({ reason: "startup" }, off.ctx);
	await off.settle();
	assert.equal(existsSync(legacyPath), false);
	assert.deepEqual(off.overrides()["openai-codex"].modelOverrides["gpt-6.1-sol"], { contextWindow: 400_000 });
	assert.deepEqual(JSON.parse(readFileSync(overridesPath, "utf8")).written, {});
	off.handlers.get("session_shutdown")!({}, off.ctx);
});

test("CatalogSync lock-safe legacy retry preserves user manual 272000 and updates maxTokens across EIO orders, persistent EIO, and held startup lock", async (t) => {
	const legacyPath = legacyRecordPath(dir);
	const lockPath = `${realpathSync(dir)}/settings.json.lock`;
	t.after(() => {
		rmSync(legacyPath, { force: true });
		rmSync(lockPath, { recursive: true, force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	});

	// Legacy had contextWindow 272000; current record updated contextWindow to 128000 and tracks maxTokens 16000;
	// user manually reverted contextWindow in models.json back to 272000; published catalog has window 1M, maxTokens 128000.
	const seedState = () => {
		rmSync(cachePath, { force: true });
		rmSync(lockPath, { recursive: true, force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
		const modelsBefore = `${JSON.stringify(
			{
				providers: {
					anthropic: {
						modelOverrides: { "claude-opus-5-5": { contextWindow: 272_000, maxTokens: 16_000 } },
					},
				},
			},
			null,
			2,
		)}\n`;
		const legacyBefore = JSON.stringify({
			version: 1,
			reading: 7,
			written: { anthropic: { "claude-opus-5-5": { contextWindow: 272_000 } } },
		});
		const recordBefore = `${JSON.stringify({
			version: 1,
			written: { anthropic: { "claude-opus-5-5": { contextWindow: 128_000, maxTokens: 16_000 } } },
		})}\n`;
		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);
		writeFileSync(overridesPath, recordBefore);
		return { modelsBefore, legacyBefore, recordBefore, canonicalOverridesPath: realpathSync(overridesPath) };
	};

	const withOverridesEio = async (canonicalOverridesPath: string, fn: () => Promise<void> | void) => {
		const realRead = fs.readFileSync;
		const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
			if (target === canonicalOverridesPath) throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
			return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
		});
		syncBuiltinESMExports();
		try {
			await fn();
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}
	};

	const assertPreservedAndUpdated = (h: ReturnType<typeof harness>, label: string) => {
		const opus = h.overrides().anthropic.modelOverrides["claude-opus-5-5"];
		assert.equal(opus.contextWindow, 272_000, `${label}: user manual contextWindow 272000 preserved`);
		assert.equal(opus.maxTokens, 128_000, `${label}: legitimate maxTokens 16000 updated to published 128000`);
		const writtenOpus = JSON.parse(readFileSync(overridesPath, "utf8")).written.anthropic["claude-opus-5-5"];
		assert.equal(writtenOpus.contextWindow, undefined, `${label}: manual contextWindow not tracked`);
		assert.equal(writtenOpus.maxTokens, 128_000, `${label}: updated maxTokens tracked`);
		assert.equal(existsSync(legacyPath), false, `${label}: legacy file removed`);
	};

	// Order 1: EIO at startup -> startup retry -> refresh through real CatalogSync + settings lock.
	{
		const s = seedState();
		let h!: ReturnType<typeof harness>;
		await withOverridesEio(s.canonicalOverridesPath, () => {
			resetProfileRuntime(dir);
			h = harness({ withBridge: false });
		});
		assert.equal(existsSync(legacyPath), true, "Order 1: legacy kept on EIO");
		assert.equal(readFileSync(legacyPath, "utf8"), s.legacyBefore);
		assert.equal(readFileSync(overridesPath, "utf8"), s.recordBefore);
		assert.equal(readFileSync(modelsPath, "utf8"), s.modelsBefore);

		assert.equal(adoptLegacyRecord(dir), "adopted", "Order 1: startup retry adopts cleanly");
		assert.equal(existsSync(legacyPath), false);

		const t0 = Date.now();
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.ok(Date.now() - t0 < 2_500, "Order 1: refresh did not deadlock on settings lock");
		assertPreservedAndUpdated(h, "Order 1 (EIO -> retry -> refresh)");
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// Order 2: EIO at startup -> persistent EIO during refresh (both files untouched) -> EIO clears ->
	// first refresh adopts under existing settings lock without deadlocking -> retry -> refresh.
	{
		const s = seedState();
		let h!: ReturnType<typeof harness>;
		await withOverridesEio(s.canonicalOverridesPath, async () => {
			resetProfileRuntime(dir);
			h = harness({ withBridge: false });
			assert.equal(existsSync(legacyPath), true);

			h.notices.length = 0;
			await h.commands.get("cache-keeper-refresh")!("", h.ctx);
			assert.match(h.notices.at(-1)!, /cache-keeper-overrides\.json could not be read \(simulated EIO\)/);
			assert.equal(existsSync(lockPath), false, "Order 2: settings lock released after failed refresh");
		});
		assert.equal(existsSync(legacyPath), true, "Order 2: persistent EIO leaves legacy file untouched");
		assert.equal(readFileSync(legacyPath, "utf8"), s.legacyBefore);
		assert.equal(
			readFileSync(overridesPath, "utf8"),
			s.recordBefore,
			"Order 2: persistent EIO leaves overrides untouched",
		);
		assert.equal(
			readFileSync(modelsPath, "utf8"),
			s.modelsBefore,
			"Order 2: persistent EIO leaves models.json untouched",
		);

		// EIO has cleared: first refresh runs BEFORE any startup retry, adopting via adoptLegacyRecordLocked without deadlock.
		const t0 = Date.now();
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.ok(Date.now() - t0 < 2_500, "Order 2: refresh after EIO recovery did not self-deadlock");
		assertPreservedAndUpdated(h, "Order 2 (EIO -> refresh)");

		// Subsequent startup retry + refresh keep manual 272000 preserved and maxTokens updated.
		assert.equal(adoptLegacyRecord(dir), "absent");
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assertPreservedAndUpdated(h, "Order 2 (EIO -> refresh -> retry -> refresh)");
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// Order 2b: EIO at startup only -> EIO clears -> direct refresh -> retry -> refresh.
	{
		const s = seedState();
		let h!: ReturnType<typeof harness>;
		await withOverridesEio(s.canonicalOverridesPath, () => {
			resetProfileRuntime(dir);
			h = harness({ withBridge: false });
		});
		assert.equal(existsSync(legacyPath), true);
		assert.equal(readFileSync(overridesPath, "utf8"), s.recordBefore);

		const t0 = Date.now();
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.ok(Date.now() - t0 < 2_500, "Order 2b: direct refresh after startup EIO did not self-deadlock");
		assertPreservedAndUpdated(h, "Order 2b (startup EIO -> refresh)");

		assert.equal(adoptLegacyRecord(dir), "absent");
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assertPreservedAndUpdated(h, "Order 2b (startup EIO -> refresh -> retry -> refresh)");
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// Order 3: Held settings lock at startup (adoptLegacyRecord aborts non-fatally) -> lock releases ->
	// subsequent refresh runs adoptLegacyRecordLocked cleanly under its own lock before rewriting overrides.
	{
		const s = seedState();
		mkdirSync(lockPath);
		const startAt = Date.now();
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		assert.ok(Date.now() - startAt >= 2_900, "Order 3: startup waited on held settings lock");
		assert.equal(existsSync(lockPath), true, "Order 3: held lock preserved");
		assert.equal(existsSync(legacyPath), true, "Order 3: legacy file preserved while lock held");
		assert.equal(readFileSync(legacyPath, "utf8"), s.legacyBefore);
		assert.equal(readFileSync(overridesPath, "utf8"), s.recordBefore);
		assert.equal(readFileSync(modelsPath, "utf8"), s.modelsBefore);

		rmSync(lockPath, { recursive: true, force: true });
		const t0 = Date.now();
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.ok(Date.now() - t0 < 2_500, "Order 3: refresh after lock release adopted without self-deadlocking");
		assertPreservedAndUpdated(h, "Order 3 (held lock -> release -> refresh)");

		assert.equal(adoptLegacyRecord(dir), "absent");
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assertPreservedAndUpdated(h, "Order 3 (held lock -> release -> refresh -> retry -> refresh)");
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// Malformed written entries in cache-keeper-overrides.json alongside a legacy file abort refresh with all files intact.
	{
		const s = seedState();
		const malformed = JSON.stringify({ version: 1, written: { anthropic: null } });
		writeFileSync(overridesPath, malformed);
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		assert.equal(existsSync(legacyPath), true);
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		assert.match(
			h.notices.at(-1)!,
			/cache-keeper-overrides\.json could not be read \(it has malformed written entries\)/,
		);
		assert.equal(existsSync(legacyPath), true);
		assert.equal(readFileSync(legacyPath, "utf8"), s.legacyBefore);
		assert.equal(readFileSync(overridesPath, "utf8"), malformed);
		assert.equal(readFileSync(modelsPath, "utf8"), s.modelsBefore);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}
});

test("CatalogSync.writeOverrides reports the real failing file when leftover cache-keeper-models.json is present", async (t) => {
	const legacyPath = legacyRecordPath(dir);
	t.after(() => {
		rmSync(legacyPath, { force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	});
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	rmSync(cachePath, { force: true });

	const validModels = `${JSON.stringify(
		{
			providers: {
				anthropic: { modelOverrides: { "claude-opus-5-5": { contextWindow: 272_000, maxTokens: 16_000 } } },
			},
		},
		null,
		2,
	)}\n`;
	const validLegacy = JSON.stringify({
		version: 1,
		written: { anthropic: { "claude-opus-5-5": { contextWindow: 272_000 } } },
	});
	const validOverrides = `${JSON.stringify({
		version: 1,
		written: { anthropic: { "claude-opus-5-5": { maxTokens: 16_000 } } },
	})}\n`;

	// (a) models.json with comments + leftover cache-keeper-models.json reports the models.json error.
	{
		const commentedModels = '{ // user comment\n  "providers": {}\n}\n';
		writeFileSync(modelsPath, commentedModels);
		writeFileSync(legacyPath, validLegacy);
		writeFileSync(overridesPath, validOverrides);
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		const notice = h.notices.at(-1)!;
		assert.match(notice, /models\.json is not plain JSON .* so it is left as it is/);
		assert.doesNotMatch(notice, /cache-keeper-models\.json could not be adopted/);
		assert.equal(readFileSync(modelsPath, "utf8"), commentedModels);
		assert.equal(readFileSync(legacyPath, "utf8"), validLegacy);
		assert.equal(readFileSync(overridesPath, "utf8"), validOverrides);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// (b) unreadable/corrupt/unknown-version cache-keeper-overrides.json + leftover cache-keeper-models.json reports
	// the cache-keeper-overrides.json error, not the legacy file.
	for (const [label, badOverrides] of [
		["truncated JSON", '{"version":1,"written":{'],
		["unknown version", JSON.stringify({ version: 2, written: {} })],
		["malformed written", JSON.stringify({ version: 1, written: { anthropic: null } })],
	] as const) {
		writeFileSync(modelsPath, validModels);
		writeFileSync(legacyPath, validLegacy);
		writeFileSync(overridesPath, badOverrides);
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		const notice = h.notices.at(-1)!;
		assert.match(notice, /cache-keeper-overrides\.json could not be read/, label);
		assert.doesNotMatch(notice, /cache-keeper-models\.json could not be adopted/, label);
		assert.equal(readFileSync(modelsPath, "utf8"), validModels, label);
		assert.equal(readFileSync(legacyPath, "utf8"), validLegacy, label);
		assert.equal(readFileSync(overridesPath, "utf8"), badOverrides, label);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// (c) valid models.json + valid cache-keeper-overrides.json + corrupt/malformed cache-keeper-models.json reports
	// the legacy adoption error and leaves all 3 files intact.
	for (const [label, badLegacy] of [
		["truncated JSON", '{"version":1,"written":{'],
		["malformed written", JSON.stringify({ version: 1, written: { anthropic: null } })],
	] as const) {
		writeFileSync(modelsPath, validModels);
		writeFileSync(legacyPath, badLegacy);
		writeFileSync(overridesPath, validOverrides);
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		h.notices.length = 0;
		await h.commands.get("cache-keeper-refresh")!("", h.ctx);
		const notice = h.notices.at(-1)!;
		assert.match(notice, /cache-keeper-models\.json could not be adopted, so it is left as it is/, label);
		assert.doesNotMatch(notice, /cache-keeper-overrides\.json could not be read/, label);
		assert.equal(readFileSync(modelsPath, "utf8"), validModels, label);
		assert.equal(readFileSync(legacyPath, "utf8"), badLegacy, label);
		assert.equal(readFileSync(overridesPath, "utf8"), validOverrides, label);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}
});

test("modelData:false removeOverrides handles leftover cache-keeper-models.json on disk (adopt+remove and fail-closed)", async (t) => {
	const legacyPath = legacyRecordPath(dir);
	const lockPath = `${realpathSync(dir)}/settings.json.lock`;
	t.after(() => {
		rmSync(legacyPath, { force: true });
		rmSync(lockPath, { recursive: true, force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	});
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	rmSync(cachePath, { force: true });

	// 1. Successful adoption + removal inside removeOverrides when cache-keeper-models.json was still on disk after
	// startup (both with cache-keeper-overrides.json absent so hasLegacyRecord is the sole trigger, and with it present).
	for (const withCurrentRecord of [false, true]) {
		const modelsBefore = `${JSON.stringify(
			{
				providers: {
					anthropic: {
						modelOverrides: {
							"claude-opus-5-5": {
								contextWindow: 400_000,
								maxTokens: 16_000,
								promptCache: { short: 150 },
							},
						},
					},
				},
			},
			null,
			2,
		)}\n`;
		const legacyBefore = JSON.stringify({
			version: 1,
			written: {
				anthropic: { "claude-opus-5-5": { contextWindow: 922_000, promptCache: { short: 150 } } },
			},
		});
		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);
		if (withCurrentRecord) {
			writeFileSync(
				overridesPath,
				JSON.stringify({ version: 1, written: { anthropic: { "claude-opus-5-5": { maxTokens: 16_000 } } } }),
			);
		} else {
			rmSync(overridesPath, { force: true });
		}

		// Defer startup adoption with a transient EIO on legacyPath so cache-keeper-models.json is still on disk
		// when session_start invokes removeOverrides.
		const canonicalLegacyPath = realpathSync(legacyPath);
		const realRead = fs.readFileSync;
		const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
			if (target === canonicalLegacyPath) throw Object.assign(new Error("simulated startup EIO"), { code: "EIO" });
			return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
		});
		syncBuiltinESMExports();
		let h!: ReturnType<typeof harness>;
		try {
			resetProfileRuntime(dir);
			h = harness({ withBridge: false });
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(existsSync(legacyPath), true, `withCurrentRecord=${withCurrentRecord}: legacy still on disk`);

		h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
		await h.settle();

		assert.equal(existsSync(legacyPath), false, `withCurrentRecord=${withCurrentRecord}: legacy adopted and removed`);
		assert.equal(existsSync(lockPath), false, `withCurrentRecord=${withCurrentRecord}: settings lock released`);
		assert.deepEqual(
			h.overrides().anthropic.modelOverrides["claude-opus-5-5"],
			withCurrentRecord ? { contextWindow: 400_000 } : { contextWindow: 400_000, maxTokens: 16_000 },
			`withCurrentRecord=${withCurrentRecord}: owned fields removed, manual edits preserved`,
		);
		assert.deepEqual(JSON.parse(readFileSync(overridesPath, "utf8")), { version: 1, written: {} });
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}

	// 2. Failed adoption inside removeOverrides leaves all 3 files byte-identical (malformed legacy OR unreadable current).
	const modelsBefore = `${JSON.stringify(
		{
			providers: {
				anthropic: {
					modelOverrides: { "claude-opus-5-5": { contextWindow: 400_000, maxTokens: 16_000 } },
				},
			},
		},
		null,
		2,
	)}\n`;
	const validLegacy = JSON.stringify({
		version: 1,
		written: { anthropic: { "claude-opus-5-5": { contextWindow: 400_000 } } },
	});
	const validOverrides = `${JSON.stringify({
		version: 1,
		written: { anthropic: { "claude-opus-5-5": { maxTokens: 16_000 } } },
	})}\n`;

	for (const [label, legacyContent, overridesContent] of [
		["malformed legacy written", JSON.stringify({ version: 1, written: { anthropic: null } }), validOverrides],
		["truncated legacy JSON", '{"version":1,"written":{', validOverrides],
		["unreadable current overrides", validLegacy, JSON.stringify({ version: 2, written: {} })],
	] as const) {
		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyContent);
		writeFileSync(overridesPath, overridesContent);
		resetProfileRuntime(dir);
		const h = harness({ withBridge: false });
		h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
		await h.settle();
		assert.equal(existsSync(lockPath), false, `${label}: settings lock released`);
		assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, `${label}: models.json byte-identical`);
		assert.equal(
			readFileSync(legacyPath, "utf8"),
			legacyContent,
			`${label}: cache-keeper-models.json byte-identical`,
		);
		assert.equal(
			readFileSync(overridesPath, "utf8"),
			overridesContent,
			`${label}: cache-keeper-overrides.json byte-identical`,
		);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	}
});
