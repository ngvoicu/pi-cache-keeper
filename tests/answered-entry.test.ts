// What answered, named by the gateway (Provimux, through pi-provimux): each answer's providers.dev entry, and its values
// read from providers.dev for that entry, and from nowhere else. Provimux's own figures are not read.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Settings, models.json and the saved data are read from the agent directory, so it is set before the extension loads.
const dir = mkdtempSync(join(tmpdir(), "pck-entry-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
const storePath = join(dir, "cache-keeper-models.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
const { default: cacheKeeper } = await import("../index.ts");
const { parseAnsweredEvent, parseEntryEvent, parseUpstreamsEvent } = await import("../model-data.ts");
const { datasetOf, gatewayRoute, shownValues } = await import("../shown.ts");
const { resetProcessModelData, store, summary } = await import("./data-fixture.ts");
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fireworks = JSON.parse(readFileSync(join(fixtures, "fireworks-entries.json"), "utf8")) as { entries: Array<{ ref: string; pricing: { rules: Array<{ meter: string; amount: number }> } }> };
// openai-codex/gpt-6.2-sol and claude-subscription/claude-opus-5-5 as providers.dev gave them on 2026-12-01.
const codex = JSON.parse(readFileSync(join(fixtures, "openai-codex-gpt-6.2-sol.json"), "utf8")) as { data: Array<Record<string, any>> };
const opusLogin = JSON.parse(readFileSync(join(fixtures, "claude-subscription-opus-5-5.json"), "utf8")) as { data: Array<Record<string, any>> };

const OPENROUTER = "openrouter/anthropic/claude-fable-5.2";
const LOGIN_ENTRY = "claude-subscription/claude-fable-5-2";
const OPUS = "claude-subscription/claude-opus-5-5";
// What providers.dev publishes for the entries the gateway names.
const PUBLISHED = [
	summary(OPENROUTER, { window: 1_000_000, maxOutput: 128_000, short: 300, long: 3600, cost: { input: 10, output: 50, cacheRead: 0.5, cacheWrite: 12.5 }, piRef: null }),
	summary(LOGIN_ENTRY, { window: 1_000_000, maxOutput: 128_000, short: 3600, long: 3600, cost: { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 }, access: "subscription", billing: "reference", priceFrom: "anthropic/claude-fable-5-2", piRef: null }),
	...opusLogin.data,
];
// The rows the stand-in providers.dev serves: these, and what a test adds.
const served: Array<{ provider: string; model: string }> = [...(PUBLISHED as never[])];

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
const proxy = (id: string, cost = { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 }): FakeModel => ({ provider: "provimux", id, api: "anthropic-messages", baseUrl: "http://127.0.0.1:18517", contextWindow: 200_000, maxTokens: 64_000, cost });
const catalog: FakeModel[] = [proxy("claude-fable-5-2"), proxy("opus", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), proxy("house-model", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })];

/** `branch`: the session's entries, as one branch; `sessions`: Pi's own SessionManager in its place (a real tree). */
function harness(branch: unknown[] = [], sessions?: { getBranch(): unknown[]; getEntries(): unknown[]; appendCustomEntry(type: string, data: unknown): string }, keeper: (pi: never) => void = cacheKeeper) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const requests: string[] = [];
	const effective = (): FakeModel[] => {
		let file: { providers?: Record<string, { modelOverrides?: Record<string, Partial<FakeModel>> }> } = {};
		try {
			file = JSON.parse(readFileSync(modelsPath, "utf8"));
		} catch {
			// None yet.
		}
		return catalog.map((model) => {
			const override = file.providers?.[model.provider]?.modelOverrides?.[model.id] ?? {};
			return { ...model, ...override, promptCache: override.promptCache ? { ...model.promptCache, ...override.promptCache } : model.promptCache, cost: { ...model.cost, ...override.cost } };
		});
	};
	let registered = effective();
	let current: FakeModel | undefined = registered[0];
	globalThis.fetch = (async (input: string) => {
		const url = String(input);
		requests.push(url);
		assert.ok(url.startsWith("https://providers.dev/"), `asked ${url}`);
		const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
		if (url === "https://providers.dev/api/v1/meta") return json({ meta: { dataset_version: "d1" }, data: {} });
		if (url.startsWith("https://providers.dev/api/v1/pi-providers?")) return json({ meta: {}, next_offset: null, data: [{ pi_provider: "anthropic", api_key: { providers: ["anthropic"] }, login: { providers: ["claude-subscription"] } }] });
		if (url.startsWith("https://providers.dev/api/v1/listings/")) return { ok: false, status: 404, json: async () => ({}) };
		const provider = new URL(url).searchParams.get("provider");
		return json({ meta: { dataset_version: "d1" }, next_offset: null, data: served.filter((one) => one.provider === provider) });
	}) as never;
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const pi = {
		events: {
			on: (channel: string, handler: (data: unknown) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
				return () => {};
			},
			emit: (channel: string, data: unknown) => {
				for (const handler of listeners.get(channel) ?? []) handler(data);
			},
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) => commands.set(name, command.handler),
		appendEntry: (customType: string, data: unknown) => (sessions ? sessions.appendCustomEntry(customType, data) : branch.push({ type: "custom", customType, data, id: `c${branch.length}`, parentId: null, timestamp: new Date().toISOString() })),
		getThinkingLevel: () => "high",
		setThinkingLevel: () => {},
		setModel: async (model: FakeModel) => {
			current = model;
			return true;
		},
	};
	resetProcessModelData();
	keeper(pi as never);
	const ctx = {
		hasUI: true,
		mode: "print",
		cwd: dir,
		get model() {
			return current;
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		sessionManager: { getBranch: () => (sessions ? sessions.getBranch() : branch), getEntries: () => (sessions ? sessions.getEntries() : branch), getSessionId: () => "s1", getSessionFile: () => undefined },
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (message: string) => notices.push(message),
		},
		modelRegistry: {
			getAvailable: () => registered,
			find: (provider: string, id: string) => registered.find((model) => model.provider === provider && model.id === id),
			getProviderDisplayName: (provider: string) => provider,
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: false } } }),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "proxy-key" }),
			refresh: async () => {
				registered = effective();
			},
		},
	};
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	const select = (id: string) => {
		current = registered.find((model) => model.id === id);
		handlers.get("model_select")!({}, ctx);
	};
	const note = async () => {
		notices.length = 0;
		await commands.get("cache-keeper")!("", ctx);
		return /model data from providers\.dev: (.*)/.exec(notices.at(-1)!)![1];
	};
	return { handlers, commands, notices, statuses, requests, ctx, settle, select, note, branch, emit: pi.events.emit, overrides: () => (existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")).providers : undefined) };
}

test.after(() => rmSync(dir, { recursive: true }));

test("what answered: an upstream's entry is read and kept whole; the entry event names it; a route's entries too", () => {
	const upstreams = (entryValue: unknown) => parseAnsweredEvent({ provider: "provimux", model: "m", upstreams: [{ provider: "openrouter", subscription: false, entry: entryValue, accounts: ["a.x"] }] })!.upstreams;
	assert.deepEqual(upstreams(OPENROUTER), [{ provider: "openrouter", subscription: false, entry: OPENROUTER }]);
	assert.deepEqual(upstreams(null), [{ provider: "openrouter", subscription: false, entry: null }]);
	assert.deepEqual(upstreams(undefined), [{ provider: "openrouter", subscription: false }]);
	for (const value of ["", 7]) assert.deepEqual(upstreams(value), [{ provider: "openrouter", subscription: false, entry: null }], "an entry that can't be read is none");
	assert.deepEqual(parseUpstreamsEvent({ provider: "provimux", models: { m: { upstreams: [{ provider: "anthropic", subscription: true, entry: OPENROUTER }] } } })!.models, { m: { upstreams: [{ provider: "anthropic", subscription: true, entry: OPENROUTER }] } });
	assert.deepEqual(parseEntryEvent({ provider: "provimux", model: "m", entry: OPENROUTER, account: "a.x" }), { provider: "provimux", model: "m", entry: OPENROUTER, account: "a.x" });
	assert.deepEqual(parseEntryEvent({ provider: "provimux", model: "m", entry: null }), { provider: "provimux", model: "m", entry: null });
	assert.deepEqual(parseEntryEvent({ provider: "provimux", model: "m", entry: 7 }), { provider: "provimux", model: "m", entry: null });
});

// The review's case (2026-11-27): four entries of providers.dev's published dataset that share their first 64
// characters, each with its own price. The whole entry is the key; it is shortened only where it is shown.
test("the whole entry is the key: four Fireworks entries alike in their first 64 characters keep their own prices", () => {
	const rows = fireworks.entries.map((row) => {
		const rate = (meter: string) => row.pricing.rules.find((rule) => rule.meter === meter)!.amount;
		return { ref: row.ref, input: rate("text.input"), output: rate("text.output") };
	});
	assert.equal(new Set(rows.map((row) => row.ref.slice(0, 64))).size, 1);
	const data = datasetOf(store(rows.map((row) => summary(row.ref, { cost: { input: row.input, output: row.output, cacheRead: 0, cacheWrite: 0 }, piRef: null }))) as never);
	for (const row of rows) {
		const values = shownValues(data, gatewayRoute({ id: "deepseek" }, [{ provider: "fireworks-ai", entry: row.ref }]), { input_tokens: 0, lifetime: null, service_tier: null, at: "2026-12-01T00:00:00.000Z" });
		assert.deepEqual([values.entries, values.price.input, values.price.output], [[row.ref], row.input, row.output], row.ref);
	}
});

// The owner's case: a name with a Claude login first and an OpenRouter key last; the login is overloaded and OpenRouter
// answers. pi-provimux names each account's entry in its routes, and each answer's entry.
const LOGIN_ACCOUNT = "a.cccccccccccccccccccc";
const OPENROUTER_ACCOUNT = "a.dddddddddddddddddddd";
const FABLE = "claude-fable-5-2";
const LOGIN = { provider: "claude-subscription", model: FABLE, subscription: true, entry: LOGIN_ENTRY };
const OPENROUTER_KEY = { provider: "openrouter", model: "anthropic/claude-fable-5.2", subscription: false, entry: OPENROUTER };
const ROUTES = { provider: "provimux", models: { [FABLE]: { upstreams: [LOGIN], fallbacks: [OPENROUTER_KEY] }, opus: { upstreams: [{ provider: "claude-subscription", model: "claude-opus-5-5", subscription: true, entry: OPUS }] }, "house-model": { upstreams: [] } } };
type Bus = (channel: string, data: unknown) => void;
/** What pi-provimux tells of one answer: its entry and account (model-upstreams:answered-entry), then the answer. */
const tell = (emit: Bus, model: string, upstream: Record<string, unknown>, entryValue: string | null, account?: string) => {
	emit("model-upstreams:answered-entry", { provider: "provimux", model, entry: entryValue, ...(account ? { account } : {}) });
	emit("model-upstreams:answered", { provider: "provimux", model, upstreams: [upstream] });
};
const message = (model: string, age: number, usage: Record<string, unknown>) => ({
	type: "message",
	id: `m${Math.random()}`,
	parentId: null,
	message: { role: "assistant", provider: "provimux", model, api: "anthropic-messages", content: [{ type: "text", text: "ok" }], timestamp: Date.now() - age, stopReason: "stop", usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...usage } },
});
type Harness = ReturnType<typeof harness>;
/** One run of a model: what pi-provimux tells while it is out, its answer, Pi idle again. */
const run = async (h: Harness, model: string, upstream: Record<string, unknown>, ref: string | null, account: string, answer: ReturnType<typeof message>) => {
	h.handlers.get("agent_start")!({}, h.ctx);
	tell(h.emit, model, upstream, ref, account);
	h.branch.push(answer);
	h.handlers.get("message_end")!({ message: answer.message }, h.ctx);
	h.handlers.get("agent_settled")!({}, h.ctx);
	await h.settle();
	return h.statuses.get("cache-keeper")!;
};
const started = async (h: Harness, routes: unknown = ROUTES, reason = "startup") => {
	h.emit("model-upstreams", routes);
	h.handlers.get("session_start")!({ reason }, h.ctx);
	await h.settle();
};
const SHORT = { cacheKeeper: { cacheRetention: "short", compactBeforeExpiry: false } };
const fresh = () => {
	writeFileSync(settingsPath, JSON.stringify(SHORT));
	rmSync(storePath, { force: true });
	rmSync(modelsPath, { force: true });
};
// The answer's entry gives the countdown its lifetime: OpenRouter's 5 minutes, counted from the answer.
const FALLBACK = /^cache warm · 4m left · ⚠ answered by openrouter \(API key\) · short 5m \(in use\) · long 1h · api \$10\/\$50 per M$/;

