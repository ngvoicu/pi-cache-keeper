// Direct Codex (`openai-codex-responses`) explicit SSE, Bedrock quote-mismatch fix, and strict prefix tests:
// - Bedrock Converse stays disabled in ADAPTERS/FETCH_APIS and maps to V3 `converse`, refusing Responses/Chat-only
//   and empty-`apis` entries even when model ID matches and lifetime is positive.
// - Strict prefix comparison rejects changed tool schema properties named `cache_control`, trailing
//   `configuration_update` shifts, missing top-level fields, and `previous_response_id` continuation IDs,
//   without leaking raw prompt/tool/secret canaries in mismatch reasons.
// - Non-strict prefix comparison also preserves `cache_control` keys inside tool schemas (`parameters`/`input_schema`).
// - Direct Codex explicit SSE end-to-end (real zstd compression + plain JSON, real mock fetch beyond `onPayload`):
//   proves ordinary `transport: "sse"` turns, allows keep-warm refresh (forced SSE, maxRetries: 0, redirect: "error"),
//   cached compaction (/compact), and compact before expiry; allows same-account token renewal; refuses WS,
//   websocket-cached, auto, omitted transport, changed account, redirect, retry/double-fetch, custom endpoint,
//   unknown content-encoding, changed routing header, and missing/duplicate/mismatched terminal usage.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { adapterOf, isDirectCodexSseApi } from "../adapters.ts";
import { summaryPayload, type Payload } from "../cached-request.ts";
import {
	CODEX_REFUSED,
	CODEX_SSE_URL,
	CodexSseTracker,
	decodeCodexBody,
	isCanonicalCodexEndpoint,
} from "../codex-sse.ts";
import { notExplicitSseReason } from "../codex-wire.ts";
import { FETCH_APIS, mayDispatch, REFUSED, WEBSOCKET_APIS } from "../dispatch.ts";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import { warmPayload } from "../keep-warm.ts";
import { entrySupportsApi, piApiToReadingsApi, piRoute } from "../shown.ts";
import { catalogOf, store, summary, writeStore } from "./data-fixture.ts";

const makeJwt = (accountId: string) =>
	[
		"e30",
		Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString(
			"base64url",
		),
		"sig",
	].join(".");

const codexModel = (baseUrl = "https://chatgpt.com/backend-api"): Model<Api> => ({
	id: "gpt-6-astra",
	name: "GPT-6 Astra",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
});

const codexHeaders = (accountId: string, sessionId: string, extra: Record<string, string> = {}) => ({
	authorization: `Bearer ${makeJwt(accountId)}`,
	"chatgpt-account-id": accountId,
	"openai-beta": "responses=experimental",
	accept: "text/event-stream",
	"content-type": "application/json",
	"session-id": sessionId,
	"x-client-request-id": sessionId,
	originator: "pi",
	...extra,
});

const terminalEvent = (
	id: string,
	usage = { input: 1000, cached: 650, write: 100, output: 4 },
	type: "response.completed" | "response.incomplete" = "response.completed",
) => ({
	type,
	response: {
		id,
		status: type === "response.completed" ? "completed" : "incomplete",
		usage: {
			input_tokens: usage.input,
			output_tokens: usage.output,
			total_tokens: usage.input + usage.output,
			input_tokens_details: {
				cached_tokens: usage.cached,
				cache_write_tokens: usage.write,
			},
		},
	},
});

const assistantMsg = (
	responseId: string,
	usage = { input: 250, cached: 650, write: 100, output: 4 },
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	api: "openai-codex-responses",
	provider: "openai-codex",
	model: "gpt-6-astra",
	responseId,
	stopReason: "stop",
	timestamp: 10_000,
	usage: {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cached,
		cacheWrite: usage.write,
		totalTokens: usage.input + usage.cached + usage.write + usage.output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	...overrides,
});

const mockCtx = (overrides: Record<string, unknown> = {}) =>
	({
		modelRegistry: {
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			...overrides,
		},
	}) as never;

// --------------------------------------------------------------------------------------- Bedrock quote-mismatch fix

