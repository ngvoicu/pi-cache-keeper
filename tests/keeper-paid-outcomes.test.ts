import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { BILLING_CHANGED } from "../billing-watch.ts";
import {
	type ModelRouteView,
	PROVIMUX_BRIDGE_VERSION,
	ProvimuxBridgeClient,
	type UnattributedReason,
} from "../bridge-client.ts";
import { createCacheKeeperExtension } from "../index.ts";
import { ANSWER_ROUTE_TYPE, KeeperState } from "../profile-state.ts";
import * as R from "../readings/index.ts";
import { RouteReader } from "../route-reader.ts";
import { getProfileRuntime } from "../runtime.ts";
import { noticeOf } from "../warm-notice.ts";
import { catalogOf, createFakeProvimuxBridge, resetProcessModelData, summary } from "./data-fixture.ts";

const AT = "2026-12-01T12:00:00.000Z";

function withTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeBus() {
	const map = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(ch: string, fn: (data: unknown) => void) {
			const s = map.get(ch) ?? new Set();
			s.add(fn);
			map.set(ch, s);
			return () => s.delete(fn);
		},
		emit(ch: string, data: unknown) {
			for (const fn of [...(map.get(ch) ?? [])]) fn(data);
		},
	};
}

const mkAccount = (
	account: string,
	priority: number,
	kind: "oauth" | "apikey",
	entry: R.Ref,
	adds: Record<string, string> | null = {},
) => ({
	provider: entry.split("/")[0]!,
	kind,
	priority,
	host: null,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: "m",
		answered: [entry],
		expected: entry,
		adds,
		billing_mode: kind === "oauth" ? "included" : "per_use",
	},
});

