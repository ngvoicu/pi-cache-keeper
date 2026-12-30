// The checks behind direct Codex's refreshes and summaries, one by one (codex-turn.ts, codex-sse.ts): what verifies a
// WebSocket turn, and what the one POST that repeats it is held to. Real sessions: direct-codex-ws-hybrid.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { type Payload, summaryLimitFailure } from "../src/cached-request.ts";
import { CODEX_REFUSED, CODEX_SSE_URL, CodexSseTracker } from "../src/codex-sse.ts";
import { limitWithinCap } from "../src/keep-warm.ts";
import { loginToken } from "./codex-login.ts";

const SESSION = "session-1";
const model: Model<Api> = {
	id: "gpt-6-astra",
	name: "GPT-6 Astra",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 272_000,
	maxTokens: 128_000,
};
const payload: Payload = {
	model: model.id,
	store: false,
	stream: true,
	prompt_cache_key: SESSION,
	max_output_tokens: 4096,
	input: [{ role: "user", content: "hi" }],
};
const refresh: Payload = { ...payload, max_output_tokens: 16 };
const receipt = (id = "resp-1", input = 1000) => ({
	type: "response.completed",
	response: {
		id,
		status: "completed",
		usage: { input_tokens: input, output_tokens: 4, input_tokens_details: { cached_tokens: 900 } },
	},
});
const answer = {
	role: "assistant",
	content: [],
	api: model.api,
	provider: model.provider,
	model: model.id,
	responseId: "resp-1",
	stopReason: "stop",
	timestamp: 10_000,
	usage: { input: 100, output: 4, cacheRead: 900, cacheWrite: 0, totalTokens: 1004 },
} as unknown as AssistantMessage;
const captured = { transcript: [], payload, model, at: 1, tier: "short" as const, sentSeq: 7, answeredAt: 10_000 };
const contextOf = (token: () => Promise<string | undefined>) =>
	({
		modelRegistry: {
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getApiKeyForProvider: token,
		},
	}) as never;
const direct = () => false;

interface Turn {
	transport?: string;
	token?: () => Promise<string | undefined>;
	body?: unknown;
	sentTo?: Model<Api>;
	events?: unknown[];
}
/** One WebSocket turn as Pi's runtime and adapter call the options the tracker gave them. */
async function turnOf(turn: Turn = {}) {
	const { transport, token = async () => loginToken("acct-1"), body, sentTo = model, events } = turn;
	const tracker = new CodexSseTracker();
	const ctx = contextOf(token);
	const options = tracker.observeOrdinaryCall(ctx, model, { sessionId: SESSION, transport }, SESSION, direct)!;
	assert.ok(!("transport" in options), "the user's transport is left alone");
	assert.deepEqual(await options.transformHeaders({ "x-model": "one" }), { "x-model": "one" });
	assert.equal(await options.onPayload(body ?? payload, sentTo), undefined, "the request is left alone");
	for (const event of events ?? [receipt()]) await options.onProviderStreamEvent(event, sentTo);
	await new Promise((resolve) => setImmediate(resolve));
	tracker.finishOrdinary(answer, captured, SESSION);
	return { tracker, ctx, refusal: tracker.refusal(ctx, model, captured, SESSION, direct) };
}

test("a WebSocket turn is verified only with its account, its whole request and one matching receipt", async () => {
	assert.equal((await turnOf()).refusal, undefined);
	const unproven: Record<string, Turn> = {
		"no login": { token: async () => undefined },
		"a login that fails": { token: async () => Promise.reject(new Error("offline")) },
		"a token that names no account": { token: async () => "sk-not-a-jwt" },
		"a login still being read": { token: () => new Promise(() => {}) },
		"a continued request": { body: { ...payload, previous_response_id: "resp-0" } },
		"another cache key": { body: { ...payload, prompt_cache_key: "other" } },
		"another request than the captured one": { body: { ...payload, store: true } },
		"an address the login set": { sentTo: { ...model, baseUrl: "https://proxy.example/backend-api" } },
		"no receipt": { events: [] },
		"a receipt Pi alone accepts": { events: [{ ...receipt(), type: "response.done" }] },
		"two receipts": { events: [receipt(), receipt()] },
		"another answer's receipt": { events: [receipt("resp-2")] },
		"another usage": { events: [receipt("resp-1", 2000)] },
	};
	for (const [what, turn] of Object.entries(unproven))
		assert.equal((await turnOf(turn)).refusal, CODEX_REFUSED.unverified, what);
	assert.equal(
		(await turnOf({ transport: "sse" })).refusal,
		CODEX_REFUSED.unverified,
		"explicit SSE that posted nothing",
	);
});

