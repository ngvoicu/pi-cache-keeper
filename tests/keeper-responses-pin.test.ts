// The keeper-pin of OpenAI Responses, unit by unit: which gateway pins which format, the pin's `cache` term, the
// keeper route, the one-shot `guarded_responses` permit (never registered where pi-provimux does not pin the format),
// and the `provimux_answered_attempt` receipt a pinned send settles on. Nothing here leaves the process.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type GatewayCapabilities, type KeeperTurnOutcome, ProvimuxBridgeClient } from "../src/bridge-client.ts";
import { resetProfileRuntime } from "../index.ts";
import { verifyKeeperOutcome } from "../src/keeper-pin-receipt.ts";
import {
	deriveResponsesPinCache,
	describeGuardedFailure,
	KEEPER_PIN_HEADER,
	KeeperPinController,
	KeeperPinError,
	keeperPinUrl,
	rewriteGuardedUrl,
} from "../src/keeper-pin.ts";
import type * as R from "../readings/index.ts";
import { getProfileRuntime } from "../src/runtime.ts";
import type { ProvenAnswer } from "../src/state-types.ts";
import { createFakeProvimuxBridge, type FakeBridgeOptions } from "./data-fixture.ts";

const ORIGIN = "http://127.0.0.1:9997";
const MODEL_ID = "gpt-6.1-sol";
const ENTRY = `openai/${MODEL_ID}` as R.Ref;
const ACCOUNT = "a.oooooooooooooooooooo";
const OTHER = "a.pppppppppppppppppppp";
const KEEPER_URL = `${ORIGIN}/v1/provimux/keeper/responses`;
const REFUSAL = JSON.stringify({
	type: "error",
	error: { type: "provimux_keeper_pin_refused", message: "The requested account cannot serve this conversation." },
});
const QUOTE = {
	kind: "refresh" as const,
	entry: ENTRY,
	marker: ACCOUNT,
	serviceTier: null,
	lifetime: { value: "30m", seconds: 1800 },
	price: { input: 2, output: 8, cache_read: 0.2, cache_write: 2 },
	size: 600_000,
	window: 1_000_000,
	max_output: 128_000,
	expected: 0.12,
};

