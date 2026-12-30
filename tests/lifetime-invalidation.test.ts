/**
 * Offline cache-lifetime invalidation, fail-closed safety, and control suite ($0, zero network calls).
 * Covers gateway `adds` drift, live catalog shrinks/zeros/nulls, raw-wire 1h proof, independent safety
 * evaluation alongside non-safety declines, honest UI/status/trace output, send-time gates, and valid controls.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { cacheView, PeriodClock, startFacts } from "../src/cache-clock.ts";
import { mayDispatch, REFUSED } from "../src/dispatch.ts";
import { FIVE_MINUTES_MS, ONE_HOUR_MS, written } from "../src/lifetime-evidence.ts";
import { PaidGate } from "../src/paid-gate.ts";
import type * as R from "../readings/index.ts";
import { diskStampOf, readDirectLiveCatalog } from "../src/runtime.ts";
import { claudeBlockFromPayload, EMPTY_CATALOG, piRoute } from "../src/shown.ts";
import { describeTrace } from "../src/trace-log.ts";
import {
	GPT_DATA,
	MODELS,
	RULE,
	STATED_HOUR,
	adapterPayload,
	claude,
	keepWarmLineOf,
	lastFooter,
	noNetwork,
	ownedRefresh,
	plainMarker,
	refreshesOf,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";
import {
	CONFIRMING_HOUR,
	HOUR,
	NO_PRICES,
	WITH_WRITE,
	allTraces,
	cacheKeeper,
	clock,
	createFakeProvimuxBridge,
	createReadingsCatalog,
	dir,
	flush,
	fresh,
	harness,
	readingsCachePath,
	resetProcessModelData,
	store,
	summary,
	traces,
	viaCaller,
	withPiWarmer,
	writeStore,
} from "./keep-warm-harness.ts";

const SONNET_ENTRY = "anthropic/claude-sonnet-4-6";
const SUB_ENTRY = "claude-subscription/claude-sonnet-4-6";
const FABLE_ENTRY = "claude-subscription/claude-fable-5-2";
const ACCT = "a.aaaaaaaaaaaaaaaaaaaa";
const FIVE_AND_HOUR = { short: 300, long: 3600 };

const explicit1hSent = (model = "claude-sonnet-4-6") => ({
	model,
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
});

const explicit5mSent = (model = "claude-sonnet-4-6") => ({
	model,
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "5m" } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
});

const plainSent = (model = "claude-sonnet-4-6") => ({
	model,
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
});

const earlierMsg = (
	usage: Record<string, number>,
	provider = "direct",
	model = "sub/claude",
): Record<string, unknown>[] => [
	{
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: new Date(500).toISOString(),
		message: {
			role: "assistant",
			content: [],
			timestamp: 500,
			stopReason: "stop",
			provider,
			model,
			usage: { input: 2, output: 5, ...usage },
		},
	},
];

/**
 * Self-contained paired Provimux harness with full control over live `adds`, live catalog,
 * wire `cacheWrite1h`, and `provimux_answered` `write_tokens`.
 */
