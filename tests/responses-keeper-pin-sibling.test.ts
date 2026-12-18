// The keeper-pin of OpenAI Responses end to end, beside a pi-provimux checkout (`../../pi-provimux`): its own bridge
// host and protocol-3 transport around Pi's real Responses adapter, with the gateway stood in for by `globalThis.fetch`.
// A refresh, an idle summary and a /compact through a gateway that pins Responses go once to its keeper route, pinned,
// and settle on the `provimux_answered_attempt` receipt pi-provimux reports; a refusal (412) is sent once, never again;
// a gateway that lists no Responses pin keeps Keeper's summaries off the idle path. Skipped without the checkout.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { convertToLlm, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { unpinnedGateway } from "../compact-policy.ts";
import { createCacheKeeperExtension } from "../index.ts";
import type * as R from "../readings/index.ts";
import { catalogOf, resetProcessModelData, summary } from "./data-fixture.ts";

const siblingBridgeUrl = new URL("../../pi-provimux/extensions/bridge.ts", import.meta.url);
const siblingTransportUrl = new URL("../../pi-provimux/extensions/protocol3-transport.ts", import.meta.url);
const skip = !(existsSync(siblingBridgeUrl) && existsSync(siblingTransportUrl));
/** A pi-provimux before per-format pins (released v105.1.7) pins Claude Messages alone: it has no Responses pin to test. */
const pinSkip =
	skip ||
	(!readFileSync(siblingBridgeUrl, "utf8").includes("keeperPinFormats") &&
		"the pi-provimux beside it predates per-format pins, so it cannot pin Responses (its unpinned sends are tested below)");

const ACCT_A = "a.aaaaaaaaaaaaaaaaaaaa";
const ACCT_B = "a.bbbbbbbbbbbbbbbbbbbb";
const ENTRY_A = "openai/gpt-6.1-sol" as R.Ref;
const ENTRY_B = "openrouter/openai/gpt-6.1-sol" as R.Ref;
const ORIGIN = "http://127.0.0.1:19119";
const KEEPER_PATH = "/v1/provimux/keeper/responses";
const SESSION = "sess-pin-e2e";
const START = Date.parse("2026-12-08T10:00:00.000Z");
const REFUSAL = JSON.stringify({
	type: "error",
	error: { type: "provimux_keeper_pin_refused", message: "The requested account cannot serve this conversation." },
});

const account = (marker: string, priority: number, entry: R.Ref) => ({
	provider: entry.split("/")[0]!,
	kind: "apikey" as const,
	priority,
	host: null,
	forecast: {
		gateway_protocol: 3 as const,
		account: marker,
		model: "gpt-6.1-sol",
		answered: [entry],
		expected: entry,
		adds: {},
		// Provimux states no billing mode on Responses: null on the forecast and on every receipt.
		billing_mode: null,
	},
});

const receiptOf = (requestId: string, marker = ACCT_A, entry: R.Ref = ENTRY_A) => ({
	gateway_protocol: 3,
	request_id: requestId,
	attempt_id: `att-${requestId}`,
	account: marker,
	entry,
	api: "responses",
	billing_mode: null,
	block_ttls: null,
	write_tokens: null,
});

