// Gateway answer attribution over provimux:bridge:v5 (`onConfirmedTurnOutcome`):
// - Full entry ref is the lookup key (even when four Fireworks refs share their first 64 chars)
// - Before any answer, route values combine listed accounts; after a fallback, footer shows answering entry
// - models.json is never written for gateway models
// - Resume reads the persisted answered entry from the session branch
// - `through["agent+cliproxyapi"]` measured 0s lifetime on openai-codex/gpt-6.2-sol
// - Subscription reference prices, size tiers (272k vs 272,001 input tokens), and ranked accounts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "pck-entry-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const settingsPath = join(dir, "settings.json");
const modelsPath = join(dir, "models.json");
writeFileSync(settingsPath, JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false } }));

import type { ModelRouteView } from "../index.ts";
import type * as R from "../readings/index.ts";
const { createCacheKeeperExtension } = await import("../index.ts");
const { CLIENT_PATH, gatewayRoute, shownValues } = await import("../src/shown.ts");
const { catalogOf, createFakeProvimuxBridge, OPENAI_RETENTION, resetProcessModelData, summary } = await import(
	"./data-fixture.ts"
);
type FixtureReading = import("./data-fixture.ts").FixtureReading;

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fireworks = JSON.parse(readFileSync(join(fixtures, "fireworks-entries.json"), "utf8")) as {
	entries: Array<{ ref: string; pricing: { rules: Array<{ meter: string; amount: number }> } }>;
};

const OPENROUTER = "openrouter/anthropic/claude-fable-5.2" as const;
const LOGIN_ENTRY = "claude-subscription/claude-fable-5-2" as const;
const OPUS = "claude-subscription/claude-opus-5-5" as const;
const SOL_ENTRY = "openai-codex/gpt-6.2-sol" as const;
const OPENAI_SOL = "openai/gpt-6.2-sol" as const;
const LOGIN_ACCOUNT = "a.cccccccccccccccccccc";
const OPENROUTER_ACCOUNT = "a.dddddddddddddddddddd";
const FALLBACK_LOGIN = "a.ffffffffffffffffffff";
const FABLE = "claude-fable-5-2";

const baseReadings = (): FixtureReading[] => [
	summary(OPENROUTER, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 300,
		long: 3600,
		cost: { input: 10, output: 50, cacheRead: 0.5, cacheWrite: 12.5 },
		piRef: null,
	}),
	summary(LOGIN_ENTRY, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 3600,
		long: 3600,
		cost: { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 },
		access: "subscription",
		billing: "reference",
		priceFrom: "anthropic/claude-fable-5-2",
		piRef: null,
	}),
	summary(OPUS, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 300,
		long: 3600,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		longWrite: 8,
		access: "subscription",
		billing: "reference",
		priceFrom: "anthropic/claude-opus-5-5",
		piRef: null,
	}),
	summary(SOL_ENTRY, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 150,
		long: null,
		retention: null,
		access: "subscription",
		billing: "reference",
		priceFrom: OPENAI_SOL,
		cost: {
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		},
		lifetimes: [{ retention_profile: "short", client: CLIENT_PATH, lifetime_s: 0 }],
	}),
	summary(OPENAI_SOL, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 1800,
		long: 43_200,
		retention: OPENAI_RETENTION,
		cost: {
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		},
	}),
];

const mkAcc = (
	account: string,
	priority: number,
	kind: "oauth" | "apikey",
	entry: R.Ref | null,
	adds: { "cache.retention"?: R.ClaudeTtl } | null = {},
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
		model: "m",
		answered: entry ? [entry] : [],
		expected: entry,
		adds,
		billing_mode: null,
	},
});

const DEFAULT_ROUTES: Record<string, ModelRouteView> = {
	[FABLE]: {
		modelId: FABLE,
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [mkAcc(LOGIN_ACCOUNT, 10, "oauth", LOGIN_ENTRY), mkAcc(OPENROUTER_ACCOUNT, 1, "apikey", OPENROUTER)],
	},
	opus: {
		modelId: "opus",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [mkAcc(LOGIN_ACCOUNT, 10, "oauth", OPUS)],
	},
	"house-model": {
		modelId: "house-model",
		ownedBy: "local",
		registeredApi: "anthropic-messages",
		accounts: [],
	},
};