function pairedSession(opts: {
	modelId?: string;
	api?: string;
	entry?: `${string}/${string}`;
	short?: number;
	long?: number | null;
	adds: Record<string, string> | null;
	sent?: Record<string, unknown>;
	answer?: { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number };
	receiptWriteTokens?: R.WriteTokens | null;
	blockTtls?: readonly (R.ClaudeTtl | null)[] | null;
	keepWarmMinutes?: number;
	compactBeforeExpiry?: boolean;
	respond?: (n: number) => { usage?: Record<string, number> };
	beforePayload?: () => void;
	afterPayload?: () => void;
}) {
	const modelId = opts.modelId ?? "sub/claude";
	const api = opts.api ?? "anthropic-messages";
	const entry = opts.entry ?? SONNET_ENTRY;
	const keepWarmMinutes = opts.keepWarmMinutes ?? 120;
	const compactBeforeExpiry = opts.compactBeforeExpiry ?? false;
	fresh({ keepWarmMinutes, compactBeforeExpiry });

	const makeCatalog = (short: number | undefined, long: number | null | undefined, writeDisk = true) => {
		const r = summary(entry, {
			window: 1_000_000,
			maxOutput: 64_000,
			...(short !== undefined ? { short } : {}),
			...(long !== undefined && long !== null ? { long } : {}),
			cost: WITH_WRITE,
			longWrite: 6,
			piRef: null,
		});
		const disk = store([r]);
		if (writeDisk) writeStore(dir, disk);
		return createReadingsCatalog(
			disk.meta.body,
			Object.values(disk.providers).map((p) => p.body.data),
			true,
		);
	};

	const initialCatalog = makeCatalog(opts.short ?? 300, opts.long === undefined ? 3600 : opts.long);
	const makeRoute = (adds: Record<string, string> | null) => ({
		[modelId]: {
			modelId,
			ownedBy: "anthropic",
			registeredApi: api,
			accounts: [
				{
					provider: entry.split("/")[0]!,
					kind: "apikey" as const,
					priority: 1,
					host: null,
					forecast: {
						gateway_protocol: 3 as const,
						account: ACCT,
						model: modelId,
						answered: [entry],
						expected: entry,
						adds,
						billing_mode: null,
					},
				},
			],
		},
	});

	const listeners = new Map<string, Array<(p: unknown) => void>>();
	const events = {
		on: (name: string, fn: (p: unknown) => void) => {
			listeners.set(name, [...(listeners.get(name) ?? []), fn]);
			return () =>
				listeners.set(
					name,
					(listeners.get(name) ?? []).filter((f) => f !== fn),
				);
		},
		emit: (name: string, p: unknown) => {
			for (const fn of [...(listeners.get(name) ?? [])]) fn(p);
		},
	};
	const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
	const pi = {
		on: (e: string, fn: (ev: unknown, c: unknown) => unknown) => handlers.set(e, fn),
		registerEntryRenderer: () => {},
		registerCommand: () => {},
		events,
		appendEntry: () => {},
		getThinkingLevel: () => "high",
	};

	resetProcessModelData();
	const fake = createFakeProvimuxBridge(events, {
		agentDir: dir,
		keeperPinFormats: [],
		catalog: initialCatalog,
		routes: makeRoute(opts.adds),
	});
	cacheKeeper(pi as never);

	const model = {
		provider: "provimux",
		id: modelId,
		api,
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: WITH_WRITE,
		promptCache: {
			...(opts.short !== undefined ? { short: opts.short } : { short: 300 }),
			...(opts.long !== undefined && opts.long !== null
				? { long: opts.long }
				: opts.long === undefined
					? { long: 3600 }
					: {}),
		},
	};
	const ansUsage = {
		input: 2,
		output: 5,
		cacheRead: opts.answer?.cacheRead ?? 480_000,
		cacheWrite: opts.answer?.cacheWrite ?? 120_000,
		cacheWrite1h: opts.answer?.cacheWrite1h ?? 120_000,
	};
	const answerEntry = {
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(1_000).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			timestamp: 1_000,
			stopReason: "stop",
			provider: "provimux",
			model: modelId,
			usage: ansUsage,
		},
	};
	const userMessage = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 };
	const branch: unknown[] = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: userMessage,
		},
	];
	let attempts = 0;
	let compacts = 0;
	const warms: number[] = [];
	const sent = { ...(opts.sent ?? plainSent(modelId)), model: modelId };
	const ctx = {
		model,
		cwd: dir,
		hasUI: false,
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 600_000, contextWindow: 1_000_000, percent: 60 }),
		compact: () => {
			compacts += 1;
		},
		modelRegistry: {
			getAll: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-test" }),
			streamSimple: (_m: unknown, _c: unknown, o: { onPayload?: (p: unknown) => unknown; fetch?: typeof fetch }) => {
				attempts += 1;
				const n = attempts;
				return {
					result: async () => {
						try {
							const p = structuredClone(sent) as Record<string, unknown>;
							if ("max_tokens" in p) p.max_tokens = 1;
							if ("max_output_tokens" in p) p.max_output_tokens = 1;
							opts.beforePayload?.();
							await o.onPayload?.(p);
							opts.afterPayload?.();
							const guarded = viaCaller(o.fetch, async () => {
								warms.push(Date.now());
								return new Response("{}");
							});
							await guarded("https://fixture.invalid/v1/messages", { method: "POST" });
							const resp = opts.respond?.(n);
							return {
								stopReason: "stop",
								usage: {
									input: 2,
									output: 1,
									cacheRead: 600_000,
									cacheWrite: 0,
									cacheWrite1h: 0,
									...resp?.usage,
								},
							};
						} catch {
							return { stopReason: "aborted", errorMessage: "aborted" };
						}
					},
				};
			},
		},
		sessionManager: {
			getSessionId: () => "lifetime-sess",
			getSessionFile: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
			appendUsage: () => {},
		},
	};

	const emit = (name: string, ev: Record<string, unknown> = {}) => handlers.get(name)?.({ type: name, ...ev }, ctx);
	emit("session_start");
	emit("agent_start");
	emit("context_with_system", { messages: [userMessage] });
	emit("before_provider_request", { payload: sent });
	fake.emitAttributed({
		modelId,
		account: ACCT,
		entry,
		writeTokens: opts.receiptWriteTokens ?? null,
		blockTtls: opts.blockTtls ?? null,
	});
	branch.push(answerEntry);
	emit("message_end", { message: answerEntry.message });
	emit("agent_settled");

	return {
		ctx,
		fake,
		warms,
		get attempts() {
			return attempts;
		},
		get compacts() {
			return compacts;
		},
		decide: (action: "warm" | "stop" = "warm") => emit("cache_warming_decision", { action }),
		setAdds: (adds: Record<string, string> | null) => {
			fake.setRoutes(makeRoute(adds));
			fake.emitStartupUpdate();
		},
		setLifetimes: (short: number | undefined, long: number | null | undefined) => {
			fake.setCatalog(makeCatalog(short, long));
			fake.emitStartupUpdate();
		},
		setLifetimesSilent: (short: number | undefined, long: number | null | undefined) => {
			fake.setCatalog(makeCatalog(short, long, false));
		},
		idle: async (ms: number) => {
			for (let t = 0; t < ms; t += 1000) {
				mock.timers.tick(1000);
				await flush();
			}
		},
	};
}

// ============================================================================
// Case 1: Gateway `adds` drift while idle & `adds: null` fail-closed
// ============================================================================

test("gateway adds drift while idle ends period stickily, stops Pi, and sends 0 refreshes", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: Array<{
		label: string;
		startAdds: Record<string, string>;
		sent: Record<string, unknown>;
		answer: { cacheRead: number; cacheWrite: number; cacheWrite1h: number };
		changes: Array<{ at: number; adds: Record<string, string> | null }>;
		horizon: number;
	}> = [
		{
			label: "adds 1h -> {}",
			startAdds: { "cache.retention": "1h" },
			sent: plainSent(),
			answer: CONFIRMING_HOUR,
			changes: [{ at: 100_000, adds: {} }],
			horizon: 2 * HOUR,
		},
		{
			label: "adds 1h + ttl:1h -> adds 5m",
			startAdds: { "cache.retention": "1h" },
			sent: explicit1hSent(),
			answer: CONFIRMING_HOUR,
			changes: [{ at: 100_000, adds: { "cache.retention": "5m" } }],
			horizon: 2 * HOUR,
		},
		{
			label: "adds 1h -> null -> 1h stays stickily ended",
			startAdds: { "cache.retention": "1h" },
			sent: plainSent(),
			answer: CONFIRMING_HOUR,
			changes: [
				{ at: 100_000, adds: null },
				{ at: 200_000, adds: { "cache.retention": "1h" } },
			],
			horizon: 2 * HOUR,
		},
		{
			label: "adds 1h -> {} -> 1h flip-flop stays stickily ended",
			startAdds: { "cache.retention": "1h" },
			sent: plainSent(),
			answer: CONFIRMING_HOUR,
			changes: [
				{ at: 100_000, adds: {} },
				{ at: 200_000, adds: { "cache.retention": "1h" } },
			],
			horizon: 2 * HOUR,
		},
		{
			label: "adds 1h + ttl:1h -> adds null mid-idle",
			startAdds: { "cache.retention": "1h" },
			sent: explicit1hSent(),
			answer: CONFIRMING_HOUR,
			changes: [{ at: 100_000, adds: null }],
			horizon: 2 * HOUR,
		},
		{
			label: "adds {} (5m) -> adds 1h mid-idle",
			startAdds: {},
			sent: plainSent(),
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			changes: [{ at: 100_000, adds: { "cache.retention": "1h" } }],
			horizon: 650_000,
		},
	];
	for (const c of cases) {
		clock();
		const s = pairedSession({
			adds: c.startAdds,
			sent: c.sent,
			answer: c.answer,
		});
		assert.deepEqual(s.decide(), { action: "stop" }, `${c.label}: owned at start`);
		let elapsed = 0;
		for (const step of c.changes) {
			await s.idle(step.at - elapsed);
			elapsed = step.at;
			s.setAdds(step.adds);
		}
		await s.idle(c.horizon - elapsed);
		assert.deepEqual(s.warms, [], `${c.label}: 0 Keeper refreshes`);
		assert.deepEqual(s.decide(), { action: "stop" }, `${c.label}: Pi stays stopped`);
	}
});