/** A completed Responses stream with the gateway's receipt in it, as Provimux sends one. */
function answered(requestId: string, text: string, receipt: Record<string, unknown>): Response {
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
	const part = { type: "output_text", text, annotations: [] };
	const events: [string, unknown][] = [
		["response.created", { response: { id: "resp_1", status: "in_progress", model: "gpt-6.1-sol", output: [] } }],
		["response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
		[
			"response.content_part.added",
			{ item_id: "msg_1", output_index: 0, content_index: 0, part: { ...part, text: "" } },
		],
		["response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: text }],
		["response.output_text.done", { item_id: "msg_1", output_index: 0, content_index: 0, text }],
		["response.content_part.done", { item_id: "msg_1", output_index: 0, content_index: 0, part }],
		["response.output_item.done", { output_index: 0, item: { ...item, content: [part] } }],
		[
			"response.completed",
			{
				response: {
					id: "resp_1",
					status: "completed",
					model: "gpt-6.1-sol",
					output: [{ ...item, content: [part] }],
					usage: {
						input_tokens: 200_040,
						input_tokens_details: { cached_tokens: 200_000 },
						output_tokens: 3,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: 200_043,
					},
				},
			},
		],
	];
	const sse = events.map(
		([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`,
	);
	sse.splice(4, 0, `event: provimux.answered_attempt\ndata: ${JSON.stringify(receipt)}\n\n`);
	return new Response(sse.join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream", "x-provimux-request-id": requestId },
	});
}

interface Sent {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

interface Scenario {
	/** The formats the gateway pins at send, as pi-provimux reads them from its model list. */
	formats: readonly ("messages" | "responses")[];
	pool?: boolean;
	/** refresh: keep-warm; idle: compacting before the measured 30 min expires; manual: /compact. */
	flow: "refresh" | "idle" | "manual";
	/** The gateway's answer: the account's receipt, another account's, or a refusal before any send. */
	gateway: "answer" | "other account" | "refuse";
	/** Pi's cache retention: long sends `prompt_cache_options.ttl` 30m. */
	retention?: "short" | "long";
}

async function run(t: { after: (fn: () => void) => void }, s: Scenario) {
	const dir = mkdtempSync(join(tmpdir(), "pck-pin-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const retention = s.retention ?? "short";
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: retention,
				compactAtPercent: 0,
				minContextTokens: 1000,
				keepWarmMinutes: s.flow === "refresh" ? 120 : 0,
				modelData: true,
				compactBeforeExpiry: s.flow === "idle",
			},
		}),
	);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	resetProcessModelData();
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: START - 100 });
	t.after(() => mock.timers.reset());

	const { ProvimuxBridgeHost } = await import(siblingBridgeUrl.href);
	const { wrapStreamWithProtocol3 } = await import(siblingTransportUrl.href);
	// OpenAI's 30m profile: 5 minutes relied on for refreshes of a request that states no ttl, else 30 min (Pi's ttl 30m);
	// the summaries' measured.
	const lifetime = s.flow === "refresh" && retention === "short" ? { short: 300 } : { short: 1800, long: 43_200 };
	const values = {
		...lifetime,
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
		window: 1_000_000,
		maxOutput: 128_000,
		...(s.flow === "refresh"
			? {}
			: { source: { short: "measured", long: "measured" }, rate: { short: 0.83, long: 0.83 } }),
	} as const;
	const catalog = catalogOf([summary(ENTRY_A, values), summary(ENTRY_B, values)]);
	const accounts = s.pool
		? [account(ACCT_A, 10, ENTRY_A), account(ACCT_B, 5, ENTRY_B)]
		: [account(ACCT_A, 10, ENTRY_A)];
	const protocol = () => ({ supported: true as const, version: 3 as const });
	const model: Model<Api> = {
		id: "gpt-6.1-sol",
		name: "GPT-6.1 Sol",
		api: "openai-responses",
		provider: "provimux",
		baseUrl: `${ORIGIN}/v1`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: true },
	} as Model<Api>;
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	const bus = {
		on(channel: string, fn: (data: unknown) => void) {
			const set = handlers.get(channel) ?? new Set();
			set.add(fn);
			handlers.set(channel, set);
			return () => set.delete(fn);
		},
		emit(channel: string, data: unknown) {
			for (const fn of [...(handlers.get(channel) ?? [])]) fn(data);
		},
	};
	const host = new ProvimuxBridgeHost({
		pi: { events: bus },
		agentDir: dir,
		readingsClient: { getCatalog: () => catalog, ensureProviders: async () => catalog },
		gateway: {
			isProtocol3: () => true,
			protocol,
			// A pi-provimux before per-format pins reads keeperPinSupported (Claude Messages), one after it keeperPinFormats.
			keeperPinSupported: () => s.formats.includes("messages"),
			keeperPinFormats: () => s.formats,
			// One that reports the gateway's keeper record reads it too: this gateway does not say so.
			keeperRecord: () => undefined,
			onChange: () => () => {},
			sources: () => ({
				protocol: protocol(),
				owners: new Map([["gpt-6.1-sol", "openai"]]),
				accounts: new Map([["gpt-6.1-sol", accounts]]),
			}),
			accountsFor: (id: string) => (id === "gpt-6.1-sol" ? accounts : []),
		},
		lifetimes: { isAgainst: () => false, declared: () => lifetime, setKeeperActive: () => {} },
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput: `${ORIGIN}/v1`, apiKey: "sk-test-local" }),
		getModelById: (id: string) => (id === "gpt-6.1-sol" ? model : undefined),
	});
	host.register();
	t.after(() => host.dispose());

	const keeperOutcomes: { kind: string; account?: string }[] = [];
	const stream = wrapStreamWithProtocol3(streamResponses, {
		providerId: "provimux",
		isProtocol3: () => true,
		getApiKey: () => "sk-test-local",
		getKeeperFetchMode: (fn: typeof fetch) => host.getKeeperFetchMode(fn),
		getKeeperFetchOutcome: (fn: typeof fetch) => {
			const inner = host.getKeeperFetchOutcome(fn);
			return (
				inner &&
				((event: { kind: string; receipt?: { account: string } }) => {
					keeperOutcomes.push({ kind: event.kind, account: event.receipt?.account });
					inner(event);
				})
			);
		},
		onOutcome: (event: unknown) => host.onTurnOutcome(event),
	});

	// The first answer's request, as the real adapter builds it, and the gateway behind every later one.
	const user = {
		role: "user",
		content: [{ type: "text", text: "Explain the module layout." }],
		timestamp: START - 100,
	};
	let firstPayload: Record<string, unknown> | undefined;
	const sent: Sent[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body));
		const url = String(input);
		if (!firstPayload) {
			firstPayload = body;
			throw new Error("captured the first request");
		}
		sent.push({ url, headers: new Headers(init?.headers), body });
		const requestId = `req-${sent.length}`;
		if (s.gateway === "refuse")
			return new Response(REFUSAL, { status: 412, headers: { "content-type": "application/json" } });
		const text = body.max_output_tokens === 1 || body.max_output_tokens === 16 ? "" : "The summary.";
		return answered(
			requestId,
			text,
			s.gateway === "answer" ? receiptOf(requestId) : receiptOf(requestId, ACCT_B, ENTRY_B),
		);
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	await streamResponses(
		model as Model<"openai-responses">,
		// As Keeper hands its summary to the adapter: the messages alone.
		{ messages: convertToLlm([user as never]) } as never,
		{ apiKey: "sk-test-local", sessionId: SESSION, cacheRetention: retention, maxRetries: 0 },
	).result();
	assert.ok(firstPayload, "the adapter built the first request");

	const pending: { compaction?: unknown } = {};
	const branch: SessionEntry[] = [];
	const emitCompact = () =>
		emit("session_before_compact", {
			reason: "manual",
			branchEntries: [...branch],
			signal: new AbortController().signal,
			preparation: {
				tokensBefore: 200_040,
				firstKeptEntryId: "u1",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				isSplitTurn: false,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
		});
	const extension = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	createCacheKeeperExtension({ agentDir: dir })({
		events: bus,
		on: (event: string, fn: (e: unknown, c: unknown) => unknown) => extension.set(event, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);
	let compacts = 0;
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 200_040 }),
		ui: {
			setStatus: () => {},
			notify: () => {},
			theme: { fg: (_c: string, x: string) => x, bold: (x: string) => x },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => SESSION,
			getSessionFile: () => undefined,
			appendUsage: () => {},
		},
		compact: () => {
			compacts++;
			pending.compaction = emitCompact();
		},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [model],
			streamSimple: (m: Model<Api>, c: unknown, o: unknown) => stream(m, c, o),
		},
	};
	function emit(event: string, payload: unknown = {}) {
		return extension.get(event)?.(payload, ctx);
	}
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

	// One answer from account A, the cache written, then Pi idles.
	const reply = {
		role: "assistant",
		content: [{ type: "text", text: "Layout ok." }],
		api: "openai-responses",
		provider: "provimux",
		model: "gpt-6.1-sol",
		timestamp: START,
		stopReason: "stop",
		usage: {
			input: 40,
			output: 10,
			cacheRead: 100_000,
			cacheWrite: 100_000,
			totalTokens: 200_050,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	emit("session_start");
	emit("agent_start");
	emit("context_with_system", { messages: [user] });
	emit("before_provider_request", { payload: firstPayload });
	mock.timers.setTime(START);
	const receipt = receiptOf("req-turn-1");
	host.onTurnOutcome({
		kind: "attributed",
		attempt: {
			version: 3,
			providerId: "provimux",
			modelId: "gpt-6.1-sol",
			registeredApi: "openai-responses",
			operation: "ordinary",
			sessionId: SESSION,
			protocolNegotiated: true,
			dispatchAt: new Date(START - 50).toISOString(),
			completedAt: new Date(START).toISOString(),
			receipt,
			auth: null,
			sentBody: firstPayload,
			sentServiceTier: null,
			usage: { input: 40, output: 10, cacheRead: 100_000, cacheWrite: 100_000 },
			stopReason: "stop",
		},
		receipt,
	});
	branch.push(
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(START - 100).toISOString(),
			message: user,
		} as never,
		{ type: "message", id: "a1", parentId: "u1", timestamp: new Date(START).toISOString(), message: reply } as never,
	);
	emit("message_end", { message: reply });
	emit("agent_settled", { aborted: false });

	if (s.flow === "manual") pending.compaction = emitCompact();
	else {
		// Two refreshes of the cache asked, or the summary before the measured 30 min.
		const until = s.flow === "idle" ? 1900 : retention === "long" ? 3700 : 600;
		while ((Date.now() - START) / 1000 < until) {
			mock.timers.tick(5_000);
			for (let i = 0; i < 6; i++) await flush();
		}
	}
	const compaction = await pending.compaction;
	for (let i = 0; i < 6; i++) await flush();
	const traces = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	emit("session_shutdown");
	host.dispose();
	globalThis.fetch = realFetch;
	mock.timers.reset();
	return { sent, traces, compaction, compacts, keeperOutcomes, firstPayload };
}

const pinOf = (request: Sent) => request.headers.get("x-provimux-keeper-pin");

/** Every request went to the gateway's keeper Responses route, pinned to A, pi-provimux's and Pi's headers kept. */
function assertPinned(sent: Sent[], cache: string | null, label: string) {
	for (const request of sent) {
		assert.equal(request.url, `${ORIGIN}${KEEPER_PATH}`, label);
		assert.equal(request.headers.get("x-provimux-protocol"), "3", `${label}: pi-provimux's protocol header`);
		assert.equal(request.headers.get("x-client-request-id"), SESSION, `${label}: Pi's session header`);
		assert.equal(request.headers.get("authorization"), "Bearer sk-test-local", label);
		assert.equal(pinOf(request), `${ACCT_A}; entry="${ENTRY_A}"${cache ? `; cache="${cache}"` : ""}`, label);
	}
}

test("refresh through a gateway that pins Responses, one account and a pool: each refresh leaves once to the keeper route, pinned with the request's literal ttl, and settles on A's receipt", {
	skip: pinSkip,
}, async (t) => {
	for (const pool of [false, true]) {
		for (const retention of ["short", "long"] as const) {
			const label = `${pool ? "a pool" : "one account"}, retention ${retention}`;
			const out = await run(t, {
				formats: ["messages", "responses"],
				pool,
				flow: "refresh",
				gateway: "answer",
				retention,
			});
			assert.deepEqual(
				(out.firstPayload as { prompt_cache_options?: unknown }).prompt_cache_options,
				retention === "long" ? { ttl: "30m" } : undefined,
				`${label}: Pi's own request`,
			);
			assert.ok(out.sent.length >= 2, `${label}: refreshes kept going: ${JSON.stringify(out.traces)}`);
			assertPinned(out.sent, retention === "long" ? "30m" : null, label);
			assert.ok(
				out.keeperOutcomes.length === out.sent.length &&
					out.keeperOutcomes.every((o) => o.kind === "attributed" && o.account === ACCT_A),
				`${label}: ${JSON.stringify(out.keeperOutcomes)}`,
			);
			const refreshes = out.traces.filter((r) => r.event === "warm" && r.action === "warm");
			assert.equal(refreshes.length, out.sent.length, label);
			assert.ok(
				refreshes.every((r) => r.verdict === "hit"),
				`${label}: ${JSON.stringify(refreshes)}`,
			);
			assert.equal(out.traces.filter((r) => r.action === "failed").length, 0, label);
		}
	}
});

test("refresh refused by the gateway (412): sent once, no retry, no outcome, and keep-warm ends", {
	skip: pinSkip,
}, async (t) => {
	const out = await run(t, { formats: ["messages", "responses"], pool: true, flow: "refresh", gateway: "refuse" });
	assert.equal(out.sent.length, 1, "one request, the SDK never retries it");
	assertPinned(out.sent, null, "412");
	assert.deepEqual(out.keeperOutcomes, []);
	const ended = out.traces.filter((r) => r.event === "warm");
	assert.deepEqual(
		ended.map((r) => [r.action, r.stop, r.reason]),
		[["skip", "unable", "The requested account cannot serve this conversation."]],
	);
});

test("idle summary through a gateway that pins Responses, one account and a pool: it leaves once, pinned, before the measured 30 min, and settles cached on A's receipt", {
	skip: pinSkip,
}, async (t) => {
	for (const pool of [false, true]) {
		const label = pool ? "a pool" : "one account";
		const out = await run(t, { formats: ["messages", "responses"], pool, flow: "idle", gateway: "answer" });
		assert.equal(out.compacts, 1, `${label}: Keeper's trigger compacted once`);
		assert.equal(out.sent.length, 1, label);
		assertPinned(out.sent, null, label);
		assert.deepEqual(out.keeperOutcomes, [{ kind: "attributed", account: ACCT_A }], label);
		const record = out.traces.find((r) => r.event === "compact");
		assert.equal(record?.trigger, "expiry", label);
		assert.equal(record?.outcome, "cached", `${label}: ${JSON.stringify(record)}`);
		assert.ok((out.compaction as { compaction?: unknown })?.compaction, `${label}: the summary is Pi's compaction`);
	}
});

test("a pinned summary answered by another account is not taken: /compact falls back to Pi", {
	skip: pinSkip,
}, async (t) => {
	const out = await run(t, {
		formats: ["messages", "responses"],
		pool: true,
		flow: "manual",
		gateway: "other account",
	});
	assert.equal(out.sent.length, 1);
	assert.equal(out.compaction, undefined, "Pi compacts");
	const record = out.traces.find((r) => r.event === "compact");
	assert.equal(record?.outcome, "fallback", JSON.stringify(record));
	assert.match(String(record?.reason), /account/);
});

test("a pinned summary refused by the gateway (412): sent once; the idle compaction is cancelled, /compact falls back to Pi", {
	skip: pinSkip,
}, async (t) => {
	const idle = await run(t, { formats: ["messages", "responses"], pool: true, flow: "idle", gateway: "refuse" });
	assert.equal(idle.sent.length, 1, "idle: one request, no retry");
	assertPinned(idle.sent, null, "idle");
	assert.deepEqual(idle.compaction, { cancel: true });
	assert.equal(idle.traces.find((r) => r.event === "compact")?.outcome, "cancelled");
	const manual = await run(t, { formats: ["messages", "responses"], flow: "manual", gateway: "refuse" });
	assert.equal(manual.sent.length, 1, "/compact: one request, no retry");
	assert.equal(manual.compaction, undefined, "/compact: Pi compacts");
});

test("a gateway that lists no Responses pin, or a pi-provimux before per-format pins: refreshes leave unpinned and hit; no idle summary (nothing sent), the reason in the log; /compact still sends its summary unpinned", {
	skip,
}, async (t) => {
	const warm = await run(t, { formats: ["messages"], flow: "refresh", gateway: "answer" });
	assert.ok(warm.sent.length >= 2, `refreshes kept going: ${JSON.stringify(warm.traces)}`);
	for (const request of warm.sent) {
		assert.equal(request.url, `${ORIGIN}/v1/responses`, "refresh: unpinned, as before");
		assert.equal(pinOf(request), null);
	}
	const refreshes = warm.traces.filter((r) => r.event === "warm" && r.action === "warm");
	assert.ok(
		refreshes.length === warm.sent.length && refreshes.every((r) => r.verdict === "hit"),
		JSON.stringify(refreshes),
	);
	for (const formats of [[], ["messages"]] as const) {
		const label = `formats ${JSON.stringify(formats)}`;
		const idle = await run(t, { formats, pool: true, flow: "idle", gateway: "answer" });
		assert.equal(idle.compacts, 0, label);
		assert.equal(idle.sent.length, 0, `${label}: nothing on the wire`);
		assert.ok(
			idle.traces.some(
				(r) => r.event === "expiry" && r.action === "skip" && r.reason === unpinnedGateway("openai-responses"),
			),
			`${label}: ${JSON.stringify(idle.traces)}`,
		);
	}
	const manual = await run(t, { formats: ["messages"], flow: "manual", gateway: "answer" });
	assert.equal(manual.sent.length, 1);
	assert.equal(manual.sent[0]!.url, `${ORIGIN}/v1/responses`, "unpinned, as before");
	assert.equal(pinOf(manual.sent[0]!), null);
	assert.equal(manual.traces.find((r) => r.event === "compact")?.outcome, "cached");
});