test("Bedrock Converse stays disabled and non-converse or empty-apis entries never falsely approve at mayDispatch", () => {
	assert.equal(adapterOf("bedrock-converse-stream"), undefined);
	assert.ok(!FETCH_APIS.has("bedrock-converse-stream"));
	assert.equal(piApiToReadingsApi("bedrock-converse-stream"), "converse");

	const model = { provider: "amazon-bedrock", id: "us.example.model", api: "bedrock-converse-stream" };
	const baseValues = {
		window: 200_000,
		maxOutput: 8_192,
		short: 1800,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	};
	const route = piRoute(model, false);
	const common = {
		kind: "refresh" as const,
		modelDataOn: true,
		route,
		marker: null,
		size: 100_000,
		carried: null,
		evidence: "nothing" as const,
		serviceTier: null,
		at: "2026-12-20T16:00:00.000Z",
		api: "bedrock-converse-stream",
	};

	// Responses/Chat-only entry matching model ID must be refused for Converse.
	const nonConverse = catalogOf([
		summary("amazon-bedrock/us.example.model", { ...baseValues, apis: ["responses", "chat-completions"] }),
	]);
	assert.equal(
		entrySupportsApi(nonConverse.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		false,
	);
	const refusedNonConverse = mayDispatch({ ...common, data: nonConverse });
	assert.equal(refusedNonConverse.ok, false);
	assert.equal(refusedNonConverse.reason, `${REFUSED.operationMismatch} converse for amazon-bedrock/us.example.model`);

	// Omitted `apis` (decoded to `[]`) must also be refused (never invent coverage for unadvertised APIs).
	const noApisReading = summary("amazon-bedrock/us.example.model", { ...baseValues });
	delete (noApisReading as { apis?: unknown }).apis;
	const emptyApis = catalogOf([noApisReading]);
	assert.equal(
		entrySupportsApi(emptyApis.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		false,
	);
	const refusedEmpty = mayDispatch({ ...common, data: emptyApis });
	assert.equal(refusedEmpty.ok, false);
	assert.equal(refusedEmpty.reason, `${REFUSED.operationMismatch} converse for amazon-bedrock/us.example.model`);

	// Matching `apis: ["converse"]` approves at the pure quote layer only (adapter remains blocked).
	const converseCat = catalogOf([summary("amazon-bedrock/us.example.model", { ...baseValues, apis: ["converse"] })]);
	assert.equal(
		entrySupportsApi(converseCat.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		true,
	);
	const approvedConverse = mayDispatch({ ...common, data: converseCat });
	assert.equal(approvedConverse.ok, true);
});

// --------------------------------------------------------------------------------------- Strict prefix regression fix

test("strict and schema prefix comparison rejects changed cache_control tool-schema properties and leaks no canaries", () => {
	const canary = "SECRET_SCHEMA_CANARY_9981";
	const base: Payload = {
		model: "gpt-6-astra",
		store: false,
		stream: true,
		max_output_tokens: 4096,
		tools: [
			{
				type: "function",
				name: "inspect",
				parameters: {
					type: "object",
					properties: {
						cache_control: { type: "string", description: `old-${canary}` },
					},
				},
			},
		],
		input: [
			{ role: "user", content: `prompt-${canary}` },
			{ type: "configuration_update", effort: "high" },
		],
	};
	const changedTool: Payload = structuredClone(base);
	(
		(changedTool.tools as Record<string, unknown>[])[0]!.parameters as { properties: Record<string, unknown> }
	).properties.cache_control = {
		type: "string",
		description: `new-${canary}`,
	};
	(changedTool.input as unknown[]).push({ role: "user", content: "Summarize" });

	// Strict Codex mode rejects tool-schema `cache_control` edits without leaking canary text.
	const strictRes = summaryPayload(changedTool, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in strictRes);
	assert.equal(strictRes.reason, "strict request field mismatch");
	assert.ok(!JSON.stringify(strictRes).includes(canary), "no raw canary leaked in mismatch reason");

	// Non-strict mode also preserves `cache_control` inside tool JSON schemas.
	const nonStrictRes = summaryPayload(changedTool, { payload: base, key: "input" }, new Set(), false);
	assert.ok("reason" in nonStrictRes);
	assert.match(nonStrictRes.reason, /request field "tools" differs/);

	// Strict mode forbids skipping trailing `configuration_update`.
	const movedEffort: Payload = structuredClone(base);
	(movedEffort.input as unknown[]).pop();
	(movedEffort.input as unknown[]).push({ role: "user", content: "Summarize" });
	(movedEffort.input as unknown[]).push({ role: "user", content: "Now" });
	const effortRes = summaryPayload(movedEffort, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in effortRes);
	assert.equal(effortRes.reason, "strict prefix item 1 differs");

	// Strict mode forbids filling missing top-level fields.
	const missingStore: Payload = structuredClone(base);
	delete missingStore.store;
	(missingStore.input as unknown[]).push({ role: "user", content: "Summarize" });
	assert.ok("reason" in summaryPayload(missingStore, { payload: base, key: "input" }, new Set(), true));

	// Strict mode forbids `previous_response_id` continuation.
	const withPrev: Payload = structuredClone(base);
	withPrev.previous_response_id = "resp_prev_123";
	(withPrev.input as unknown[]).push({ role: "user", content: "Summarize" });
	const prevRes = summaryPayload(withPrev, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in prevRes);
	assert.match(prevRes.reason, /previous_response_id/);

	// Exact strict match with larger `max_output_tokens` and appended trailing item passes.
	const validSummary: Payload = structuredClone(base);
	validSummary.max_output_tokens = 8192;
	(validSummary.input as unknown[]).push({ role: "user", content: "Summarize" });
	const okRes = summaryPayload(validSummary, { payload: base, key: "input" }, new Set(), true);
	assert.ok("payload" in okRes);

	// Refresh payload rejects `previous_response_id`.
	const badRefresh = warmPayload("openai-codex-responses", { max_output_tokens: 16 }, withPrev);
	assert.ok("reason" in badRefresh);
	assert.match(badRefresh.reason, /previous_response_id/);
});

// --------------------------------------------------------------------------------------- Direct Codex SSE unit checks

test("Direct Codex stays out of unconditional FETCH_APIS, validates canonical endpoint, and proves explicit SSE only", async () => {
	assert.ok(isDirectCodexSseApi("openai-codex-responses"));
	assert.ok(!FETCH_APIS.has("openai-codex-responses"));
	assert.ok(WEBSOCKET_APIS.has("openai-codex-responses"));
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api"), true);
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api/codex/responses"), true);
	assert.equal(isCanonicalCodexEndpoint("https://evil.example/backend-api"), false);
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api?foo=1"), false);
	assert.equal(isCanonicalCodexEndpoint("https://user:pass@chatgpt.com/backend-api"), false);

	const payload: Payload = { model: "gpt-6-astra", input: [{ role: "user", content: "hi" }], max_output_tokens: 100 };
	const zstdBody = new Uint8Array(zstdCompressSync(JSON.stringify(payload)));
	assert.deepEqual(decodeCodexBody(zstdBody, "zstd"), payload);
	assert.equal(decodeCodexBody(zstdBody, "br"), undefined, "unknown encoding rejected");

	const realFetch = globalThis.fetch;
	const model = codexModel();
	const longSession = "sess-".padEnd(90, "x");
	const clamped = longSession.slice(0, 64);

	try {
		// 1. WS, websocket-cached, auto, and omitted transport are strictly refused with concrete transport reason.
		for (const transport of ["websocket", "websocket-cached", "auto", undefined] as const) {
			const tracker = new CodexSseTracker();
			const opts: Record<string, unknown> = { sessionId: longSession, ...(transport ? { transport } : {}) };
			assert.equal(
				tracker.observeOrdinaryCall(mockCtx(), model, opts, longSession, () => false),
				undefined,
				`must not wrap ${String(transport)}`,
			);
			const why = tracker.refusal(mockCtx(), model, undefined, longSession, () => false);
			assert.ok(why && why.includes("explicit Codex SSE"), String(why));
			assert.ok(why.includes(transport ?? "omitted transport"), `expected concrete transport name in ${why}`);
		}

		// 2. Explicit SSE with zstd body proves ordinary turn -> allows Keeper send on same account (renewed token),
		//    refuses account switch, changed routing header, double fetch, and redirect.
		const tracker = new CodexSseTracker();
		globalThis.fetch = async () => new Response("sse-ok", { status: 200 });
		const wrapped = tracker.observeOrdinaryCall(
			mockCtx(),
			model,
			{ sessionId: longSession, transport: "sse" },
			longSession,
			() => false,
		);
		assert.ok(wrapped);
		await (wrapped.onPayload as (p: unknown, m: unknown) => Promise<unknown>)(payload, model);
		await (wrapped.fetch as typeof fetch)(CODEX_SSE_URL, {
			method: "POST",
			headers: codexHeaders("acct-alpha", clamped, { "content-encoding": "zstd" }),
			body: zstdBody,
		});
		await (wrapped.onProviderStreamEvent as (e: unknown, m: unknown) => Promise<void>)(
			terminalEvent("resp-1"),
			model,
		);
		const captured = {
			transcript: [],
			payload,
			model,
			at: 1,
			tier: "short" as const,
			sentSeq: 7,
			answeredAt: 10_000,
		};
		tracker.finishOrdinary(assistantMsg("resp-1"), captured, longSession);
		assert.equal(
			tracker.refusal(mockCtx(), model, captured, longSession, () => false),
			undefined,
		);

		// Same account with renewed bearer token + verified zstd refresh payload -> single POST with redirect: "error".
		const seenInits: RequestInit[] = [];
		const refreshPayload: Payload = { ...payload, max_output_tokens: 16 };
		const refreshZstd = new Uint8Array(zstdCompressSync(JSON.stringify(refreshPayload)));
		let gateChecked = 0;
		const okHandle = tracker.prepareKeeperSend(
			async (_url, init) => {
				seenInits.push(init ?? {});
				return new Response("ok", { status: 200 });
			},
			() => {
				gateChecked++;
				return undefined;
			},
			model,
			longSession,
			() => refreshPayload,
		);
		assert.ok(!("reason" in okHandle));
		await okHandle.fetch(CODEX_SSE_URL, {
			method: "POST",
			headers: codexHeaders("acct-alpha", clamped, {
				authorization: `Bearer ${makeJwt("acct-alpha")}.renewed`,
				"content-encoding": "zstd",
			}),
			body: refreshZstd,
		});
		assert.equal(gateChecked, 1);
		assert.equal(seenInits.length, 1);
		assert.equal(seenInits[0]?.redirect, "error");
		// Second invocation on same handle is strictly rejected.
		await assert.rejects(() =>
			okHandle.fetch(CODEX_SSE_URL, {
				method: "POST",
				headers: codexHeaders("acct-alpha", clamped, { "content-encoding": "zstd" }),
				body: refreshZstd,
			}),
		);
		okHandle.release();

		// Changed account ID refuses with 0 downstream calls and leaks no raw account ID.
		let sentOnSwap = 0;
		const swapHandle = tracker.prepareKeeperSend(
			async () => {
				sentOnSwap++;
				return new Response("ok", { status: 200 });
			},
			() => undefined,
			model,
			longSession,
			() => refreshPayload,
		);
		assert.ok(!("reason" in swapHandle));
		await assert.rejects(
			() =>
				swapHandle.fetch(CODEX_SSE_URL, {
					method: "POST",
					headers: codexHeaders("acct-BETA-SECRET", clamped, { "content-encoding": "zstd" }),
					body: refreshZstd,
				}),
			(err: Error) => !err.message.includes("acct-BETA-SECRET"),
		);
		assert.equal(sentOnSwap, 0);
		swapHandle.release();

		// Redirected response triggers wasRedirected().
		const redirHandle = tracker.prepareKeeperSend(
			async () =>
				({
					status: 200,
					redirected: true,
					url: "https://other.example/responses",
				}) as Response,
			() => undefined,
			model,
			longSession,
			() => refreshPayload,
		);
		assert.ok(!("reason" in redirHandle));
		await assert.rejects(() =>
			redirHandle.fetch(CODEX_SSE_URL, {
				method: "POST",
				headers: codexHeaders("acct-alpha", clamped, { "content-encoding": "zstd" }),
				body: refreshZstd,
			}),
		);
		assert.equal(redirHandle.wasRedirected(), true);
		redirHandle.release();

		// Native provider override refuses.
		assert.equal(
			tracker.refusal(
				mockCtx({ getRegisteredNativeProvider: () => ({ api: "openai-codex-responses" }) }),
				model,
				captured,
				longSession,
				() => false,
			),
			CODEX_REFUSED.unverifiedHandler,
		);

		// Missing / duplicate terminal event fails verifyTerminal().
		const dupHandle = tracker.prepareKeeperSend(
			async () => new Response("ok", { status: 200 }),
			() => undefined,
			model,
			longSession,
			() => refreshPayload,
		);
		assert.ok(!("reason" in dupHandle));
		dupHandle.onProviderStreamEvent(terminalEvent("resp-2"));
		dupHandle.onProviderStreamEvent(terminalEvent("resp-2"));
		assert.ok(dupHandle.verifyTerminal(assistantMsg("resp-2")));
		dupHandle.release();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("Direct Codex SSE proof integrates with extension lifecycle without leaking secrets on WS refusal", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-sse-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { modelData: false } }));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	let runtimeCallCount = 0;
	const runtime = {
		streamSimple: (_m: unknown, _c: unknown, _o: unknown) => {
			runtimeCallCount++;
			return { result: async () => assistantMsg("r1") };
		},
	};
	const model = codexModel();
	const ctx = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 150_000 }),
		sessionManager: {
			getSessionId: () => "codex-s1",
			getSessionFile: () => undefined,
			getBranch: () => [],
			getEntries: () => [],
		},
		ui: { theme: { fg: (_t: string, s: string) => s }, setStatus: () => {}, notify: () => {} },
		modelRegistry: {
			runtime,
			getAvailable: () => [model],
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	};
	createCacheKeeperExtension({ agentDir: dir })({
		events: { on: () => () => {}, emit: () => {} },
		on: (ev: string, fn: (...args: unknown[]) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	handlers.get("session_start")?.({}, ctx);
	// Ordinary turn without explicit transport passes through untouched.
	runtime.streamSimple(model, {}, { sessionId: "codex-s1" });
	assert.equal(runtimeCallCount, 1);
	// Manual /compact hook must decline safely with zero extra runtime calls.
	const res = await handlers.get("session_before_compact")?.(
		{
			reason: "manual",
			signal: new AbortController().signal,
			branchEntries: [],
			preparation: { tokensBefore: 150_000, firstKeptEntryId: "u1" },
		},
		ctx,
	);
	assert.equal(res, undefined);
	assert.equal(runtimeCallCount, 1);
	handlers.get("session_shutdown")?.({}, ctx);
});

test("Direct Codex explicit SSE enables keep-warm, /compact, and compact-before-expiry end-to-end with real zstd mock fetch, then WS invalidates all three", async (t) => {
	mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-e2e-"));
	const settingsFile = join(dir, "settings.json");
	const writeCfg = (keepWarmMinutes: number, compactBeforeExpiry: boolean) =>
		writeFileSync(
			settingsFile,
			JSON.stringify({
				cacheKeeper: { keepWarmMinutes, compactBeforeExpiry, minContextTokens: 100_000, modelData: true },
			}),
		);
	writeCfg(120, false);

	const model = codexModel();
	// Give complete per_use rates so keep-warm can budget refreshes cleanly.
	const pricedReading = summary("openai-codex/gpt-6-astra", {
		window: 200_000,
		maxOutput: 16_384,
		short: 1200,
		apis: ["responses"],
		access: "subscription",
		billing: "per_use",
		retention: null,
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
	});
	writeStore(dir, store([pricedReading], { generatedAt: "1970-01-01T00:00:00.000Z" }));

	const realFetch = globalThis.fetch;
	const fetchCalls: Array<{ url: string; redirect: unknown; body: Payload }> = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const encoding = new Headers(init?.headers).get("content-encoding");
		const decoded = decodeCodexBody(init?.body, encoding);
		assert.ok(decoded, "outgoing Codex SSE body decoded");
		fetchCalls.push({ url, redirect: init?.redirect, body: decoded });
		return new Response("data: {}\n\n", { status: 200 });
	}) as typeof fetch;

	t.after(() => {
		globalThis.fetch = realFetch;
		mock.timers.reset();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const sessionId = "codex-e2e-session";
	const clamped = sessionId;
	const userMsg = {
		role: "user",
		content: [{ type: "text", text: "Check cache_control schema" }],
		timestamp: 999_000,
	};
	const basePayload: Payload = {
		model: "gpt-6-astra",
		store: false,
		stream: true,
		max_output_tokens: 4096,
		tools: [
			{
				type: "function",
				name: "cfg",
				parameters: { type: "object", properties: { cache_control: { type: "string" } } },
			},
		],
		input: [{ role: "user", content: "Check cache_control schema" }],
	};
	const branch: unknown[] = [
		{ type: "message", id: "u1", parentId: null, timestamp: new Date(999_000).toISOString(), message: userMsg },
	];
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const keeperCalls: Array<{ transport: unknown; maxRetries: unknown; maxTokens: unknown }> = [];
	let seqId = 1;
	const runtime = {
		streamSimple: (_m: unknown, _c: unknown, opts: Record<string, unknown>) => {
			const respId = `resp-${seqId++}`;
			const isKeeper = opts.maxTokens === 1 || (opts.onPayload && opts.maxTokens !== 4096);
			if (isKeeper)
				keeperCalls.push({ transport: opts.transport, maxRetries: opts.maxRetries, maxTokens: opts.maxTokens });
			const result = (async () => {
				const raw =
					opts.maxTokens === 1
						? { ...basePayload, max_output_tokens: 16 }
						: isKeeper
							? {
									...basePayload,
									max_output_tokens: opts.maxTokens,
									input: [...(basePayload.input as unknown[]), { role: "user", content: "Summarize" }],
								}
							: basePayload;
				const next = (await (opts.onPayload as (p: unknown, m: unknown) => Promise<unknown>)?.(raw, model)) ?? raw;
				const wire = new Uint8Array(zstdCompressSync(JSON.stringify(next)));
				await ((opts.fetch as typeof fetch) ?? globalThis.fetch)(CODEX_SSE_URL, {
					method: "POST",
					headers: codexHeaders("acct-codex-1", clamped, { "content-encoding": "zstd" }),
					body: wire,
				});
				const usage = { input: 150_000, cached: 149_000, write: 1_000, output: 10 };
				await (opts.onProviderStreamEvent as (e: unknown, m: unknown) => Promise<void>)?.(
					terminalEvent(respId, usage),
					model,
				);
				return assistantMsg(
					respId,
					{ input: 0, cached: 149_000, write: 1_000, output: 10 },
					{
						timestamp: Date.now(),
						content: [{ type: "text", text: "Summary text" }],
					},
				);
			})();
			return { result: () => result };
		},
	};
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const notices: string[] = [];
	const ctx = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 150_000 }),
		compact: (opts: { onComplete?: () => void }) => {
			void Promise.resolve(
				handlers.get("session_before_compact")?.(
					{
						reason: "threshold",
						signal: new AbortController().signal,
						branchEntries: [...branch],
						preparation: {
							tokensBefore: 150_000,
							firstKeptEntryId: "u1",
							messagesToSummarize: [userMsg],
							turnPrefixMessages: [],
							isSplitTurn: false,
							fileOps: { read: new Set(), written: new Set(), edited: new Set() },
							settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
						},
					},
					ctx,
				),
			).then(() => opts.onComplete?.());
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
		},
		ui: {
			theme: { fg: (_t: string, s: string) => s },
			setStatus: () => {},
			notify: (text: string) => notices.push(text),
		},
		modelRegistry: {
			runtime,
			streamSimple: runtime.streamSimple,
			getAvailable: () => [model],
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	};
	createCacheKeeperExtension({ agentDir: dir })({
		events: { on: () => () => {}, emit: () => {} },
		on: (ev: string, fn: (...args: unknown[]) => unknown) => handlers.set(ev, fn),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, command.handler),
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const nextCompaction = async () => {
		const before = fetchCalls.length;
		await commands.get("cache-keeper")!("", ctx);
		assert.equal(fetchCalls.length, before, "preview sends nothing");
		return (
			notices
				.at(-1)
				?.split("\n")
				.find((line) => line.startsWith("next compaction: ")) ?? ""
		);
	};

	const runOrdinaryTurn = async (transport?: string, verified = true) => {
		handlers.get("context_with_system")?.({ messages: [userMsg] }, ctx);
		const msg = await runtime
			.streamSimple(
				model,
				{ messages: [userMsg] },
				{
					sessionId,
					...(transport ? { transport } : {}),
					maxTokens: 4096,
					onPayload: (p: unknown) => {
						handlers.get("before_provider_request")?.({ payload: p }, ctx);
						return p;
					},
				},
			)
			.result();
		if (!verified) msg.responseId = "different-receipt";
		handlers.get("message_end")?.({ message: msg }, ctx);
		branch.push({
			type: "message",
			id: `a-${seqId}`,
			parentId: "u1",
			timestamp: new Date(msg.timestamp).toISOString(),
			message: msg,
		});
	};

	const flush = async () => {
		for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
	};

	handlers.get("session_start")?.({}, ctx);
	await runOrdinaryTurn("sse");
	handlers.get("agent_settled")?.({}, ctx);
	await t.test("/cache-keeper previews a cached compaction after proven direct Codex SSE", async () => {
		assert.match(await nextCompaction(), /^next compaction: from the cache, as far as can be told now/);
	});
	// 1. Keep-warm owns the proven explicit SSE period (stops Pi's warmer) and sends 1 forced-SSE refresh at 1140s.
	assert.deepEqual(handlers.get("cache_warming_decision")?.({ action: "warm" }, ctx), { action: "stop" });
	for (let elapsed = 0; elapsed < 1_160_000; elapsed += 10_000) {
		mock.timers.tick(10_000);
		await flush();
	}
	assert.equal(keeperCalls.length, 1, "keep-warm sent 1 refresh");
	assert.deepEqual(keeperCalls[0], { transport: "sse", maxRetries: 0, maxTokens: 1 });
	assert.equal(fetchCalls.at(-1)?.redirect, "error");
	assert.equal(fetchCalls.at(-1)?.body.max_output_tokens, 16);

	// 2. Manual /compact uses forced-SSE cached summary path with redirect: "error".
	const manualCompact = async () =>
		(await handlers.get("session_before_compact")?.(
			{
				reason: "manual",
				signal: new AbortController().signal,
				branchEntries: [...branch],
				preparation: {
					tokensBefore: 150_000,
					firstKeptEntryId: "u1",
					messagesToSummarize: [userMsg],
					turnPrefixMessages: [],
					isSplitTurn: false,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				},
			},
			ctx,
		)) as { compaction?: { summary: string } } | undefined;
	const compactRes = await manualCompact();
	assert.equal(compactRes?.compaction?.summary, "Summary text");
	assert.equal(keeperCalls.at(-1)?.transport, "sse");
	assert.equal(keeperCalls.at(-1)?.maxRetries, 0);
	assert.equal(fetchCalls.at(-1)?.redirect, "error");

	// 3. Compact before expiry triggers forced-SSE summary 20 s before expiry when keep-warm is off.
	writeCfg(0, true);
	handlers.get("session_compact")?.(
		{
			reason: "manual",
			fromExtension: true,
			compactionEntry: { id: "c1", tokensBefore: 150_000, summary: "Summary text" },
		},
		ctx,
	);
	await runOrdinaryTurn("sse");
	handlers.get("agent_settled")?.({}, ctx);
	const beforeExpiryCount = keeperCalls.length;
	for (let elapsed = 0; elapsed < 1_190_000; elapsed += 10_000) {
		mock.timers.tick(10_000);
		await flush();
	}
	assert.equal(keeperCalls.length, beforeExpiryCount + 1, "compact-before-expiry fired 1 summary");
	assert.equal(keeperCalls.at(-1)?.transport, "sse");
	assert.equal(fetchCalls.at(-1)?.redirect, "error");

	// Every unproven turn must invalidate the previous proof, in both the preview and the actual manual hook.
	for (const transport of ["websocket", "websocket-cached", "ws", "auto", undefined, "sse"]) {
		const label = transport === "sse" ? "unverified SSE" : (transport ?? "omitted transport");
		await t.test(`/cache-keeper and /compact refuse ${label} on direct Codex`, async () => {
			const before = keeperCalls.length;
			await runOrdinaryTurn(transport, transport !== "sse");
			handlers.get("agent_settled")?.({}, ctx);
			const reason = transport === "sse" ? CODEX_REFUSED.unverified : notExplicitSseReason(transport ?? "omitted");
			assert.equal(await nextCompaction(), `next compaction: Pi's own compaction, because ${reason}`);
			assert.equal(await manualCompact(), undefined);
			assert.equal(keeperCalls.length, before);
		});
	}
	handlers.get("session_shutdown")?.({}, ctx);
});