const proxy = (id: string, api = "anthropic-messages") => ({
	provider: "provimux",
	id,
	api,
	baseUrl: "http://127.0.0.1:18517",
	contextWindow: 200_000,
	maxTokens: 64_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function harness(
	opts: {
		readings?: FixtureReading[];
		routes?: Record<string, ModelRouteView>;
		branch?: unknown[];
		models?: Array<ReturnType<typeof proxy>>;
		datasetVersion?: string;
	} = {},
) {
	const models = opts.models ?? [
		proxy(FABLE),
		proxy("opus"),
		proxy("house-model"),
		proxy("claude-opus-5-5"),
		proxy("gpt-6.2-sol", "provimux-codex-responses"),
	];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const branch = opts.branch ?? [];
	let current: ReturnType<typeof proxy> | undefined = models[0];
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const events = {
		on: (ch: string, fn: (data: unknown) => void) => {
			listeners.set(ch, [...(listeners.get(ch) ?? []), fn]);
			return () => {
				listeners.set(
					ch,
					(listeners.get(ch) ?? []).filter((x) => x !== fn),
				);
			};
		},
		emit: (ch: string, data: unknown) => {
			for (const fn of [...(listeners.get(ch) ?? [])]) fn(data);
		},
	};
	const cat = catalogOf(opts.readings ?? baseReadings(), { datasetVersion: opts.datasetVersion ?? "d1" });
	const bridge = createFakeProvimuxBridge(events, {
		agentDir: dir,
		catalog: cat,
		routes: opts.routes ?? DEFAULT_ROUTES,
	});
	const pi = {
		events,
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, fn),
		registerEntryRenderer: () => {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) =>
			commands.set(name, command.handler),
		appendEntry: (customType: string, data: unknown) =>
			branch.push({
				type: "custom",
				customType,
				data,
				id: `c${branch.length}`,
				parentId: null,
				timestamp: new Date().toISOString(),
			}),
		getThinkingLevel: () => "high",
		setThinkingLevel: () => {},
		setModel: async (m: ReturnType<typeof proxy>) => {
			current = m;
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
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
		},
		ui: {
			theme: { fg: (_c: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (msg: string) => notices.push(msg),
		},
		modelRegistry: {
			getAvailable: () => models,
			find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
			getProviderDisplayName: (p: string) => p,
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: false } } }),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "proxy-key" }),
			refresh: async () => {},
		},
	};
	const settle = async () => {
		for (let i = 0; i < 15; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	const start = async (reason = "startup") => {
		handlers.get("session_start")!({ reason }, ctx);
		await settle();
	};
	const select = (id: string) => {
		current = models.find((m) => m.id === id);
		handlers.get("model_select")!({}, ctx);
	};
	const note = async () => {
		notices.length = 0;
		await commands.get("cache-keeper")!("", ctx);
		return /model data from providers\.dev: (.*)/.exec(notices.at(-1)!)![1]!;
	};
	const close = () => {
		handlers.get("session_shutdown")!({}, ctx);
		bridge.dispose();
	};
	return { handlers, commands, statuses, notices, ctx, settle, start, select, note, branch, bridge, close };
}

const message = (model: string, age: number, usage: Record<string, unknown>) => ({
	type: "message",
	id: `m${Math.random()}`,
	parentId: null,
	message: {
		role: "assistant",
		provider: "provimux",
		model,
		api: "anthropic-messages",
		content: [{ type: "text", text: "ok" }],
		timestamp: Date.now() - age,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...usage,
		},
	},
});

const runTurn = async (
	h: ReturnType<typeof harness>,
	modelId: string,
	account: string,
	entry: R.Ref | null,
	answer: ReturnType<typeof message>,
) => {
	h.handlers.get("agent_start")!({}, h.ctx);
	h.bridge.emitAttributed({ modelId, account, entry });
	h.branch.push(answer);
	h.handlers.get("message_end")!({ message: answer.message }, h.ctx);
	h.handlers.get("agent_settled")!({}, h.ctx);
	await h.settle();
	return h.statuses.get("cache-keeper")!;
};

test.after(() => rmSync(dir, { recursive: true, force: true }));

