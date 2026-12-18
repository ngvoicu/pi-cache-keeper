import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as streamSimpleOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createCacheKeeperExtension } from "../index.ts";
import { ANSWER_ROUTE_TYPE } from "../profile-state.ts";
import type * as R from "../readings/index.ts";
import { catalogOf, createFakeProvimuxBridge, resetProcessModelData, summary } from "./data-fixture.ts";

const ACCT_A = "a.aaaaaaaaaaaaaaaaaaaa";
const ACCT_B = "a.bbbbbbbbbbbbbbbbbbbb";
const ENTRY_A = "openai/gpt-5" as R.Ref;
const ENTRY_B = "openrouter/openai/gpt-5" as R.Ref;

const siblingBridgeUrl = new URL("../../pi-provimux/extensions/bridge.ts", import.meta.url);
const siblingTransportUrl = new URL("../../pi-provimux/extensions/protocol3-transport.ts", import.meta.url);
const HAS_SIBLING_PIPMX = existsSync(siblingBridgeUrl) && existsSync(siblingTransportUrl);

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

const mkAccount = (account: string, priority: number, kind: "oauth" | "apikey", entry: R.Ref) => ({
	provider: entry.split("/")[0]!,
	kind,
	priority,
	host: null,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: "gpt-5",
		answered: [entry],
		expected: entry,
		adds: {},
		billing_mode: kind === "oauth" ? ("included" as const) : ("per_use" as const),
	},
});

function buildIncompleteSse(opts: {
	reqId: string;
	reason: string;
	receipt?: Record<string, unknown> | null;
	rawReceiptLine?: string;
}): Response {
	const receiptChunk = opts.rawReceiptLine
		? opts.rawReceiptLine
		: opts.receipt
			? `event: provimux.answered_attempt\ndata: ${JSON.stringify(opts.receipt)}\n\n`
			: "";
	const body =
		`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_warm_1", status: "in_progress", model: "gpt-5", output: [] } })}\n\n` +
		`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}\n\n` +
		`event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n` +
		`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" })}\n\n` +
		receiptChunk +
		`event: response.incomplete\ndata: ${JSON.stringify({
			type: "response.incomplete",
			response: {
				id: "resp_warm_1",
				status: "incomplete",
				model: "gpt-5",
				incomplete_details: { reason: opts.reason },
				output: [
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						status: "incomplete",
						content: [{ type: "output_text", text: "ok", annotations: [] }],
					},
				],
				usage: {
					input_tokens: 100_040,
					input_tokens_details: { cached_tokens: 100_000 },
					output_tokens: 16,
					output_tokens_details: { reasoning_tokens: 0 },
					total_tokens: 100_056,
				},
			},
		})}\n\n`;
	return new Response(body, {
		status: 200,
		headers: {
			"content-type": "text/event-stream",
			"x-provimux-request-id": opts.reqId,
		},
	});
}