test("PeriodClock sticky adds-change flag keeps sendBy undefined after adds 1h -> {} -> 1h flip-flop", () => {
	const model = {
		provider: "provimux",
		id: "sub/claude",
		api: "anthropic-messages",
		baseUrl: "https://gateway.invalid",
		promptCache: { short: 300, long: 3600 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: WITH_WRITE,
	} as never;
	const entries = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: new Date(1_000).toISOString(),
			message: {
				role: "assistant",
				content: [],
				timestamp: 1_000,
				stopReason: "stop",
				provider: "provimux",
				model: "sub/claude",
				usage: { input: 2, output: 5, ...CONFIRMING_HOUR },
			},
		},
	] as never[];
	const cache = {
		tier: "long" as const,
		markers: [{ at: "system[0].cache_control", tier: "short" as const, implied: true as const }],
		mixed: false,
	};
	const facts = startFacts(model, entries, "long");
	const started = PeriodClock.start({
		facts,
		api: "anthropic-messages",
		cache,
		dataMs: ONE_HOUR_MS,
		baseMs: FIVE_MINUTES_MS,
		longMs: ONE_HOUR_MS,
		routeKey: "A",
		adds: { "cache.retention": "1h" },
	});
	assert.ok("clock" in started, "clock starts on confirmed 1h with adds 1h");
	const readWith = (adds: Record<string, string>, dataMs: number) =>
		cacheView(model, entries, {
			clock: started.clock,
			on: true,
			routeKey: "A",
			dataMs,
			longMs: ONE_HOUR_MS,
			adds,
			requested: "long",
		});
	// Step 1: adds drifts to {} (positive 5m dataMs so floor stays > 0, never hits null).
	const drifted = readWith({}, FIVE_MINUTES_MS);
	assert.equal(drifted.unknown, "the route changed");
	assert.equal(drifted.sendBy, undefined);
	assert.equal(drifted.lifetime?.ms, FIVE_MINUTES_MS);
	assert.ok(drifted.against);
	// Step 2: adds returns to 1h (matches startAdds again), floor is still > 0; sticky adds-change flag MUST keep sendBy undefined.
	const returned = readWith({ "cache.retention": "1h" }, ONE_HOUR_MS);
	assert.equal(returned.unknown, "the route changed", "sticky adds drift keeps unknown='the route changed'");
	assert.equal(returned.sendBy, undefined, "sticky adds drift keeps sendBy undefined even after adds returns");
	assert.ok(returned.against, "first against reason sticks");
});

test("adds: null at start fails closed even with explicit preserved ttl:1h or ttl:5m, and stops Pi", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [label, sent, answer] of [
		["explicit ttl:1h", explicit1hSent(), CONFIRMING_HOUR],
		["explicit ttl:5m", explicit5mSent(), { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 }],
	] as const) {
		clock();
		const s = pairedSession({ adds: null, sent, answer });
		assert.deepEqual(s.decide(), { action: "stop" }, `${label}: safety-declined stops Pi`);
		await s.idle(2 * HOUR);
		assert.deepEqual(s.warms, [], `${label}: 0 Keeper refreshes`);
	}
});

test("dispatch gate rejects expected.adds drift, adds: null with preserved ttl, and null lifetime_s with evidence: hour", () => {
	const r = summary(SONNET_ENTRY, {
		window: 1_000_000,
		maxOutput: 64_000,
		short: 300,
		long: 3600,
		cost: WITH_WRITE,
		longWrite: 6,
	});
	const noLong = summary(SONNET_ENTRY, { window: 1_000_000, maxOutput: 64_000, short: 300, cost: WITH_WRITE });
	const cat = createReadingsCatalog(
		store([r]).meta.body,
		Object.values(store([r]).providers).map((p) => p.body.data),
		true,
	);
	const catNoLong = createReadingsCatalog(
		store([noLong]).meta.body,
		Object.values(store([noLong]).providers).map((p) => p.body.data),
		true,
	);

	const mkRoute = (adds: Record<string, string> | null) => ({
		kind: "provimux" as const,
		model: "sub/claude",
		accounts: [{ answered: [SONNET_ENTRY], expected: SONNET_ENTRY, adds, access: "key" as const }],
	});
	const mkGateway = (adds: Record<string, string> | null) => ({
		model: "sub/claude",
		rows: [{ account: ACCT, priority: 1, answered: [SONNET_ENTRY], expected: SONNET_ENTRY, adds }],
		answer: { marker: ACCT, entry: SONNET_ENTRY },
	});
	const baseInput = {
		kind: "refresh" as const,
		modelDataOn: true,
		data: cat,
		marker: ACCT,
		size: 600_000,
		carried: null as string | null,
		serviceTier: null as string | null,
		api: "anthropic-messages",
		evidence: "hour" as const,
		at: new Date().toISOString(),
	};

	const drifted = mayDispatch({
		...baseInput,
		route: mkRoute({}),
		gateway: mkGateway({}),
		expected: { entry: SONNET_ENTRY, marker: ACCT, adds: { "cache.retention": "1h" } },
	});
	assert.equal(drifted.ok, false, "expected.adds drift rejected");

	const unknownAdds = mayDispatch({
		...baseInput,
		route: mkRoute(null),
		gateway: mkGateway(null),
		carried: "1h",
		claudeBlock: claudeBlockFromPayload("anthropic-messages", explicit1hSent()),
	});
	assert.equal(unknownAdds.ok, false, "adds: null refused despite preserved ttl:1h");
	assert.equal(unknownAdds.reason, REFUSED.addsUnknown, "adds: null refusal reason");

	const noPublishedLong = mayDispatch({
		...baseInput,
		data: catNoLong,
		route: mkRoute({ "cache.retention": "1h" }),
		gateway: mkGateway({ "cache.retention": "1h" }),
		carried: "1h",
	});
	assert.equal(noPublishedLong.ok, false, "no hardcoded ?? 3600 when values.lifetime_s is null");
});

