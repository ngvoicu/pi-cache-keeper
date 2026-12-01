// The model data end to end, with a fake Pi registry and providers.dev served from fixtures: what is fetched, what goes
// into models.json (what providers.dev publishes for a model on Pi's own provider, nothing for a proxy's), what the footer
// and /cache-keeper show (providers.dev's values for the entries the route reaches, and nothing else).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Settings, models.json and the saved data are read from the agent directory, so it is set before the extension loads.
const dir = mkdtempSync(join(tmpdir(), "pck-flow-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
const storePath = join(dir, "cache-keeper-models.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
const { default: cacheKeeper } = await import("../index.ts");
const { summary, OPENAI_RETENTION } = await import("./data-fixture.ts");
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
	{ provider: "provimux", id: "gpt-6.1-sol", baseUrl: "http://127.0.0.1:18317/backend-api/", contextWindow: 500_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "claude-opus-5-5", baseUrl: "http://127.0.0.1:18317/backend-api/", contextWindow: 1_000_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "devin/claude-opus-5-5", baseUrl: "http://127.0.0.1:18317/backend-api/", contextWindow: 1_000_000, maxTokens: 128_000, cost: priced },
	{ provider: "provimux", id: "devin/swe-2", baseUrl: "http://127.0.0.1:18317/backend-api/", contextWindow: 262_000, maxTokens: 128_000, cost: priced },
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
	return { handlers, commands, statuses, notices, requests, selected, refreshed, state, ctx, settle, overrides, reload, branch, select, emit: pi.events.emit, emitted, model: () => current };
}

test.after(() => rmSync(dir, { recursive: true }));

const providersAsked = (h: ReturnType<typeof harness>) => [...new Set(h.requests.map((request) => new URL(request.url).searchParams.get("provider")).filter(Boolean))].sort();

test("a session start fetches providers.dev's answers for the entries pi's models reach, writes what it publishes into models.json for Pi's own providers, reloads the models and shows providers.dev's values in the footer", async () => {
	const h = harness();
	// The proxy extension may speak before this one's session starts.
	h.emit("model-upstreams", ROUTES);
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown", "before any data was fetched: nothing known, Pi's own values are not shown");
	assert.equal(h.emitted.at(-1), "model-upstreams:request", "proxy extensions are asked where their models come from");
	await h.settle();

	// providers.dev gets no credentials, only provider names: those of the match for Pi's own providers (Pi signed in
	// with the logins here), and those of the entries the proxy named.
	for (const request of h.requests) assert.equal(Object.keys(request.headers).some((name) => name.toLowerCase() === "authorization"), false);
	assert.deepEqual(providersAsked(h), ["claude-subscription", "devin", "openai", "openai-codex"]);
	assert.ok(h.requests.some((request) => request.url.endsWith("/listings/devin")), "and their listings");

	assert.deepEqual(h.overrides(), {
		// Pi's ChatGPT login is the Codex login's entry: its window, its 5 minutes, the API list price it is counted at.
		"openai-codex": { modelOverrides: { "gpt-6.1-sol": { contextWindow: 922_000, promptCache: { short: 300 }, cost: priced } } },
		// Pi's Claude login is claude-subscription's entry: its hour on both tiers replaces Pi's 5 minutes.
		anthropic: { modelOverrides: { "claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000, promptCache: { short: 3600, long: 3600 }, cost: priced } } },
		// Nothing for the proxy's models: its extension registers them with providers.dev's values itself.
	});
	assert.deepEqual(h.refreshed, [["anthropic", "openai-codex"]]);
	// The session's model (the proxy's GPT-6.1 Sol) is not one written: it is not selected again.
	assert.deepEqual(h.selected, []);
	// Login or key, not known which answers (R8): the smaller window and short lifetime; no long tier both state; the
	// dearer whole price (a tie: the first entry, the login's reference price); access unknown.
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub or api, counted at $2/$10 per M");
	assert.match(h.notices.join("\n"), /Model data from https:\/\/providers\.dev: 2 models updated/);
	const saved = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(saved.datasetVersion, "d1");
	assert.equal(saved.reading, DATA_READING);
	assert.deepEqual(saved.providers.devin.map((one: { ref: string }) => one.ref), ["devin/claude-opus-5-5", "devin/swe-2"], "the answers, held as received");
	assert.deepEqual(saved.upstreams.provimux["claude-opus-5-5"], ROUTES.models["claude-opus-5-5"]);
	assert.deepEqual(Object.keys(saved.written).sort(), ["anthropic", "openai-codex"]);
});

test("the next session start asks nothing while the data is fresh; changing the model updates the footer", async () => {
	const h = harness();
	h.emit("model-upstreams", ROUTES);
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	assert.deepEqual(h.requests, []);
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub or api, counted at $2/$10 per M", "the saved data is shown at once");
	h.select("openai-codex", "gpt-6.1-sol");
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub, counted at $2/$10 per M");
	h.select("provimux", "devin/swe-2");
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub, no per-token price");
	h.select("openai-codex", "unknown-model");
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown · providers.dev: no data for this model");
});

test("data saved by an earlier version (values worked out, reading 5) is not read: fetched again once at the next start, though fresh and of the same dataset; models.json keeps this extension's values as its own", async () => {
	const saved = JSON.parse(readFileSync(storePath, "utf8"));
	const earlier = { ...saved, reading: 5, providers: { "openai-codex": { "gpt-6.1-sol": { window: 922_000 } } } };
	writeFileSync(storePath, JSON.stringify(earlier));
	const before = readFileSync(modelsPath, "utf8");

	const h = harness();
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	// Until it is read again, nothing is known: the earlier values are not shown.
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
	await h.settle();
	assert.equal(h.requests[0]?.url, "https://providers.dev/api/v1/meta");
	assert.ok(h.requests.some((request) => request.url.includes("/entries?provider=openai-codex")), "the same dataset is downloaded again");
	const after = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(after.reading, DATA_READING);
	assert.deepEqual(after.written, saved.written, "which overrides are this extension's own is kept");
	assert.equal(readFileSync(modelsPath, "utf8"), before, "the same data: models.json unchanged, no value left behind as the user's");

	// Once: the next start asks nothing.
	const next = harness();
	next.handlers.get("session_start")!({ reason: "startup" }, next.ctx);
	await next.settle();
	assert.deepEqual(next.requests, []);
});

test("/cache-keeper-refresh fetches again, keeps a value the user set, and a failed refresh keeps models.json", async () => {
	const h = harness();
	h.emit("model-upstreams", ROUTES);
	h.select("openai-codex", "gpt-6.1-sol");
	// The user sets a window by hand, and removes a lifetime this extension wrote.
	const file = JSON.parse(readFileSync(modelsPath, "utf8"));
	file.providers["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow = 400_000;
	delete file.providers.anthropic.modelOverrides["claude-opus-5-5"].promptCache;
	writeFileSync(modelsPath, JSON.stringify(file));
	h.reload();
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.ok(h.requests.some((request) => request.url.includes("/entries?provider=openai-codex")), "a forced refresh downloads again");
	assert.equal(h.overrides()["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow, 400_000, "the user's window stays");
	assert.deepEqual(h.overrides().anthropic.modelOverrides["claude-opus-5-5"].promptCache, { short: 3600, long: 3600 }, "a removed value is filled again");
	assert.match(h.notices.at(-1)!, /1 model updated in .*models\.json\nThis model: openai-codex\/gpt-6\.1-sol: subscription, window 922,000, output limit unknown, cache 5 min, counted at \$2\/\$10 per million in\/out, cache read \$0\.1, cache write \$2\.5, the API list price of openai\/gpt-6\.1-sol \(this account is not billed per token\)$/);
	// The footer shows providers.dev's window, not the user's: the user's is Pi's.
	h.notices.length = 0;
	await h.commands.get("cache-keeper")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /\ncompact when full: [^\n]*of 922k tokens/);

	const before = readFileSync(modelsPath, "utf8");
	h.state.online = false;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /could not fetch the model data from providers\.dev: offline\. The data fetched before stays in use; \/cache-keeper-refresh tries again\./);
	assert.equal(readFileSync(modelsPath, "utf8"), before);
	// The saved data stays in use, and the footer says so right away, with its age.
	assert.equal(h.statuses.get("cache-keeper"), "⚠ providers.dev refresh failed: data 1m old · short 5m · long unknown · sub, counted at $2/$10 per M");
	// A refresh that works again takes the warning away.
	h.state.online = true;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub, counted at $2/$10 per M");

	// An argument is not taken: it is said to be ignored, and the command runs as without it.
	h.notices.length = 0;
	await h.commands.get("cache-keeper-refresh")!("now", h.ctx);
	assert.equal(h.notices[0], '/cache-keeper-refresh takes no arguments, so "now" was ignored.');
	assert.match(h.notices.at(-1)!, /^Model data from https:\/\/providers\.dev: no model's values changed in .*models\.json\nThis model: /);
	// A model providers.dev has no entry for is said in plain words.
	h.select("openai-codex", "no-such-model");
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /\nThis model: no providers\.dev entry for this model: its cache lifetimes and price are unknown, and so are its window and output limit$/);
	await h.commands.get("cache-keeper")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /\nmodel data from providers\.dev: no providers\.dev entry for this model: [^\n]*; Pi's openai-codex with a subscription login is openai-codex on providers\.dev \(dataset d1, checked \d+ s ago; \/cache-keeper-refresh fetches it again\)\n/);
});

test("with modelData set to false, nothing is read or fetched: the values this extension wrote are taken out of models.json, the user's stay, and nothing more is written", async () => {
	const before = JSON.parse(readFileSync(modelsPath, "utf8"));
	const written = JSON.parse(readFileSync(storePath, "utf8")).written;
	assert.equal(before.providers["openai-codex"].modelOverrides["gpt-6.1-sol"].contextWindow, 400_000, "set by the user in the test above");
	assert.ok(Object.keys(written).length > 0, "values written while it was on");
	assert.deepEqual(before.providers.anthropic.modelOverrides["claude-opus-5-5"].promptCache, { short: 3600, long: 3600 }, "written while it was on");
	// The user's own value on a model this extension never wrote, too.
	before.providers.anthropic.modelOverrides["claude-user-only"] = { contextWindow: 123_000 };
	writeFileSync(modelsPath, JSON.stringify(before));
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { modelData: false } }));
	// The settings are read when the extension loads, so this is what a /reload after the edit does.
	const { default: reloaded } = await import(`../index.ts?off=${Date.now()}`);
	const h = harness({ extension: reloaded });
	h.emit("model-upstreams", ROUTES);
	h.select("openai-codex", "gpt-6.1-sol");
	h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
	await h.settle();
	// What this extension wrote is gone; what the user set stays.
	const after = JSON.parse(readFileSync(modelsPath, "utf8"));
	assert.deepEqual(after.providers["openai-codex"].modelOverrides["gpt-6.1-sol"], { contextWindow: 400_000 }, "only the user's window is left");
	assert.equal(after.providers.anthropic.modelOverrides["claude-opus-5-5"], undefined, "this extension's values taken out");
	assert.deepEqual(after.providers.anthropic.modelOverrides["claude-user-only"], { contextWindow: 123_000 }, "the user's model untouched");
	assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).written, {}, "nothing is this extension's any more");
	// From now on nothing more is written or fetched: an answer naming an entry not fetched, a refresh, another start.
	const cleaned = readFileSync(modelsPath, "utf8");
	h.emit("model-upstreams:answered", { provider: "provimux", model: "gpt-6.1-sol", upstreams: [key("anthropic/claude-opus-5-5")] });
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
	await h.settle();
	assert.deepEqual(h.requests, [], "nothing sent to the network");
	assert.equal(readFileSync(modelsPath, "utf8"), cleaned, "nothing more written into models.json");
	assert.match(h.notices.find((one) => one.startsWith("Nothing was fetched"))!, /^Nothing was fetched: model data from providers\.dev is off\./);
	// Nothing from providers.dev, and Pi's own values are not read either.
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
	h.notices.length = 0;
	await h.commands.get("cache-keeper")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /\nmodel data from providers\.dev: off\. Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi\.\n/);
	assert.match(h.notices.at(-1)!, /\ncompact when full: [^\n]*providers\.dev publishes no window for the current model, so this extension compacts nothing on it/);
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
});