test("before any answer, a name's values are its accounts' entries together (R8); after a fallback, the entry that answered; models.json is never written for a proxy's model", async () => {
	fresh();
	const h = harness();
	await started(h);
	h.select(FABLE);
	// The login or the key may answer: the smaller lifetimes, the dearer whole price (OpenRouter's), access unknown.
	assert.equal(h.statuses.get("cache-keeper"), "short 5m · long 1h · sub or api $10/$50 per M");
	assert.match(await run(h, FABLE, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, message(FABLE, 1000, { cacheRead: 4000 })), FALLBACK);
	assert.match(await h.note(), /^claude-subscription\/claude-fable-5-2 or openrouter\/anthropic\/claude-fable-5\.2 \(one of them, not known which\): [^;]*; the last answer came from openrouter \(API key\) via account a\.dddddddddddddddddddd: openrouter\/anthropic\/claude-fable-5\.2: API, window 1,000,000, output 128,000, cache 5 min, long option 1h, \$10\/\$50 per million in\/out, cache read \$0\.5, cache write \$12\.5\. The footer shows the last answer's values \(dataset d1, checked /);
	assert.equal(h.overrides()?.provimux, undefined, "nothing written for the proxy's model");
	// The login answers again: its own hour, at the API list price.
	assert.equal(await run(h, FABLE, LOGIN, LOGIN_ENTRY, LOGIN_ACCOUNT, message(FABLE, 0, { cacheRead: 4000 })), "cache warm · 60m left · short 1h (in use) · long 1h · sub, counted at $8/$40 per M");
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("a pi-provimux whose reports name no entry (105.0.12): the entry said just before the report is the answer's; one said for another model is not", async () => {
	fresh();
	const h = harness();
	await started(h);
	h.select(FABLE);
	assert.match(await run(h, FABLE, { provider: "openrouter", subscription: false }, OPENROUTER, OPENROUTER_ACCOUNT, message(FABLE, 1000, { cacheRead: 4000 })), FALLBACK);
	// An entry event for another model, then this model's report without an entry: the route is that report's, unknown.
	h.handlers.get("agent_start")!({}, h.ctx);
	h.emit("model-upstreams:answered-entry", { provider: "provimux", model: "opus", entry: OPUS });
	h.emit("model-upstreams:answered", { provider: "provimux", model: FABLE, upstreams: [{ provider: "openrouter", subscription: false }] });
	await h.settle();
	assert.match(h.statuses.get("cache-keeper")!, /no data: no providers\.dev entry named$/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("a name the owner set (opus): the values of the entry its route names; one the gateway names no entry for has none", async () => {
	fresh();
	const h = harness();
	await started(h);
	h.select("opus");
	assert.match(h.statuses.get("cache-keeper")!, /· sub, counted at \$4\/\$20 per M$/);
	assert.match(await h.note(), /^claude-subscription\/claude-opus-5-5: subscription, /);
	h.select("house-model");
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown · no data: no providers.dev entry named");
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("with model data off, nothing named is read either", async () => {
	fresh();
	writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { ...SHORT.cacheKeeper, modelData: false } }));
	const { default: off } = await import(`../index.ts?off=${Date.now()}`);
	const h = harness([], undefined, off);
	await started(h);
	h.select(FABLE);
	assert.equal(await run(h, FABLE, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, message(FABLE, 1000, { cacheRead: 4000 })), "cache lifetime unknown · sub or api, price unknown");
	assert.deepEqual(h.requests, []);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("the entry belongs to its answer: after a resume (a new instance on the same branch), the footer reads the entry the last answer named", async () => {
	fresh();
	const branch: unknown[] = [];
	const first = harness(branch);
	await started(first);
	first.select(FABLE);
	assert.match(await run(first, FABLE, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, message(FABLE, 1000, { cacheRead: 4000 })), FALLBACK);
	first.handlers.get("session_shutdown")!({}, first.ctx);
	assert.ok(branch.some((entry) => (entry as { customType?: string }).customType === "cache-keeper-answered"), "the answer's entry kept in the session");
	const resumed = harness(branch);
	await started(resumed, ROUTES, "resume");
	resumed.select(FABLE);
	// The same last answer as the live session reads: its values, and that it came from the fallback.
	assert.equal(resumed.statuses.get("cache-keeper"), "⚠ answered by openrouter (API key) · short 5m (in use) · long 1h · api $10/$50 per M");
	resumed.handlers.get("session_shutdown")!({}, resumed.ctx);
});

// gpt-6.2-sol through Provimux on the ChatGPT login (2026-12-01): providers.dev's safe short lifetime is 150 s (Codex's
// own client), and it measured 0 s for Pi with pi-provimux through Provimux. Through Provimux the reader's own client
// counts (R6): no cache to rely on. The plan has no longer cache (providers.dev: retention unsupported).
const SOL = "gpt-6.2-sol";
const SOL_ENTRY = "openai-codex/gpt-6.2-sol";
const CODEX_LOGIN = { provider: "openai-codex", model: SOL, subscription: true, entry: SOL_ENTRY };
/** A model of Provimux's on one login, the providers.dev rows served (in place of any for that provider). */
const withLogin = async (options: { id: string; api?: string; upstream: Record<string, unknown>; entry: string; rows: Array<Record<string, any>>; tokens?: number }, body: (h: Harness, turn: () => Promise<string>) => Promise<void>) => {
	fresh();
	const provider = options.rows[0].provider;
	const kept = served.splice(0);
	served.push(...kept.filter((row) => row.provider !== provider), ...(options.rows as never[]));
	catalog.push({ ...proxy(options.id, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), ...(options.api ? { api: options.api } : {}), contextWindow: 1_000_000 });
	try {
		const h = harness();
		h.ctx.getContextUsage = () => ({ tokens: options.tokens ?? 1000 });
		await started(h, { provider: "provimux", models: { [options.id]: { upstreams: [options.upstream] } } });
		h.select(options.id);
		// The request's size is its input tokens as its answer reported them (R3).
		await body(h, () => run(h, options.id, options.upstream, options.entry, LOGIN_ACCOUNT, message(options.id, 1000, { cacheRead: options.tokens ?? 4000 })));
		h.handlers.get("session_shutdown")!({}, h.ctx);
	} finally {
		served.splice(0, served.length, ...kept);
		catalog.pop();
		rmSync(storePath, { force: true });
		rmSync(modelsPath, { force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	}
};

test("gpt-6.2-sol through Provimux on the ChatGPT login: the lifetime measured for Pi through Provimux (R6), 0 s, is shown and counted: no cache to rely on, nothing kept warm", async () => {
	await withLogin({ id: SOL, api: "provimux-codex-responses", upstream: CODEX_LOGIN, entry: SOL_ENTRY, rows: codex.data }, async (h, turn) => {
		assert.equal(await turn(), "cache cold · next message full price · short 0s (in use) · long unknown · sub, counted at $2/$10 per M");
		assert.match(await h.note(), /^openai-codex\/gpt-6\.2-sol: subscription, window [\d,]+, [^;]*cache 0 s \(no cache to rely on\), counted at \$2\/\$10 per million in\/out/);
	});
});

test("a subscription is counted at the reference price providers.dev publishes in its own entry; the price by size where it publishes one; none where it publishes no reference", async () => {
	await withLogin({ id: "claude-opus-5-5", upstream: { provider: "claude-subscription", model: "claude-opus-5-5", subscription: true, entry: OPUS }, entry: OPUS, rows: opusLogin.data }, async (h, turn) => {
		assert.match(await turn(), /· sub, counted at \$4\/\$20 per M$/);
		assert.match(await h.note(), /counted at \$4\/\$20 per million in\/out, cache read \$0\.2, cache write \$5, the API list price of anthropic\/claude-opus-5-5 \(this account is not billed per token\)/);
	});
	await withLogin({ id: SOL, api: "provimux-codex-responses", upstream: CODEX_LOGIN, entry: SOL_ENTRY, rows: codex.data, tokens: 400_000 }, async (_h, turn) => {
		assert.match(await turn(), /· sub, counted at \$4\/\$15 per M$/);
	});
	const unreferenced = structuredClone(opusLogin.data[0]);
	unreferenced.pricing = { ...unreferenced.pricing, billing: "not_applicable", reference_ref: null };
	Object.assign(unreferenced, { price_in: null, price_out: null, price_from: null, price_at_publication: { rates: [], next_change: null, tiers: [], service_tiers: [] } });
	await withLogin({ id: "claude-opus-5-5", upstream: { provider: "claude-subscription", model: "claude-opus-5-5", subscription: true, entry: OPUS }, entry: OPUS, rows: [unreferenced] }, async (_h, turn) => {
		assert.match(await turn(), /· sub, no per-token price$/);
	});
});

// pi-provimux with Provimux's contract 2: each account row states the entry the gateway expects for the model there and
// what it adds to a request (the hour on a Claude login). Before any answer the model has its values (R2: the named
// entries, else `expected`), and a request with no ttl is on the hour the gateway adds (R5), priced at the hour.
test("Opus 5.5 through Provimux on the Claude login: before any answer, the expected entry's values and the hour the gateway adds: long 1h (in use), the cache write at the hour", async () => {
	fresh();
	// The entry as providers.dev publishes it in dataset e6ea64df: its cache.retention control names 5m (the default) and 1h.
	const retention = JSON.parse(readFileSync(join(fixtures, "claude-subscription-opus-5-5-retention.json"), "utf8")).control;
	const entryRow = structuredClone(opusLogin.data[0]);
	entryRow.request_controls = { ...entryRow.request_controls, items: [retention, ...entryRow.request_controls.items.filter((one: { id: string }) => one.id !== "cache.retention")] };
	const kept = served.splice(0);
	served.push(...kept.filter((row) => row.provider !== "claude-subscription"), entryRow as never);
	catalog.push({ ...proxy("claude-opus-5-5", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), contextWindow: 1_000_000 });
	try {
		const h = harness();
		const row = { account: LOGIN_ACCOUNT, subscription: true, answered: [], expected: OPUS, adds: { "cache.retention": "1h" } };
		// The route names no entry yet (no answer recorded): only the account row's `expected` does.
		await started(h, { provider: "provimux", models: { "claude-opus-5-5": { upstreams: [], accounts: [row] } } });
		h.select("claude-opus-5-5");
		assert.equal(h.statuses.get("cache-keeper"), "long 1h (in use) · short 5m · sub, counted at $4/$20 per M");
		assert.match(await h.note(), /^claude-subscription\/claude-opus-5-5: subscription, [^;]*counted at \$4\/\$20 per million in\/out, cache read \$0\.2, cache write \$8, /);
		// Without the gateway's addition a request with no ttl is on the entry's default, the 5 minutes, at $5, and no tier
		// is marked before a request is seen (Pi's own may carry the hour).
		h.emit("model-upstreams", { provider: "provimux", models: { "claude-opus-5-5": { upstreams: [], accounts: [{ ...row, adds: {} }] } } });
		await h.settle();
		assert.equal(h.statuses.get("cache-keeper"), "long 1h (in use) · short 5m · sub, counted at $4/$20 per M");
		assert.match(await h.note(), /cache write \$8, /);
		h.handlers.get("session_shutdown")!({}, h.ctx);
		const next = harness();
		next.handlers.get("session_start")!({ reason: "startup" }, next.ctx);
		next.select("claude-opus-5-5");
		assert.equal(next.statuses.get("cache-keeper"), "short 5m · long 1h · sub, counted at $4/$20 per M");
		assert.match(await next.note(), /cache write \$5, /);
		next.handlers.get("session_shutdown")!({}, next.ctx);
	} finally {
		served.splice(0, served.length, ...kept);
		catalog.pop();
		rmSync(storePath, { force: true });
		rmSync(modelsPath, { force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	}
});

// The review's account replays: two accounts name the one Opus entry; A (the Claude login) adds the hour, B adds nothing.
// Before any answer either may answer (R8): the 5 minutes, the hour's dearer write, nothing marked in use. Once one
// answers, what the gateway adds is that account's, by its marker: B's answer is on the 5 minutes at $5, A's on the hour
// at $8, whichever account the gateway lists first.
test("R8 and the answering account: two accounts naming one entry, A adding the hour and B nothing: before any answer the 5 minutes; B's answer on B's 5 minutes, A's on A's hour", async () => {
	const retention = JSON.parse(readFileSync(join(fixtures, "claude-subscription-opus-5-5-retention.json"), "utf8")).control;
	const entryRow = structuredClone(opusLogin.data[0]);
	entryRow.request_controls = { ...entryRow.request_controls, items: [retention, ...entryRow.request_controls.items.filter((one: { id: string }) => one.id !== "cache.retention")] };
	const id = "claude-opus-5-5";
	const row = (account: string, adds: Record<string, string>) => ({ account, subscription: true, answered: [], expected: OPUS, adds });
	const up = { provider: "claude-subscription", entry: OPUS, subscription: true };
	for (const order of ["A first", "B first"] as const) {
		fresh();
		const kept = served.splice(0);
		served.push(entryRow as never);
		catalog.push({ ...proxy(id, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), contextWindow: 1_000_000 });
		try {
			const rows = [row(LOGIN_ACCOUNT, { "cache.retention": "1h" }), row(OPENROUTER_ACCOUNT, {})];
			const h = harness();
			await started(h, { provider: "provimux", models: { [id]: { upstreams: [up], accounts: order === "A first" ? rows : rows.reverse() } } });
			h.select(id);
			// Either may answer: no tier is marked in use (A's would be the hour, B's the 5 minutes).
			assert.equal(h.statuses.get("cache-keeper"), "short 5m · long 1h · sub, counted at $4/$20 per M", `${order}: either may answer`);
			// providers.dev's reader (R8, one candidate per account): the shorter lifetime, and the dearer write (A's hour).
			assert.match(await h.note(), /^claude-subscription\/claude-opus-5-5: subscription, [^;]*cache 5 min, long option 1h, counted at \$4\/\$20 per million in\/out, cache read \$0\.2, cache write \$8, /, order);
			// B answers: its own 5 minutes, at $5 a write.
			const second = await run(h, id, up, OPUS, OPENROUTER_ACCOUNT, message(id, 1000, { cacheRead: 4000 }));
			assert.match(second, /· short 5m \(in use\) · long 1h · sub, counted at \$4\/\$20 per M$/, `${order}: B answered`);
			assert.doesNotMatch(second, /long 1h \(in use\)/, order);
			// Both accounts are tried first (no priority listed, one entry): no other route, no warning; /cache-keeper says the
			// answering account's own values plainly: B's 5 minutes, at $5 a write.
			assert.doesNotMatch(second, /⚠/, order);
			const afterB = await h.note();
			assert.doesNotMatch(afterB, /the last answer came from/, order);
			assert.match(afterB, /; the last answer: claude-subscription\/claude-opus-5-5: subscription, [^;]*cache 5 min, [^;]*cache write \$5[,.]/, `${order}: B's write price`);
			// A answers: the hour A adds, at $8 a write.
			const first = await run(h, id, up, OPUS, LOGIN_ACCOUNT, message(id, 1000, { cacheRead: 4000 }));
			assert.match(first, /· long 1h \(in use\) · short 5m · sub, counted at \$4\/\$20 per M$/, `${order}: A answered`);
			assert.doesNotMatch(first, /⚠/, order);
			assert.match(await h.note(), /; the last answer: claude-subscription\/claude-opus-5-5: subscription, [^;]*cache 1 h, [^;]*cache write \$8[,.]/, `${order}: A's write price`);
			h.handlers.get("session_shutdown")!({}, h.ctx);
		} finally {
			served.splice(0, served.length, ...kept);
			catalog.pop();
			rmSync(storePath, { force: true });
			rmSync(modelsPath, { force: true });
			writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
		}
	}
});

// The review's gateway replays. gpt-6.2-sol through Provimux with two accounts: one expects openai/gpt-6.2-sol, the other
// names no entry. Either may answer, and of the second nothing is known (R8): every value is unknown, its default
// lifetime and long option too. Then, with that account gone, an answer whose input is 272,000 tokens (200,000 new,
// 72,000 read from the cache) and whose output brings the context to 272,005: the price tier is chosen by the input,
// which is not above 272,000 (R3). And a session that resumes reads the same last answer as the live one: the same
// window, so the same compaction threshold.
const sol = JSON.parse(readFileSync(join(fixtures, "openai-gpt-6.2-sol.json"), "utf8")).data[0];
const SOL_ID = "gpt-6.2-sol";
const solRoutes = (rows: unknown[]) => ({ provider: "provimux", models: { [SOL_ID]: { upstreams: [], accounts: rows } } });
const solRow = { account: LOGIN_ACCOUNT, subscription: false, answered: [], expected: "openai/gpt-6.2-sol", adds: {} };
const noneRow = { account: OPENROUTER_ACCOUNT, subscription: false, answered: [], expected: null, adds: {} };
const withSol = async (body: () => Promise<void>) => {
	const kept = served.splice(0);
	served.push(...kept, sol as never);
	catalog.push({ ...proxy(SOL_ID), baseUrl: "https://fixture.invalid/v1", api: "provimux-codex-responses" });
	try {
		await body();
	} finally {
		served.splice(0, served.length, ...kept);
		catalog.pop();
		rmSync(storePath, { force: true });
		rmSync(modelsPath, { force: true });
		writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));
	}
};

test("R8, the review's mixed accounts: an account that names no entry beside one that does makes every value unknown, the default lifetime and the long option too", async () => {
	await withSol(async () => {
		fresh();
		const h = harness();
		await started(h, solRoutes([solRow, noneRow]));
		h.select(SOL_ID);
		h.notices.length = 0;
		await h.commands.get("cache-keeper")!("", h.ctx);
		const lines = h.notices.at(-1)!.split("\n");
		assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
		assert.match(lines.find((line) => line.startsWith("cache retention:"))!, /providers\.dev publishes no default lifetime/, "no 30-minute default of the one account's entry");
		assert.doesNotMatch(h.notices.at(-1)!, /30 min|12h|long option/);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	});
});

test("R3: the price tier is chosen by the request's input tokens: 272,000 in (not above 272,000) is the base price, though the context with the answer's output is 272,005", async () => {
	await withSol(async () => {
		fresh();
		const h = harness();
		await started(h, solRoutes([solRow]));
		h.select(SOL_ID);
		h.ctx.getContextUsage = () => ({ tokens: 272_005 });
		const answer = message(SOL_ID, 1000, { input: 200_000, cacheRead: 72_000, output: 5, totalTokens: 272_005 });
		const footer = await run(h, SOL_ID, { provider: "openai", entry: sol.ref, subscription: false }, sol.ref, LOGIN_ACCOUNT, answer);
		assert.match(footer, /· api \$2\/\$10 per M$/);
		assert.match(await h.note(), /the last answer came from [^:]*: openai\/gpt-6\.2-sol: API, [^;]*\$2\/\$10 per million in\/out/);
		// One token more of input is above the tier: its price.
		const above = message(SOL_ID, 1000, { input: 200_001, cacheRead: 72_000, output: 5, totalTokens: 272_006 });
		assert.match(await run(h, SOL_ID, { provider: "openai", entry: sol.ref, subscription: false }, sol.ref, LOGIN_ACCOUNT, above), /· api \$4\/\$15 per M$/);
		h.handlers.get("session_shutdown")!({}, h.ctx);
	});
});

test("one served model: the footer, /cache-keeper and compaction read the same last answer, live and after a resume: 900k of the 1,000k window of the entry that answered", async () => {
	fresh();
	const branch: unknown[] = [];
	const login = served.find((one) => (one as { ref?: string }).ref === LOGIN_ENTRY) as unknown as { safe: { input_window: { value: number } } };
	const window = login.safe.input_window.value;
	// The login's entry has a 400,000 window, OpenRouter's (which answers) 1,000,000: R8 before an answer is the 400,000.
	login.safe.input_window.value = 400_000;
	try {
		const live = harness(branch);
		await started(live);
		live.select(FABLE);
		await run(live, FABLE, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, message(FABLE, 1000, { cacheRead: 4000 }));
		const full = async (h: Harness) => {
			h.notices.length = 0;
			await h.commands.get("cache-keeper")!("", h.ctx);
			return h.notices.at(-1)!.split("\n").find((line) => line.startsWith("compact when full:"));
		};
		const before = await full(live);
		assert.match(before ?? "", /900k of 1000k tokens on provimux\/claude-fable-5-2/);
		live.handlers.get("session_shutdown")!({}, live.ctx);
		// The same session resumed: a new instance, the same branch with the answer and its record.
		const resumed = harness(branch);
		await started(resumed, ROUTES, "resume");
		resumed.select(FABLE);
		assert.equal(await full(resumed), before, "the same threshold after the resume");
		assert.match(resumed.statuses.get("cache-keeper")!, FALLBACK_VALUES);
		resumed.handlers.get("session_shutdown")!({}, resumed.ctx);
	} finally {
		login.safe.input_window.value = window;
	}
});
const FALLBACK_VALUES = /⚠ answered by openrouter \(API key\) · short 5m( \(in use\))? · long 1h · api \$10\/\$50 per M$/;

// "⚠ answered by" means the answer came from another account than the ones the gateway tries first, and /cache-keeper
// names the last answer exactly where the footer warns: one check for both.
/** One answer: its footer, and whether the footer warns and /cache-keeper says the last answer, which must agree. */
const answer = async (h: Harness, upstream: Record<string, unknown>, ref: string | null, account: string | undefined, warns: boolean, why: string) => {
	h.handlers.get("agent_start")!({}, h.ctx);
	tell(h.emit, FABLE, upstream, ref, account);
	const reply = message(FABLE, 0, { cacheRead: 4000 });
	h.branch.push(reply);
	h.handlers.get("message_end")!({ message: reply.message }, h.ctx);
	h.handlers.get("agent_settled")!({}, h.ctx);
	await h.settle();
	const footer = h.statuses.get("cache-keeper")!;
	const note = await h.note();
	assert.equal(footer.includes("⚠ answered by"), warns, `${why}: ${footer}`);
	assert.equal(/the last answer came from/.test(note), warns, `${why}, /cache-keeper: ${note}`);
	return footer;
};

// The owner's case (pi-provimux 105.0.12): its routes name each account's provider and kind of credential, and no entry
// and no marker; the answer's entry comes just before its report. The Claude login answering, the account tried first,
// is no other route.
const ROUTES_105 = { provider: "provimux", models: { [FABLE]: { upstreams: [{ provider: "anthropic", subscription: true }], fallbacks: [{ provider: "anthropic", subscription: false }] } } };

test("routes that name no entry and no account (pi-provimux 105.0.12): the first account answering is no other route; the listed fallback and an unlisted upstream are", async () => {
	fresh();
	// The old report names no entries to fetch. The process must have the entries its answers will name at startup.
	writeFileSync(storePath, JSON.stringify(store(served)));
	const h = harness();
	await started(h, ROUTES_105);
	h.select(FABLE);
	const login = { provider: "anthropic", subscription: true };
	assert.match(await answer(h, login, LOGIN_ENTRY, LOGIN_ACCOUNT, false, "the login tried first"), /· sub, counted at \$8\/\$40 per M$/);
	assert.match(await answer(h, { provider: "anthropic", subscription: false }, "anthropic/claude-fable-5-2", OPENROUTER_ACCOUNT, true, "the listed fallback"), /⚠ answered by anthropic \(API key\)/);
	assert.match(await answer(h, { provider: "openrouter", subscription: false }, OPENROUTER, OPENROUTER_ACCOUNT, true, "an upstream not listed"), /⚠ answered by openrouter \(API key\)/);
	await answer(h, login, LOGIN_ENTRY, undefined, false, "the login again, no marker");
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

// pi-provimux 106 (Provimux's contract 2): the routes name the entries each account answered with, else the one the
// gateway expects there; the accounts are listed with their markers and priorities. Where the answer names its account,
// the account decides, whatever entry it names.
const FALLBACK_LOGIN = "a.ffffffffffffffffffff";
const rows106 = (first: { answered: string[]; expected: string | null }) => [
	{ account: LOGIN_ACCOUNT, priority: 10, subscription: true, adds: {}, ...first },
	{ account: FALLBACK_LOGIN, priority: 5, subscription: true, answered: [LOGIN_ENTRY], expected: LOGIN_ENTRY, adds: {} },
	{ account: OPENROUTER_ACCOUNT, priority: 0, subscription: false, answered: [OPENROUTER], expected: OPENROUTER, adds: {} },
];
const OTHER_LOGIN_ENTRY = "claude-subscription/claude-fable-5-2-preview";
const routes106 = (upstreams: unknown[], first: { answered: string[]; expected: string | null }, ranked = true) => ({
	provider: "provimux",
	models: { [FABLE]: { upstreams, fallbacks: [OPENROUTER_KEY], accounts: rows106(first).map((row) => (ranked ? row : { ...row, priority: undefined })) } },
});
const PREVIEW = { provider: "claude-subscription", model: "claude-fable-5-2-preview", subscription: true, entry: OTHER_LOGIN_ENTRY };

test("routes with ranked accounts (pi-provimux 106): the account decides; one of the highest priority is no other route, whatever entry it names; any other listed account and an unlisted one are", async () => {
	fresh();
	const h = harness();
	await started(h, routes106([LOGIN], { answered: [LOGIN_ENTRY], expected: LOGIN_ENTRY }));
	h.select(FABLE);
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, LOGIN_ACCOUNT, false, "the first account, its entry"), /· sub, counted at \$8\/\$40 per M$/);
	await answer(h, PREVIEW, OTHER_LOGIN_ENTRY, LOGIN_ACCOUNT, false, "the first account, an entry the route does not name");
	// A fallback account naming the first account's entry: what the gateway adds there can differ.
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, FALLBACK_LOGIN, true, "a fallback account, the same entry"), /⚠ answered by claude-subscription \(login\)/);
	assert.match(await answer(h, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, true, "the OpenRouter fallback"), FALLBACK_VALUES);
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, "a.eeeeeeeeeeeeeeeeeeee", true, "an account not listed"), /⚠ answered by claude-subscription \(login\)/);
	// The answer names no marker: the entries decide, as with 105's shape.
	await answer(h, LOGIN, LOGIN_ENTRY, undefined, false, "no marker, the first account's entry");
	assert.match(await answer(h, PREVIEW, OTHER_LOGIN_ENTRY, undefined, true, "no marker, an entry the route does not name"), /⚠ answered by claude-subscription \(login\)/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("pi-provimux 106, the first account naming no entry yet (the route's upstreams empty): its answer is no other route; a fallback's is", async () => {
	fresh();
	const h = harness();
	await started(h, routes106([], { answered: [], expected: null }));
	h.select(FABLE);
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, LOGIN_ACCOUNT, false, "the first account, naming no entry in the list"), /· sub, counted at \$8\/\$40 per M$/);
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, FALLBACK_LOGIN, true, "a fallback account"), /⚠ answered by claude-subscription \(login\)/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("pi-provimux 106 with accounts listed without priorities: the entries decide, as with 105's shape", async () => {
	fresh();
	const h = harness();
	await started(h, routes106([LOGIN], { answered: [LOGIN_ENTRY], expected: LOGIN_ENTRY }, false));
	h.select(FABLE);
	await answer(h, LOGIN, LOGIN_ENTRY, FALLBACK_LOGIN, false, "a listed account naming the first upstream's entry");
	assert.match(await answer(h, OPENROUTER_KEY, OPENROUTER, OPENROUTER_ACCOUNT, true, "the OpenRouter fallback"), FALLBACK_VALUES);
	assert.match(await answer(h, LOGIN, LOGIN_ENTRY, "a.eeeeeeeeeeeeeeeeeeee", true, "an account not listed"), /⚠ answered by claude-subscription \(login\)/);
	h.handlers.get("session_shutdown")!({}, h.ctx);
});
