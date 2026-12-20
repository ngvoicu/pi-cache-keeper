// The keeper-pin of pi-provimux's own stream (`provimux-codex-responses`), unit by unit: a Keeper request on it leaves
// pinned or not at all. Pinned where pi-provimux vouches for its stream (`keeperFetchSupportedApis`), the gateway pins
// Responses, and lists the answering account's own pin (`accounts[].keeper_pin`); refused before any send everywhere
// else (an unpinned account, a gateway that pins no Responses, a handler pi-provimux does not vouch for), never sent
// unpinned. The per-account list holds on Claude Messages and OpenAI Responses too. Nothing here leaves the process.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { adapterOf, unsentApi } from "../adapters.ts";
import type { GatewayAccountView, KeeperPinFormat, ModelRouteView } from "../bridge-client.ts";
import { ProvimuxBridgeClient } from "../bridge-client.ts";
import { FETCH_APIS, REFUSED, registeredHandlerServes, WEBSOCKET_APIS } from "../dispatch.ts";
import { resetProfileRuntime } from "../index.ts";
import {
	deriveResponsesPinCache,
	KEEPER_PIN_HEADER,
	KeeperPinController,
	KeeperPinError,
	onlyPinned,
	PROVIMUX_STREAM_API,
	rewriteGuardedUrl,
} from "../keeper-pin.ts";
import { verifyKeeperOutcome } from "../keeper-pin-receipt.ts";
import type * as R from "../readings/index.ts";
import { getProfileRuntime } from "../runtime.ts";
import type { ProvenAnswer } from "../state-types.ts";
import { createFakeProvimuxBridge, type FakeBridgeOptions } from "./data-fixture.ts";

const ORIGIN = "http://127.0.0.1:9996";
const KEEPER_URL = `${ORIGIN}/v1/provimux/keeper/responses`;
const CODEX_PATH = `${ORIGIN}/backend-api/codex/responses`;
const AUTH = "Bearer pmx-caller-key";

const CODEX = "a.cccccccccccccccccccc";
const DEVIN = "a.dddddddddddddddddddd";
const GEMINI = "s.gggggggggggggggggggg";
const OTHER = "a.pppppppppppppppppppp";

/** The routes of the gateway list this slice is about: one account each. */
const SOL = { id: "gpt-6.2-sol", ref: "openai-codex/gpt-6.2-sol" as R.Ref };
const ASTRA = { id: "gpt-6-astra", ref: "devin/gpt-6-astra" as R.Ref };
const CARBON = { id: "gemini-4-carbon", ref: "google/gemini-4-carbon" as R.Ref };

const model = (id: string, api = PROVIMUX_STREAM_API, provider = "provimux"): Model<Api> => ({
	id,
	name: id,
	api,
	provider,
	baseUrl: `${ORIGIN}/backend-api`,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 921_511,
	maxTokens: 128_000,
});

interface Listed {
	marker: string;
	provider: string;
	kind: GatewayAccountView["kind"];
	ref: R.Ref;
	billing: string | null;
	/** The account's own keeper-pin list. */
	keeperPin: readonly KeeperPinFormat[];
}
const accountOf = (modelId: string, listed: Listed): GatewayAccountView => ({
	provider: listed.provider,
	kind: listed.kind,
	priority: -13,
	host: null,
	forecast: {
		gateway_protocol: 3,
		account: listed.marker,
		model: modelId,
		answered: [listed.ref],
		expected: listed.ref,
		adds: {},
		billing_mode: listed.billing,
	},
	keeperPin: listed.keeperPin,
});
const routeOf = (modelId: string, registeredApi: string, ...listed: Listed[]): ModelRouteView => ({
	modelId,
	ownedBy: null,
	registeredApi,
	accounts: listed.map((one) => accountOf(modelId, one)),
});