test("the whole entry ref is the key: four Fireworks entries alike in their first 64 chars keep distinct prices", () => {
	const rows = fireworks.entries.map((row) => {
		const rate = (meter: string) => row.pricing.rules.find((rule) => rule.meter === meter)!.amount;
		return { ref: row.ref, input: rate("text.input"), output: rate("text.output") };
	});
	assert.equal(new Set(rows.map((row) => row.ref.slice(0, 64))).size, 1);
	const data = catalogOf(
		rows.map((row) =>
			summary(row.ref, { cost: { input: row.input, output: row.output, cacheRead: 0, cacheWrite: 0 }, piRef: null }),
		),
	);
	for (const row of rows) {
		const values = shownValues(
			data,
			gatewayRoute({ id: "deepseek" }, [{ provider: "fireworks-ai", entry: row.ref }]),
			{
				input_tokens: 0,
				lifetime: null,
				service_tier: null,
				at: "2026-12-01T00:00:00.000Z",
			},
		);
		assert.deepEqual(
			[values.entries, values.price.input, values.price.output],
			[[row.ref], row.input, row.output],
			row.ref,
		);
	}
});

test("before any answer, values combine listed accounts; after a fallback, footer shows answering entry; models.json untouched", async () => {
	rmSync(modelsPath, { force: true });
	writeFileSync(
		settingsPath,
		JSON.stringify({ cacheKeeper: { cacheRetention: "short", compactBeforeExpiry: false } }),
	);
	const h = harness();
	await h.start();
	h.select(FABLE);
	assert.equal(
		h.statuses.get("cache-keeper"),
		"short 5m · long 1h · sub or api $10/$50 per M, billing not established",
	);
	const fb = await runTurn(h, FABLE, OPENROUTER_ACCOUNT, OPENROUTER, message(FABLE, 1000, { cacheRead: 4000 }));
	assert.match(
		fb,
		/^cache warm · 4m left · ⚠ answered by openrouter \(API key\) · short 5m \(in use\) · long 1h · api \$10\/\$50 per M$/,
	);
	assert.match(
		await h.note(),
		/the last answer came from openrouter \(API key\) via account a\.dddddddddddddddddddd: openrouter\/anthropic\/claude-fable-5\.2: API, window 1,000,000, output 128,000, cache 5 min/,
	);
	assert.equal(existsSync(modelsPath), false, "models.json never written for gateway model");
	const back = await runTurn(h, FABLE, LOGIN_ACCOUNT, LOGIN_ENTRY, message(FABLE, 0, { cacheRead: 4000 }));
	assert.equal(back, "cache warm · 60m left · short 1h (in use) · long 1h · sub, counted at $8/$40 per M");
	h.close();
});

test("alias model resolves its route entry; empty-account model shows no entry named; modelData:false reads nothing", async () => {
	const h = harness();
	await h.start();
	h.select("opus");
	assert.match(h.statuses.get("cache-keeper")!, /· sub, counted at \$4\/\$20 per M$/);
	assert.match(await h.note(), /^claude-subscription\/claude-opus-5-5: subscription, /);
	h.select("house-model");
	assert.equal(
		h.statuses.get("cache-keeper"),
		"cache lifetime unknown · sub or api, price unknown · no data: no providers.dev entry named",
	);
	h.close();

	writeFileSync(
		settingsPath,
		JSON.stringify({ cacheKeeper: { cacheRetention: "short", compactBeforeExpiry: false, modelData: false } }),
	);
	const off = harness();
	await off.start();
	off.select(FABLE);
	assert.equal(
		await runTurn(off, FABLE, OPENROUTER_ACCOUNT, OPENROUTER, message(FABLE, 1000, { cacheRead: 4000 })),
		"cache lifetime unknown · sub or api, price unknown",
	);
	off.close();
	writeFileSync(
		settingsPath,
		JSON.stringify({ cacheKeeper: { cacheRetention: "short", compactBeforeExpiry: false } }),
	);
});