test("RouteReader consumes keeper_paid and active-warm builtin_warm without polluting provenAnswers", (t) => {
	const dir = withTempDir(t, "pck-f1-");
	const bus = makeBus();
	const primary = "claude-subscription/claude-fable-5-2" as R.Ref;
	const fallback = "openrouter/anthropic/claude-fable-5.2" as R.Ref;
	const catalog = catalogOf([
		summary(primary, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		summary(fallback, { short: 300, long: 3600, cost: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 } }),
	]);
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19001",
		catalog,
		routes: {
			"gpt-5": {
				modelId: "gpt-5",
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [mkAccount("acct-a", 10, "oauth", primary), mkAccount("acct-b", 1, "apikey", fallback)],
			},
		},
	});
	t.after(() => bridge.dispose());
	const profile = getProfileRuntime(dir);
	const pi = { events: bus, appendEntry: () => {}, getThinkingLevel: () => "off" } as never;
	const client = new ProvimuxBridgeClient({ pi, profile });
	client.register();
	t.after(() => client.dispose());
	const state = new KeeperState(pi, profile);
	const routes = new RouteReader(state, client);
	const model = { provider: "provimux", id: "gpt-5" };

	// Ordinary turn proves acct-a.
	routes.answers.applyConfirmedOutcome({
		version: PROVIMUX_BRIDGE_VERSION,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "ordinary",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-1",
			attempt_id: "a-1",
			account: "acct-a",
			entry: primary,
			api: "responses",
			billing_mode: "included",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	const beforeKeeper = routes.answers.order;
	const runLogLen = routes.answers.runLog.length;

	// keeper_paid attributed failover updates answeredBy + paidOutcomes without overwriting provenAnswers or runLog.
	routes.answers.applyKeeperOutcome({
		version: PROVIMUX_BRIDGE_VERSION,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "keeper_paid",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-2",
			attempt_id: "a-2",
			account: "acct-b",
			entry: fallback,
			api: "responses",
			billing_mode: "per_use",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.liveNamed?.named.upstreams[0]?.account, "acct-a");
	assert.equal(routes.answers.runLog.length, runLogLen);
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.answers.paidOutcomeSince(model, beforeKeeper)?.receipt.account, "acct-b");

	// keeper_paid unattributed outcome clears answeredBy + paidOutcomes without overwriting ordinary provenAnswers.
	routes.answers.applyKeeperOutcome({
		version: PROVIMUX_BRIDGE_VERSION,
		kind: "unattributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "keeper_paid",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		reason: "no_receipt",
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.answeredFor(model), undefined);
	assert.equal(routes.answers.paidOutcomeSince(model, beforeKeeper), undefined);
	assert.equal(routes.answers.runLog.length, runLogLen);

	// builtin_warm while state.warming is active on matching fixed.model is also tracked as paidOutcome.
	routes.answers.answeredBy.set("provimux/gpt-5", [
		{ provider: "claude-subscription", account: "acct-a", entry: primary },
	]);
	const beforeWarm = routes.answers.order;
	state.warming = new AbortController();
	state.period = { fixed: { model: "provimux/gpt-5", tier: "short", requested: "short" } } as never;
	routes.answers.applyConfirmedOutcome({
		version: PROVIMUX_BRIDGE_VERSION,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "builtin_warm",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-3",
			attempt_id: "a-3",
			account: "acct-b",
			entry: fallback,
			api: "responses",
			billing_mode: "per_use",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.answers.paidOutcomeSince(model, beforeWarm)?.receipt.account, "acct-b");
});

async function runResponsesKeeperScenario(
	t: { after: (fn: () => void) => void },
	opts: {
		keeperOutcomesSupported?: boolean;
		onRefresh: (bridge: ReturnType<typeof createFakeProvimuxBridge>, sessionId: string) => void;
		onSummary?: (bridge: ReturnType<typeof createFakeProvimuxBridge>, sessionId: string) => void;
		hasUI?: boolean;
		compactFirst?: boolean;
		untilSec?: number;
		/** The billing mode the gateway lists for account A, which the answer was billed on; entry A bills by it. */
		listedBilling?: string | null;
		/** Once Pi is idle after the answer: `routesWith(mode)` lists account A billed on `mode`. */
		onIdle?: (
			bridge: ReturnType<typeof createFakeProvimuxBridge>,
			routesWith: (mode: string | null) => Record<string, ModelRouteView>,
		) => void;
		/** Only the idle period: no compaction or /cache-keeper-warm after it. */
		idleOnly?: boolean;
		/** providers.dev's readings the gateway serves, in place of the scenario's. */
		catalog?: R.ReadingsCatalog;
	},
) {
	const dir = withTempDir(t, "pck-f1-e2e-");
	const start = 10_000;
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "short",
				compactAtPercent: 0,
				minContextTokens: 1000,
				keepWarmMinutes: 30,
				modelData: true,
				compactBeforeExpiry: false,
			},
		}),
	);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	resetProcessModelData();
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: start - 100 });
	t.after(() => mock.timers.reset());

	const entryA = "openai-codex/gpt-6" as R.Ref;
	const entryB = "openrouter/openai/gpt-6" as R.Ref;
	const acctA = "a.aaaaaaaaaaaaaaaaaaaa";
	const acctB = "a.bbbbbbbbbbbbbbbbbbbb";
	const mkRespAcc = (
		account: string,
		priority: number,
		kind: "oauth" | "apikey",
		entry: R.Ref,
		billing_mode: string | null = null,
	) => ({
		provider: entry.split("/")[0]!,
		kind,
		priority,
		host: null,
		forecast: {
			gateway_protocol: 3 as const,
			account,
			model: "gpt-6",
			answered: [entry],
			expected: entry,
			adds: {},
			billing_mode,
		},
	});
	const catalog =
		opts.catalog ??
		catalogOf([
			summary(entryA, {
				short: 300,
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
				window: 400_000,
				maxOutput: 32_000,
				...(opts.listedBilling !== undefined
					? {
							billingRules: [
								{ when: { billing_mode: "included" }, value: "included" },
								{ when: { billing_mode: "usage_credits" }, value: "per_use" },
							] as R.Table<R.Billing>,
						}
					: {}),
			}),
			summary(entryB, {
				short: 300,
				cost: { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 10 },
				window: 400_000,
				maxOutput: 32_000,
			}),
		]);
	const routesWith = (mode: string | null): Record<string, ModelRouteView> => ({
		"gpt-6": {
			modelId: "gpt-6",
			ownedBy: "openai",
			registeredApi: "openai-responses",
			accounts: [mkRespAcc(acctA, 10, "oauth", entryA, mode), mkRespAcc(acctB, 1, "apikey", entryB)],
		},
	});
	const bus = makeBus();
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19111",
		catalog,
		...(opts.keeperOutcomesSupported !== undefined ? { keeperOutcomesSupported: opts.keeperOutcomesSupported } : {}),
		routes: routesWith(opts.listedBilling ?? null),
	});
	t.after(() => bridge.dispose());

	const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: (n: string, cmd: { handler: (a: string, c: unknown) => unknown }) =>
			commands.set(n, cmd.handler),
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		getThinkingLevel: () => "off",
	};
	createCacheKeeperExtension({ agentDir: dir })(pi as never);

	const model: Model<Api> = {
		id: "gpt-6",
		name: "GPT-6",
		api: "openai-responses",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:19111/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 32_000,
	};
	const sessionId = "sess-f1";
	const userMsg = {
		role: "user",
		content: [{ type: "text", text: "Explain module layout." }],
		timestamp: start - 100,
	};
	const replyMsg = {
		role: "assistant",
		content: [{ type: "text", text: "Layout ok." }],
		timestamp: start,
		stopReason: "stop",
		provider: "provimux",
		model: "gpt-6",
		api: "openai-responses",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 100_000,
			cacheWrite: 0,
			cacheWrite1h: 0,
			totalTokens: 100_120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const branch: SessionEntry[] = [];
	const statuses: string[] = [];
	let sends = 0;
	let summariesSent = 0;
	const ctx: any = {
		hasUI: opts.hasUI ?? true,
		mode: opts.hasUI === false ? "rpc" : "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 100_100 }),
		ui: {
			setStatus: (k: string, s: string) => {
				if (k === "cache-keeper") statuses.push(s);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			appendUsage: () => {},
		},
		compact: () => {},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [model],
			streamSimple: (_m: Model<Api>, _c: unknown, options: any) => {
				const isSummary = options.maxTokens !== 1;
				const p = (async () => {
					const payload = {
						model: "gpt-6",
						max_output_tokens: options.maxTokens,
						input: isSummary
							? [
									{ role: "user", content: "Explain module layout." },
									{ role: "assistant", content: "Layout ok." },
									{ role: "user", content: "Summarize." },
								]
							: [{ role: "user", content: "Explain module layout." }],
					};
					options.onPayload?.(payload);
					const prevFetch = globalThis.fetch;
					globalThis.fetch = (async () => {
						if (isSummary) {
							summariesSent += 1;
							opts.onSummary?.(bridge, sessionId);
						} else {
							sends += 1;
							opts.onRefresh(bridge, sessionId);
						}
						return new Response("{}");
					}) as typeof fetch;
					try {
						await options.fetch?.("http://127.0.0.1:19111/v1/responses", { method: "POST" });
					} finally {
						globalThis.fetch = prevFetch;
					}
					return {
						role: "assistant",
						content: [{ type: "text", text: isSummary ? "Summary text." : "." }],
						api: "openai-responses",
						provider: "provimux",
						model: "gpt-6",
						timestamp: Date.now(),
						stopReason: "stop",
						usage: {
							input: 40,
							output: 1,
							cacheRead: 100_000,
							cacheWrite: 0,
							cacheWrite1h: 0,
							totalTokens: 100_041,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				})();
				return { result: () => p };
			},
		},
	};
	const emit = (ev: string, payload: unknown = {}) => handlers.get(ev)?.(payload, ctx);
	const flush = () => new Promise<void>((r) => setImmediate(r));
	const until = async (sec: number) => {
		while ((Date.now() - start) / 1000 < sec) {
			mock.timers.tick(5_000);
			await flush();
			await flush();
		}
	};
	const tryCompact = () =>
		emit("session_before_compact", {
			preparation: {
				messagesToSummarize: [userMsg, replyMsg],
				turnPrefixMessages: [],
				firstKeptEntryId: "a1",
				tokensBefore: 100_100,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				previousSummary: undefined,
			},
			branchEntries: [...branch],
			signal: new AbortController().signal,
		});

	emit("session_start");
	emit("agent_start");
	emit("context_with_system", { messages: [userMsg] });
	emit("before_provider_request", {
		payload: {
			model: "gpt-6",
			max_output_tokens: 32_000,
			input: [{ role: "user", content: "Explain module layout." }],
		},
	});
	mock.timers.setTime(start);
	bridge.emitAttributed({
		modelId: "gpt-6",
		account: acctA,
		entry: entryA,
		api: "responses",
		registeredApi: "openai-responses",
		sessionId,
		...(opts.listedBilling !== undefined ? { billingMode: opts.listedBilling } : {}),
	});
	emit("message_end", { message: replyMsg });
	branch.push({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date(start - 100).toISOString(),
		message: userMsg,
	} as SessionEntry);
	branch.push({
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(start).toISOString(),
		message: replyMsg,
	} as SessionEntry);
	emit("agent_settled", { aborted: false });
	opts.onIdle?.(bridge, routesWith);

	let compact1: unknown;
	let compact2: unknown;
	if (opts.idleOnly) {
		await until(opts.untilSec ?? 600);
	} else if (opts.compactFirst) {
		compact1 = await tryCompact();
		await flush();
		compact2 = await tryCompact();
		await until(opts.untilSec ?? 600);
	} else {
		await until(opts.untilSec ?? 600);
		compact1 = await tryCompact();
		await commands.get("cache-keeper-warm")?.("", ctx);
		await until((opts.untilSec ?? 600) + 320);
	}
	const traces = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	// What Pi's own idle warmer is told, asking once the period has run.
	const piWarming = (
		emit("cache_warming_decision", {
			type: "cache_warming_decision",
			warmCost: 0.01,
			missCost: 0.19,
			continuationProbability: 0.15,
			action: "warm",
		}) as { action?: string } | undefined
	)?.action;
	emit("session_shutdown");
	return {
		piWarming,
		sends,
		summariesSent,
		statuses,
		traces,
		appended,
		compact1,
		compact2,
		bridge,
		acctA,
		acctB,
		entryA,
		entryB,
	};
}

test("attributed keeper_paid failover (A -> B) halts after 1 refresh, books cost at B, warns footer, blocks compaction", async (t) => {
	const res = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		onRefresh: (bridge, sessionId) => {
			assert.equal(
				bridge.emitKeeperOutcome({
					kind: "attributed",
					modelId: "gpt-6",
					account: "a.bbbbbbbbbbbbbbbbbbbb",
					entry: "openrouter/openai/gpt-6" as R.Ref,
					sessionId,
				}),
				1,
			);
		},
	});
	assert.equal(res.sends, 1, "at most one refresh on fallback");
	assert.equal(res.summariesSent, 0, "compaction blocked after fallback refresh");
	assert.equal(res.compact1, undefined, "compaction returns undefined (halted)");
	const warm = res.traces.find((r) => r.event === "warm" && r.usage);
	assert.ok(warm, "refresh trace recorded");
	assert.equal(warm.usage.costUnknown, undefined);
	assert.ok(Math.abs(warm.usage.cost - 0.10045) < 1e-9, `expected B rate 0.10045, got ${warm.usage.cost}`);
	assert.ok(
		res.statuses.some((s) => s.includes("⚠ answered by")),
		"footer warns on fallback",
	);
	const persisted = res.appended.find((a) => a.customType === ANSWER_ROUTE_TYPE);
	assert.equal((persisted?.data as { upstreams?: Array<{ account?: string }> })?.upstreams?.[0]?.account, res.acctA);
});