const codexOauth = (keeperPin: readonly KeeperPinFormat[]): Listed => ({
	marker: CODEX,
	provider: "codex",
	kind: "oauth",
	ref: SOL.ref,
	billing: "included",
	keeperPin,
});
const devinOauth: Listed = {
	marker: DEVIN,
	provider: "devin",
	kind: "oauth",
	ref: ASTRA.ref,
	billing: "per_use",
	keeperPin: [],
};
const geminiKey: Listed = {
	marker: GEMINI,
	provider: "gemini",
	kind: "apikey",
	ref: CARBON.ref,
	billing: "per_use",
	keeperPin: [],
};

const provenOf = (modelId: string, listed: Listed): ProvenAnswer => ({
	modelKey: `provimux/${modelId}`,
	account: listed.marker,
	entry: listed.ref,
	billingMode: listed.billing,
	completedAt: "2026-12-18T12:00:00.000Z",
	upstreams: [{ provider: listed.provider, entry: listed.ref, account: listed.marker, billingMode: listed.billing }],
	receipt: {
		gateway_protocol: 3,
		request_id: "r1",
		attempt_id: "a1",
		account: listed.marker,
		entry: listed.ref,
		api: "responses",
		billing_mode: listed.billing,
		block_ttls: null,
		write_tokens: null,
	},
});

/** The bridge pi-provimux announces for its own stream once it vouches for it, the gateway pinning both formats. */
const VOUCHED: Partial<FakeBridgeOptions> = {
	keeperPinFormats: ["messages", "responses"],
	keeperFetchSupportedApis: [PROVIMUX_STREAM_API],
	keeperOutcomesSupported: true,
};