async function runPairedIncompleteScenario(
	t: { after: (fn: () => void) => void; mock: typeof mock },
	opts: {
		accounts: Array<ReturnType<typeof mkAccount>>;
		protocol3?: boolean;
		reason?: string;
		receiptMode: "primary" | "fallback" | "none" | "invalid" | "uncorrelated";
		mutateBeforeResponse?: (state: {
			setRoutes: (next: Map<string, unknown>) => void;
			setRebindPending: (v: boolean) => void;
		}) => void;
		untilSec?: number;
		compactAfter?: boolean;
	},
) {
	const dir = withTempDir(t, "pck-inc-e2e-");
	const bus = makeBus();
	const start = Date.parse("2026-12-08T10:00:00.000Z");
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
	t.mock.timers.reset();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start - 100 });
	t.after(() => t.mock.timers.reset());

	const bridgeMod = await import(siblingBridgeUrl.href);
	const transportMod = await import(siblingTransportUrl.href);

	const catalog = catalogOf([
		summary(ENTRY_A, {
			short: 300,
			cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 2.5 },
			window: 400_000,
			maxOutput: 32_000,
		}),
		summary(ENTRY_B, {
			short: 300,
			cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 2.5 },
			window: 400_000,
			maxOutput: 32_000,
		}),
	]);
	let rebindPending = false;
	let routePresent = true;
	let currentAccounts = opts.accounts;
	const proto = () =>
		rebindPending
			? { supported: false as const, reason: "rebind_pending" as const }
			: { supported: true as const, version: 3 as const };
	const model: Model<Api> = {
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:19118/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	};
	const host = new bridgeMod.ProvimuxBridgeHost({
		pi: { events: bus },
		agentDir: dir,
		readingsClient: {
			getCatalog: () => catalog,
			ensureProviders: async () => catalog,
		},
		gateway: {
			isProtocol3: () => !rebindPending,
			protocol: proto,
			// A pi-provimux before per-format pins reads keeperPinSupported, one after it keeperPinFormats: neither pins.
			keeperPinSupported: () => false,
			keeperPinFormats: () => [],
			// One that reports the gateway's keeper record reads it too: this gateway does not say so.
			keeperRecord: () => undefined,
			onChange: () => () => {},
			sources: () => ({
				protocol: proto(),
				owners: routePresent ? new Map([["gpt-5", "openai"]]) : new Map(),
				accounts: routePresent ? new Map([["gpt-5", currentAccounts]]) : new Map(),
			}),
			accountsFor: (id: string) => (routePresent && id === "gpt-5" ? currentAccounts : []),
		},
		lifetimes: {
			isAgainst: () => false,
			declared: () => ({ short: 300 }),
			setKeeperActive: () => {},
		},
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19118/v1", apiKey: "sk-test-local" }),
		getModelById: (id: string) => (routePresent && id === "gpt-5" ? model : undefined),
	});
	host.register();
	t.after(() => host.dispose());

	const sessionId = "sess-inc-e2e";
	const seenKeeperOutcomes: Array<{ kind: string; reason?: string; stopReason?: string }> = [];
	const seenOrdinaryOutcomes: unknown[] = [];
	host.bridge.onConfirmedTurnOutcome((e: unknown) => seenOrdinaryOutcomes.push(e));
	const wrappedStream = transportMod.wrapStreamWithProtocol3(streamSimpleOpenAIResponses, {
		providerId: "provimux",
		isProtocol3: () => opts.protocol3 ?? true,
		getApiKey: () => "sk-test-local",
		getKeeperFetchMode: (fn: typeof fetch) => host.getKeeperFetchMode(fn),
		getKeeperFetchOutcome: (fn: typeof fetch) => {
			const inner = host.getKeeperFetchOutcome(fn);
			if (!inner) return undefined;
			return (ev: { kind: string; reason?: string; attempt: { stopReason: string } }) => {
				seenKeeperOutcomes.push({ kind: ev.kind, reason: ev.reason, stopReason: ev.attempt.stopReason });
				inner(ev);
			};
		},
		onOutcome: (ev: unknown) => host.onTurnOutcome(ev),
	});

	let sends = 0;
	let maxOutputTokensSeen: number | undefined;
	const prevFetch = globalThis.fetch;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		sends += 1;
		const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		if (sends === 1) maxOutputTokensSeen = parsedBody?.max_output_tokens;
		const reqId = `req-inc-e2e-${sends}`;
		const reason = opts.reason ?? "max_output_tokens";
		let receipt: Record<string, unknown> | null = null;
		let rawReceiptLine: string | undefined;
		if (opts.receiptMode === "primary") {
			receipt = {
				gateway_protocol: 3,
				request_id: reqId,
				attempt_id: `att-${sends}`,
				account: ACCT_A,
				entry: ENTRY_A,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			};
		} else if (opts.receiptMode === "fallback") {
			receipt = {
				gateway_protocol: 3,
				request_id: reqId,
				attempt_id: `att-${sends}`,
				account: ACCT_B,
				entry: ENTRY_B,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			};
		} else if (opts.receiptMode === "invalid") {
			rawReceiptLine = 'event: provimux.answered_attempt\ndata: {"gateway_protocol":3,"broken":true}\n\n';
		} else if (opts.receiptMode === "uncorrelated") {
			receipt = {
				gateway_protocol: 3,
				request_id: "req-wrong-id",
				attempt_id: `att-${sends}`,
				account: ACCT_A,
				entry: ENTRY_A,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			};
		}
		if (sends === 1 && opts.mutateBeforeResponse) {
			opts.mutateBeforeResponse({
				setRoutes: (next) => {
					const row = next.get("gpt-5") as { accounts: Array<ReturnType<typeof mkAccount>> } | undefined;
					routePresent = row !== undefined;
					currentAccounts = row?.accounts ?? [];
				},
				setRebindPending: (v) => {
					rebindPending = v;
				},
			});
		}
		return buildIncompleteSse({ reqId, reason, receipt, rawReceiptLine });
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = prevFetch;
	});

	const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	createCacheKeeperExtension({ agentDir: dir })({
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		getThinkingLevel: () => "off",
	} as never);

	const userMsg = {
		role: "user",
		content: [{ type: "text", text: "Explain module layout." }],
		timestamp: start - 100,
	};
	const replyMsg = {
		role: "assistant",
		content: [{ type: "text", text: "Layout ok." }],
		api: "openai-responses",
		provider: "provimux",
		model: "gpt-5",
		timestamp: start,
		stopReason: "stop",
		usage: {
			input: 40,
			output: 10,
			cacheRead: 0,
			cacheWrite: 100_000,
			cacheWrite1h: 0,
			totalTokens: 100_050,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const branch: SessionEntry[] = [];
	const ctx: any = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 100_100 }),
		ui: {
			setStatus: () => {},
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
			streamSimple: (m: Model<Api>, c: unknown, o: unknown) => wrappedStream(m, c, o),
		},
	};
	const emit = (ev: string, payload: unknown = {}) => handlers.get(ev)?.(payload, ctx);
	const flush = () => new Promise<void>((r) => setImmediate(r));

	emit("session_start");
	emit("agent_start");
	emit("context_with_system", { messages: [userMsg] });
	emit("before_provider_request", {
		payload: {
			model: "gpt-5",
			stream: true,
			max_output_tokens: 32_000,
			input: [{ role: "user", content: "Explain module layout." }],
		},
	});
	t.mock.timers.setTime(start);
	host.onTurnOutcome({
		kind: "attributed",
		attempt: {
			version: 3,
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			sessionId,
			protocolNegotiated: true,
			dispatchAt: new Date(start - 50).toISOString(),
			completedAt: new Date(start).toISOString(),
			receipt: {
				gateway_protocol: 3,
				request_id: "req-turn-1",
				attempt_id: "att-turn-1",
				account: ACCT_A,
				entry: ENTRY_A,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			},
			auth: null,
			sentBody: { model: "gpt-5" },
			sentServiceTier: null,
			usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 100_000 },
			stopReason: "stop",
		},
		receipt: {
			gateway_protocol: 3,
			request_id: "req-turn-1",
			attempt_id: "att-turn-1",
			account: ACCT_A,
			entry: ENTRY_A,
			api: "responses",
			billing_mode: "per_use",
			block_ttls: null,
			write_tokens: null,
		},
	});
	seenOrdinaryOutcomes.length = 0;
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
	emit("message_end", { message: replyMsg });
	emit("agent_settled", { aborted: false });

	const targetSec = opts.untilSec ?? 600;
	while ((Date.now() - start) / 1000 < targetSec) {
		t.mock.timers.tick(5_000);
		for (let i = 0; i < 6; i++) await flush();
	}
	const compactOut = opts.compactAfter
		? await emit("session_before_compact", {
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
			})
		: undefined;
	const traces = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	emit("session_shutdown");
	host.dispose();
	globalThis.fetch = prevFetch;
	t.mock.timers.reset();
	return { sends, maxOutputTokensSeen, seenKeeperOutcomes, seenOrdinaryOutcomes, traces, appended, compactOut };
}