test("unattributed keeper_paid fails closed on every reason (refresh + summary) and missing outcome when supported", async (t) => {
	const reasons: UnattributedReason[] = ["no_receipt", "invalid_receipt", "uncorrelated", "protocol_unnegotiated"];
	for (const reason of reasons) {
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			onRefresh: (bridge, sessionId) => {
				assert.equal(bridge.emitKeeperOutcome({ kind: "unattributed", modelId: "gpt-6", reason, sessionId }), 1);
			},
		});
		assert.equal(res.sends, 1, `${reason}: repeat refresh blocked even with 99.96% cacheRead`);
		assert.equal(res.summariesSent, 0, `${reason}: subsequent compaction blocked`);
		assert.equal(res.compact1, undefined, `${reason}: compaction returns undefined (halted)`);
		const warmFailed = res.traces.find((r) => r.event === "warm" && r.action === "failed");
		assert.ok(warmFailed, `${reason}: refresh traced as failed`);
		assert.match(String(warmFailed.reason), new RegExp(reason));
		assert.equal(warmFailed.usage?.costUnknown, true, `${reason}: cost booked as unknown (null), not stale A`);
		assert.equal(warmFailed.budget?.spent, null, `${reason}: spending.unknown renders budget.spent as null`);
		const compactRefused = res.traces.find(
			(r) => r.event === "compact" && r.outcome === "fallback" && String(r.reason).includes(reason),
		);
		assert.ok(compactRefused, `${reason}: compaction halted due to paidHalted`);
		const persisted = res.appended.find((a) => a.customType === ANSWER_ROUTE_TYPE);
		assert.equal(
			(persisted?.data as { upstreams?: Array<{ account?: string }> })?.upstreams?.[0]?.account,
			res.acctA,
		);
	}

	// Missing onOutcome when keeperOutcomesSupported === true also fails closed (`no_outcome`).
	const missing = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		onRefresh: () => {},
	});
	assert.equal(missing.sends, 1, "missing outcome blocks repeat refresh");
	assert.equal(missing.summariesSent, 0, "missing outcome blocks subsequent compaction");
	const missingTrace = missing.traces.find((r) => r.event === "warm" && r.action === "failed");
	assert.ok(missingTrace && String(missingTrace.reason).includes("no_outcome"));
	assert.equal(missingTrace.usage?.costUnknown, true);

	// Unattributed compaction fails closed: unknown cost, repeat compaction + refresh blocked.
	const comp = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		compactFirst: true,
		onRefresh: () => {},
		onSummary: (bridge, sessionId) => {
			assert.equal(
				bridge.emitKeeperOutcome({ kind: "unattributed", modelId: "gpt-6", reason: "no_receipt", sessionId }),
				1,
			);
		},
	});
	assert.equal(comp.summariesSent, 1, "at most one unattributed summary");
	assert.equal(comp.compact2, undefined, "repeat summary blocked");
	assert.equal(comp.sends, 0, "refresh after unattributed summary blocked");
	const compTrace = comp.traces.find((r) => r.event === "compact" && r.response?.usage);
	assert.equal(compTrace?.response?.usage?.costUnknown, true);
});