/** A controller over pi-provimux's bridge as the fake host serves it with `options` (mutable after the start). */
function connect(
	t: { after: (fn: () => void) => void },
	options: Partial<FakeBridgeOptions>,
	proven: Record<string, ProvenAnswer | undefined> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-pin-"));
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
		authHeader: AUTH,
		routes: {
			[SOL.id]: routeOf(SOL.id, PROVIMUX_STREAM_API, codexOauth(["responses"])),
			[ASTRA.id]: routeOf(ASTRA.id, PROVIMUX_STREAM_API, devinOauth),
			[CARBON.id]: routeOf(CARBON.id, PROVIMUX_STREAM_API, geminiKey),
		},
		...options,
	};
	const host = createFakeProvimuxBridge(bus, hostOptions);
	bridge.register();
	const controller = new KeeperPinController(bridge, (m) => proven[m.id]);
	t.after(() => {
		controller.disposeAll();
		bridge.dispose();
		host.dispose();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	return { host, hostOptions, bridge, controller };
}

/** The quote a pinned send is approved at: the codex/oauth plan's entry, its account, included. */
const QUOTE = {
	kind: "refresh" as const,
	entry: SOL.ref,
	marker: CODEX,
	serviceTier: null,
	billing: "included" as const,
	lifetime: { value: null, seconds: 1800 },
	price: { input: 2, output: 8, cache_read: 0.2, cache_write: 2 },
	size: 600_000,
	window: 921_511,
	max_output: 128_000,
	expected: 0.12,
};

/** The body Pi's Codex adapter builds (pi-provimux's copy), as it leaves over HTTP: no lifetime of its own. */
const codexBody = (modelId = SOL.id) => ({
	model: modelId,
	store: false,
	stream: true,
	input: [
		{ role: "developer", content: "s" },
		{ role: "user", content: "hi" },
	],
	text: { verbosity: "low" },
	include: ["reasoning.encrypted_content"],
	prompt_cache_key: "sess-1",
	tool_choice: "auto",
	parallel_tool_calls: true,
	max_output_tokens: 16,
});
/** Pi's Codex SSE headers, as pi-provimux sends them through the fetch (its protocol header and the gateway's key). */
const codexHeaders = (extra: Record<string, string> = {}) => ({
	authorization: AUTH,
	"chatgpt-account-id": "acct-1",
	originator: "pi",
	"openai-beta": "responses=experimental",
	accept: "text/event-stream",
	"content-type": "application/json",
	"session-id": "sess-1",
	"x-client-request-id": "sess-1",
	"x-provimux-protocol": "3",
	...extra,
});

test("pi-provimux's own stream: a row of its own (Responses, pinned), leaves only pinned; direct Codex stays a WebSocket left to Pi", () => {
	assert.deepEqual(adapterOf(PROVIMUX_STREAM_API), {
		prefixKey: "input",
		wire: "use",
		toolChoiceNone: true,
		effortCap: "low",
		limitPaths: [["max_output_tokens"]],
		refreshCap: 16,
		perRequestPaths: [],
		pinFormat: "responses",
	});
	assert.ok(FETCH_APIS.has(PROVIMUX_STREAM_API));
	assert.ok(!WEBSOCKET_APIS.has(PROVIMUX_STREAM_API));
	assert.ok(onlyPinned(PROVIMUX_STREAM_API));
	for (const api of ["openai-responses", "anthropic-messages", "openai-codex-responses"]) assert.ok(!onlyPinned(api));
	assert.equal(adapterOf("openai-codex-responses")?.requiresProvenDirectSse, true);
	assert.ok(!FETCH_APIS.has("openai-codex-responses"));
	assert.ok(WEBSOCKET_APIS.has("openai-codex-responses"));
	assert.match(unsentApi("openai-codex-responses"), /go over a WebSocket/);
});

test("the keeper route from Codex's own path: /backend-api/codex/responses becomes /v1/provimux/keeper/responses on the same origin, query kept", () => {
	assert.equal(rewriteGuardedUrl(CODEX_PATH, KEEPER_URL), KEEPER_URL);
	assert.equal(rewriteGuardedUrl(`${CODEX_PATH}?x=1`, KEEPER_URL), `${KEEPER_URL}?x=1`);
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/responses`, KEEPER_URL), KEEPER_URL, "Pi's OpenAI route");
	assert.equal(
		rewriteGuardedUrl(`${ORIGIN}/proxy/backend-api/codex/responses`, `${ORIGIN}/proxy/v1/provimux/keeper/responses`),
		`${ORIGIN}/proxy/v1/provimux/keeper/responses`,
	);
	assert.equal(rewriteGuardedUrl("http://evil.example/backend-api/codex/responses", KEEPER_URL), null, "origin");
	assert.equal(rewriteGuardedUrl(`${CODEX_PATH}/compact`, KEEPER_URL), null, "another Codex path");
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/v1/responses/compact`, KEEPER_URL), null, "another Responses path");
	assert.equal(rewriteGuardedUrl(`${ORIGIN}/backend-api/codex`, KEEPER_URL), null, "the base alone");
	assert.equal(
		rewriteGuardedUrl(CODEX_PATH, `${ORIGIN}/v1/provimux/keeper/messages`),
		null,
		"never a Claude Messages keeper route",
	);
});

test("a codex/oauth account the gateway pins Responses on, through a stream pi-provimux vouches for: the send goes pinned", (t) => {
	const { controller } = connect(t, VOUCHED, { [SOL.id]: provenOf(SOL.id, codexOauth(["responses"])) });
	const eligibility = controller.eligibility(model(SOL.id));
	assert.equal(eligibility.mode, "guarded_responses");
	assert.ok("ok" in eligibility && eligibility.ok, JSON.stringify(eligibility));
	assert.equal(eligibility.keeperUrl, KEEPER_URL);
	assert.equal(eligibility.proven.account, CODEX);
	assert.equal(eligibility.proven.billingMode, "included");
	assert.equal(controller.sendsKeeperFetch(model(SOL.id)), true);
	assert.equal(controller.pinsAtSend(model(SOL.id)), true);
	// The gate admits pi-provimux's registered handler only for that bridge's vouched API.
	const registration = { api: PROVIMUX_STREAM_API, streamSimple: () => undefined };
	assert.equal(registeredHandlerServes(registration, PROVIMUX_STREAM_API, true), false);
	assert.equal(registeredHandlerServes(registration, PROVIMUX_STREAM_API, false), true);
});