test("(a) paired real pi-ai SSE response.incomplete (max_output_tokens) with attributed primary receipt continues keep-warm", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const res = await runPairedIncompleteScenario(t, {
		accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A), mkAccount(ACCT_B, 5, "apikey", ENTRY_B)],
		receiptMode: "primary",
		untilSec: 600,
	});
	assert.equal(res.maxOutputTokensSeen, 16);
	assert.ok(res.sends >= 2, `expected repeated refreshes on primary A, got ${res.sends}`);
	assert.equal(res.seenOrdinaryOutcomes.length, 0);
	assert.equal(res.seenKeeperOutcomes[0]?.kind, "attributed");
	assert.equal(res.seenKeeperOutcomes[0]?.stopReason, "length");
	assert.equal(res.traces.filter((r) => r.action === "failed").length, 0);
	assert.ok(res.traces.some((r) => r.action === "warm" && r.verdict === "hit"));
});

test("(b) paired real pi-ai SSE response.incomplete (max_output_tokens) served by fallback B fails closed", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const res = await runPairedIncompleteScenario(t, {
		accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A), mkAccount(ACCT_B, 5, "apikey", ENTRY_B)],
		receiptMode: "fallback",
		untilSec: 600,
		compactAfter: true,
	});
	assert.equal(res.sends, 1);
	assert.equal(res.seenKeeperOutcomes[0]?.kind, "attributed");
	assert.equal(res.compactOut, undefined);
	assert.ok(res.traces.some((r) => r.outcome === "fallback" && String(r.reason).includes(ACCT_B)));
});