test("mixed-version legacy pi-provimux (keeperOutcomesSupported absent/false) does not falsely halt", async (t) => {
	for (const cap of [undefined, false] as const) {
		const res = await runResponsesKeeperScenario(t, {
			...(cap !== undefined ? { keeperOutcomesSupported: cap } : {}),
			untilSec: 650,
			onRefresh: () => {},
		});
		assert.ok(res.sends >= 2, `cap=${String(cap)}: legacy gateway continues refreshing cleanly (got ${res.sends})`);
		assert.equal(
			res.traces.some((r) => r.event === "warm" && r.action === "failed"),
			false,
		);
	}
});

test("session_tree clears answeredBy/paidOutcomes, and namedAnswers preserves prior write_tokens", (t) => {
	// session_tree clears answeredBy/paidOutcomes; early onConfirmedTurnOutcome does not clobber prior turn's namedAnswers.
	const dir = withTempDir(t, "pck-cleanups-");
	const bus = makeBus();
	const entry = "anthropic/claude-fable-5-2" as R.Ref;
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19112",
		catalog: catalogOf([
			summary(entry, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		]),
		routes: {
			"claude-5": {
				modelId: "claude-5",
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [mkAccount("a.11111111111111111111", 10, "apikey", entry)],
			},
		},
	});
	t.after(() => bridge.dispose());
	const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
	const appended: Array<{ customType: string; data: any }> = [];
	createCacheKeeperExtension({ agentDir: dir })({
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		getThinkingLevel: () => "off",
	} as never);
	const model: Model<Api> = {
		id: "claude-5",
		name: "C5",
		api: "anthropic-messages",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:19112",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	};
	const statuses: string[] = [];
	const branch: SessionEntry[] = [];
	const ctx: any = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		ui: {
			setStatus: (k: string, s: string) => {
				if (k === "cache-keeper") statuses.push(s);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "s-clean",
			getSessionFile: () => undefined,
		},
		compact: () => {},
		modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined, getAvailable: () => [model] },
	};
	handlers.get("session_start")?.({}, ctx);
	const t1 = {
		role: "assistant",
		content: [{ type: "text", text: "1" }],
		timestamp: 5000,
		stopReason: "stop",
		provider: "provimux",
		model: "claude-5",
		api: "anthropic-messages",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 100,
			cacheWrite1h: 100,
			totalTokens: 111,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	bridge.emitAttributed({
		modelId: "claude-5",
		account: "a.11111111111111111111",
		entry,
		writeTokens: { "5m": 0, "1h": 100 },
		billingMode: "usage_credits",
		sessionId: "s-clean",
	});
	branch.push({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(5000).toISOString(),
		message: t1,
	} as SessionEntry);
	handlers.get("message_end")?.({ message: t1 }, ctx);
	// Turn 2's confirmed outcome arrives BEFORE turn 2's message_end while branch still ends at t1 (timestamp 5000).
	bridge.emitAttributed({
		modelId: "claude-5",
		account: "a.22222222222222222222",
		entry,
		writeTokens: { "5m": 50, "1h": 0 },
		billingMode: "included",
		sessionId: "s-clean",
	});
	// Persisting at agent_settled must keep turn 1's entry (not turn 2's early outcome).
	handlers.get("agent_settled")?.({ aborted: false }, ctx);
	const persistedT1 = appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 5000);
	assert.equal(persistedT1.length, 1);
	assert.equal(persistedT1[0]!.data.upstreams[0].account, "a.11111111111111111111");
	assert.equal(persistedT1[0]!.data.billingMode, "usage_credits");
	// Before session_tree, transient answeredBy reflects unlisted a.2222...; session_tree clears it cleanly.
	assert.ok(
		statuses.some((s) => s.includes("⚠ answered by")),
		"fallback warning shown before session_tree",
	);
	branch.length = 0;
	statuses.length = 0;
	handlers.get("session_tree")?.({}, ctx);
	assert.equal(statuses.at(-1)?.includes("⚠ answered by"), false, "session_tree clears transient answeredBy");
	handlers.get("session_shutdown")?.({}, ctx);
});