test("pi-provimux's own stream is refused before any send, never unpinned: an unpinned account (Devin, Gemini, Codex over WebSockets), a handler pi-provimux does not vouch for, a gateway that pins no Responses, a rebind, an account change", (t) => {
	const reasonOf = (
		options: Partial<FakeBridgeOptions>,
		modelId: string,
		proven: ProvenAnswer | undefined,
		routes?: Record<string, ModelRouteView>,
	) => {
		const { controller } = connect(t, { ...options, ...(routes ? { routes } : {}) }, { [modelId]: proven });
		const eligibility = controller.eligibility(model(modelId));
		assert.equal(eligibility.mode, "guarded_responses", `${modelId}: ${JSON.stringify(eligibility)}`);
		assert.ok("ok" in eligibility && !eligibility.ok, JSON.stringify(eligibility));
		return eligibility.reason;
	};
	const unpinned = (who: string) => `${REFUSED.accountUnpinned} (${who})`;
	const solRoute = (listed: Listed) => ({ [SOL.id]: routeOf(SOL.id, PROVIMUX_STREAM_API, listed) });

	// Accounts the gateway lists with no Responses pin: after an answer and before any.
	assert.equal(
		reasonOf(VOUCHED, ASTRA.id, provenOf(ASTRA.id, devinOauth)),
		unpinned(`${DEVIN}, devin oauth: its keeper-pin lists no format`),
	);
	assert.equal(
		reasonOf(VOUCHED, ASTRA.id, undefined),
		unpinned(`${DEVIN}, devin oauth: its keeper-pin lists no format`),
	);
	assert.equal(
		reasonOf(VOUCHED, CARBON.id, provenOf(CARBON.id, geminiKey)),
		unpinned(`${GEMINI}, gemini apikey: its keeper-pin lists no format`),
	);
	const overWebSockets = codexOauth([]);
	assert.equal(
		reasonOf(VOUCHED, SOL.id, provenOf(SOL.id, overWebSockets), solRoute(overWebSockets)),
		unpinned(`${CODEX}, codex oauth: its keeper-pin lists no format`),
		"a codex/oauth account the gateway reaches over WebSockets",
	);
	const messagesOnly = codexOauth(["messages"]);
	assert.equal(
		reasonOf(VOUCHED, SOL.id, provenOf(SOL.id, messagesOnly), solRoute(messagesOnly)),
		unpinned(`${CODEX}, codex oauth: its keeper-pin lists messages`),
	);
	// A pinned account before its first answer: waits for one (transient).
	assert.equal(
		reasonOf(VOUCHED, SOL.id, undefined),
		"no confirmed ordinary Provimux answer establishes a keeper pin for this model",
	);
	// A pi-provimux that vouches for no API, or for another API only: its handler is not this extension's to trust.
	const proven = provenOf(SOL.id, codexOauth(["responses"]));
	for (const supported of [[], ["openai-responses"]]) {
		const options = { ...VOUCHED, keeperFetchSupportedApis: supported };
		assert.equal(reasonOf(options, SOL.id, proven), REFUSED.registeredHandler, JSON.stringify(supported));
	}
	// A gateway that pins no Responses: never unpinned_responses here.
	for (const formats of [["messages"] as const, [] as const]) {
		const options = { ...VOUCHED, keeperPinFormats: formats };
		assert.equal(reasonOf(options, SOL.id, proven), REFUSED.streamUnpinned, JSON.stringify(formats));
	}
	// While rebinding pi-provimux vouches for nothing (the gate refuses first, as the gateway is unconfirmed).
	assert.equal(reasonOf({ ...VOUCHED, rebindPending: true }, SOL.id, proven), REFUSED.registeredHandler);
	// The answer came from another account than the one the gateway lists.
	assert.match(
		reasonOf(VOUCHED, SOL.id, { ...proven, account: OTHER }),
		/the account that answered is not uniquely listed/,
	);
});