test("after a resume on the same branch, footer and compaction threshold read the persisted last answer entry", async () => {
	const readings = baseReadings().map((r) =>
		r.provider === "claude-subscription" && r.model === FABLE
			? { ...r, limits: { ...r.limits, input_window: { value: 400_000, source: "providers.dev" as const } } }
			: r,
	);
	const branch: unknown[] = [];
	const live = harness({ readings, branch });
	await live.start();
	live.select(FABLE);
	await runTurn(live, FABLE, OPENROUTER_ACCOUNT, OPENROUTER, message(FABLE, 1000, { cacheRead: 4000 }));
	assert.ok(branch.some((e) => (e as { customType?: string }).customType === "cache-keeper-answered"));
	live.notices.length = 0;
	await live.commands.get("cache-keeper")!("", live.ctx);
	const fullLive = live.notices
		.at(-1)!
		.split("\n")
		.find((l) => l.startsWith("compact when full:"));
	assert.match(fullLive ?? "", /900k of 1000k tokens on provimux\/claude-fable-5-2/);
	live.close();

	const resumed = harness({ readings, branch });
	await resumed.start("resume");
	resumed.select(FABLE);
	assert.match(
		resumed.statuses.get("cache-keeper")!,
		/⚠ answered by openrouter \(API key\) · short 5m( \(in use\))? · long 1h · api \$10\/\$50 per M$/,
	);
	resumed.notices.length = 0;
	await resumed.commands.get("cache-keeper")!("", resumed.ctx);
	const fullResumed = resumed.notices
		.at(-1)!
		.split("\n")
		.find((l) => l.startsWith("compact when full:"));
	assert.equal(fullResumed, fullLive);
	resumed.close();
});

test("gpt-6.2-sol through Provimux uses through['agent+cliproxyapi'] = 0s and input-token tier (>272k)", async () => {
	const routes: Record<string, ModelRouteView> = {
		"gpt-6.2-sol": {
			modelId: "gpt-6.2-sol",
			ownedBy: "openai",
			registeredApi: "provimux-codex-responses",
			accounts: [mkAcc(LOGIN_ACCOUNT, 10, "oauth", SOL_ENTRY)],
		},
	};
	const h = harness({ routes });
	await h.start();
	h.select("gpt-6.2-sol");
	const f = await runTurn(
		h,
		"gpt-6.2-sol",
		LOGIN_ACCOUNT,
		SOL_ENTRY,
		message("gpt-6.2-sol", 1000, { cacheRead: 4000 }),
	);
	// No safe lifetime on a route with no long tier: one part, and no cold countdown (every message is full price).
	assert.equal(f, "no safe cache lifetime · sub, counted at $2/$10 per M");
	assert.match(
		await h.note(),
		/^openai-codex\/gpt-6\.2-sol: subscription, .*cache 0 s \(no cache to rely on\), counted at \$2\/\$10 per million in\/out/,
	);

	// Exactly 272,000 input tokens (with 5 output -> 272,005 context) stays in base tier; 272,001 enters >272k tier.
	const atBoundary = await runTurn(
		h,
		"gpt-6.2-sol",
		LOGIN_ACCOUNT,
		SOL_ENTRY,
		message("gpt-6.2-sol", 1000, { input: 200_000, cacheRead: 72_000, output: 5, totalTokens: 272_005 }),
	);
	assert.match(atBoundary, /· sub, counted at \$2\/\$10 per M$/);
	const above = await runTurn(
		h,
		"gpt-6.2-sol",
		LOGIN_ACCOUNT,
		SOL_ENTRY,
		message("gpt-6.2-sol", 1000, { input: 200_001, cacheRead: 72_000, output: 5, totalTokens: 272_006 }),
	);
	assert.match(above, /· sub, counted at \$4\/\$15 per M above 272k$/);
	h.close();
});

test("gpt-6.2-sol through Provimux: the checks its 0s rests on, and a best-effort lifetime marked ~", async () => {
	const routes: Record<string, ModelRouteView> = {
		"gpt-6.2-sol": {
			modelId: "gpt-6.2-sol",
			ownedBy: "openai",
			registeredApi: "provimux-codex-responses",
			accounts: [mkAcc(LOGIN_ACCOUNT, 10, "oauth", SOL_ENTRY)],
		},
	};
	/** The base readings, with Sol's short profile also publishing `extra`. */
	const withSol = (extra: Record<string, unknown>, through: NonNullable<R.Profile["through"]>) =>
		baseReadings().map((reading) => {
			if (`${reading.provider}/${reading.model}` !== SOL_ENTRY) return reading;
			const cache = reading.cache!;
			const short = { ...cache.profiles!.short!, ...extra, through };
			return { ...reading, cache: { ...cache, profiles: { ...cache.profiles, short } } };
		});
	const counts = { hits: 28, checks: 52 };
	const counted = harness({
		routes,
		readings: withSol(counts, { [CLIENT_PATH]: { rely_on_s: 0, hits: 3, checks: 10 } }),
	});
	await counted.start();
	counted.select("gpt-6.2-sol");
	const zero = await runTurn(counted, "gpt-6.2-sol", LOGIN_ACCOUNT, SOL_ENTRY, message("gpt-6.2-sol", 1000, {}));
	assert.equal(zero, "no safe cache lifetime · hit 3/10 · sub, counted at $2/$10 per M");
	counted.close();

	const bestEffort = harness({ routes, readings: withSol({ rely_on_s: 1800, hit_rate_inside: 0.83 }, {}) });
	await bestEffort.start();
	bestEffort.select("gpt-6.2-sol");
	const approx = await runTurn(bestEffort, "gpt-6.2-sol", LOGIN_ACCOUNT, SOL_ENTRY, message("gpt-6.2-sol", 1000, {}));
	assert.match(approx, /(^|· )cache ~30m · sub, counted at \$2\/\$10 per M$/);
	bestEffort.close();
});