// A change of billing on the answering account, while Pi is idle: an account moved between plan allowance and usage
// credits. The billing a period rests on is its answer's, as of that answer; what can be seen is checked before a send,
// and what only a response shows ends warming at once.
const ACCOUNT_A = "a.aaaaaaaaaaaaaaaaaaaa";
const MODE_WORDS: Record<string, string> = { included: "plan allowance", usage_credits: "usage credits" };
const words = (mode: string | null) => (mode ? MODE_WORDS[mode]! : "billing not known");
const CLASS_OF: Record<string, R.Billing> = { included: "included", usage_credits: "per_use" };

test("a change of billing the gateway lists while Pi is idle refuses the next refresh before it is sent: both ways, and to not known", async (t) => {
	const flips: Array<[string, string | null]> = [
		["usage_credits", "included"],
		["included", "usage_credits"],
		["included", null],
	];
	for (const [was, is] of flips) {
		const label = `${was} -> ${is}`;
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			listedBilling: was,
			onIdle: (bridge, routesWith) => bridge.setRoutes(routesWith(is)),
			idleOnly: true,
			untilSec: 1_200,
			onRefresh: () => assert.fail(`${label}: no refresh may be sent`),
		});
		assert.equal(res.sends, 0, `${label}: nothing on the wire`);
		const ended = res.traces.find((r) => r.event === "warm" && r.stop);
		assert.equal(ended?.stop, "billing", `${label}: ${JSON.stringify(ended)}`);
		assert.equal(ended.action, "skip", label);
		const reason = `${BILLING_CHANGED}: the gateway now lists account ${ACCOUNT_A} ${is ? `as billed on ${words(is)}` : "with its billing not known"} (${words(was)} when Pi went idle)`;
		assert.equal(ended.reason, reason, label);
		const notice = noticeOf(ended);
		assert.equal(notice?.level, "warning", label);
		assert.equal(
			notice?.text,
			`Keep-warm ended until your next message: ${reason}; 0 of 18 refreshes, billing not known`,
			label,
		);
		// The footer's last line before the session ends (it clears it then).
		const footer = res.statuses.filter(Boolean).at(-1) ?? "";
		assert.match(footer, /⚠ keep-warm ended \(the billing changed\): 0 of 18 refreshes, billing not known · /, label);
		assert.equal(res.traces.filter((r) => r.event === "warm" && r.stop).length, 1, `${label}: ended once`);
		assert.equal(res.piWarming, "stop", `${label}: Pi's own warming stays stopped`);
	}
});