test("Claude Messages and OpenAI Responses: an account's own keeper-pin list holds", (t) => {
	const cases: [string, string, readonly KeeperPinFormat[], boolean][] = [
		["openai-responses", "openai/gpt-6.1-sol", ["responses"], true],
		["openai-responses", "openai/gpt-6.1-sol", ["messages", "responses"], true],
		["openai-responses", "openai/gpt-6.1-sol", ["messages"], false],
		["openai-responses", "openai/gpt-6.1-sol", [], false],
		["anthropic-messages", "anthropic/claude-opus-5-5", ["messages"], true],
		["anthropic-messages", "anthropic/claude-opus-5-5", ["responses"], false],
		["anthropic-messages", "anthropic/claude-opus-5-5", [], false],
	];
	for (const [api, ref, keeperPin, pins] of cases) {
		const label = `${api}, keeper-pin ${JSON.stringify(keeperPin)}`;
		const modelId = ref.slice(ref.indexOf("/") + 1);
		const listed: Listed = {
			marker: CODEX,
			provider: api === "anthropic-messages" ? "claude" : "codex",
			kind: "apikey",
			ref: ref as R.Ref,
			billing: "per_use",
			keeperPin,
		};
		const format = api === "anthropic-messages" ? "messages" : "responses";
		const { controller } = connect(
			t,
			{ keeperPinFormats: ["messages", "responses"], routes: { [modelId]: routeOf(modelId, api, listed) } },
			{ [modelId]: provenOf(modelId, listed) },
		);
		const eligibility = controller.eligibility(model(modelId, api));
		assert.equal(eligibility.mode, `guarded_${format}`, label);
		assert.equal("ok" in eligibility && eligibility.ok, pins, `${label}: ${JSON.stringify(eligibility)}`);
		if ("ok" in eligibility && !eligibility.ok)
			assert.ok(eligibility.reason.startsWith(REFUSED.accountUnpinned), label);
	}
	// OpenAI Responses through a gateway that pins no Responses stays unpinned; pi-provimux's stream does not.
	const { controller } = connect(t, { keeperPinFormats: ["messages"] });
	assert.deepEqual(controller.eligibility(model("gpt-6.1-sol", "openai-responses")), { mode: "unpinned_responses" });
});

test("pi-provimux's handler is trusted only through the bridge serving the model, connected and settled, that lists its API", (t) => {
	const { controller, host, bridge } = connect(t, VOUCHED);
	assert.equal(controller.sendsKeeperFetch(model(SOL.id)), true);
	assert.equal(controller.sendsKeeperFetch(model(SOL.id, PROVIMUX_STREAM_API, "other")), false, "another provider");
	assert.equal(controller.sendsKeeperFetch(model(SOL.id, "openai-responses")), false, "an API it does not list");
	host.setRebindPending(true);
	assert.deepEqual(bridge.getCapabilities()?.keeperFetchSupportedApis, [], "blanked while rebinding");
	assert.equal(controller.sendsKeeperFetch(model(SOL.id)), false, "rebinding");
	host.setRebindPending(false);
	assert.equal(controller.sendsKeeperFetch(model(SOL.id)), true);
	controller.disposeAll();
	assert.equal(controller.sendsKeeperFetch(model(SOL.id)), false, "disposed");
	const unvouched = connect(t, { keeperPinFormats: ["messages", "responses"], keeperFetchSupportedApis: [] });
	assert.equal(unvouched.controller.sendsKeeperFetch(model(SOL.id)), false, "a pi-provimux that vouches for none");
});