// ============================================================================
// Case 2: Shorter / zero / null published lifetime while idle & send-time gate
// ============================================================================

test("paired live catalog shrink, zero, or null stops warming and keeps Pi stopped", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: Array<{
		label: string;
		api?: string;
		short: number;
		long: number | null;
		adds: Record<string, string>;
		sent: Record<string, unknown>;
		answer: { cacheRead: number; cacheWrite: number; cacheWrite1h: number };
		nextShort: number | undefined;
		nextLong: number | null | undefined;
		horizon: number;
	}> = [
		{
			label: "stated 1h, long 3600 -> null",
			short: 300,
			long: 3600,
			adds: {},
			sent: explicit1hSent(),
			answer: CONFIRMING_HOUR,
			nextShort: 300,
			nextLong: null,
			horizon: 2 * HOUR,
		},
		{
			label: "adds 1h plain, long 3600 -> null",
			short: 300,
			long: 3600,
			adds: { "cache.retention": "1h" },
			sent: plainSent(),
			answer: CONFIRMING_HOUR,
			nextShort: 300,
			nextLong: null,
			horizon: 2 * HOUR,
		},
		{
			label: "stated 1h, long 3600 -> 1800",
			short: 300,
			long: 3600,
			adds: {},
			sent: explicit1hSent(),
			answer: CONFIRMING_HOUR,
			nextShort: 300,
			nextLong: 1800,
			horizon: 2 * HOUR,
		},
		{
			label: "short 300 -> 0 (Pi stays stopped)",
			short: 300,
			long: 3600,
			adds: {},
			sent: plainSent(),
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			nextShort: 0,
			nextLong: 3600,
			horizon: 650_000,
		},
		{
			label: "short 300 -> 280 (Pi stays stopped)",
			short: 300,
			long: 3600,
			adds: {},
			sent: plainSent(),
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			nextShort: 280,
			nextLong: 3600,
			horizon: 650_000,
		},
		{
			label: "openai-completions 1800 -> null (Pi stays stopped)",
			api: "openai-completions",
			short: 1800,
			long: null,
			adds: {},
			sent: { model: "gpt", max_tokens: 8192, messages: [{ role: "user", content: "hi" }] },
			answer: { cacheRead: 600_000, cacheWrite: 0, cacheWrite1h: 0 },
			nextShort: undefined,
			nextLong: null,
			horizon: 2000_000,
		},
	];
	for (const c of cases) {
		clock();
		const s = pairedSession({
			api: c.api,
			short: c.short,
			long: c.long,
			adds: c.adds,
			sent: c.sent,
			answer: c.answer,
		});
		assert.deepEqual(s.decide(), { action: "stop" }, `${c.label}: owned at start`);
		await s.idle(100_000);
		s.setLifetimes(c.nextShort, c.nextLong);
		await s.idle(c.horizon - 100_000);
		assert.deepEqual(s.warms, [], `${c.label}: 0 Keeper refreshes`);
		assert.deepEqual(s.decide(), { action: "stop" }, `${c.label}: Pi stays stopped`);
	}
});

test("readDirectLiveCatalog caches by statSync stamp (0 re-reads when unchanged, re-reads same-size shrink)", () => {
	const tmp = mkdtempSync(join(tmpdir(), "pck-live-stat-"));
	try {
		const r3600 = summary(SONNET_ENTRY, {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost: WITH_WRITE,
		});
		const r1800 = summary(SONNET_ENTRY, {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 1800,
			cost: WITH_WRITE,
		});
		writeStore(tmp, store([r3600], { datasetVersion: "v1" }));
		const cacheFile = readingsCachePath(tmp);
		const profile = {
			agentDir: tmp,
			start: {
				at: 1,
				heldCatalog: undefined as R.ReadingsCatalog | undefined,
				liveDisk: undefined as { stamp: string; catalog: R.ReadingsCatalog } | undefined,
			},
		};
		const first = readDirectLiveCatalog(profile as never, EMPTY_CATALOG, EMPTY_CATALOG);
		assert.equal(first.snapshot?.dataset_version, "v1");
		const stamp1 = diskStampOf(cacheFile);
		assert.ok(stamp1);
		// Second call with unchanged file returns the exact same object reference (zero re-parse).
		const second = readDirectLiveCatalog(profile as never, first, EMPTY_CATALOG);
		assert.strictEqual(second, first, "unchanged disk file returns exact cached catalog reference");
		// Overwrite with same byte length (3600 -> 1800, "v1" -> "v2").
		writeStore(tmp, store([r1800], { datasetVersion: "v2" }));
		const third = readDirectLiveCatalog(profile as never, first, EMPTY_CATALOG);
		assert.notStrictEqual(third, first, "changed disk file re-reads catalog");
		assert.equal(third.snapshot?.dataset_version, "v2");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("standalone disk shrink (3600 -> 1800) and zero (3600 -> 0) stop warming and Pi while heldCatalog stays pinned", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [label, nextLong] of [
		["disk shrink (3600 -> 1800)", 1800],
		["disk zero (3600 -> 0)", 0],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			cost: WITH_WRITE,
			model: { promptCache: { short: 300, long: 3600 } },
			sent: STATED_HOUR,
			answer: CONFIRMING_HOUR,
		});
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: owned at start`);
		await h.idle(100_000);
		h.data({ promptCache: { short: 300, long: nextLong } });
		await h.idle(2 * HOUR);
		assert.deepEqual(refreshesOf(h), [], `${label}: 0 Keeper refreshes`);
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: Pi stays stopped`);
		assert.match(await h.command("cache-keeper"), /dataset fixture/, `${label}: heldCatalog stays pinned`);
	}
});

test("synchronous catalog shrink or adds drift after onPayload and before fetch aborts inside sendCheck before bytes hit wire", async (t) => {
	t.after(() => mock.timers.reset());
	for (const mode of ["catalog shrink after onPayload", "adds drift before onPayload"] as const) {
		clock();
		let passedPayload = false;
		let s!: ReturnType<typeof pairedSession>;
		s = pairedSession({
			adds: { "cache.retention": "1h" },
			sent: explicit1hSent(),
			answer: CONFIRMING_HOUR,
			beforePayload: () => {
				if (mode === "adds drift before onPayload") s.setAdds({});
			},
			afterPayload: () => {
				passedPayload = true;
				// Silent 3600 -> 1800 shrink strictly between onPayload (lastGate) and fetch (sendCheck).
				// entry, marker, adds, price, and positive 1800s all still pass mayDispatch; only clock.look() in sendCheck rejects it.
				if (mode === "catalog shrink after onPayload") s.setLifetimesSilent(300, 1800);
			},
		});
		assert.deepEqual(s.decide(), { action: "stop" }, `${mode}: owned at start`);
		await s.idle(HOUR);
		assert.ok(s.attempts >= 1, `${mode}: reached payload build`);
		if (mode === "catalog shrink after onPayload") {
			assert.equal(passedPayload, true, "lastGate passed before silent catalog shrink");
		}
		assert.deepEqual(s.warms, [], `${mode}: sendCheck aborted before bytes hit wire`);
		assert.deepEqual(s.decide(), { action: "stop" }, `${mode}: Pi stays stopped`);
	}
});