test("(c) paired real pi-ai older gateway (no_receipt) on stopReason=length allows strictly 1-account route matching primary A without fabricating receipts", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const res = await runPairedIncompleteScenario(t, {
		accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A)],
		receiptMode: "none",
		untilSec: 600,
	});
	assert.ok(res.sends >= 2, `expected continuation on strictly single-account route, got ${res.sends}`);
	assert.equal(res.seenKeeperOutcomes[0]?.kind, "unattributed");
	assert.equal(res.seenKeeperOutcomes[0]?.reason, "no_receipt");
	assert.equal(res.seenKeeperOutcomes[0]?.stopReason, "length");
	assert.equal(res.seenOrdinaryOutcomes.length, 0);
	assert.equal(res.traces.filter((r) => r.action === "failed").length, 0);
	const refreshed = res.traces.filter((r) => r.action === "warm" && r.verdict === "hit");
	assert.ok(refreshed.length >= 2);
	assert.ok(refreshed[0].budget?.spent > 0, "metered sole primary account must still be priced in ledger");
	const answerEntries = res.appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE);
	assert.equal(answerEntries.length, 1, "must not fabricate extra persisted answer entries");
});

test("(d) paired real pi-ai older gateway (no_receipt) on stopReason=length fails closed on 2-account route", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const res = await runPairedIncompleteScenario(t, {
		accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A), mkAccount(ACCT_B, 5, "apikey", ENTRY_B)],
		receiptMode: "none",
		untilSec: 600,
		compactAfter: true,
	});
	assert.equal(res.sends, 1);
	assert.ok(res.traces.some((r) => r.action === "failed" && String(r.reason).includes("no_receipt")));
	assert.equal(res.compactOut, undefined);
	assert.ok(res.traces.some((r) => r.outcome === "fallback"));
});

test("(e) paired real pi-ai older gateway (no_receipt) on stopReason=length fails closed when route snapshot missing, rebindPending, or swapped to B", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	for (const mode of ["missing", "rebind", "swapped"] as const) {
		const res = await runPairedIncompleteScenario(t, {
			accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A)],
			receiptMode: "none",
			mutateBeforeResponse: ({ setRoutes, setRebindPending }) => {
				if (mode === "missing") setRoutes(new Map());
				else if (mode === "rebind") setRebindPending(true);
				else
					setRoutes(
						new Map([
							[
								"gpt-5",
								{
									modelId: "gpt-5",
									ownedBy: "openai",
									registeredApi: "openai-responses",
									accounts: [mkAccount(ACCT_B, 10, "apikey", ENTRY_B)],
								},
							],
						]),
					);
			},
			untilSec: 600,
			compactAfter: true,
		});
		assert.equal(res.sends, 1, `mode=${mode} must stop after 1 refresh`);
		assert.ok(
			res.traces.some((r) => r.action === "failed"),
			`mode=${mode} must fail closed`,
		);
	}
});

test("(f) paired real pi-ai invalid_receipt, uncorrelated, and protocol_unnegotiated fail closed on stopReason=length even on 1-account route", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const cases = [
		{ name: "invalid_receipt", receiptMode: "invalid" as const, protocol3: true },
		{ name: "uncorrelated", receiptMode: "uncorrelated" as const, protocol3: true },
		{ name: "protocol_unnegotiated", receiptMode: "none" as const, protocol3: false },
	];
	for (const tc of cases) {
		const res = await runPairedIncompleteScenario(t, {
			accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A)],
			receiptMode: tc.receiptMode,
			protocol3: tc.protocol3,
			untilSec: 600,
		});
		assert.equal(res.sends, 1, `${tc.name} must halt after 1 refresh`);
		assert.ok(
			res.traces.some((r) => r.action === "failed" && String(r.reason).includes(tc.name)),
			`${tc.name} trace missing expected reason: ${JSON.stringify(res.traces)}`,
		);
	}
});