test("Opus 5.5 on two equal-priority accounts (A adds 1h, B adds {}): before answer conservative 5m / $8 write; after answer account-specific", async () => {
	const id = "claude-opus-5-5";
	for (const order of ["A first", "B first"] as const) {
		const accA = mkAcc(LOGIN_ACCOUNT, 10, "oauth", OPUS, { "cache.retention": "1h" });
		const accB = mkAcc(OPENROUTER_ACCOUNT, 10, "oauth", OPUS, {});
		const h = harness({
			routes: {
				[id]: {
					modelId: id,
					ownedBy: "anthropic",
					registeredApi: "anthropic-messages",
					accounts: order === "A first" ? [accA, accB] : [accB, accA],
				},
			},
		});
		await h.start();
		h.select(id);
		assert.equal(h.statuses.get("cache-keeper"), "short 5m · long 1h · sub, counted at $4/$20 per M", order);
		assert.match(
			await h.note(),
			/cache 5 min, long option 1h, counted at \$4\/\$20 per million in\/out, cache read \$0\.2, cache write \$8, /,
			order,
		);

		const second = await runTurn(h, id, OPENROUTER_ACCOUNT, OPUS, message(id, 1000, { cacheRead: 4000 }));
		assert.match(
			second,
			/· short 5m \(in use\) · long 1h · sub, counted at \$4\/\$20 per M$/,
			`${order}: B answered`,
		);
		assert.doesNotMatch(second, /⚠/, order);
		assert.match(
			await h.note(),
			/; the last answer: claude-subscription\/claude-opus-5-5: subscription, [^;]*cache 5 min, [^;]*cache write \$5[,.]/,
			order,
		);

		const first = await runTurn(h, id, LOGIN_ACCOUNT, OPUS, message(id, 1000, { cacheRead: 4000 }));
		assert.match(first, /· long 1h \(in use\) · short 5m · sub, counted at \$4\/\$20 per M$/, `${order}: A answered`);
		assert.doesNotMatch(first, /⚠/, order);
		assert.match(
			await h.note(),
			/; the last answer: claude-subscription\/claude-opus-5-5: subscription, [^;]*cache 1 h, [^;]*cache write \$8[,.]/,
			order,
		);
		h.close();
	}
});

test("mixed account list where one names no entry makes every value unknown", async () => {
	const h = harness({
		routes: {
			"gpt-6.2-sol": {
				modelId: "gpt-6.2-sol",
				ownedBy: "openai",
				registeredApi: "provimux-codex-responses",
				accounts: [mkAcc(LOGIN_ACCOUNT, 10, "apikey", OPENAI_SOL), mkAcc(OPENROUTER_ACCOUNT, 5, "apikey", null)],
			},
		},
	});
	await h.start();
	h.select("gpt-6.2-sol");
	assert.equal(h.statuses.get("cache-keeper"), "cache lifetime unknown · sub or api, price unknown");
	h.notices.length = 0;
	await h.commands.get("cache-keeper")!("", h.ctx);
	assert.doesNotMatch(h.notices.at(-1)!, /\b30 min\b|\b12h\b|long option/);
	h.close();
});