// ============================================================================
// Case 3: 5m downgrade, omitted split, synthesized receipt, independent safety
// ============================================================================

test("written() ignores synthesized write_tokens['1h'] when raw cacheWrite1h === 0, keeps conservative 5m/both", () => {
	assert.equal(
		written({ cacheWrite: 120_000, cacheWrite1h: 0 }, { write_tokens: { "5m": 0, "1h": 120_000 } }),
		"no breakdown",
	);
	assert.equal(written({ cacheWrite: 120_000 }, { write_tokens: { "5m": 0, "1h": 120_000 } }), "no breakdown");
	assert.equal(
		written({ cacheWrite: 120_000, cacheWrite1h: 120_000 }, { write_tokens: { "5m": 0, "1h": 120_000 } }),
		"hour",
	);
	assert.equal(
		written({ cacheWrite: 120_000, cacheWrite1h: 0 }, { write_tokens: { "5m": 120_000, "1h": 0 } }),
		"five",
	);
	assert.equal(
		written({ cacheWrite: 120_000, cacheWrite1h: 120_000 }, { write_tokens: { "5m": 100, "1h": 119_900 } }),
		"both",
	);
});

test("unproven 1h writes (omitted split, synthesized 1h receipt, 5m downgrade) are refused and stop Pi", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: Array<{
		label: string;
		adds: Record<string, string>;
		sent: Record<string, unknown>;
		receiptWriteTokens: R.WriteTokens | null;
		compact?: boolean;
	}> = [
		{
			label: "explicit 1h, no split / 5m downgrade",
			adds: {},
			sent: explicit1hSent(),
			receiptWriteTokens: null,
		},
		{
			label: "explicit 1h, synthesized write_tokens['1h'] with cacheWrite1h: 0",
			adds: {},
			sent: explicit1hSent(),
			receiptWriteTokens: { "5m": 0, "1h": 120_000 },
		},
		{
			label: "synthesized write_tokens['1h'] does not trigger compactBeforeExpiry",
			adds: {},
			sent: explicit1hSent(),
			receiptWriteTokens: { "5m": 0, "1h": 120_000 },
			compact: true,
		},
		{
			label: "adds 1h plain marker, no split",
			adds: { "cache.retention": "1h" },
			sent: plainSent(),
			receiptWriteTokens: null,
		},
		{
			label: "adds 1h plain marker, synthesized write_tokens['1h']",
			adds: { "cache.retention": "1h" },
			sent: plainSent(),
			receiptWriteTokens: { "5m": 0, "1h": 120_000 },
		},
		{
			label: "explicit 1h, wire write_tokens['5m']",
			adds: {},
			sent: explicit1hSent(),
			receiptWriteTokens: { "5m": 120_000, "1h": 0 },
		},
	];
	for (const c of cases) {
		clock();
		const s = pairedSession({
			adds: c.adds,
			sent: c.sent,
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			receiptWriteTokens: c.receiptWriteTokens,
			blockTtls: ["1h"],
			keepWarmMinutes: c.compact ? 0 : 120,
			compactBeforeExpiry: Boolean(c.compact),
		});
		if (!c.compact) assert.deepEqual(s.decide(), { action: "stop" }, `${c.label}: Pi stopped`);
		await s.idle(2 * HOUR);
		assert.deepEqual(s.warms, [], `${c.label}: 0 refreshes`);
		assert.equal(s.compacts, 0, `${c.label}: 0 compactions`);
	}
});

test("confirmed 1h Turn 1 followed by Refresh #1 writing with cacheWrite1h: 0 ends warming with 0 Refresh #2", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	const s = pairedSession({
		adds: {},
		sent: explicit1hSent(),
		answer: CONFIRMING_HOUR,
		respond: () => ({ usage: { cacheRead: 590_000, cacheWrite: 10_000, cacheWrite1h: 0 } }),
	});
	assert.deepEqual(s.decide(), { action: "stop" });
	await s.idle(2 * HOUR + 120_000);
	assert.equal(s.warms.length, 1, "Refresh #1 ran, Refresh #2 blocked");
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped");
});

test("Turn 1 downgraded to 5m (cacheWrite1h: 0) + Turn 2 pure read is declined, stops Pi, and sends 0 refreshes", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		before: earlierMsg({ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 }),
		answer: { cacheRead: 600_000, cacheWrite: 0 },
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "downgraded Turn 1 + pure read Turn 2 stops Pi");
	await h.idle(2 * HOUR);
	assert.deepEqual(refreshesOf(h), [], "sends 0 refreshes");
});