const MODEL: Model<Api> = {
	id: MODEL_ID,
	name: "GPT-6.1 Sol",
	api: "openai-responses",
	provider: "provimux",
	baseUrl: `${ORIGIN}/v1`,
	reasoning: false,
	input: ["text"],
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

const PROVEN: ProvenAnswer = {
	modelKey: `provimux/${MODEL_ID}`,
	account: ACCOUNT,
	entry: ENTRY,
	billingMode: "per_use",
	completedAt: "2026-12-06T12:00:00.000Z",
	upstreams: [{ provider: "openai", subscription: false, entry: ENTRY, account: ACCOUNT, billingMode: "per_use" }],
	receipt: {
		gateway_protocol: 3,
		request_id: "r1",
		attempt_id: "a1",
		account: ACCOUNT,
		entry: ENTRY,
		api: "responses",
		billing_mode: "per_use",
		block_ttls: null,
		write_tokens: null,
	},
};

const attributed = (receipt: { account?: string; entry?: string; billingMode?: string | null } = {}) =>
	({
		kind: "attributed",
		operation: "keeper_paid",
		receipt: {
			...PROVEN.receipt,
			account: receipt.account ?? ACCOUNT,
			entry: (receipt.entry ?? ENTRY) as R.Ref,
			billing_mode: receipt.billingMode === undefined ? "per_use" : receipt.billingMode,
		},
	}) as unknown as KeeperTurnOutcome;

const capabilities = (over: Partial<GatewayCapabilities>): GatewayCapabilities =>
	({
		protocol: { supported: true, version: 3 },
		rebindPending: false,
		keeperPinFormats: ["messages"],
		sessionRouteSupported: true,
		keeperMessagesUrl: `${ORIGIN}/v1/provimux/keeper/messages`,
		endpoints: null,
		...over,
	}) as GatewayCapabilities;

/** A controller over pi-provimux's bridge, as the fake host serves it with `options` (mutable after the start). */
function connect(t: { after: (fn: () => void) => void }, options: Partial<FakeBridgeOptions>) {
	const dir = mkdtempSync(join(tmpdir(), "pck-responses-pin-"));
	const handlers = new Map<string, Set<(d: unknown) => void>>();
	const bus = {
		on(channel: string, fn: (d: unknown) => void) {
			const set = handlers.get(channel) ?? new Set();
			set.add(fn);
			handlers.set(channel, set);
			return () => set.delete(fn);
		},
		emit(channel: string, d: unknown) {
			for (const fn of [...(handlers.get(channel) ?? [])]) fn(d);
		},
	};
	const bridge = new ProvimuxBridgeClient({
		pi: { events: bus } as unknown as ExtensionAPI,
		profile: getProfileRuntime(dir),
	});
	const hostOptions: FakeBridgeOptions = {
		agentDir: dir,
		rootOrigin: ORIGIN,
		authHeader: "Bearer pmx-caller-key",
		routes: {
			[MODEL_ID]: {
				modelId: MODEL_ID,
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [ACCOUNT, OTHER].map((account) => ({
					provider: "openai",
					kind: "apikey" as const,
					priority: 10,
					host: null,
					forecast: {
						gateway_protocol: 3 as const,
						account,
						model: MODEL_ID,
						answered: [ENTRY],
						expected: ENTRY,
						adds: {},
						billing_mode: "per_use",
					},
				})),
			},
		},
		...options,
	};
	const host = createFakeProvimuxBridge(bus, hostOptions);
	bridge.register();
	t.after(() => {
		bridge.dispose();
		host.dispose();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	return { host, hostOptions, controller: new KeeperPinController(bridge, () => PROVEN) };
}

/** A Responses request as Pi's adapter sends it through pi-provimux (its protocol header already set). */
const piRequest = (body: Record<string, unknown> = {}): [string, RequestInit] => [
	`${ORIGIN}/v1/responses`,
	{
		method: "POST",
		headers: { "content-type": "application/json", "x-provimux-protocol": "3", "x-client-request-id": "sess-1" },
		body: JSON.stringify({
			model: MODEL_ID,
			input: [{ role: "user", content: "hi" }],
			prompt_cache_key: "sess-1",
			max_output_tokens: 1,
			...body,
		}),
	},
];

test("which gateway pins which format: each only where pi-provimux lists it in keeperPinFormats with its route; a host that lists none pins nothing", () => {
	const responses = { keeperResponsesUrl: KEEPER_URL };
	const cases: [string, Partial<GatewayCapabilities>, string | null, string | null][] = [
		[
			"lists Claude Messages alone",
			{ keeperPinFormats: ["messages"], ...responses },
			`${ORIGIN}/v1/provimux/keeper/messages`,
			null,
		],
		[
			"lists both",
			{ keeperPinFormats: ["messages", "responses"], ...responses },
			`${ORIGIN}/v1/provimux/keeper/messages`,
			KEEPER_URL,
		],
		["lists Responses alone", { keeperPinFormats: ["responses"], ...responses }, null, KEEPER_URL],
		["lists Responses with no route", { keeperPinFormats: ["responses"], keeperResponsesUrl: null }, null, null],
		["lists nothing", { keeperPinFormats: [], ...responses }, null, null],
		[
			"rebind pending",
			{ rebindPending: true, keeperPinFormats: ["messages", "responses"], ...responses },
			null,
			null,
		],
	];
	for (const [label, over, messages, responsesUrl] of cases) {
		assert.equal(keeperPinUrl(capabilities(over), "messages"), messages, `${label}: messages`);
		assert.equal(keeperPinUrl(capabilities(over), "responses"), responsesUrl, `${label}: responses`);
	}
	assert.equal(keeperPinUrl(undefined, "responses"), null, "no gateway");
});

test("the pin's cache term is the request's literal prompt_cache_options.ttl (30m, 12h alike), omitted where it carries none, and held to the quote", () => {
	const quote = (value: string | null) => ({ lifetime: { value, seconds: null } });
	assert.deepEqual(deriveResponsesPinCache({ prompt_cache_options: { ttl: "30m" } }, quote("30m")), {
		ok: true,
		cache: "30m",
	});
	assert.deepEqual(deriveResponsesPinCache({ prompt_cache_options: { ttl: "12h" } }, quote("12h")), {
		ok: true,
		cache: "12h",
	});
	assert.deepEqual(deriveResponsesPinCache({}, quote("30m")), { ok: true, cache: null });
	const refused = (body: Record<string, unknown>, value: string | null = "30m") => {
		const out = deriveResponsesPinCache(body, quote(value));
		assert.equal(out.ok, false, JSON.stringify(body));
		return out.ok ? "" : out.reason;
	};
	assert.match(refused({ prompt_cache_options: { ttl: "12h" } }), /quoted cache lifetime \(30m\) differs .*\(12h\)/);
	// The gateway names no terms for these, so they never leave.
	for (const body of [
		{ prompt_cache_options: { mode: "explicit" } },
		{ prompt_cache_options: { ttl: "30m", mode: "explicit" } },
		{ prompt_cache_options: { ttl: "" } },
		{ prompt_cache_options: { ttl: " 30m" } },
		{ prompt_cache_options: { ttl: 30 } },
		{ prompt_cache_options: "30m" },
	])
		assert.match(refused(body), /prompt_cache_options only as a ttl alone/);
	assert.match(refused({ prompt_cache_retention: "24h" }), /prompt_cache_retention/);
	assert.match(refused({ previous_response_id: "resp_1" }), /previous response/);
});

test("the keeper route: only the same origin's /v1/responses becomes /v1/provimux/keeper/responses, query kept", () => {
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/responses`, KEEPER_URL), KEEPER_URL);
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/responses?x=1`, KEEPER_URL), `${KEEPER_URL}?x=1`);
	assert.equal(
		rewriteGuardedUrl(`${ORIGIN}/proxy/v1/responses`, `${ORIGIN}/proxy/v1/provimux/keeper/responses`),
		`${ORIGIN}/proxy/v1/provimux/keeper/responses`,
	);
	assert.equal(rewriteGuardedUrl("http://evil.example/v1/responses", KEEPER_URL), null, "another origin");
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/messages`, KEEPER_URL), null, "a Messages request");
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/chat/completions`, KEEPER_URL), null, "Chat Completions");
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/responses/compact`, KEEPER_URL), null, "another Responses path");
});

test("a pinned Responses send: guarded_responses where the gateway lists it, unpinned where it does not, and never registered as pinned once it stops listing it", (t) => {
	const listed = connect(t, { keeperPinFormats: ["messages", "responses"] });
	const eligibility = listed.controller.eligibility(MODEL);
	assert.equal(eligibility.mode, "guarded_responses");
	assert.ok("ok" in eligibility && eligibility.ok && eligibility.keeperUrl === KEEPER_URL);
	assert.equal(listed.controller.pinsAtSend(MODEL), true);

	const unlisted = connect(t, { keeperPinFormats: ["messages"] });
	assert.deepEqual(unlisted.controller.eligibility(MODEL), { mode: "unpinned_responses" });
	assert.equal(unlisted.controller.pinsAtSend(MODEL), false);
	assert.equal(unlisted.controller.pinsAtSend({ provider: "provimux", api: "anthropic-messages" }), true);
	assert.equal(listed.controller.pinsAtSend({ provider: "provimux", api: "openai-completions" }), false);
	assert.equal(listed.controller.pinsAtSend({ provider: "openai", api: "openai-responses" }), false);

	// Prepared while listed; pi-provimux stops listing it before the permit is registered: nothing is registered, since a
	// pi-provimux that does not pin the format would track the send as an ordinary turn.
	const handle = listed.controller.createUnregisteredGuardedFetch({
		model: MODEL,
		sessionId: "sess-1",
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	listed.hostOptions.keeperPinFormats = ["messages"];
	assert.equal(handle.register(), false);
	assert.deepEqual(listed.host.registeredFetches, []);
});

test("a pinned Responses send leaves once to the keeper route with the pin, pi-provimux's headers kept, and settles on the receipt's account, entry and billing mode", async (t) => {
	const { host, controller } = connect(t, { keeperPinFormats: ["messages", "responses"] });
	const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const baseFetch = (async (input: string, init: RequestInit) => {
		sent.push({ url: input, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
		return new Response("{}", { headers: { "content-type": "application/json" } });
	}) as unknown as typeof fetch;
	const outcomes: KeeperTurnOutcome[] = [];
	const handle = controller.prepareGuarded({
		model: MODEL,
		sessionId: "sess-1",
		baseFetch,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
		onKeeperOutcome: (outcome) => outcomes.push(outcome),
	});
	assert.deepEqual(
		host.registeredFetches.map((r) => [r.mode, typeof r.onOutcome]),
		[["guarded_responses", "function"]],
	);
	const response = await handle.fetch(...piRequest({ prompt_cache_options: { ttl: "30m" } }));
	assert.equal(response.status, 200);
	await assert.rejects(
		() => handle.fetch(...piRequest({ prompt_cache_options: { ttl: "30m" } })),
		(error: unknown) => error instanceof KeeperPinError && error.code === "permit_reused",
		"one send per permit",
	);
	assert.equal(sent.length, 1);
	const [request] = sent;
	assert.equal(request!.url, KEEPER_URL);
	assert.equal(request!.headers.get(KEEPER_PIN_HEADER), `${ACCOUNT}; entry="${ENTRY}"; cache="30m"`);
	assert.equal(request!.headers.get("x-provimux-protocol"), "3");
	assert.equal(request!.headers.get("x-client-request-id"), "sess-1");
	assert.equal(request!.headers.get("authorization"), "Bearer pmx-caller-key");

	// No receipt yet: not confirmed. Then pi-provimux reports it.
	const ended = { stopReason: "stop" as const, errorMessage: undefined };
	assert.match(
		handle.verifyReceipt(ended, false).ok ? "" : (handle.verifyReceipt(ended, false) as { reason: string }).reason,
		/no outcome/,
	);
	host.emitKeeperOutcome({ modelId: MODEL_ID, account: ACCOUNT, entry: ENTRY, billingMode: "per_use" });
	host.emitKeeperOutcome({ modelId: MODEL_ID, account: OTHER, entry: ENTRY, billingMode: "per_use" });
	assert.equal(outcomes.length, 1, "the first outcome is the send's");
	assert.deepEqual(handle.verifyReceipt(ended, false), { ok: true, marker: ACCOUNT });
	assert.equal(handle.tracked?.pinned, true);
	assert.equal(handle.tracked?.outcome(), outcomes[0]);
	assert.equal(handle.outcome().mode, "guarded_responses");
	handle.release();
	assert.equal(host.registeredFetches[0]!.active, false);
	assert.equal(handle.register(), false, "a released permit cannot be registered again");
	await assert.rejects(
		() => handle.fetch(...piRequest()),
		(error: unknown) => error instanceof KeeperPinError && error.code === "unregistered",
	);
	assert.equal(sent.length, 1);
});

test("the receipt a pinned Responses send settles on: the pinned account, entry and billing mode, from an answer that ended", () => {
	const pin = { marker: ACCOUNT, entry: ENTRY, billingMode: "per_use" };
	const ended = { stopReason: "stop" as const, errorMessage: undefined };
	assert.deepEqual(verifyKeeperOutcome(ended, false, attributed(), pin), { ok: true, marker: ACCOUNT });
	const why = (
		outcome: KeeperTurnOutcome | undefined,
		response: Parameters<typeof verifyKeeperOutcome>[0] = ended,
		aborted = false,
	) => {
		const verdict = verifyKeeperOutcome(response, aborted, outcome, pin);
		assert.equal(verdict.ok, false);
		return verdict.ok ? "" : verdict.reason;
	};
	assert.match(why(attributed({ account: OTHER })), /account \(a\.p+\) did not match pinned account/);
	assert.match(why(attributed({ entry: "openai/gpt-6.1-luna" })), /entry \(openai\/gpt-6\.1-luna\) did not match/);
	assert.match(
		why(attributed({ billingMode: "included" })),
		/billing mode \(included\) did not match the quoted billing mode \(per_use\)/,
	);
	assert.match(why(attributed({ billingMode: null })), /billing mode \(none\)/);
	assert.match(
		why({ kind: "unattributed", reason: "no_receipt" } as unknown as KeeperTurnOutcome),
		/no attributed .*\(no_receipt\)/,
	);
	assert.match(why(undefined), /no outcome/);
	assert.match(why(attributed(), { stopReason: "error", errorMessage: "boom" }), /^boom$/);
	assert.match(why(attributed(), ended, true), /aborted/);
});

test("a pinned Responses send the gateway refuses (412) is one zero-cost request; a request the gateway cannot pin never leaves", async (t) => {
	const { controller } = connect(t, { keeperPinFormats: ["messages", "responses"] });
	let hits = 0;
	const refusing = (async () => {
		hits++;
		return new Response(REFUSAL, { status: 412, headers: { "content-type": "application/json" } });
	}) as unknown as typeof fetch;
	const handle = controller.prepareGuarded({
		model: MODEL,
		sessionId: "sess-1",
		baseFetch: refusing,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	const response = await handle.fetch(...piRequest());
	assert.equal(response.status, 412, "the refusal goes back to Pi as sent, never to a plain /v1/responses");
	assert.equal(hits, 1);
	assert.deepEqual(describeGuardedFailure(handle.outcome(), "summary"), {
		kind: "zero_cost",
		reason: "The requested account cannot serve this conversation.",
	});
	handle.release();

	// Pi's explicit no-cache mode: no terms the gateway can name, so refused locally, at no cost.
	const local = controller.prepareGuarded({
		model: MODEL,
		sessionId: "sess-1",
		baseFetch: refusing,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	await assert.rejects(
		() => local.fetch(...piRequest({ prompt_cache_options: { mode: "explicit" } })),
		(error: unknown) => error instanceof KeeperPinError && error.code === "ineligible",
	);
	assert.equal(hits, 1, "nothing left");
	assert.equal(describeGuardedFailure(local.outcome(), "refresh")?.kind, "zero_cost");
	local.release();
});