test("ranked protocol-3 accounts: only top priority avoids ⚠ answered by warning; fallback and unlisted warn", async () => {
	const h = harness({
		routes: {
			[FABLE]: {
				modelId: FABLE,
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [
					mkAcc(LOGIN_ACCOUNT, 10, "oauth", LOGIN_ENTRY),
					mkAcc(FALLBACK_LOGIN, 5, "oauth", LOGIN_ENTRY),
					mkAcc(OPENROUTER_ACCOUNT, 0, "apikey", OPENROUTER),
				],
			},
		},
	});
	await h.start();
	h.select(FABLE);

	const check = async (account: string, entry: R.Ref, warns: boolean, why: string) => {
		const footer = await runTurn(h, FABLE, account, entry, message(FABLE, 0, { cacheRead: 4000 }));
		const note = await h.note();
		assert.equal(footer.includes("⚠ answered by"), warns, `${why}: ${footer}`);
		assert.equal(/the last answer came from/.test(note), warns, `${why}: ${note}`);
	};
	await check(LOGIN_ACCOUNT, LOGIN_ENTRY, false, "top priority account");
	await check(
		LOGIN_ACCOUNT,
		"claude-subscription/claude-fable-5-2-preview",
		false,
		"top priority account, alternate entry",
	);
	await check(FALLBACK_LOGIN, LOGIN_ENTRY, true, "fallback account naming same entry");
	await check(OPENROUTER_ACCOUNT, OPENROUTER, true, "OpenRouter fallback");
	await check("a.eeeeeeeeeeeeeeeeeeee", LOGIN_ENTRY, true, "unlisted account");
	h.close();
});

test("a login with no price of its own is counted at its API reference only while included, in the footer and the line", async () => {
	const KEY_REF = "trial/neon" as const;
	const OWNLESS = "trial-plan/neon" as const;
	const NULL_ROW = "trial-null/neon" as const;
	// A login billed by mode whose reference names the key with no rates of its own: the key's table is read.
	const login = (ref: R.Ref, textRates: R.Table<R.Card | null>): FixtureReading => {
		const base = summary(ref, {
			window: 200_000,
			maxOutput: 4_000,
			access: "subscription",
			priceFrom: KEY_REF,
			textRates,
			billingRules: [
				{ when: { billing_mode: "included" }, value: "included" },
				{ when: { billing_mode: "usage_credits" }, value: "per_use" },
			],
			piRef: null,
		});
		return { ...base, price: { ...base.price, reference: { status: "known", ref: KEY_REF } } };
	};
	const readings = [
		summary(KEY_REF, {
			window: 200_000,
			maxOutput: 4_000,
			cost: { input: 4, output: 25, cacheRead: 0.2, cacheWrite: 9 },
			piRef: null,
		}),
		login(OWNLESS, []),
		login(NULL_ROW, [{ when: {}, value: null }]),
	];
	const counted = "counted at $4/$25 per million in/out, cache read $0.2, cache write $9";
	// Model, entry, the account's billing mode, then the footer's price and the line's.
	const cases: Array<[string, R.Ref, string | null, string, string]> = [
		[
			"neon-included",
			OWNLESS,
			"included",
			"sub, counted at $4/$25 per M",
			`${counted}, the API list price of ${KEY_REF} (this account is not billed per token)`,
		],
		["neon-credits", OWNLESS, "usage_credits", "sub, price unknown", "price unknown"],
		["neon-unestablished", OWNLESS, null, "sub, price unknown", "price unknown"],
		["neon-null-row", NULL_ROW, "included", "sub, no per-token price", "no per-token price"],
	];
	const routes: Record<string, ModelRouteView> = {};
	for (const [id, entry, billing_mode] of cases) {
		const listed = mkAcc(LOGIN_ACCOUNT, 10, "oauth", entry);
		routes[id] = {
			modelId: id,
			ownedBy: "trial",
			registeredApi: "provimux-codex-responses",
			accounts: [{ ...listed, forecast: { ...listed.forecast, billing_mode } }],
		};
	}
	const h = harness({ readings, routes, models: cases.map(([id]) => proxy(id, "provimux-codex-responses")) });
	await h.start();
	for (const [id, , , footer, line] of cases) {
		h.select(id);
		const status = h.statuses.get("cache-keeper") ?? "";
		assert.ok(status === footer || status.endsWith(` · ${footer}`), `${id} footer: ${status}`);
		// The line, without the note on the dataset that follows it.
		const note = (await h.note()).replace(/ \(dataset .*\)$/, "");
		assert.ok(note.endsWith(`, ${line}`), `${id} line: ${note}`);
	}
	h.close();
});