test("a proxy model: the values of the entries its gateway named, fetched as soon as it says; an answer names its entry, and one from elsewhere is warned about; a gateway that names none gives no values", async () => {
	rmSync(storePath);
	writeFileSync(modelsPath, "{}");
	const h = harness();
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	// Nobody said where the proxy's models come from: read as a model of Pi's provider "provimux", which the match does
	// not list: no entry.
	assert.equal(h.overrides()?.provimux, undefined);
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown · providers.dev: no data for this model");

	// A gateway that names no entry: still nothing, never an entry found by the model's name or its upstream's provider.
	h.emit("model-upstreams", UNNAMED);
	await h.settle();
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown · no data: no providers.dev entry named");

	// Said during the session: what is new to look up is fetched; models.json is not written for the proxy's models.
	h.requests.length = 0;
	h.emit("model-upstreams", ROUTES);
	await h.settle();
	assert.ok(providersAsked(h).includes("devin") && providersAsked(h).includes("openai"), "the entries named, the fallbacks' too");
	assert.equal(h.overrides()?.provimux, undefined);
	// The same again changes nothing and asks nothing.
	h.requests.length = 0;
	h.emit("model-upstreams", JSON.parse(JSON.stringify(ROUTES)));
	await h.settle();
	assert.deepEqual(h.requests, []);

	// Opus on the proxy: the Claude login's hour, at the API list price.
	h.select("provimux", "claude-opus-5-5");
	const LOGIN = "short 1h · long 1h · sub, counted at $2/$10 per M";
	assert.equal(h.statuses.get("cache-keeper"), LOGIN);
	const answered = (upstreams: unknown[], model = "claude-opus-5-5", provider = "provimux") => h.emit("model-upstreams:answered", { provider, model, upstreams });
	answered([login("claude-subscription/claude-opus-5-5")]);
	assert.equal(h.statuses.get("cache-keeper"), LOGIN);
	// An answer whose entry is the API key's, of a provider not held yet: it is fetched; then its values, with a warning
	// right at the front.
	answered([key("anthropic/claude-opus-5-5")]);
	await h.settle();
	assert.ok(providersAsked(h).includes("anthropic"), "the answer's entry is fetched");
	assert.equal(h.statuses.get("cache-keeper"), "⚠ answered by anthropic (API key) · short 5m · long 1h · api $2/$10 per M");
	h.notices.length = 0;
	await h.commands.get("cache-keeper")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /model data from providers\.dev: claude-subscription\/claude-opus-5-5: [^;]*; the last answer came from anthropic \(API key\): anthropic\/claude-opus-5-5: API, [^;]*cache 5 min/);
	// pi-provimux 105.0.12 says the entry just before its report, which names none: the report takes it.
	h.emit("model-upstreams:answered-entry", { provider: "provimux", model: "claude-opus-5-5", entry: "anthropic/claude-opus-5-5" });
	answered([{ provider: "anthropic", subscription: false }]);
	assert.equal(h.statuses.get("cache-keeper"), "⚠ answered by anthropic (API key) · short 5m · long 1h · api $2/$10 per M");
	// An answer naming no entry: that answer's values are unknown, never those of what the gateway expects for the model.
	answered([]);
	const UNNAMED_ANSWER = "cache lifetime unknown · sub or api, price unknown · no data: no providers.dev entry named";
	assert.equal(h.statuses.get("cache-keeper"), UNNAMED_ANSWER);
	// What answered for another model does not touch this one.
	answered([key("anthropic/claude-opus-5-5")], "claude-opus-5-5", "anthropic");
	assert.equal(h.statuses.get("cache-keeper"), UNNAMED_ANSWER);
	// The next answer that names its entry has that entry's values again.
	answered([login("claude-subscription/claude-opus-5-5")]);
	assert.equal(h.statuses.get("cache-keeper"), LOGIN);
	// Devin's login: its reference price; SWE-2: no per-token price, its window only.
	h.select("provimux", "devin/claude-opus-5-5");
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long unknown · sub, counted at $4/$20 per M");
});