test("start-of-period safety declines with long: 1800s stop real Pi CacheWarmer (0 Pi refreshes)", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [label, shortS, sent, answer] of [
		[
			"direct explicit 1h, long 1800s, 5m downgrade",
			300,
			STATED_HOUR,
			{ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
		],
		[
			"plain marker, short 1800s, no split",
			1800,
			plainMarker,
			{ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
		],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			cost: WITH_WRITE,
			model: { promptCache: { short: shortS, long: 1800 } },
			sent,
			answer,
		});
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(2000_000);
		assert.deepEqual(refreshesOf(h), [], `${label}: 0 Keeper refreshes`);
		assert.deepEqual(pi.piRefreshes, [], `${label}: 0 Pi CacheWarmer refreshes`);
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: Pi stopped`);
	}
});

test("lifetime safety is evaluated independently of non-safety declines (thinking=enabled and missing price still stop real Pi CacheWarmer)", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, "long");
	const thinkingEnabledSent = {
		...STATED_HOUR,
		thinking: { type: "enabled", budget_tokens: 1024 },
	};

	// 1. thinking=enabled + long: 1800s + ttl: "1h" + cacheWrite1h: 0 -> Pi MUST be stopped (0 Pi refreshes).
	for (const [label, cost, promptCache, sent, answer, expectLabel] of [
		[
			"thinking=enabled + long:1800s + ttl:1h + cacheWrite1h:0",
			WITH_WRITE,
			{ short: 300, long: 1800 },
			thinkingEnabledSent,
			{ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			"lifetime differs from the data",
		],
		[
			"thinking=enabled + long:3600s + ttl:1h + cacheWrite1h:0 (unconfirmed)",
			WITH_WRITE,
			FIVE_AND_HOUR,
			thinkingEnabledSent,
			{ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			"route's lifetime unconfirmed",
		],
		[
			"no price + long:1800s + ttl:1h + cacheWrite1h:0",
			NO_PRICES,
			{ short: 300, long: 1800 },
			STATED_HOUR,
			{ cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			"lifetime differs from the data",
		],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ ui: true, cost, model: { promptCache }, sent, answer });
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(2_000_000);
		assert.deepEqual(refreshesOf(h), [], `${label}: 0 Keeper refreshes`);
		assert.deepEqual(pi.piRefreshes, [], `${label}: 0 Pi CacheWarmer refreshes`);
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: Pi stopped`);
		const footer = lastFooter(h) ?? "";
		assert.ok(footer.includes(`keep-warm: stopped (${expectLabel})`), `${label}: footer=${footer}`);
		assert.doesNotMatch(footer, /keep-warm: Pi's|cache warm|\bleft\b/, `${label}: honest footer without countdown`);
		const status = await h.command("cache-keeper");
		assert.match(status, /\ncache: lifetime unknown /, `${label}: /cache-keeper clears unproven countdown`);
		assert.match(
			status,
			/warming is stopped for this idle period \(Pi's own warming is told to stop\): /,
			`${label}: /cache-keeper reports stopped`,
		);
		assert.doesNotMatch(
			status,
			/this session is left to Pi's own warming|leaves keeping it warm to Pi|left to Pi/i,
			`${label}: never claims Pi warms it`,
		);
		const warmTraces = traces().filter((r) => r.event === "warm");
		assert.ok(
			warmTraces.some((r) => r.action === "declined"),
			`${label}: logs declined`,
		);
		assert.equal(
			warmTraces.some((r) => r.action === "left"),
			false,
			`${label}: never logs left`,
		);
	}

	// 2. Control: thinking=enabled + long: 3600s + ttl: "1h" + CONFIRMING_HOUR (lifetime safety holds) -> left to Pi!
	clock();
	fresh({ compactBeforeExpiry: false });
	const safeThinking = harness({
		ui: true,
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: thinkingEnabledSent,
		answer: CONFIRMING_HOUR,
	});
	safeThinking.emit("agent_settled");
	assert.equal(safeThinking.decide(), undefined, "confirmed 1h with thinking=enabled leaves Pi free");
	assert.match(lastFooter(safeThinking) ?? "", /^cache warm · 60m left · keep-warm: Pi's \(thinking on\)/);
	assert.match(
		await safeThinking.command("cache-keeper"),
		/this session is left to Pi's own warming: the request turns thinking on/,
	);
});

test("safety-declined periods have honest footer, /cache-keeper status, trace log, and no unproven countdown", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	const footer = lastFooter(h) ?? "";
	assert.match(footer, /keep-warm: stopped \(route's lifetime unconfirmed\)/);
	assert.doesNotMatch(footer, /keep-warm: Pi's|cache warm|60m left/);
	const status = await h.command("cache-keeper");
	assert.match(
		status,
		/\ncache: lifetime unknown \(the request states a 60 min cache lifetime, and no answer on this branch reported a confirmed 1-hour cache write\), so no countdown; this extension neither compacts before expiry nor keeps it warm\n/,
	);
	assert.match(
		status,
		/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request states a 60 min cache lifetime, and no answer on this branch reported a confirmed 1-hour cache write\n/,
	);
	assert.doesNotMatch(status, /60m left \(lifetime 60 min|left to Pi's own warming/);
	const warmTraces = traces().filter((r) => r.event === "warm");
	const formatted = warmTraces.map((r) => describeTrace(r));
	assert.ok(formatted.some((line) => /keep-warm: stopped, the request states a 60 min/.test(line)));
	assert.ok(formatted.some((line) => /told Pi's own idle warming to stop: the request states a 60 min/.test(line)));
	assert.equal(
		formatted.some((line) => /left to Pi's own warming/.test(line)),
		false,
	);
});

// ============================================================================
// No reportedMs upgrades, branch 1h proof, Pi-stop boundaries, and valid controls
// ============================================================================

test("no reportedMs upgrade on plain marker + adds: {} + 1h answer write", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	const s = pairedSession({
		adds: {},
		sent: plainSent(),
		answer: CONFIRMING_HOUR,
	});
	assert.deepEqual(s.decide(), { action: "stop" }, "declined & stops Pi");
	await s.idle(2 * HOUR);
	assert.deepEqual(s.warms, [], "0 refreshes");
});

test("pure-read Turn 1 on ttl:1h is refused, while Turn 2 pure read after confirmed 1h Turn 1 warms", async (t) => {
	t.after(() => mock.timers.reset());
	// Turn 1 pure read (0 prior branch writes) -> refused & stops Pi.
	clock();
	fresh({ compactBeforeExpiry: false });
	const turn1 = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		answer: { cacheRead: 600_000, cacheWrite: 0 },
	});
	turn1.emit("agent_settled");
	assert.deepEqual(turn1.decide(), { action: "stop" }, "Turn 1 pure read stops Pi");
	await turn1.idle(2 * HOUR);
	assert.deepEqual(refreshesOf(turn1), [], "Turn 1 pure read sends 0 refreshes");

	// Turn 2 pure read AFTER confirmed 1h Turn 1 -> owned & warms at 3421s.
	clock();
	fresh({ compactBeforeExpiry: false });
	const turn2 = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		before: earlierMsg(CONFIRMING_HOUR),
		answer: { cacheRead: 600_000, cacheWrite: 0 },
	});
	assert.equal(await ownedRefresh(turn2, HOUR), 3_421_000, "Turn 2 pure read after confirmed 1h warms");
});

test("Pi is not blocked when keepWarmMinutes: 0, unsupported API, or user handover", async (t) => {
	t.after(() => mock.timers.reset());
	// Pi times its refreshes by the tier PI_CACHE_RETENTION names: "long" where the request asks for the hour, else unset.
	withRetention(t, "long");
	// keepWarmMinutes: 0
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const off = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
	});
	off.emit("agent_settled");
	assert.equal(off.decide(), undefined, "keepWarmMinutes: 0 does not block Pi");
	// Unset, Pi times the hour by its five minutes: told to stop, keep-warm on or off.
	withRetention(t, undefined);
	assert.deepEqual(off.decide(), { action: "stop" }, "a 4.5-minute refresh of the hour cache");

	// Unsupported API (bedrock-converse-stream: no capability row), on its default (five-minute) tier
	clock();
	fresh({ compactBeforeExpiry: false });
	const unsupported = harness({
		cost: WITH_WRITE,
		model: {
			provider: "amazon-bedrock",
			id: "anthropic.claude-sonnet-5",
			api: "bedrock-converse-stream",
			promptCache: { short: 300, long: 3600 },
		},
	});
	unsupported.emit("agent_settled");
	assert.equal(unsupported.decide(), undefined, "unsupported API does not block Pi");
	assert.match(
		String(allTraces().at(-1)?.reason),
		/not re-sent by the extension \(bedrock-converse-stream\)/,
		"left to Pi for its format, not for a missing limit",
	);

	// User handover (/tree)
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const handover = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: STATED_HOUR,
		answer: CONFIRMING_HOUR,
	});
	handover.emit("agent_settled");
	assert.deepEqual(handover.decide(), { action: "stop" }, "owned before handover");
	handover.emit("session_tree");
	assert.equal(handover.decide(), undefined, "user /tree handover releases Pi");
});