test("a Claude login with no price of its own values the cache write at the lifetime its sent marker takes", async () => {
	const KEY_REF = "anthropic/claude-neon" as const;
	const BOUND = "claude-plan/claude-neon" as const;
	const UNBOUND = "claude-bare/claude-neon" as const;
	// Like the Claude subscription rows: a login billed by mode with an empty table, valued at the key's $10 5m write and
	// $16 1h write. UNBOUND publishes the hint regimes but no marker bindings, so no lifetime is carried from the body.
	const login = (ref: R.Ref, unbound = false): FixtureReading => {
		const base = summary(ref, {
			window: 1_000_000,
			maxOutput: 128_000,
			short: 300,
			long: 3600,
			access: "subscription",
			priceFrom: KEY_REF,
			textRates: [],
			billingRules: [
				{ when: { billing_mode: "included" }, value: "included" },
				{ when: { billing_mode: "usage_credits" }, value: "per_use" },
			],
			piRef: null,
			...(unbound
				? {
						retention: null,
						ids: { short: "5m", long: "1h" },
						regimes: [
							{ when: { cache_hint: "5m" }, value: "5m" },
							{ when: { cache_hint: "1h" }, value: "1h" },
							{ when: { cache_hint: "none" }, value: "5m" },
						],
					}
				: {}),
		});
		return { ...base, price: { ...base.price, reference: { status: "known", ref: KEY_REF } } };
	};
	const readings = [
		summary(KEY_REF, {
			window: 1_000_000,
			maxOutput: 128_000,
			short: 300,
			long: 3600,
			cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
			longWrite: 16,
			piRef: null,
		}),
		login(BOUND),
		login(UNBOUND, true),
	];
	const counted = (write: string) => `counted at $8/$40 per million in/out, cache read $0.2, cache write ${write}, `;
	const priced = "sub, counted at $8/$40 per M";
	const hour = { "cache.retention": "1h" as const };
	// Model, entry, the account's adds and billing mode, the sent marker, then the footer's price and the line's words.
	const cases: Array<[string, R.Ref, typeof hour | null, string, Record<string, unknown>, string, string[]]> = [
		["neon-1h", BOUND, hour, "included", {}, priced, ["cache 1 h", counted("$16")]],
		["neon-5m", BOUND, hour, "included", { ttl: "5m" }, priced, ["cache 5 min", counted("$10")]],
		["neon-5m-unbound", UNBOUND, hour, "included", { ttl: "5m" }, priced, ["cache 5 min", counted("$10")]],
		[
			"neon-5m-adds-unknown",
			UNBOUND,
			null,
			"included",
			{ ttl: "5m" },
			priced,
			["lifetime unknown", counted("unknown")],
		],
		["neon-unreadable", BOUND, hour, "included", { ttl: 123 }, priced, ["lifetime unknown", counted("unknown")]],
		["neon-adds-unknown", BOUND, null, "included", {}, priced, ["lifetime unknown", counted("unknown")]],
		["neon-credits", BOUND, hour, "usage_credits", {}, "sub, price unknown", ["cache 1 h", "price unknown"]],
	];
	for (const [id, entry, adds, billing_mode, marker, footer, words] of cases) {
		const listed = mkAcc(LOGIN_ACCOUNT, 10, "oauth", entry, adds);
		const route: ModelRouteView = {
			modelId: id,
			ownedBy: "anthropic",
			registeredApi: "anthropic-messages",
			accounts: [{ ...listed, forecast: { ...listed.forecast, billing_mode } }],
		};
		const h = harness({ readings, routes: { [id]: route }, models: [proxy(id)] });
		await h.start();
		h.select(id);
		const payload = {
			model: id,
			system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ...marker } }],
		};
		h.handlers.get("agent_start")!({}, h.ctx);
		h.handlers.get("context_with_system")!({ messages: [] }, h.ctx);
		h.handlers.get("before_provider_request")!({ payload }, h.ctx);
		h.handlers.get("agent_settled")!({}, h.ctx);
		await h.settle();
		const status = h.statuses.get("cache-keeper") ?? "";
		assert.ok(status.endsWith(` · ${footer}`), `${id} footer: ${status}`);
		const note = (await h.note()).replace(/ \(dataset .*\)$/, "");
		for (const said of words) assert.ok(note.includes(said), `${id} line: ${note}`);
		h.close();
	}
});