test("saved routes with hostile ids (a hand-edited store): loaded through the report parser, so /cache-keeper and the footer print none raw", async () => {
	const hostile = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "store-hostile-ids.json"), "utf8"));
	const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u;
	writeFileSync(modelsPath, "{}");
	writeFileSync(storePath, JSON.stringify({ ...hostile, reading: DATA_READING, checkedAt: Date.now() }));
	const h = harness();
	for (const id of Object.keys(hostile.upstreams.provimux).filter((id) => catalog.some((m) => m.provider === "provimux" && m.id === id))) {
		h.select("provimux", id);
		h.notices.length = 0;
		await h.commands.get("cache-keeper")!("", h.ctx);
		const text = h.notices.at(-1)!;
		for (const line of text.split("\n")) assert.doesNotMatch(line, UNSAFE, id);
		const data = text.split("\n").find((line) => line.startsWith("model data from providers.dev: "))!;
		assert.ok(data.length < 1_000, `${id}: ${data.length} code units`);
		assert.doesNotMatch(h.statuses.get("cache-keeper") ?? "", UNSAFE, id);
	}
	assert.equal(h.requests.length, 0);
});

test("a refresh that wrote models.json but did not get Pi to load it says so, and how far it got", async () => {
	// Pi's reload of its models fails after models.json was written: the file has the new values, Pi has not loaded them.
	rmSync(storePath, { force: true });
	writeFileSync(modelsPath, "{}");
	let h = harness();
	h.select("openai-codex", "gpt-6.1-sol");
	const reload = h.ctx.modelRegistry.refresh;
	h.ctx.modelRegistry.refresh = async () => {
		throw new Error("fixture registry reload failed");
	};
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.notEqual(readFileSync(modelsPath, "utf8"), "{}");
	assert.match(
		h.notices.at(-1)!,
		/^pi-cache-keeper wrote the new model data into .*models\.json, but Pi has not loaded it: fixture registry reload failed\. Pi uses the new values when it next reloads its models \(at the latest at its next start\); the footer and \/cache-keeper use the new data now\.$/,
	);
	h.ctx.modelRegistry.refresh = reload;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /no model's values changed/);
	assert.notEqual(h.model()!.contextWindow, 922_000);
	h.reload();
	assert.equal(h.ctx.modelRegistry.find("openai-codex", "gpt-6.1-sol")!.contextWindow, 922_000);

	// Pi loaded them, and selecting the model in use again failed.
	rmSync(storePath, { force: true });
	writeFileSync(modelsPath, "{}");
	h = harness();
	h.select("openai-codex", "gpt-6.1-sol");
	h.ctx.modelRegistry.find = () => {
		throw new Error("fixture select failed");
	};
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.deepEqual(h.refreshed.length, 1);
	assert.match(
		h.notices.at(-1)!,
		/^pi-cache-keeper wrote the new model data into .*models\.json and Pi loaded it, but selecting the model in use again failed: fixture select failed\. It takes the new values when you select it again, or at Pi's next start; /,
	);
});