test("a change of billing only the response shows: the record shows the billing it reported, and warming stops at once, both ways", async (t) => {
	const refreshesOn = async (was: string, is: string) =>
		runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			listedBilling: was,
			idleOnly: true,
			untilSec: 1_500,
			onRefresh: (bridge, sessionId) =>
				bridge.emitKeeperOutcome({
					kind: "attributed",
					modelId: "gpt-6",
					account: ACCOUNT_A,
					entry: "openai-codex/gpt-6" as R.Ref,
					billingMode: is,
					sessionId,
				}),
		});
	// The control: billed as the answer was, warming goes on.
	for (const mode of ["included", "usage_credits"]) {
		const same = await refreshesOn(mode, mode);
		assert.ok(same.sends >= 2, `${mode}: warming goes on (${same.sends} refreshes)`);
		assert.ok(
			same.traces.every((r) => r.stop !== "billing"),
			mode,
		);
	}
	for (const [was, is] of [
		["included", "usage_credits"],
		["usage_credits", "included"],
	] as const) {
		const label = `${was} -> ${is}`;
		const res = await refreshesOn(was, is);
		assert.equal(res.sends, 1, `${label}: no refresh after the one that showed it`);
		const warm = res.traces.find((r) => r.event === "warm" && r.usage);
		assert.equal(warm?.billing, CLASS_OF[is], `${label}: the record shows the billing reported`);
		// Warming ends once, for the billing, as the receipt arrives (where the clock also reads another route) or as the
		// refresh settles.
		const ends = res.traces.filter((r) => r.event === "warm" && r.stop);
		assert.equal(ends.length, 1, `${label}: ${JSON.stringify(ends)}`);
		const [ended] = ends;
		assert.equal(ended.stop, "billing", label);
		assert.equal(res.piWarming, "stop", `${label}: Pi's own warming stays stopped`);
		const reason = `${BILLING_CHANGED}: a pi-cache-keeper request was billed on ${words(is)}, the one before on ${words(was)}`;
		assert.equal(ended.reason, reason, label);
		const notice = noticeOf(ended);
		assert.equal(notice?.level, "warning", label);
		assert.ok(notice?.text.includes(reason), `${label}: ${notice?.text}`);
		// The period's amounts no longer rest on one billing; the refresh's own cost is money only where it was billed per
		// use.
		const warmed = noticeOf(warm)?.text ?? "";
		const cost = is === "usage_credits" ? ", \\$0\\.01" : "";
		assert.match(
			warmed,
			new RegExp(
				`^Cache warmed \\(pi-cache-keeper, refresh 1\\): 99% of 100k from the cache${cost}; 1 of 18 refreshes, billing not known`,
			),
			`${label}: ${warmed}`,
		);
		assert.match(noticeOf(ended)?.text ?? "", /; 1 of 18 refreshes, billing not known/, label);
		assert.doesNotMatch(noticeOf(ended)?.text ?? "", /\$/, label);
		assert.ok(
			res.statuses.some((line) => line.includes("billing changed")),
			`${label}: the footer says it`,
		);
	}
});