test("a login whose reference prices only the included mode is counted at the mode its one account states", async () => {
	const KEY_REF = "trial/cond-neon" as const;
	const BY_MODE = "trial-plan/cond-neon" as const;
	const LABELLED = "trial-label/cond-neon" as const;
	// The key's only row states billing_mode included. One login billed by mode and one included whatever the mode, both
	// with no table of their own; their reference names the key without rates, so the key's table is read.
	const login = (ref: R.Ref, billingRules: R.Table<R.Billing>): FixtureReading => {
		const base = summary(ref, {
			window: 200_000,
			maxOutput: 4_000,
			access: "subscription",
			priceFrom: KEY_REF,
			textRates: [],
			billingRules,
			piRef: null,
		});
		return { ...base, price: { ...base.price, reference: { status: "known", ref: KEY_REF } } };
	};
	const readings = [
		summary(KEY_REF, {
			window: 200_000,
			maxOutput: 4_000,
			textRates: [
				{
					when: { service_tier: "standard", billing_mode: "included" },
					value: { input: 4, output: 25, cache_read: 0.2, cache_write: { "*": 9 } },
				},
			],
			piRef: null,
		}),
		login(BY_MODE, [
			{ when: { billing_mode: "included" }, value: "included" },
			{ when: { billing_mode: "usage_credits" }, value: "per_use" },
		]),
		login(LABELLED, [{ when: {}, value: "included" }]),
	];
	const counted = "counted at $4/$25 per million in/out, cache read $0.2, cache write $9";
	const priced = `${counted}, the API list price of ${KEY_REF} (this account is not billed per token)`;
	// An answer stating credits is the footer's; the line keeps the listed account's included valuation beside it.
	const answeredCredits = `${priced}; the last answer: ${BY_MODE}: subscription, window 200,000, output 4,000, cache lifetime unknown, price unknown. The footer shows the last answer's values`;
	// Model, entry, the listed account's billing mode, the mode its answer states (none before an answer), then the
	// footer's price and the line's.
	const cases: Array<[string, R.Ref, string | null, string | null | undefined, string, string]> = [
		["cond-included", BY_MODE, "included", undefined, "sub, counted at $4/$25 per M", priced],
		["cond-included-answered", BY_MODE, "included", null, "sub, counted at $4/$25 per M", priced],
		["cond-credits-answered", BY_MODE, "included", "usage_credits", "sub, price unknown", answeredCredits],
		["cond-credits", BY_MODE, "usage_credits", undefined, "sub, price unknown", "price unknown"],
		["cond-unestablished", BY_MODE, null, undefined, "sub, price unknown", "price unknown"],
		["cond-label", LABELLED, null, undefined, "sub, no per-token price", "no per-token price"],
		["cond-label-credits", LABELLED, "usage_credits", undefined, "sub, no per-token price", "no per-token price"],
	];
	const failures: string[] = [];
	for (const [id, entry, billing_mode, answered, footer, line] of cases) {
		const listed = mkAcc(LOGIN_ACCOUNT, 10, "oauth", entry);
		const route: ModelRouteView = {
			modelId: id,
			ownedBy: "trial",
			registeredApi: "provimux-codex-responses",
			accounts: [{ ...listed, forecast: { ...listed.forecast, billing_mode } }],
		};
		const h = harness({ readings, routes: { [id]: route }, models: [proxy(id, "provimux-codex-responses")] });
		await h.start();
		h.select(id);
		if (answered !== undefined) {
			h.handlers.get("agent_start")!({}, h.ctx);
			h.bridge.emitAttributed({ modelId: id, account: LOGIN_ACCOUNT, entry, billingMode: answered });
			h.handlers.get("agent_settled")!({}, h.ctx);
			await h.settle();
		}
		const status = h.statuses.get("cache-keeper") ?? "";
		// The line, without the note on the dataset that follows it.
		const note = (await h.note()).replace(/ \(dataset .*\)$/, "");
		if (!status.endsWith(` · ${footer}`)) failures.push(`${id} footer: ${status}`);
		if (!note.endsWith(`, ${line}`)) failures.push(`${id} line: ${note}`);
		h.close();
	}
	assert.deepEqual(failures, []);
});