// A safety decline holds through a user handover: back on the same branch and model before Pi's timer fires, Pi's old
// run is current again, and it stays stopped. The next confirmed answer opens a period of its own, warmed as usual.
for (const event of ["session_tree", "model_select"] as const) {
	test(`a safety-declined period keeps Pi stopped after ${event} away and back; the next confirmed answer warms`, async (t) => {
		t.after(() => mock.timers.reset());
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			cost: WITH_WRITE,
			model: { promptCache: FIVE_AND_HOUR },
			sent: STATED_HOUR,
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
		});
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		assert.deepEqual(h.decide(), { action: "stop" }, "safety-declined: Pi stopped");

		const own = h.ctx.model;
		const turn1 = h.branch.slice();
		await pi.advance(60_000);
		if (event === "session_tree") h.branch.length = 0;
		else h.ctx.model = { ...own, provider: "google", id: "gemini-3.8-pro", api: "google-generative-ai" } as never;
		h.emit(event);
		await pi.advance(60_000);
		h.branch.splice(0, h.branch.length, ...turn1);
		h.ctx.model = own;
		h.emit(event);
		assert.deepEqual(h.decide(), { action: "stop" }, "back on the same context and model: Pi stays stopped");
		await pi.advance(30 * 60_000);
		assert.deepEqual(
			pi.decisions.map((d) => d.answer),
			[{ action: "stop" }],
			"Pi's old run asked once and was told to stop",
		);
		assert.deepEqual(pi.piRefreshes, [], "0 Pi refreshes of the old context");
		assert.deepEqual(refreshesOf(h), [], "0 Keeper refreshes of the old context");

		// A new branch whose answer confirms its hour.
		h.branch.length = 0;
		const answeredAt = Date.now();
		h.run(true, () =>
			Object.assign((h.branch.at(-1) as { message: { usage: object } }).message.usage, CONFIRMING_HOUR),
		);
		assert.deepEqual(h.decide(), { action: "stop" }, "the new period is owned");
		await h.idle(HOUR);
		assert.deepEqual(
			refreshesOf(h).map((w) => w.at - answeredAt),
			[3_420_000],
			"the new period refreshes on schedule",
		);
	});
}

// The decline is model A's: switched to model B, /cache-keeper says Pi's own warming is free there, as the decision
// handler answers, and B's confirmed answer opens a period of B's own.
test("after a switch away from a safety-declined model, /cache-keeper on the other model leaves it to Pi; its confirmed answer warms", async (t) => {
	t.after(() => mock.timers.reset());
	const pricedB = {
		provider: "direct",
		id: "sub/other",
		api: "anthropic-messages",
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		promptCache: FIVE_AND_HOUR,
		cost: WITH_WRITE,
	};
	const switchedFromDeclined = async (other: Record<string, unknown>) => {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			cost: WITH_WRITE,
			model: { promptCache: FIVE_AND_HOUR },
			sent: STATED_HOUR,
			answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 0 },
			moreModels: [pricedB],
		});
		h.emit("agent_settled");
		assert.match(
			(await keepWarmLineOf(h)) ?? "",
			/; warming is stopped for this idle period \(Pi's own warming is told to stop\): /,
			"on A: stopped",
		);
		mock.timers.tick(60_000);
		h.ctx.model = { ...h.model, ...other } as never;
		h.emit("model_select");
		assert.equal(h.decide(), undefined, `${other.id}: Pi's warming is free`);
		return h;
	};
	const leftToPi = "; this session is left to Pi's own warming: ";

	const unpriced = await switchedFromDeclined({
		provider: "google",
		id: "gemini-3.8-pro",
		api: "google-generative-ai",
	});
	const unpricedRule =
		"keep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; sends none for this model and leaves keeping it warm to Pi (providers.dev publishes no price for this model, so the cost of a miss is unknown)";
	assert.ok((await keepWarmLineOf(unpriced))?.startsWith(`${unpricedRule}${leftToPi}`), "unpriced B: left to Pi");

	const h = await switchedFromDeclined(pricedB);
	assert.ok((await keepWarmLineOf(h))?.startsWith(`${RULE}${leftToPi}`), "priced B: left to Pi");

	// B's answer confirms its hour.
	const answeredAt = Date.now();
	h.run(true, () => Object.assign((h.branch.at(-1) as { message: { usage: object } }).message.usage, CONFIRMING_HOUR));
	assert.deepEqual(h.decide(), { action: "stop" }, "B's period is owned");
	assert.match((await keepWarmLineOf(h)) ?? "", /; so far /, "B's own period");
	await h.idle(HOUR);
	assert.deepEqual(
		refreshesOf(h).map((w) => w.at - answeredAt),
		[3_420_000],
		"B's period refreshes on schedule",
	);
});