test("routes said while a refresh runs: what they add is fetched when it ends, once", async () => {
	rmSync(storePath);
	writeFileSync(modelsPath, "{}");
	const h = harness();
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	// The proxy extension answers the request while the first refresh is still asking providers.dev.
	h.emit("model-upstreams", ROUTES);
	await h.settle();
	await h.settle();
	const asked = h.requests.map((request) => new URL(request.url).searchParams.get("provider")).filter(Boolean);
	assert.ok(asked.includes("devin") && asked.includes("openai"), `fetched: ${asked.join(", ")}`);
	const refreshes = h.notices.filter((notice) => notice.startsWith("Model data from")).length;
	assert.ok(refreshes === 1 || refreshes === 2, `${refreshes} notices: one per refresh`);
	assert.equal(asked.filter((provider) => provider === "devin").length, 1, "devin is asked for once");
	// Offline, a refresh that fails is not tried again and again.
	h.requests.length = 0;
	h.state.online = false;
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	h.emit("model-upstreams", { provider: "provimux", models: { x: { upstreams: [key("nowhere/x")] } } });
	await h.settle();
	await h.settle();
	assert.ok(h.requests.length <= 3, `asked ${h.requests.length} times`);
});

test("nothing is fetched on its own in PI_OFFLINE mode or without a UI, and models.json with comments is left alone", async () => {
	rmSync(storePath);
	process.env.PI_OFFLINE = "1";
	const offline = harness();
	offline.handlers.get("session_start")!({ reason: "startup" }, offline.ctx);
	await offline.settle();
	assert.deepEqual(offline.requests, []);
	assert.equal(offline.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown · providers.dev: no data (PI_OFFLINE)");
	delete process.env.PI_OFFLINE;
	const print = harness();
	print.handlers.get("session_start")!({ reason: "startup" }, { ...print.ctx, hasUI: false });
	await print.settle();
	assert.deepEqual(print.requests, []);

	const commented = '{ // mine\n "providers": {} }';
	writeFileSync(modelsPath, commented);
	const h = harness();
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.match(h.notices.at(-1)!, /^pi-cache-keeper fetched and saved the model data from providers\.dev but could not put it into .*models\.json: .*models\.json is not plain JSON .* so it is left as it is\. .*models\.json keeps the values it had; the footer and \/cache-keeper use the new data\. \/cache-keeper-refresh tries again\.$/);
	assert.equal(readFileSync(modelsPath, "utf8"), commented);
});

test("providers.dev blocked from the start: the footer says so", async () => {
	rmSync(storePath, { force: true });
	writeFileSync(modelsPath, "{}");
	const h = harness({ online: false });
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown", "nothing about providers.dev while the first fetch runs");
	await h.settle();
	// Right at the front, before the values that are missing because of it.
	assert.equal(h.statuses.get("cache-keeper"), "⚠ providers.dev: no data, fetch failed · cache lifetime unknown · sub or api, price unknown");
	assert.equal(h.notices.length, 0, "a refresh at the start fails without a notice");
	// Reachable again: the data replaces the message.
	h.state.online = true;
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	assert.doesNotMatch(h.statuses.get("cache-keeper")!, /fetch failed|refresh failed/);
});

test("/cache-keeper names the providers.dev provider of a model on Pi's own provider: providers.dev's match of Pi's providers, saved; never read: no entry, and no table of the extension's own", async () => {
	const line = async (h: ReturnType<typeof harness>) => {
		h.notices.length = 0;
		await h.commands.get("cache-keeper")!("", h.ctx);
		return /model data from providers\.dev: (.*)/.exec(h.notices.at(-1)!)![1];
	};
	// Never read: no entry for Pi's providers, said as such.
	rmSync(storePath, { force: true });
	writeFileSync(modelsPath, "{}");
	let h = harness({ piProviders: null });
	h.select("anthropic", "claude-opus-5-5");
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	assert.ok(h.requests.some((request) => request.url === "https://providers.dev/api/v1/pi-providers?limit=200&offset=0"), "the match is asked for with the dataset");
	assert.match(await line(h), /^no providers\.dev entry for this model: [^;]*; providers\.dev's match of Pi's providers has not been read yet, so Pi's anthropic has no entry \(the match could not be read at the last refresh: providers\.dev listed none of Pi's providers; none is used\) \(/);
	assert.equal(h.overrides()?.anthropic, undefined, "nothing written");

	// Read: saved with the data, and named.
	h = harness();
	await h.commands.get("cache-keeper-refresh")!("", h.ctx);
	const saved = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(saved.piProviders.zai, { apiKey: ["zai-coding-plan"], login: null });
	assert.deepEqual(saved.piProviders.anthropic, { apiKey: ["anthropic"], login: ["claude-subscription"] });
	h.select("anthropic", "claude-opus-5-5");
	assert.match(await line(h), /^claude-subscription\/claude-opus-5-5: subscription, [^;]*; Pi's anthropic with a subscription login is claude-subscription on providers\.dev \(dataset d1, checked /);
	h.ctx.modelRegistry.isUsingOAuth = () => false;
	h.select("zai", "glm-5.4");
	assert.match(await line(h), /; Pi's zai with an API key is zai-coding-plan on providers\.dev \(/);
	h.select("minimax", "some-model");
	assert.match(await line(h), /; Pi's minimax with an API key is minimax or minimax-coding-plan on providers\.dev \(one of them, not known which: the smallest window and lifetime, the dearest whole price\) \(/);
	h.select("radius", "some-model");
	assert.match(await line(h), /; providers\.dev's match of Pi's providers has no provider for Pi's radius with an API key \(/);
	// A provider the match does not list (one of models.json): no entry, never one by Pi's id.
	h.select("my-gateway", "some-model");
	assert.match(await line(h), /^no providers\.dev entry for this model: [^;]*; providers\.dev's match of Pi's providers has no provider for Pi's my-gateway with an API key \(/);

	// providers.dev unreachable at the next start: the saved match stays in use.
	h = harness({ online: false });
	h.ctx.modelRegistry.isUsingOAuth = () => false;
	h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	await h.settle();
	h.select("zai", "glm-5.4");
	assert.match(await line(h), /; Pi's zai with an API key is zai-coding-plan on providers\.dev \(/);
});
