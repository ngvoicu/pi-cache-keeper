// Direct Codex (`openai-codex-responses`) on explicit `transport: "sse"` (real zstd compression + plain JSON): the
// ordinary turn's proof, and the checks each Keeper send passes. On Pi's default WebSocket: codex-turn.test.ts. The
// whole extension over this transport: direct-codex-sse-session.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { isDirectCodexSseApi } from "../src/adapters.ts";
import type { Payload } from "../src/cached-request.ts";
import {
	CODEX_REFUSED,
	CODEX_SSE_URL,
	CodexSseTracker,
	decodeCodexBody,
	isCanonicalCodexEndpoint,
} from "../src/codex-sse.ts";
import { FETCH_APIS } from "../src/dispatch.ts";
import { assistantMsg, codexHeaders, codexModel, loginToken, terminalEvent } from "./codex-login.ts";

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

test("Direct Codex stays out of unconditional FETCH_APIS, validates canonical endpoint, and proves explicit SSE turns", async () => {
	assert.ok(isDirectCodexSseApi("openai-codex-responses"));
	assert.ok(!FETCH_APIS.has("openai-codex-responses"));
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api"), true);
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api/codex/responses"), true);
	assert.equal(isCanonicalCodexEndpoint("https://evil.example/backend-api"), false);
	assert.equal(isCanonicalCodexEndpoint("https://chatgpt.com/backend-api?foo=1"), false);
	assert.equal(isCanonicalCodexEndpoint("https://user:pass@chatgpt.com/backend-api"), false);

	const longSession = "sess-".padEnd(90, "x");
	const clamped = longSession.slice(0, 64);
	const payload: Payload = {
		model: "gpt-6-astra",
		prompt_cache_key: clamped,
		input: [{ role: "user", content: "hi" }],
		max_output_tokens: 100,
	};
	const zstdBody = new Uint8Array(zstdCompressSync(JSON.stringify(payload)));
	assert.deepEqual(decodeCodexBody(zstdBody, "zstd"), payload);
	assert.equal(decodeCodexBody(zstdBody, "br"), undefined, "unknown encoding rejected");

	const realFetch = globalThis.fetch;
	const model = codexModel();

	try {
		// Explicit SSE with zstd body proves ordinary turn -> allows Keeper send on same account (renewed token),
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
		await wrapped.onPayload(payload, model);
		await wrapped.fetch(CODEX_SSE_URL, {
			method: "POST",
			headers: codexHeaders("acct-alpha", clamped, { "content-encoding": "zstd" }),
			body: zstdBody,
		});
		await wrapped.onProviderStreamEvent(terminalEvent("resp-1"), model);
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
				authorization: `Bearer ${loginToken("acct-alpha")}.renewed`,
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

		// A redirected send halts Keeper, whether Pi reports it as an answer or as a thrown error.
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
		assert.equal(redirHandle.haltReason(), CODEX_REFUSED.redirected);
		assert.equal(
			redirHandle.haltReason({ ...assistantMsg("resp-2"), stopReason: "error" }),
			CODEX_REFUSED.redirected,
		);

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

		// So does a finished answer with a duplicate terminal event.
		const dupHandle = tracker.prepareKeeperSend(
			async () => new Response("ok", { status: 200 }),
			() => undefined,
			model,
			longSession,
			() => refreshPayload,
		);
		assert.ok(!("reason" in dupHandle));
		dupHandle.options.onProviderStreamEvent(terminalEvent("resp-2"));
		dupHandle.options.onProviderStreamEvent(terminalEvent("resp-2"));
		assert.match(dupHandle.haltReason(assistantMsg("resp-2")) ?? "", /without one matching terminal usage event/);
	} finally {
		globalThis.fetch = realFetch;
	}
});