test("what keeping warm says through Provimux, by the billing of the answer: money per use, quota on a plan, nothing where not known", async (t) => {
	const cases: Array<[string | null, RegExp]> = [
		[
			"usage_credits",
			/^Cache warmed \(pi-cache-keeper, refresh 1\): 99% of 100k from the cache, \$[0-9.]+; 1 of \d+ refreshes, \$[0-9.]+ spent \(estimated at providers\.dev's published prices\), a miss costs \$[0-9.]+$/,
		],
		[
			"included",
			/^Cache warmed \(pi-cache-keeper, refresh 1\): 99% of 100k from the cache; 1 of \d+ refreshes, on a plan, quota rather than money$/,
		],
		[
			null,
			/^Cache warmed \(pi-cache-keeper, refresh 1\): 99% of 100k from the cache; 1 of \d+ refreshes, billing not known$/,
		],
	];
	for (const [mode, says] of cases) {
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			listedBilling: mode,
			idleOnly: true,
			untilSec: 400,
			onRefresh: (bridge, sessionId) =>
				bridge.emitKeeperOutcome({
					kind: "attributed",
					modelId: "gpt-6",
					account: ACCOUNT_A,
					entry: "openai-codex/gpt-6" as R.Ref,
					billingMode: mode,
					sessionId,
				}),
		});
		const warm = res.traces.find((r) => r.event === "warm" && r.usage);
		assert.equal(warm?.billing, mode ? CLASS_OF[mode] : null, String(mode));
		assert.match(noticeOf(warm)?.text ?? "", says, String(mode));
		const footer = res.statuses.at(-1) ?? "";
		if (mode !== "usage_credits") assert.doesNotMatch(footer, /\$/, `${mode}: ${footer}`);
	}
});