test("a pinned send through pi-provimux's own stream leaves once, to the keeper route, as Pi's Codex adapter sends it over HTTP, and settles on the plan's receipt", async (t) => {
	const { host, controller } = connect(t, VOUCHED, { [SOL.id]: provenOf(SOL.id, codexOauth(["responses"])) });
	const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const baseFetch = (async (input: string, init: RequestInit) => {
		sent.push({ url: input, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
		return new Response("{}", { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	const handle = controller.prepareGuarded({
		model: model(SOL.id),
		sessionId: "sess-1",
		baseFetch,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	assert.deepEqual(
		host.registeredFetches.map((r) => [r.mode, r.active]),
		[["guarded_responses", true]],
	);
	const response = await handle.fetch(CODEX_PATH, {
		method: "POST",
		headers: codexHeaders(),
		body: JSON.stringify(codexBody()),
	});
	assert.equal(response.status, 200);
	assert.equal(sent.length, 1);
	const [request] = sent;
	assert.equal(request!.url, KEEPER_URL, "rewritten from /backend-api/codex/responses");
	assert.equal(request!.headers.get(KEEPER_PIN_HEADER), `${CODEX}; entry="${SOL.ref}"`, "no lifetime of its own");
	for (const [name, value] of Object.entries(codexHeaders()))
		assert.equal(request!.headers.get(name), value, `${name} kept`);
	assert.equal(request!.headers.get("content-encoding"), null);
	assert.deepEqual(request!.body, codexBody(), "the body as built, plain JSON");

	const ended = { stopReason: "stop" as const, errorMessage: undefined };
	host.emitKeeperOutcome({ modelId: SOL.id, account: CODEX, entry: SOL.ref, billingMode: "included" });
	assert.deepEqual(handle.verifyReceipt(ended, false), { ok: true, marker: CODEX });
	handle.release();

	// A receipt on another billing (the plan's account moved to usage credits) or account fails closed.
	const pin = { marker: CODEX, entry: SOL.ref, billingMode: "included" };
	const outcome = (account: string, billing: string) =>
		({
			kind: "attributed",
			operation: "keeper_paid",
			receipt: { ...provenOf(SOL.id, codexOauth(["responses"])).receipt, account, billing_mode: billing },
		}) as never;
	const flipped = verifyKeeperOutcome(ended, false, outcome(CODEX, "per_use"), pin);
	assert.ok(
		!flipped.ok && /billing mode \(per_use\) did not match the quoted billing mode \(included\)/.test(flipped.reason),
	);
	const moved = verifyKeeperOutcome(ended, false, outcome(OTHER, "included"), pin);
	assert.ok(!moved.ok && /did not match pinned account/.test(moved.reason));
});

test("a compressed body (pi-ai's Codex zstd) never leaves: with its header or without, nor a plain one labelled compressed", async (t) => {
	const { controller } = connect(t, VOUCHED, { [SOL.id]: provenOf(SOL.id, codexOauth(["responses"])) });
	let hits = 0;
	const baseFetch = (async () => {
		hits++;
		return new Response("{}");
	}) as unknown as typeof fetch;
	const plain = JSON.stringify(codexBody());
	const compressed = new Uint8Array(zstdCompressSync(plain));
	const zstd = codexHeaders({ "content-encoding": "zstd" });
	for (const [label, headers, body, code] of [
		["compressed, with Content-Encoding: zstd", zstd, compressed, "invalid_body"],
		["compressed bytes alone", codexHeaders(), compressed, "invalid_body"],
		["plain JSON labelled zstd", zstd, plain, "invalid_headers"],
	] as const) {
		const handle = controller.prepareGuarded({
			model: model(SOL.id),
			sessionId: "sess-1",
			baseFetch,
			beforeSend: () => ({ ok: true, quote: QUOTE }),
		});
		await assert.rejects(
			() => handle.fetch(CODEX_PATH, { method: "POST", headers, body }),
			(error: unknown) => error instanceof KeeperPinError && error.code === code,
			label,
		);
		assert.equal(handle.outcome().sent, false, label);
		handle.release();
	}
	assert.equal(hits, 0, "nothing left");
});

test("a Codex login's pin never states a lifetime: a request that carries prompt_cache_options, which the gateway does not send there, never leaves", async (t) => {
	const { controller } = connect(t, VOUCHED, { [SOL.id]: provenOf(SOL.id, codexOauth(["responses"])) });
	let hits = 0;
	const baseFetch = (async () => {
		hits++;
		return new Response("{}");
	}) as unknown as typeof fetch;
	const quote = { ...QUOTE, lifetime: { value: "24h", seconds: 86_400 } };
	const handle = controller.prepareGuarded({
		model: model(SOL.id),
		sessionId: "sess-1",
		baseFetch,
		beforeSend: () => ({ ok: true, quote }),
	});
	await assert.rejects(
		() =>
			handle.fetch(CODEX_PATH, {
				method: "POST",
				headers: codexHeaders(),
				body: JSON.stringify({ ...codexBody(), prompt_cache_options: { ttl: "24h" } }),
			}),
		(error: unknown) =>
			error instanceof KeeperPinError &&
			error.code === "ineligible" &&
			/a Codex login sends no prompt_cache_options upstream/.test(error.message),
	);
	assert.equal(handle.outcome().sent, false);
	handle.release();
	assert.equal(hits, 0, "nothing left");
	// Elsewhere (OpenAI Responses through Provimux) the same ttl, quoted, is the pin's lifetime.
	assert.deepEqual(deriveResponsesPinCache({ prompt_cache_options: { ttl: "24h" } }, quote), {
		ok: true,
		cache: "24h",
	});
	assert.deepEqual(deriveResponsesPinCache({}, quote, true), { ok: true, cache: null });
});

test("the route's account stops being pinned, or pi-provimux stops vouching for its stream, between prepare and send: nothing leaves, nothing is registered", async (t) => {
	const { host, hostOptions, controller } = connect(t, VOUCHED, {
		[SOL.id]: provenOf(SOL.id, codexOauth(["responses"])),
	});
	let hits = 0;
	const baseFetch = (async () => {
		hits++;
		return new Response("{}");
	}) as unknown as typeof fetch;
	const handle = controller.prepareGuarded({
		model: model(SOL.id),
		sessionId: "sess-1",
		baseFetch,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	assert.equal(handle.outcome().registered, true);
	// The gateway now reaches the account over WebSockets: it lists no pin for it.
	host.setRoutes({ [SOL.id]: routeOf(SOL.id, PROVIMUX_STREAM_API, codexOauth([])) });
	await assert.rejects(
		() => handle.fetch(CODEX_PATH, { method: "POST", headers: codexHeaders(), body: JSON.stringify(codexBody()) }),
		(error: unknown) =>
			error instanceof KeeperPinError &&
			error.code === "ineligible" &&
			error.message.startsWith(REFUSED.accountUnpinned),
	);
	handle.release();
	assert.equal(hits, 0);

	host.setRoutes({ [SOL.id]: routeOf(SOL.id, PROVIMUX_STREAM_API, codexOauth(["responses"])) });
	const later = controller.createUnregisteredGuardedFetch({
		model: model(SOL.id),
		sessionId: "sess-1",
		baseFetch,
		beforeSend: () => ({ ok: true, quote: QUOTE }),
	});
	hostOptions.keeperFetchSupportedApis = [];
	assert.equal(later.register(), false, "an unvouched stream is never registered");
	assert.equal(host.registeredFetches.length, 1, "only the first permit was ever registered");
	await assert.rejects(
		() => later.fetch(CODEX_PATH, { method: "POST", headers: codexHeaders(), body: JSON.stringify(codexBody()) }),
		(error: unknown) => error instanceof KeeperPinError && error.code === "unregistered",
	);
	assert.equal(hits, 0, "nothing left");
});

test("direct Codex (openai-codex-responses) is never pinned or sent, through Provimux or not", (t) => {
	const { controller } = connect(t, VOUCHED);
	for (const provider of ["openai-codex", "provimux"]) {
		const codex = model(SOL.id, "openai-codex-responses", provider);
		assert.deepEqual(controller.eligibility(codex), { mode: "none" }, provider);
		assert.equal(controller.pinsAtSend(codex), false, provider);
		assert.equal(controller.sendsKeeperFetch(codex), false, provider);
	}
});