test("(g) paired real pi-ai response.incomplete with content_filter resets cleanly without attributed continuation", {
	skip: !HAS_SIBLING_PIPMX,
}, async (t) => {
	const res = await runPairedIncompleteScenario(t, {
		accounts: [mkAccount(ACCT_A, 10, "apikey", ENTRY_A)],
		reason: "content_filter",
		receiptMode: "none",
		untilSec: 600,
	});
	assert.equal(res.seenKeeperOutcomes.length, 0);
	assert.equal(res.traces.filter((r) => r.action === "warm").length, 0);
	assert.ok(res.traces.some((r) => r.action === "failed" && String(r.reason).includes("content_filter")));
});

test("(h) early onConfirmedTurnOutcome for turn n does not stamp liveNamed onto unattributed turn n-1, while late outcome for turn n still records", (t) => {
	const dir = withTempDir(t, "pck-unattr-seq-");
	const bus = makeBus();
	const entry = "anthropic/claude-fable-5-2" as R.Ref;
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19119",
		catalog: catalogOf([
			summary(entry, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		]),
		routes: {
			"claude-5": {
				modelId: "claude-5",
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [mkAccount(ACCT_A, 10, "apikey", entry)],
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
		baseUrl: "http://127.0.0.1:19119",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	};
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
			setStatus: () => {},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "s-seq",
			getSessionFile: () => undefined,
		},
		compact: () => {},
		modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined, getAvailable: () => [model] },
	};
	const mkAssistant = (timestamp: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		timestamp,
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
	});
	handlers.get("session_start")?.({}, ctx);

	// Turn 1 ends unattributed.
	handlers.get("context_with_system")?.({ messages: [{ role: "user", content: "1", timestamp: 4900 }] }, ctx);
	handlers.get("before_provider_request")?.({ payload: { model: "claude-5" } }, ctx);
	bridge.emitUnattributed({ modelId: "claude-5", reason: "no_receipt", sessionId: "s-seq" });
	const t1 = mkAssistant(5000);
	branch.push({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(5000).toISOString(),
		message: t1,
	} as SessionEntry);
	handlers.get("message_end")?.({ message: t1 }, ctx);

	// Turn 2 starts and its attributed outcome arrives BEFORE turn 2's message_end.
	handlers.get("context_with_system")?.({ messages: [{ role: "user", content: "2", timestamp: 5900 }] }, ctx);
	handlers.get("before_provider_request")?.({ payload: { model: "claude-5" } }, ctx);
	bridge.emitAttributed({
		modelId: "claude-5",
		account: ACCT_A,
		entry,
		writeTokens: { "5m": 0, "1h": 100 },
		billingMode: "usage_credits",
		sessionId: "s-seq",
	});
	handlers.get("agent_settled")?.({ aborted: false }, ctx);
	assert.equal(
		appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 5000).length,
		0,
		"must not stamp turn 2 outcome onto unattributed turn 1",
	);

	// Turn 2's message_end records turn 2's receipt normally.
	const t2 = mkAssistant(6000);
	branch.push({
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp: new Date(6000).toISOString(),
		message: t2,
	} as SessionEntry);
	handlers.get("message_end")?.({ message: t2 }, ctx);
	handlers.get("agent_settled")?.({ aborted: false }, ctx);
	assert.equal(appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 5000).length, 0);
	assert.equal(appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 6000).length, 1);

	// Turn 3's attributed outcome arrives LATE (after turn 3's message_end) and still backfills turn 3.
	handlers.get("context_with_system")?.({ messages: [{ role: "user", content: "3", timestamp: 6900 }] }, ctx);
	handlers.get("before_provider_request")?.({ payload: { model: "claude-5" } }, ctx);
	const t3 = mkAssistant(7000);
	branch.push({
		type: "message",
		id: "m3",
		parentId: "m2",
		timestamp: new Date(7000).toISOString(),
		message: t3,
	} as SessionEntry);
	handlers.get("message_end")?.({ message: t3 }, ctx);
	bridge.emitAttributed({
		modelId: "claude-5",
		account: ACCT_A,
		entry,
		writeTokens: { "5m": 50, "1h": 0 },
		billingMode: "included",
		sessionId: "s-seq",
	});
	handlers.get("agent_settled")?.({ aborted: false }, ctx);
	assert.equal(appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 7000).length, 1);
	handlers.get("session_shutdown")?.({}, ctx);
});