test("valid controls: direct 1h, Provimux adds:1h (incl. Fable 3300s), direct 5m, OpenAI 30m, Kimi 1h", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);

	// Direct Anthropic 1h confirmed
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const directLong = harness({
		cost: WITH_WRITE,
		model: { ...claude(), cost: WITH_WRITE, promptCache: FIVE_AND_HOUR },
		sent: await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "long" }, systemAndUser),
		answer: CONFIRMING_HOUR,
		stream: viaRealAdapter(claude()),
	});
	assert.equal(await ownedRefresh(directLong, HOUR), 3_421_000, "direct 1h refreshes");

	// Paired Provimux adds:1h plain marker (3600s and Fable 3300s)
	for (const [label, entry, longS, expectedAt] of [
		["Sonnet 3600s", SUB_ENTRY as `${string}/${string}`, 3600, 3_421_000],
		["Fable 3300s", FABLE_ENTRY as `${string}/${string}`, 3300, 3_136_000],
	] as const) {
		clock();
		const s = pairedSession({
			entry,
			short: 300,
			long: longS,
			adds: { "cache.retention": "1h" },
			sent: plainSent(),
			answer: CONFIRMING_HOUR,
			receiptWriteTokens: { "5m": 0, "1h": 120_000 },
		});
		assert.deepEqual(s.decide(), { action: "stop" }, `${label}: owned`);
		await s.idle(longS * 1000);
		assert.deepEqual(s.warms, [expectedAt], `${label}: refreshes on schedule`);
	}

	// Direct Anthropic 5m
	withRetention(t, undefined);
	clock();
	fresh({ compactBeforeExpiry: false });
	const directShort = harness({
		cost: WITH_WRITE,
		model: { ...claude(), cost: WITH_WRITE, promptCache: FIVE_AND_HOUR },
		sent: await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "short" }, systemAndUser),
		stream: viaRealAdapter(claude()),
	});
	assert.equal(await ownedRefresh(directShort), 276_000, "direct 5m refreshes");

	// OpenAI Responses 30m
	clock();
	fresh({ compactBeforeExpiry: false });
	const gpt = { ...MODELS.openai["gpt-6.1-sol"], cost: WITH_WRITE, promptCache: GPT_DATA };
	const gptH = harness({
		model: gpt,
		sent: await adapterPayload(gpt, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser),
		stream: viaRealAdapter(gpt),
	});
	assert.equal(await ownedRefresh(gptH, HOUR), 1_711_000, "OpenAI Responses 30m refreshes");

	// Kimi openai-completions 1h
	clock();
	fresh({ compactBeforeExpiry: false });
	const kimi = { ...MODELS.moonshotai["kimi-k3"], cost: WITH_WRITE, promptCache: FIVE_AND_HOUR };
	withRetention(t, "long");
	const kimiH = harness({
		model: kimi,
		sent: await adapterPayload(kimi, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser),
		stream: viaRealAdapter(kimi),
		started: true,
	});
	assert.equal(await ownedRefresh(kimiH, HOUR), 3_421_000, "Kimi openai-completions 1h refreshes");
});

test("PaidGate.quoteFor refuses refreshes when live disk catalog drops, zeroes, removes, or imports lifetime while preserving start-catalog prices", () => {
	const model = {
		provider: "anthropic",
		id: "claude-sonnet-4-6",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		cost: WITH_WRITE,
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	} as never;
	const makeCatalog = (opts: { short?: number; source?: string; price?: typeof WITH_WRITE; empty?: boolean }) => {
		const readings = opts.empty
			? []
			: [
					summary(SONNET_ENTRY, {
						window: 1_000_000,
						maxOutput: 64_000,
						...(opts.short !== undefined ? { short: opts.short } : {}),
						...(opts.source ? { source: { short: opts.source } } : {}),
						cost: opts.price ?? WITH_WRITE,
					}),
				];
		const disk = store(readings);
		return createReadingsCatalog(
			disk.meta.body,
			Object.values(disk.providers).map((p) => p.body.data),
			true,
		);
	};

	const held = makeCatalog({ short: 300, price: WITH_WRITE });
	let live = held;
	const state = {
		modelDataOn: () => true,
		paidHalted: undefined as string | undefined,
		profile: { start: { at: "2026-12-16T00:00:00Z" } },
	};
	const routes = {
		catalog: () => held,
		liveCatalog: () => live,
		isGatewayProvider: () => false,
		dispatchBlock: () => undefined,
		servedNow: () => undefined,
		routeOf: (m: { provider: string; id: string; baseUrl?: string }) => piRoute(m, false),
		answers: { provenAnswerOf: () => undefined, receiptAt: () => undefined },
	};
	const gate = new PaidGate(state as never, routes as never);
	const ask = { model, size: 200_000 };

	// Price-only live change keeps start-catalog prices ($3/$15) for refresh quotes
	live = makeCatalog({ short: 300, price: { input: 9, output: 45, cacheRead: 0.9, cacheWrite: 11.25 } });
	const priceOnly = gate.quoteFor("refresh", undefined, ask);
	assert.ok(priceOnly.ok, "price-only live update stays allowed");
	assert.equal(priceOnly.quote.price.input, WITH_WRITE.input, "uses held start-catalog price");

	// Live lifetime unpublished refuses refresh directly (even without clock invalidation)
	state.paidHalted = undefined;
	live = makeCatalog({});
	const nullVerdict = gate.quoteFor("refresh", undefined, ask);
	assert.equal(nullVerdict.ok, false);
	if (!nullVerdict.ok) assert.equal(nullVerdict.reason, REFUSED.lifetime);

	// Live lifetime zero refuses refresh directly
	state.paidHalted = undefined;
	live = makeCatalog({ short: 0 });
	const zeroVerdict = gate.quoteFor("refresh", undefined, ask);
	assert.equal(zeroVerdict.ok, false);
	if (!zeroVerdict.ok) assert.equal(zeroVerdict.reason, REFUSED.lifetimeZero);

	// A live imported lifetime (models.dev, per_use) is quoted as a measured one: its source is shown, never a reason
	state.paidHalted = undefined;
	live = makeCatalog({ short: 300, source: "models.dev" });
	const importedVerdict = gate.quoteFor("refresh", undefined, ask);
	assert.ok(importedVerdict.ok, importedVerdict.ok ? "" : importedVerdict.reason);
	assert.equal(state.paidHalted, undefined);

	// Live entry removed refuses refresh directly
	state.paidHalted = undefined;
	live = makeCatalog({ empty: true });
	const removedVerdict = gate.quoteFor("refresh", undefined, ask);
	assert.equal(removedVerdict.ok, false);
	if (!removedVerdict.ok) assert.equal(removedVerdict.reason, REFUSED.noEntry);
});