test("a verified turn is repeated only for its own request, and not once another turn has started", async () => {
	const { tracker, ctx, refusal } = await turnOf();
	assert.equal(refusal, undefined);
	const why = (request = captured) => tracker.refusal(ctx, model, request, SESSION, direct);
	assert.equal(why({ ...captured, sentSeq: 8 }), CODEX_REFUSED.unverified);
	assert.equal(why({ ...captured, answeredAt: 20_000 }), CODEX_REFUSED.unverified);
	assert.equal(tracker.refusal(ctx, model, captured, "session-2", direct), CODEX_REFUSED.unverified);
	assert.equal(
		tracker.refusal(ctx, { ...model, id: "gpt-6-sol" }, captured, SESSION, direct),
		CODEX_REFUSED.unverified,
	);
	tracker.observeOrdinaryCall(ctx, model, { sessionId: SESSION }, SESSION, direct);
	assert.equal(why(), CODEX_REFUSED.unverified, "a turn on its way");
	tracker.finishOrdinary(answer, captured, SESSION);
	assert.equal(why(), CODEX_REFUSED.unverified, "an answer to the turn it overlaps");
	tracker.clear();
	assert.equal(why(), CODEX_REFUSED.noTurn);
});

test("the tracker keeps no account ID, token or header value", async () => {
	const { tracker } = await turnOf();
	const kept = inspect(tracker, { depth: 10, showHidden: true });
	for (const secret of ["acct-1", loginToken("acct-1"), "x-model"]) assert.ok(!kept.includes(secret), secret);
});

interface Sent {
	url?: string;
	method?: string;
	account?: string;
	body?: Payload;
	/** The body this extension built and checked, where it is not the one sent. */
	built?: Payload;
	given?: Record<string, string>;
	/** What the last check before the POST says. */
	refusedBy?: string;
}
/** A refresh as Pi's adapter posts it, through the handle's `fetch`. */
async function post(tracker: CodexSseTracker, sent: Sent = {}) {
	let left = 0;
	const base = (async () => {
		left++;
		return new Response("ok");
	}) as typeof fetch;
	const handle = tracker.prepareKeeperSend(
		base,
		() => sent.refusedBy,
		model,
		SESSION,
		() => sent.built ?? refresh,
	);
	assert.ok(!("reason" in handle));
	assert.deepEqual([handle.options.transport, handle.options.maxRetries], ["sse", 0]);
	handle.options.transformHeaders(sent.given ?? { "x-model": "one" });
	const account = sent.account ?? "acct-1";
	const send = () =>
		handle.fetch(sent.url ?? CODEX_SSE_URL, {
			method: sent.method ?? "POST",
			headers: {
				authorization: `Bearer ${loginToken(account, 2)}`,
				"chatgpt-account-id": account,
				"openai-beta": "responses=experimental",
				accept: "text/event-stream",
				"content-type": "application/json",
				"session-id": SESSION,
				"x-client-request-id": SESSION,
			},
			body: JSON.stringify(sent.body ?? refresh),
		});
	return { send, sent: () => left };
}

test("one POST of the checked body on the turn's account leaves, and a second never does", async () => {
	const { tracker } = await turnOf();
	const { send, sent } = await post(tracker);
	await send();
	await assert.rejects(send, { message: CODEX_REFUSED.changedOrInvalid });
	assert.equal(sent(), 1);

	const checked = await post(tracker, { refusedBy: "the price changed" });
	await assert.rejects(checked.send, { message: "the price changed" });
	assert.equal(checked.sent(), 0);

	const refused: Record<string, Sent> = {
		"another address": { url: "https://proxy.example/backend-api/codex/responses" },
		"another method": { method: "PUT" },
		"another account": { account: "acct-2" },
		"another header": { given: { "x-model": "two" } },
		"another prefix": { body: { ...refresh, input: [{ role: "user", content: "hello" }] } },
		"another cache key": { body: { ...refresh, prompt_cache_key: "other" } },
		"a larger answer": { body: { ...refresh, max_output_tokens: 17 } },
		"no output limit": { body: { ...refresh, max_output_tokens: undefined } },
	};
	const bodies: Record<string, Payload> = {
		"a limit Codex refuses": { ...refresh, max_output_tokens: 15 },
		"a body built with another cache key": { ...refresh, prompt_cache_key: "other" },
		"a body built without a limit": { ...refresh, max_output_tokens: undefined },
	};
	for (const [what, body] of Object.entries(bodies)) refused[what] = { body, built: body };
	for (const [what, request] of Object.entries(refused)) {
		const { send, sent } = await post(tracker, request);
		await assert.rejects(send, (error: Error) => {
			assert.equal(error.message, CODEX_REFUSED.changedOrInvalid, what);
			return true;
		});
		assert.equal(sent(), 0, what);
	}
});

test("a refresh asks for 16 output tokens at most, a summary for no more than its own limit", () => {
	const limited = (max_output_tokens: number) => ({ ...payload, max_output_tokens });
	assert.deepEqual(limitWithinCap(model.api, limited(16)), { ok: true });
	assert.ok("reason" in limitWithinCap(model.api, limited(17)));
	assert.equal(summaryLimitFailure(model.api, limited(20_000), 16_000, 20_000), undefined);
	assert.ok(summaryLimitFailure(model.api, limited(20_001), 16_000, 20_000));
	assert.ok(summaryLimitFailure(model.api, limited(15_999), 16_000, 20_000));
});