test("a billing class the gateway's readings republish while Pi is idle (same account, same mode listed): the refresh is refused before it is sent, both ways", async (t) => {
	const entryA = "openai-codex/gpt-6" as R.Ref;
	// providers.dev's table for entry A, by the account's billing mode: as when Pi went idle, then republished.
	const catalogBilling = (billing: R.Billing) =>
		catalogOf([
			summary(entryA, {
				short: 300,
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
				window: 400_000,
				maxOutput: 32_000,
				billingRules: [{ when: { billing_mode: "usage_credits" }, value: billing }],
			}),
			summary("openrouter/openai/gpt-6" as R.Ref, {
				short: 300,
				cost: { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 10 },
				window: 400_000,
				maxOutput: 32_000,
			}),
		]);
	const words: Record<string, string> = { per_use: "billed per use", included: "included in a plan" };
	for (const [was, is] of [
		["per_use", "included"],
		["included", "per_use"],
	] as const) {
		const label = `${was} -> ${is}`;
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			listedBilling: "usage_credits",
			catalog: catalogBilling(was),
			onIdle: (bridge) => bridge.setCatalog(catalogBilling(is)),
			idleOnly: true,
			untilSec: 1_200,
			onRefresh: () => assert.fail(`${label}: no refresh may be sent`),
		});
		assert.equal(res.sends, 0, `${label}: nothing on the wire`);
		const ended = res.traces.find((r) => r.event === "warm" && r.stop);
		assert.equal(ended?.stop, "billing", `${label}: ${JSON.stringify(ended)}`);
		assert.equal(ended.reason, `${BILLING_CHANGED}: ${words[was]} when Pi went idle, ${words[is]} now`, label);
	}
});

test("another account answering a refresh, billed otherwise, is a fallback, not a change of billing on the answering account", async (t) => {
	const res = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		listedBilling: "included",
		idleOnly: true,
		untilSec: 1_200,
		onRefresh: (bridge, sessionId) =>
			bridge.emitKeeperOutcome({
				kind: "attributed",
				modelId: "gpt-6",
				account: "a.bbbbbbbbbbbbbbbbbbbb",
				entry: "openrouter/openai/gpt-6" as R.Ref,
				billingMode: "usage_credits",
				sessionId,
			}),
	});
	assert.equal(res.sends, 1, "no refresh after the fallback");
	const ends = res.traces.filter((r) => r.event === "warm" && r.stop);
	assert.equal(ends.length, 1, JSON.stringify(ends));
	assert.equal(ends[0].stop, "unable");
	// The fallback ends warming as another route, as before; no billing is claimed for the answering account.
	assert.match(ends[0].reason, /a\.b{20}/);
	assert.ok(
		res.traces.every((r) => !String(r.reason ?? "").startsWith(BILLING_CHANGED)),
		"no change of billing claimed",
	);
	assert.equal(res.piWarming, "stop");
});

test("a summary through Provimux shows the billing its receipt reported: the plan, or usage credits where the account moved", async (t) => {
	for (const [told, billing] of [
		["included", "included"],
		["usage_credits", "per_use"],
	] as const) {
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			listedBilling: "included",
			compactFirst: true,
			untilSec: 60,
			onRefresh: () => {},
			onSummary: (bridge, sessionId) =>
				bridge.emitKeeperOutcome({
					kind: "attributed",
					modelId: "gpt-6",
					account: "a.aaaaaaaaaaaaaaaaaaaa",
					entry: "openai-codex/gpt-6" as R.Ref,
					billingMode: told,
					sessionId,
				}),
		});
		const compacted = res.traces.filter((r) => r.event === "compact" && r.response);
		assert.ok(compacted.length >= 1 && compacted.length === res.summariesSent, told);
		for (const record of compacted) assert.equal(record.billing, billing, `${told}: ${JSON.stringify(record)}`);
	}
});
