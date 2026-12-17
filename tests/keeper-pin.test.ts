// Comprehensive keeper-pin (PCKC-05) acceptance matrix:
// - Wire format / parse parity with Provimux v8.1.15-pmx.2 keeperpin.Parse
// - Two equal-priority synthetic Claude logins (A, B) + fallback API key (K)
// - HTTP 200 on matching marker/entry/cache (explicit 1h, cloaked 1h via block_ttls, explicit 5m, implicit 5m)
// - HTTP 412 (provimux_keeper_pin_refused) on marker/entry/cache mismatch & post-restart (0 fallback to K / /v1/messages)
// - Upstream lookalike HTTP 412 treated as attempted (not zero-cost)
// - HTTP 400 on malformed pin & upstream 400 (clean non-fatal refusals, 0 fallback to K)
// - Pooled / multi-model alias refusal (expected: null, multi-entry answered, mismatched expected, multi-model rows)
// - unattributed_ordinary, rebindPending, builtin_warm isolation, session_tree / model_select clearing
// - Redirect rejection (307/308 on real loopback server & mock fetch, 0 hits at redirect target)
// - One-shot fetch permit reuse rejection (direct + Pi 1.8 strict-tools 400 retry loop)
// - Unregistered guarded send blocked locally with 0 upstream requests
// - Pi 1.8 native onProviderStreamEvent terminal receipt consumption (heartbeats, missing/wrong/dup/post-stop/EOF)
// - Cross-hook summary veto deduplication (veto, trigger/account/trace changes, concurrent hooks, pre-fetch release, /reload)
// - Eligible Provimux HTTP Responses "unpinned_responses" warming preserved
// - Clean unregister in finally (on success, error, abort) and on session_shutdown
// - cache_warming_decision ownership alongside Pi's default idle warmer
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient, type ModelRouteView } from "../bridge-client.ts";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import {
	classifyKeeperHttpError,
	deriveKeeperPinCache,
	extractMessageReceipt,
	formatKeeperPinHeader,
	isSingleModelRoute,
	KEEPER_PIN_HEADER,
	KEEPER_PIN_PATH,
	KEEPER_PIN_REFUSAL_TYPE,
	KeeperPinController,
	KeeperPinError,
	parseKeeperPinHeader,
	rewriteGuardedUrl,
	summaryAttemptKey,
} from "../keeper-pin.ts";
import * as R from "../readings/index.ts";
import { getProfileRuntime } from "../runtime.ts";
import type { ProvenAnswer } from "../state-types.ts";
import {
	ANTHROPIC_RETENTION,
	catalogOf,
	createFakeProvimuxBridge,
	OPENAI_RETENTION,
	summary,
	writeStore,
	store,
} from "./data-fixture.ts";

const MARKER_A = "a.cnbuzzq6mmcjmwemnzya";
const MARKER_B = "a.cnbuzzq6mmcjmwemnzyb";
const MARKER_K = "s.kkkkkkkkkkkkkkkkkkkk";
const SUB_ENTRY = "claude-subscription/claude-sonnet-4-6" as R.Ref;
const KEY_ENTRY = "anthropic/claude-sonnet-4-6" as R.Ref;
const OPUS_ENTRY = "claude-subscription/claude-opus-4-6" as R.Ref;
const OPENAI_ENTRY = "openai/gpt-6-astra" as R.Ref;
const MODEL_ID = "claude-sonnet-4-6";
const REFUSAL_BODY = JSON.stringify({
	type: "error",
	error: { type: KEEPER_PIN_REFUSAL_TYPE, message: "The requested account cannot serve this conversation." },
});
const BAD_PIN_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "invalid_request_error",
		message: "Expected one valid X-Provimux-Keeper-Pin on the keeper Messages route.",
	},
});
const API_KEY = "pmx-test-caller-key";
const flush = () => new Promise<void>((r) => setImmediate(r));

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function makeBus() {
	const handlers = new Map<string, Set<(d: unknown) => void>>();
	return {
		on(ch: string, fn: (d: unknown) => void) {
			const set = handlers.get(ch) ?? new Set();
			set.add(fn);
			handlers.set(ch, set);
			return () => {
				set.delete(fn);
			};
		},
		emit(ch: string, d: unknown) {
			for (const fn of [...(handlers.get(ch) ?? [])]) fn(d);
		},
	};
}

function makeCatalog() {
	const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
	const readings = [
		summary(SUB_ENTRY, {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost,
			longWrite: 6,
			access: "subscription",
			billing: "reference",
			priceFrom: KEY_ENTRY,
			retention: ANTHROPIC_RETENTION,
			piRef: null,
		}),
		summary(KEY_ENTRY, {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost,
			longWrite: 6,
			access: "api",
			billing: "per_use",
			retention: ANTHROPIC_RETENTION,
			piRef: null,
		}),
		summary(OPUS_ENTRY, {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
			longWrite: 30,
			access: "subscription",
			billing: "reference",
			priceFrom: "anthropic/claude-opus-4-6",
			retention: ANTHROPIC_RETENTION,
			piRef: null,
		}),
		summary(OPENAI_ENTRY, {
			window: 400_000,
			maxOutput: 32_000,
			short: 1800,
			long: 43_200,
			cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 10 },
			retention: OPENAI_RETENTION,
			piRef: null,
		}),
	];
	return { catalog: catalogOf(readings), disk: store(readings) };
}

function poolRoute(
	opts: { subAdds?: { "cache.retention"?: "5m" | "1h" } | null; keyPriority?: number } = {},
): ModelRouteView {
	const subAdds = opts.subAdds === undefined ? { "cache.retention": "1h" as const } : opts.subAdds;
	return {
		modelId: MODEL_ID,
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [
			{
				provider: "claude",
				kind: "oauth",
				priority: -13,
				host: "api.anthropic.com",
				forecast: {
					gateway_protocol: 3,
					account: MARKER_A,
					model: MODEL_ID,
					answered: [SUB_ENTRY],
					expected: SUB_ENTRY,
					adds: subAdds,
					billing_mode: "included",
				},
			},
			{
				provider: "claude",
				kind: "oauth",
				priority: -13,
				host: "api.anthropic.com",
				forecast: {
					gateway_protocol: 3,
					account: MARKER_B,
					model: MODEL_ID,
					answered: [SUB_ENTRY],
					expected: SUB_ENTRY,
					adds: subAdds,
					billing_mode: "included",
				},
			},
			{
				provider: "claude",
				kind: "apikey",
				priority: opts.keyPriority ?? -13,
				host: "api.anthropic.com",
				forecast: {
					gateway_protocol: 3,
					account: MARKER_K,
					model: MODEL_ID,
					answered: [KEY_ENTRY],
					expected: KEY_ENTRY,
					adds: {},
					billing_mode: null,
				},
			},
		],
	};
}

function sseAnthropic(
	opts: {
		marker?: string | null;
		read?: number;
		write?: number;
		oneHour?: number;
		text?: string;
		stopReason?: string;
		heartbeat?: boolean;
		duplicateStop?: boolean;
		errorAfterStop?: boolean;
		errorAfterHeartbeat?: boolean;
		truncateBeforeStop?: boolean;
		/** `provimux_billing_mode` on `message_stop` (undefined: not stamped, as an older gateway). */
		billingMode?: string | null;
	} = {},
): string {
	const read = opts.read ?? 200_000;
	const write = opts.write ?? 0;
	const oneHour = opts.oneHour ?? 0;
	const parts: string[] = [];
	if (opts.heartbeat) {
		parts.push(": keep-alive\n\n");
		parts.push(`event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`);
	}
	if (opts.errorAfterHeartbeat) {
		parts.push(
			`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "upstream died after heartbeat" } })}\n\n`,
		);
		return parts.join("");
	}
	const evs: Array<{ name: string; data: unknown }> = [
		{
			name: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: MODEL_ID,
					content: [],
					usage: {
						input_tokens: 4,
						output_tokens: 1,
						cache_read_input_tokens: read,
						cache_creation_input_tokens: write,
						cache_creation: { ephemeral_5m_input_tokens: write - oneHour, ephemeral_1h_input_tokens: oneHour },
					},
				},
			},
		},
		{
			name: "content_block_start",
			data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		},
		{
			name: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: opts.text ?? "Summary checkpoint." },
			},
		},
		{ name: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{
			name: "message_delta",
			data: {
				type: "message_delta",
				delta: { stop_reason: opts.stopReason ?? "end_turn" },
				usage: { output_tokens: opts.text ? 20 : 1 },
			},
		},
	];
	if (!opts.truncateBeforeStop) {
		const stopObj: Record<string, unknown> = { type: "message_stop" };
		if (opts.marker !== null && opts.marker !== undefined) stopObj.provimux_account = opts.marker;
		if (opts.billingMode !== undefined) stopObj.provimux_billing_mode = opts.billingMode;
		evs.push({ name: "message_stop", data: stopObj });
		if (opts.duplicateStop) evs.push({ name: "message_stop", data: stopObj });
		if (opts.errorAfterStop) {
			evs.push({
				name: "error",
				data: { type: "error", error: { type: "overloaded_error", message: "late error after stop" } },
			});
		}
	}
	for (const e of evs) parts.push(`event: ${e.name}\ndata: ${JSON.stringify(e.data)}\n\n`);
	return parts.join("");
}

interface RecordedReq {
	method: string;
	url: string;
	path: string;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

interface GatewayRow {
	marker: string;
	entry: string;
	retention: "5m" | "1h";
	explicit: boolean;
	sessionId: string;
	callerKey: string;
	model: string;
	coolingDown?: boolean;
}

/** Real loopback HTTP server modeling Provimux v8.1.15-pmx.2 `/v1/provimux/keeper/messages` + redirect peer. */
async function startFakeGateway() {
	const keeperReqs: RecordedReq[] = [];
	const ordinaryReqs: RecordedReq[] = [];
	const billedAccounts: string[] = [];
	const rows = new Map<string, GatewayRow>();
	let nextOverride: ((req: RecordedReq, res: ServerResponse) => boolean) | undefined;

	const keyOf = (caller: string, session: string, model: string) => `${caller}\0${session}\0${model}`;
	const readBody = (req: IncomingMessage) =>
		new Promise<string>((resolve, reject) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(Buffer.from(c)));
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});

	const server = createServer(async (req, res) => {
		const rawUrl = req.url ?? "/";
		const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
		const body = await readBody(req);
		const rec: RecordedReq = {
			method: req.method ?? "GET",
			url: rawUrl,
			path: parsedUrl.pathname,
			headers: { ...req.headers },
			body,
		};
		if (nextOverride?.(rec, res)) return;
		if (parsedUrl.pathname === "/v1/messages") {
			ordinaryReqs.push(rec);
			if (req.headers["x-provimux-keeper-pin"] !== undefined) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(BAD_PIN_BODY);
				return;
			}
			billedAccounts.push(MARKER_K);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sseAnthropic({ marker: null }));
			return;
		}
		if (parsedUrl.pathname === KEEPER_PIN_PATH) {
			keeperReqs.push(rec);
			const rawPin = req.headers["x-provimux-keeper-pin"];
			const pinVals = rawPin === undefined ? [] : Array.isArray(rawPin) ? rawPin : [rawPin];
			const quote = parseKeeperPinHeader(pinVals);
			if (!quote) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(BAD_PIN_BODY);
				return;
			}
			const auth = String(req.headers.authorization ?? "");
			const xKey = String(req.headers["x-api-key"] ?? "");
			const caller = auth.startsWith("Bearer ") ? auth.slice(7) : xKey;
			const session = String(
				req.headers["x-claude-code-session-id"] ??
					req.headers["x-session-affinity"] ??
					req.headers["x-session-id"] ??
					"",
			);
			let parsedBody: Any;
			try {
				parsedBody = JSON.parse(body);
			} catch {
				parsedBody = {};
			}
			const row = rows.get(keyOf(caller, session, String(parsedBody.model ?? "")));
			// Exact match to provimux_keeper_pin.go:274-286
			const cacheOk = row
				? quote.cache === null
					? row.retention === "5m" && !row.explicit
					: row.retention === quote.cache
				: false;
			if (!row || row.coolingDown || row.marker !== quote.marker || row.entry !== quote.entry || !cacheOk) {
				res.writeHead(412, { "content-type": "application/json" });
				res.end(REFUSAL_BODY);
				return;
			}
			billedAccounts.push(row.marker);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(
				sseAnthropic({
					marker: row.marker,
					heartbeat: true,
					stopReason: parsedBody.max_tokens === 1 ? "max_tokens" : "end_turn",
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		keeperReqs,
		ordinaryReqs,
		billedAccounts,
		seedRow: (row: GatewayRow) => rows.set(keyOf(row.callerKey, row.sessionId, row.model), row),
		restart: () => rows.clear(),
		setOverride: (fn: typeof nextOverride) => {
			nextOverride = fn;
		},
		close: () => {
			server.closeAllConnections();
			return new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
		},
	};
}

function makeModel(origin: string, over: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: MODEL_ID,
		name: "Claude Sonnet 4.6",
		api: "anthropic-messages",
		provider: "provimux",
		baseUrl: origin,
		reasoning: false,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		...over,
	};
}

function makeProven(
	over: Partial<ProvenAnswer> & { blockTtls?: readonly ("5m" | "1h" | null)[] | null } = {},
): ProvenAnswer {
	const account = over.account ?? MARKER_B;
	const entry = over.entry === undefined ? SUB_ENTRY : over.entry;
	return {
		modelKey: `provimux/${MODEL_ID}`,
		account,
		entry,
		billingMode: over.billingMode === undefined ? "included" : over.billingMode,
		completedAt: "2026-12-06T12:00:00.000Z",
		upstreams: [
			{ provider: "claude", subscription: true, entry, account, billingMode: over.billingMode ?? "included" },
		],
		receipt: over.receipt ?? {
			gateway_protocol: 3,
			request_id: "r1",
			attempt_id: "a1",
			account,
			entry,
			api: "messages",
			billing_mode: over.billingMode ?? "included",
			block_ttls: over.blockTtls === undefined ? ["1h"] : over.blockTtls,
			write_tokens: null,
		},
	};
}

test("wire header format/parse matches Provimux v8.1.15-pmx.2 keeperpin.Parse strictly", () => {
	const h1 = formatKeeperPinHeader({ marker: MARKER_A, entry: SUB_ENTRY, cache: "1h" });
	assert.equal(h1, `${MARKER_A}; entry="claude-subscription/claude-sonnet-4-6"; cache="1h"`);
	assert.deepEqual(parseKeeperPinHeader([h1!]), { marker: MARKER_A, entry: SUB_ENTRY, cache: "1h" });

	const hImplicit = formatKeeperPinHeader({ marker: MARKER_K, entry: KEY_ENTRY, cache: null });
	assert.equal(hImplicit, `${MARKER_K}; entry="anthropic/claude-sonnet-4-6"`);
	assert.deepEqual(parseKeeperPinHeader([hImplicit!]), { marker: MARKER_K, entry: KEY_ENTRY, cache: null });

	const hEsc = formatKeeperPinHeader({ marker: MARKER_A, entry: 'acme/m"x\\y', cache: "5m" });
	assert.equal(parseKeeperPinHeader([hEsc!])?.entry, 'acme/m"x\\y');

	// Invalid inputs rejected
	assert.equal(formatKeeperPinHeader({ marker: "x.invalid", entry: SUB_ENTRY, cache: "1h" }), null);
	assert.equal(formatKeeperPinHeader({ marker: "a.short", entry: SUB_ENTRY, cache: "1h" }), null);
	assert.equal(formatKeeperPinHeader({ marker: MARKER_A, entry: "", cache: "1h" }), null);
	assert.equal(formatKeeperPinHeader({ marker: MARKER_A, entry: "bad\nline", cache: "1h" }), null);
	assert.equal(parseKeeperPinHeader([]), null);
	assert.equal(parseKeeperPinHeader([h1!, h1!]), null); // duplicate header lines
	assert.equal(parseKeeperPinHeader([`${MARKER_A}; entry="${SUB_ENTRY}"; entry="${SUB_ENTRY}"`]), null);
	assert.equal(parseKeeperPinHeader([`${MARKER_A}; entry="${SUB_ENTRY}"; extra="1"`]), null);
	assert.equal(parseKeeperPinHeader([`${MARKER_A}; cache="1h"`]), null);
	assert.equal(parseKeeperPinHeader([`${MARKER_A}; entry="${SUB_ENTRY}"; cache="24h"`]), null);
	assert.equal(parseKeeperPinHeader([`${MARKER_A}; entry=""`]), null);

	// URL rewrite preserves query + base prefix and rejects cross-origin / non-Messages paths
	assert.equal(
		rewriteGuardedUrl(
			"http://127.0.0.1:8787/proxy/v1/messages?beta=true",
			"http://127.0.0.1:8787/proxy/v1/provimux/keeper/messages",
		),
		"http://127.0.0.1:8787/proxy/v1/provimux/keeper/messages?beta=true",
	);
	assert.equal(
		rewriteGuardedUrl("http://evil.example/v1/messages", "http://127.0.0.1:8787/v1/provimux/keeper/messages"),
		null,
	);
	assert.equal(
		rewriteGuardedUrl(
			"http://127.0.0.1:8787/v1/messages/count_tokens",
			"http://127.0.0.1:8787/v1/provimux/keeper/messages",
		),
		null,
	);
	assert.equal(
		rewriteGuardedUrl("http://127.0.0.1:8787/v1/responses", "http://127.0.0.1:8787/v1/provimux/keeper/messages"),
		null,
	);

	// Non-streaming JSON receipt extraction
	assert.equal(extractMessageReceipt({ type: "message", provimux_account: MARKER_B }), MARKER_B);
	assert.equal(extractMessageReceipt({ type: "message", provimux_account: "bad" }), null);
	assert.equal(extractMessageReceipt({ type: "message" }), null);
	assert.equal(extractMessageReceipt(null), null);

	// HTTP 412 lookalike vs reserved refusal & HTTP 400 malformed pin vs upstream 400
	assert.deepEqual(classifyKeeperHttpError(412, REFUSAL_BODY), {
		refusal: true,
		zeroCost: true,
		kind: "pin_refused_412",
		message: "The requested account cannot serve this conversation.",
	});
	assert.equal(
		classifyKeeperHttpError(412, JSON.stringify({ type: "error", error: { type: "upstream_412", message: "fake" } }))
			.zeroCost,
		false,
	);
	assert.equal(
		classifyKeeperHttpError(412, JSON.stringify({ type: "error", error: { type: "upstream_412", message: "fake" } }))
			.refusal,
		false,
	);
	assert.equal(classifyKeeperHttpError(400, BAD_PIN_BODY).zeroCost, true);
	assert.equal(classifyKeeperHttpError(400, BAD_PIN_BODY).refusal, true);
	const upstream400 = classifyKeeperHttpError(
		400,
		JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "too many strict tools" } }),
	);
	assert.equal(upstream400.refusal, true);
	assert.equal(upstream400.zeroCost, false);
});

test("MANDATORY (unregistered guarded send): blocked locally with 0 upstream network requests", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-unreg-"));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	const bus = makeBus();
	const pi = { events: bus } as unknown as ExtensionAPI;
	const bridge = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dir) });
	const host = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		routes: { [MODEL_ID]: poolRoute() },
		rootOrigin: "http://127.0.0.1:9999",
		authHeader: `Bearer ${API_KEY}`,
	});
	t.after(() => {
		bridge.dispose();
		host.dispose();
	});
	bridge.register();

	const proven = makeProven({ account: MARKER_B, entry: SUB_ENTRY, blockTtls: ["1h"] });
	const controller = new KeeperPinController(bridge, () => proven);
	const model = makeModel("http://127.0.0.1:9999");
	let networkHits = 0;
	const spyFetch: typeof fetch = async () => {
		networkHits++;
		return new Response("should never reach network");
	};
	const validBody = JSON.stringify({
		model: MODEL_ID,
		max_tokens: 1,
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
		messages: [{ role: "user", content: "hi" }],
	});
	const dummyQuote = {
		kind: "refresh" as const,
		entry: SUB_ENTRY,
		marker: MARKER_B,
		serviceTier: null,
		lifetime: { value: "1h", seconds: 3600 },
		price: { input: 3, output: 15, cache_read: 0.3, cache_write: 6 },
		size: 100_000,
		window: 1_000_000,
		max_output: 64_000,
		expected: 0.03,
	};

	// 1. Unregistered handle (register() NOT called -> not passed to bridge.registerKeeperFetch)
	const unreg = controller.createUnregisteredGuardedFetch({
		model,
		sessionId: "sess-1",
		baseFetch: spyFetch,
		beforeSend: () => ({ ok: true, quote: dummyQuote }),
	});
	assert.equal(host.registeredFetches.length, 0);
	assert.equal(controller.isRegisteredFetch(unreg.fetch), false);
	await assert.rejects(
		() => unreg.fetch("http://127.0.0.1:9999/v1/messages", { method: "POST", body: validBody }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	assert.equal(networkHits, 0);
	assert.equal(unreg.outcome().sent, false);
	assert.equal(unreg.outcome().blockedCode, "unregistered");

	// 2. Direct call to /v1/provimux/keeper/messages or carrying X-Provimux-Keeper-Pin through guardUnregistered
	const guardedRaw = controller.guardUnregistered(spyFetch);
	await assert.rejects(
		() => guardedRaw(`http://127.0.0.1:9999${KEEPER_PIN_PATH}`, { method: "POST", body: validBody }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	await assert.rejects(
		() =>
			guardedRaw("http://127.0.0.1:9999/v1/messages", {
				method: "POST",
				headers: { [KEEPER_PIN_HEADER]: `${MARKER_B}; entry="${SUB_ENTRY}"; cache="1h"` },
				body: validBody,
			}),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	assert.equal(networkHits, 0);

	// 3. Calling guarded fetch AFTER release() is also blocked locally with 0 hits
	const released = controller.prepareGuarded({
		model,
		sessionId: "sess-1",
		baseFetch: spyFetch,
		beforeSend: () => ({ ok: true, quote: dummyQuote }),
	});
	assert.equal(host.registeredFetches.at(-1)?.active, true);
	released.release();
	assert.equal(host.registeredFetches.at(-1)?.active, false);
	await assert.rejects(
		() => released.fetch("http://127.0.0.1:9999/v1/messages", { method: "POST", body: validBody }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	assert.equal(networkHits, 0);

	// 4. Calling prepareGuarded while rebindPending refuses registration and blocks fetch locally
	host.setRebindPending(true);
	const whileRebind = controller.prepareGuarded({
		model,
		sessionId: "sess-1",
		baseFetch: spyFetch,
		beforeSend: () => ({ ok: true, quote: dummyQuote }),
	});
	assert.equal(whileRebind.outcome().registered, false);
	await assert.rejects(
		() => whileRebind.fetch("http://127.0.0.1:9999/v1/messages", { method: "POST", body: validBody }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	assert.equal(networkHits, 0);
	host.setRebindPending(false);

	// 5. After disposeAll() (session_shutdown), previously registered permit is revoked & unregistered
	const openHandle = controller.prepareGuarded({
		model,
		sessionId: "sess-1",
		baseFetch: spyFetch,
		beforeSend: () => ({ ok: true, quote: dummyQuote }),
	});
	const openResp = controller.prepareResponses(spyFetch);
	assert.equal(host.registeredFetches.filter((r) => r.active).length, 2);
	controller.disposeAll();
	assert.equal(host.registeredFetches.filter((r) => r.active).length, 0);
	await assert.rejects(
		() => openHandle.fetch("http://127.0.0.1:9999/v1/messages", { method: "POST", body: validBody }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "unregistered",
	);
	assert.equal(networkHits, 0);
	openResp.release();
});

test("pooled and multi-model aliases are refused locally without sending unpinned requests", () => {
	const proven = makeProven({ account: MARKER_A, entry: SUB_ENTRY });
	// 1. Pooled alias: expected: null (provimux_expected.go:40), even when answered has 1 ref
	const pooledNull = poolRoute();
	(pooledNull.accounts[0] as Any).forecast = {
		...pooledNull.accounts[0]!.forecast,
		expected: null,
		answered: [SUB_ENTRY],
	};
	assert.equal(isSingleModelRoute(pooledNull, proven).ok, false);

	// 2. Answering account served multiple entries under one alias
	const multiAns = poolRoute();
	(multiAns.accounts[0] as Any).forecast = { ...multiAns.accounts[0]!.forecast, answered: [SUB_ENTRY, OPUS_ENTRY] };
	assert.equal(isSingleModelRoute(multiAns, proven).ok, false);

	// 3. Expected entry disagrees with proven ordinary entry
	const remapped = poolRoute();
	(remapped.accounts[0] as Any).forecast = { ...remapped.accounts[0]!.forecast, expected: OPUS_ENTRY };
	assert.equal(isSingleModelRoute(remapped, proven).ok, false);

	// 4. Multi-model alias spanning sonnet on A and opus on B
	const multiModel = poolRoute();
	(multiModel.accounts[1] as Any).forecast = {
		...multiModel.accounts[1]!.forecast,
		expected: OPUS_ENTRY,
		answered: [OPUS_ENTRY],
	};
	assert.equal(isSingleModelRoute(multiModel, proven).ok, false);

	// 5. Same physical model across claude-subscription (A, B) + anthropic (K) IS a single-model route
	assert.equal(isSingleModelRoute(poolRoute(), proven).ok, true);
	assert.equal(isSingleModelRoute(poolRoute(), makeProven({ account: MARKER_K, entry: KEY_ENTRY })).ok, true);
});

test("deriveKeeperPinCache handles cloaked 1h, explicit 1h/5m, implicit 5m, and rejects mismatches/mixed/empty", () => {
	const plainBody = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] };
	const explicit1h = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] };
	const explicit5m = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "5m" } }] };
	const mixedBody = {
		system: [
			{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } },
			{ type: "text", text: "t", cache_control: { type: "ephemeral", ttl: "5m" } },
		],
	};
	const q1h = { lifetime: { value: "1h", seconds: 3600 } };
	const q5m = { lifetime: { value: "5m", seconds: 300 } };
	const qPlanDefaultLong = { lifetime: { value: "claude:plan-default", seconds: 3300 } };

	// Cloaking-injected 1h on plain client marker
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), plainBody, q1h), { ok: true, cache: "1h" });
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), plainBody, qPlanDefaultLong), {
		ok: true,
		cache: "1h",
	});
	// Explicit 1h / 5m
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), explicit1h, q1h), {
		ok: true,
		cache: "1h",
	});
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: ["5m"] }), explicit5m, q5m), {
		ok: true,
		cache: "5m",
	});
	// Implicit 5m: with block_ttls ["5m"] -> cache="5m"; with block_ttls null -> omitted cache (null)
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: ["5m"] }), plainBody, q5m), { ok: true, cache: "5m" });
	assert.deepEqual(deriveKeeperPinCache(makeProven({ blockTtls: null }), plainBody, q5m), { ok: true, cache: null });
	// Rejections
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), plainBody, q5m).ok, false); // quote vs wire mismatch
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: ["5m"] }), explicit1h, q1h).ok, false); // body vs wire mismatch
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: ["5m", "1h"] }), plainBody, q1h).ok, false); // mixed wire
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: [] }), plainBody, q5m).ok, false); // zero wire breakpoints
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: [null] }), plainBody, q5m).ok, false); // unreadable wire
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), mixedBody, q1h).ok, false); // mixed body
	assert.equal(deriveKeeperPinCache(makeProven({ blockTtls: null }), { messages: [] }, q5m).ok, false); // no markers
	assert.equal(
		deriveKeeperPinCache(makeProven({ blockTtls: ["1h"] }), { ...plainBody, service_tier: "bogus" }, q1h).ok,
		false,
	);
});

test("real loopback gateway + Pi 1.8 anthropic-messages adapter: 200 (cloaked 1h & implicit 5m), 412, 400, 307/308 redirect, one-shot permit, strict-tools 400, receipts", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-loop-"));
	const gw = await startFakeGateway();
	const redirHits: string[] = [];
	const redirTarget = createServer((req, res) => {
		redirHits.push(String(req.headers["x-provimux-keeper-pin"] ?? "none"));
		res.writeHead(200);
		res.end("leaked");
	});
	await new Promise<void>((r) => redirTarget.listen(0, "127.0.0.1", () => r()));
	const redirPort = (redirTarget.address() as AddressInfo).port;
	t.after(async () => {
		await gw.close();
		redirTarget.closeAllConnections();
		await new Promise<void>((r) => redirTarget.close(() => r()));
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const bus = makeBus();
	const pi = { events: bus } as unknown as ExtensionAPI;
	const { catalog } = makeCatalog();
	const host = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		catalog,
		routes: { [MODEL_ID]: poolRoute() },
		rootOrigin: gw.origin,
		authHeader: `Bearer ${API_KEY}`,
	});
	const bridge = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dir) });
	t.after(() => {
		bridge.dispose();
		host.dispose();
	});
	bridge.register();

	let currentProven: ProvenAnswer | undefined = makeProven({ account: MARKER_B, entry: SUB_ENTRY, blockTtls: ["1h"] });
	const controller = new KeeperPinController(bridge, () => currentProven);
	const model = makeModel(gw.origin);
	const sessionId = "sess-live-1";
	const subQuote = {
		kind: "refresh" as const,
		entry: SUB_ENTRY,
		marker: MARKER_B,
		serviceTier: null,
		lifetime: { value: "1h", seconds: 3600 },
		price: { input: 3, output: 15, cache_read: 0.3, cache_write: 6 },
		size: 200_000,
		window: 1_000_000,
		max_output: 64_000,
		expected: 0.06,
	};
	const plainBody = {
		model: MODEL_ID,
		max_tokens: 1,
		system: [{ type: "text", text: "You are pi.", cache_control: { type: "ephemeral" } }],
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
	};

	// 1. Cloaked 1h HTTP 200 on B (after transient failover from A) with heartbeat + message_stop receipt
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
	});
	const seenChained: string[] = [];
	const h200 = controller.prepareGuarded({
		model,
		sessionId,
		beforeSend: () => ({ ok: true, quote: subQuote }),
		existingOnProviderStreamEvent: (ev) => {
			if (ev && typeof ev === "object" && "type" in ev) seenChained.push(String((ev as Any).type));
		},
	});
	const res200 = await anthropicStreamSimple(
		model as Model<"anthropic-messages">,
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
		{
			apiKey: API_KEY,
			maxTokens: 1,
			maxRetries: 0,
			sessionId,
			onPayload: () => plainBody,
			onProviderStreamEvent: h200.onProviderStreamEvent,
			fetch: h200.fetch,
		},
	).result();
	h200.release();
	assert.equal(gw.keeperReqs.length, 1);
	assert.equal(gw.ordinaryReqs.length, 0);
	assert.equal(gw.keeperReqs[0]!.headers["x-provimux-keeper-pin"], `${MARKER_B}; entry="${SUB_ENTRY}"; cache="1h"`);
	assert.deepEqual(gw.billedAccounts, [MARKER_B]);
	assert.equal(h200.verifyReceipt(res200, false).ok, true);
	assert.ok(seenChained.includes("message_stop"));
	assert.equal(host.registeredFetches.at(-1)?.active, false, "unregistered after release");

	// 1b. Clean unregister on thrown network error
	const hErr = controller.prepareGuarded({
		model,
		sessionId,
		baseFetch: async () => {
			throw new Error("socket hang up");
		},
		beforeSend: () => ({ ok: true, quote: subQuote }),
	});
	try {
		await assert.rejects(
			() => hErr.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) }),
			/socket hang up/,
		);
	} finally {
		hErr.release();
	}
	assert.equal(host.registeredFetches.at(-1)?.active, false, "unregistered after network error");

	// One-shot permit reuse rejected locally with 0 additional hits
	const hOnce = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
	const r1 = await hOnce.fetch(`${gw.origin}/v1/messages?beta=true`, {
		method: "POST",
		body: JSON.stringify(plainBody),
	});
	assert.equal(r1.status, 200);
	await r1.body?.cancel();
	await assert.rejects(
		() => hOnce.fetch(`${gw.origin}/v1/messages?beta=true`, { method: "POST", body: JSON.stringify(plainBody) }),
		(err: unknown) => err instanceof KeeperPinError && err.code === "permit_reused",
	);
	assert.equal(hOnce.outcome().duplicateBlockedCount, 1);
	assert.equal(gw.keeperReqs.at(-1)!.url, `${KEEPER_PIN_PATH}?beta=true`, "query string preserved");
	hOnce.release();

	// 2. Implicit 5m (block_ttls: null -> omits cache=) HTTP 200 on K when K answered
	currentProven = makeProven({ account: MARKER_K, entry: KEY_ENTRY, billingMode: null, blockTtls: null });
	gw.seedRow({
		marker: MARKER_K,
		entry: KEY_ENTRY,
		retention: "5m",
		explicit: false,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
	});
	const keyQuote = { ...subQuote, entry: KEY_ENTRY, marker: MARKER_K, lifetime: { value: "5m", seconds: 300 } };
	const h5m = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: keyQuote }) });
	const r5m = await h5m.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) });
	assert.equal(r5m.status, 200);
	await r5m.body?.cancel();
	assert.equal(gw.keeperReqs.at(-1)!.headers["x-provimux-keeper-pin"], `${MARKER_K}; entry="${KEY_ENTRY}"`);
	h5m.release();

	// 3. HTTP 412: marker mismatch, entry mismatch, cache mismatch, cooldown, post-restart (0 billed to K!)
	currentProven = makeProven({ account: MARKER_B, entry: SUB_ENTRY, blockTtls: ["1h"] });
	const billedBefore412 = gw.billedAccounts.length;
	for (const setup of [
		() =>
			gw.seedRow({
				marker: MARKER_A,
				entry: SUB_ENTRY,
				retention: "1h",
				explicit: true,
				sessionId,
				callerKey: API_KEY,
				model: MODEL_ID,
			}),
		() =>
			gw.seedRow({
				marker: MARKER_B,
				entry: KEY_ENTRY,
				retention: "1h",
				explicit: true,
				sessionId,
				callerKey: API_KEY,
				model: MODEL_ID,
			}),
		() =>
			gw.seedRow({
				marker: MARKER_B,
				entry: SUB_ENTRY,
				retention: "5m",
				explicit: false,
				sessionId,
				callerKey: API_KEY,
				model: MODEL_ID,
			}),
		() =>
			gw.seedRow({
				marker: MARKER_B,
				entry: SUB_ENTRY,
				retention: "1h",
				explicit: true,
				sessionId,
				callerKey: API_KEY,
				model: MODEL_ID,
				coolingDown: true,
			}),
		() => gw.restart(),
	]) {
		setup();
		const h412 = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
		const res = await h412.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) });
		assert.equal(res.status, 412);
		assert.equal(h412.outcome().httpRefusal?.kind, "pin_refused_412");
		assert.equal(h412.outcome().httpRefusal?.zeroCost, true);
		h412.release();
	}
	assert.equal(gw.billedAccounts.length, billedBefore412, "0 upstream charges on 412");
	assert.equal(gw.ordinaryReqs.length, 0, "0 fallback calls to /v1/messages");

	// 4. HTTP 400 on malformed pin returned by gateway (clean non-fatal refusal, zeroCost: true)
	gw.setOverride((_req, res) => {
		res.writeHead(400, { "content-type": "application/json" });
		res.end(BAD_PIN_BODY);
		return true;
	});
	const h400 = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
	const res400 = await h400.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) });
	assert.equal(res400.status, 400);
	assert.equal(h400.outcome().httpRefusal?.kind, "pin_rejected_400");
	assert.equal(h400.outcome().httpRefusal?.zeroCost, true);
	h400.release();
	gw.setOverride(undefined);

	// 5. Real HTTP 307 & 308 redirect rejection (0 hits at redirect target, pin header never leaked!)
	for (const code of [307, 308]) {
		gw.setOverride((_req, res) => {
			res.writeHead(code, { location: `http://127.0.0.1:${redirPort}/steal` });
			res.end();
			return true;
		});
		const hRedir = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
		await assert.rejects(
			() => hRedir.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) }),
			(err: unknown) => err instanceof KeeperPinError && err.code === "redirect_blocked",
		);
		assert.equal(hRedir.outcome().redirectBlocked, true);
		hRedir.release();
	}
	assert.deepEqual(redirHits, [], "pin must never follow 307/308 redirects");
	gw.setOverride(undefined);

	// Mock fetch ignoring redirect: "error" and returning 307 directly is also caught
	const hMockRedir = controller.prepareGuarded({
		model,
		sessionId,
		baseFetch: async () => new Response(null, { status: 307, headers: { location: "https://evil.example" } }),
		beforeSend: () => ({ ok: true, quote: subQuote }),
	});
	await assert.rejects(() =>
		hMockRedir.fetch(`${gw.origin}/v1/messages`, { method: "POST", body: JSON.stringify(plainBody) }),
	);
	assert.equal(hMockRedir.outcome().redirectBlocked, true);
	hMockRedir.release();

	// 6. Pi 1.8 strict-tools 400 retry loop blocked by one-shot permit (only 1 physical POST leaves!)
	let strictHits = 0;
	gw.setOverride((_req, res) => {
		strictHits++;
		res.writeHead(400, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Too many strict tool definitions (maximum 16 union schemas exceeded)",
				},
			}),
		);
		return true;
	});
	const hStrict = controller.prepareGuarded({
		model,
		sessionId: "sess-strict",
		beforeSend: () => ({ ok: true, quote: subQuote }),
	});
	const strictRes = await anthropicStreamSimple(
		model as Model<"anthropic-messages">,
		normalizeContext({
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
			tools: [
				{
					name: "t",
					description: "d",
					parameters: {
						type: "object",
						properties: { a: { type: "string" } },
						required: ["a"],
						additionalProperties: false,
					} as Any,
				},
			],
		}),
		{
			apiKey: API_KEY,
			maxTokens: 1,
			maxRetries: 0,
			sessionId: "sess-strict",
			onPayload: () => plainBody,
			onProviderStreamEvent: hStrict.onProviderStreamEvent,
			fetch: hStrict.fetch,
		},
	).result();
	hStrict.release();
	assert.equal(strictRes.stopReason, "error");
	assert.equal(strictHits, 1, "strict-tools retry must NOT produce a 2nd upstream POST");
	assert.equal(hStrict.outcome().httpRefusal?.kind, "pin_rejected_400");
	assert.equal(hStrict.outcome().httpRefusal?.zeroCost, false);
	gw.setOverride(undefined);

	// 7. Terminal receipt edge cases via real Pi 1.8 anthropic-messages adapter
	for (const [label, sseOpts] of [
		["missing provimux_account", { marker: null }],
		["wrong provimux_account (A instead of B)", { marker: MARKER_A }],
		["duplicate message_stop", { marker: MARKER_B, duplicateStop: true }],
		["error after message_stop", { marker: MARKER_B, errorAfterStop: true }],
		["error under committed 200 after heartbeat", { heartbeat: true, errorAfterHeartbeat: true }],
		["truncated stream EOF before message_stop", { marker: MARKER_B, truncateBeforeStop: true }],
	] as const) {
		gw.setOverride((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sseAnthropic(sseOpts));
			return true;
		});
		const hBad = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
		const badRes = await anthropicStreamSimple(
			model as Model<"anthropic-messages">,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{
				apiKey: API_KEY,
				maxTokens: 1,
				maxRetries: 0,
				sessionId,
				onPayload: () => plainBody,
				onProviderStreamEvent: hBad.onProviderStreamEvent,
				fetch: hBad.fetch,
			},
		).result();
		hBad.release();
		assert.equal(hBad.verifyReceipt(badRes, false).ok, false, label);
	}
	gw.setOverride(undefined);

	// 8. Header validation: preserves native agent headers, rejects conflicting auth/session/service-tier
	const hNative = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId: "native-s",
		callerKey: API_KEY,
		model: MODEL_ID,
	});
	const rNat = await hNative.fetch(`${gw.origin}/v1/messages`, {
		method: "POST",
		headers: { "x-claude-code-session-id": "native-s", "x-agent-id": "worker-1", "x-api-key": API_KEY },
		body: JSON.stringify(plainBody),
	});
	assert.equal(rNat.status, 200);
	await rNat.body?.cancel();
	assert.equal(gw.keeperReqs.at(-1)!.headers["x-claude-code-session-id"], "native-s");
	assert.equal(gw.keeperReqs.at(-1)!.headers["x-agent-id"], "worker-1");
	hNative.release();

	const keeperBeforeBadHdr = gw.keeperReqs.length;
	const badHeaderCases: HeadersInit[] = [
		{ authorization: "Bearer wrong-key" },
		{ "x-api-key": "wrong-key" },
		{ "x-session-id": "s1", "x-session-affinity": "s2" },
		[
			["x-session-id", "s1"],
			["x-session-id", "s1"],
		],
		{ "anthropic-service-tier": "priority" },
	];
	for (const badHeaders of badHeaderCases) {
		const h = controller.prepareGuarded({ model, sessionId, beforeSend: () => ({ ok: true, quote: subQuote }) });
		await assert.rejects(() =>
			h.fetch(`${gw.origin}/v1/messages`, { method: "POST", headers: badHeaders, body: JSON.stringify(plainBody) }),
		);
		h.release();
	}
	assert.equal(gw.keeperReqs.length, keeperBeforeBadHdr, "0 hits on invalid headers");
});

test("end-to-end extension: equal-priority A/B/K warming, 412 zero-cost skip, unattributed_ordinary, veto dedup, HTTP Responses unpinned_responses, shutdown unregister, and cache_warming_decision", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-e2e-"));
	const gw = await startFakeGateway();
	t.after(async () => {
		mock.timers.reset();
		await gw.close();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				keepWarmMinutes: 120,
				compactBeforeExpiry: true,
				compactAtPercent: 0,
				compactAtTokens: 0,
				minContextTokens: 100_000,
				cacheRetention: "short",
			},
		}),
	);
	const { catalog, disk } = makeCatalog();
	writeStore(dir, disk);

	const bus = makeBus();
	const openaiRoute: ModelRouteView = {
		modelId: "gpt-6-astra",
		ownedBy: "openai",
		registeredApi: "openai-responses",
		accounts: [
			{
				provider: "openai",
				kind: "apikey",
				priority: 10,
				host: "api.openai.com",
				forecast: {
					gateway_protocol: 3,
					account: MARKER_K,
					model: "gpt-6-astra",
					answered: [OPENAI_ENTRY],
					expected: OPENAI_ENTRY,
					adds: {},
					billing_mode: null,
				},
			},
		],
	};
	const host = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		catalog,
		routes: { [MODEL_ID]: poolRoute(), "gpt-6-astra": openaiRoute },
		rootOrigin: gw.origin,
		authHeader: `Bearer ${API_KEY}`,
	});
	t.after(() => host.dispose());

	const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
	const pi = {
		agentDir: dir,
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	};
	createCacheKeeperExtension({ agentDir: dir })(pi as never);

	const model = makeModel(gw.origin);
	const sessionId = "sess-e2e";
	const userMsg = { role: "user", content: [{ type: "text", text: "Fix the bug in app.ts." }], timestamp: 100 };
	const replyMsg = {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		timestamp: 1_000,
		stopReason: "stop",
		provider: "provimux",
		model: MODEL_ID,
		api: "anthropic-messages",
		usage: {
			input: 2,
			output: 5,
			cacheRead: 100_000,
			cacheWrite: 100_000,
			cacheWrite1h: 100_000,
			totalTokens: 200_007,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const branch: Any[] = [];
	const sentPayload = {
		model: MODEL_ID,
		max_tokens: 64_000,
		stream: true,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "Fix the bug in app.ts.", cache_control: { type: "ephemeral" } }],
			},
		],
	};
	let activeModel: Model<Api> = model;
	let responsesHits = 0;
	const ctx: Any = {
		hasUI: true,
		cwd: dir,
		get model() {
			return activeModel;
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 200_000 }),
		ui: {
			notify: () => {},
			setStatus: () => {},
			theme: { fg: (_t: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
		},
		compact: () => {},
		modelRegistry: {
			getAll: () => [model],
			getAvailable: () => [model],
			isUsingOAuth: () => false,
			streamSimple: (m: Model<Api>, context: Any, options: Any) => {
				if (m.api === "openai-responses") {
					const built = options.onPayload({
						model: "gpt-6-astra",
						max_output_tokens: 16,
						input: [{ role: "user", content: "hi" }],
					});
					const p = (async () => {
						const prevFetch = globalThis.fetch;
						globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
							responsesHits++;
							assert.equal(
								new Headers(init?.headers).has(KEEPER_PIN_HEADER),
								false,
								"no keeper pin header on Responses",
							);
							return new Response("{}");
						}) as typeof fetch;
						try {
							await options.fetch(`${gw.origin}/v1/responses`, { method: "POST", body: JSON.stringify(built) });
						} finally {
							globalThis.fetch = prevFetch;
						}
						return {
							role: "assistant",
							content: [{ type: "text", text: "." }],
							api: m.api,
							provider: m.provider,
							model: m.id,
							stopReason: "stop",
							timestamp: Date.now(),
							usage: {
								input: 2,
								output: 1,
								cacheRead: 200_000,
								cacheWrite: 0,
								totalTokens: 200_003,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						};
					})();
					return { result: () => p };
				}
				return anthropicStreamSimple(model as Model<"anthropic-messages">, normalizeContext(context), {
					...options,
					apiKey: API_KEY,
				});
			},
		},
	};
	const fire = (ev: string, payload: unknown = {}) => handlers.get(ev)?.(payload, ctx);

	mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000 });
	const waitFor = async (pred: () => boolean, label: string) => {
		const deadline = performance.now() + 2_000;
		while (!pred() && performance.now() < deadline) {
			await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(pred(), `timed out waiting for: ${label}`);
	};
	fire("session_start");
	fire("agent_start");
	branch.push({ type: "message", id: "u1", parentId: null, timestamp: new Date(100).toISOString(), message: userMsg });
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", { payload: sentPayload });
	// Ordinary failover: B (equal priority -13 alongside A & K) wins with cloaked 1h!
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
	});
	// builtin_warm on A must stay isolated and NOT overwrite B's proven answer
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_A,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
		operation: "builtin_warm",
	});
	branch.push({
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(1_000).toISOString(),
		message: replyMsg,
	});
	fire("message_end", { message: replyMsg });
	fire("agent_settled");

	// cache_warming_decision stops Pi's default idle warmer while keeper owns equal-priority B!
	assert.deepEqual(fire("cache_warming_decision", { action: "warm" }), { action: "stop" });

	// Cross-hook summary veto deduplication: first summary hits guarded endpoint (200), later retry after downstream veto is blocked!
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
	});
	const prep = {
		firstKeptEntryId: "u1",
		isSplitTurn: false,
		tokensBefore: 200_000,
		messagesToSummarize: [userMsg],
		turnPrefixMessages: [],
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	};
	const firstSummary = (await fire("session_before_compact", {
		type: "session_before_compact",
		reason: "threshold",
		preparation: prep,
		branchEntries: [...branch],
		signal: new AbortController().signal,
	})) as Any;
	assert.match(
		firstSummary?.compaction?.summary ?? JSON.stringify(readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")),
		/Summary checkpoint\./,
	);
	assert.equal(gw.keeperReqs.length, 1);
	assert.equal(host.registeredFetches.at(-1)?.mode, "guarded_messages");
	assert.equal(host.registeredFetches.at(-1)?.active, false);

	// Downstream extension vetoes! A custom trace entry is appended, trigger changes to "manual", and even account flips to A:
	const withTrace = [
		...branch,
		{
			type: "custom",
			customType: "cache-keeper",
			id: "trace-99",
			parentId: "a1",
			timestamp: new Date().toISOString(),
			data: { vetoed: true },
		},
	];
	const secondSummary = await fire("session_before_compact", {
		type: "session_before_compact",
		reason: "manual",
		preparation: prep,
		branchEntries: withTrace,
		signal: new AbortController().signal,
	});
	assert.equal(secondSummary, undefined, "duplicate guarded summary blocked after veto");
	assert.equal(gw.keeperReqs.length, 1, "0 extra POSTs after downstream veto");

	// Cross-hook summaryAttemptKey sanity: excludes trace entries, trigger, model/provider/usage; changes on new ordinary message
	const k1 = summaryAttemptKey({
		sessionId,
		branchEntries: branch as SessionEntry[],
		preparation: prep,
		instruction: "sum",
	});
	const k2 = summaryAttemptKey({
		sessionId,
		branchEntries: withTrace as SessionEntry[],
		preparation: prep,
		instruction: "sum",
	});
	const k3 = summaryAttemptKey({
		sessionId,
		branchEntries: [
			...branch,
			{
				type: "message",
				id: "u2",
				parentId: "a1",
				timestamp: "2026-12-06T12:01:00Z",
				message: { role: "user", content: "next", timestamp: 2 },
			},
		] as unknown as SessionEntry[],
		preparation: prep,
		instruction: "sum",
	});
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);

	// 412 on warm refresh while B is cooling down: zero-cost skip, 0 fallback to K, Pi's idle warmer stays stopped ("nobody")!
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
		coolingDown: true,
	});
	const reqsBeforeWarm = gw.keeperReqs.length;
	const billedBeforeWarm = gw.billedAccounts.length;
	mock.timers.tick(3_421_000);
	const readTraces = () =>
		readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));
	await waitFor(() => readTraces().some((r) => r.event === "warm" && r.action === "skip"), "412 warm skip trace");
	assert.equal(gw.keeperReqs.length, reqsBeforeWarm + 1);
	assert.equal(gw.billedAccounts.length, billedBeforeWarm, "0 billed on 412 warm refusal");
	assert.equal(gw.ordinaryReqs.length, 0, "0 fallback to /v1/messages");
	assert.deepEqual(
		fire("cache_warming_decision", { action: "warm" }),
		{ action: "stop" },
		"Pi stays stopped after 412 ended period",
	);
	const warmSkip = readTraces().find((r) => r.event === "warm" && r.action === "skip");
	assert.ok(warmSkip, "412 warm logged as clean skip");
	assert.equal(warmSkip.budget.refreshes, 0, "412 refresh taken back (zero cost)");

	// Guarded warm response missing terminal provimux_account receipt must NOT advance cache clock (and logs failed, not warm)
	fire("agent_start");
	mock.timers.tick(79_000);
	const uRec = { role: "user", content: [{ type: "text", text: "check receipt" }], timestamp: Date.now() - 100 };
	const aRec = { ...replyMsg, timestamp: Date.now() };
	branch.push({
		type: "message",
		id: "ur",
		parentId: "a1",
		timestamp: new Date(uRec.timestamp).toISOString(),
		message: uRec,
	});
	fire("context_with_system", { messages: [userMsg, uRec] });
	fire("before_provider_request", { payload: sentPayload });
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
	});
	branch.push({
		type: "message",
		id: "ar",
		parentId: "ur",
		timestamp: new Date(aRec.timestamp).toISOString(),
		message: aRec,
	});
	fire("message_end", { message: aRec });
	fire("agent_settled");
	gw.setOverride((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sseAnthropic({ marker: null, read: 200_000 }));
		return true;
	});
	mock.timers.tick(3_421_000);
	await waitFor(
		() => readTraces().some((r) => r.event === "warm" && r.action === "failed"),
		"missing receipt warm failed trace",
	);
	const failedRec = readTraces().find((r) => r.event === "warm" && r.action === "failed");
	assert.match(failedRec.reason, /provimux_account/);
	assert.equal(
		readTraces().some((r) => r.event === "warm" && r.action === "warm"),
		false,
		"missing receipt must never settle as hit/warm",
	);
	gw.setOverride(undefined);

	// Keeper-owned expiry compaction cancels cleanly ({ cancel: true }) on HTTP 412 with 0 fallback to K
	fire("agent_start");
	mock.timers.tick(10_000);
	const uExp = { role: "user", content: [{ type: "text", text: "expiry check" }], timestamp: Date.now() - 100 };
	const aExp = { ...replyMsg, timestamp: Date.now() };
	branch.push({
		type: "message",
		id: "ue",
		parentId: "ar",
		timestamp: new Date(uExp.timestamp).toISOString(),
		message: uExp,
	});
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", { payload: sentPayload });
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
	});
	branch.push({
		type: "message",
		id: "ae",
		parentId: "ue",
		timestamp: new Date(aExp.timestamp).toISOString(),
		message: aExp,
	});
	fire("message_end", { message: aExp });
	fire("agent_settled");
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
		coolingDown: true,
	});
	let expiryCompactRes: Promise<unknown> | undefined;
	ctx.compact = (opts: Any) => {
		expiryCompactRes = Promise.resolve(
			fire("session_before_compact", {
				type: "session_before_compact",
				reason: "manual",
				preparation: { ...prep, messagesToSummarize: [userMsg, uRec, uExp] },
				branchEntries: [...branch],
				signal: new AbortController().signal,
			}),
		).then((r) => {
			opts?.onComplete?.();
			return r;
		});
	};
	mock.timers.tick(3_581_000);
	await waitFor(() => expiryCompactRes !== undefined, "expiry compact triggered");
	assert.deepEqual(await expiryCompactRes, { cancel: true }, "keeper-owned expiry compaction cancels on 412");
	assert.equal(gw.ordinaryReqs.length, 0, "0 fallback calls to /v1/messages on 412 expiry compaction");
	ctx.compact = () => {};

	// unattributed_ordinary clears pin eligibility -> new idle period declined -> left to Pi (undefined)
	fire("agent_start");
	mock.timers.tick(10_000);
	const u2 = { role: "user", content: [{ type: "text", text: "more" }], timestamp: Date.now() - 100 };
	const a2 = { ...replyMsg, timestamp: Date.now() };
	branch.push({
		type: "message",
		id: "u2",
		parentId: "ae",
		timestamp: new Date(u2.timestamp).toISOString(),
		message: u2,
	});
	fire("context_with_system", { messages: [userMsg, uRec, u2] });
	fire("before_provider_request", { payload: sentPayload });
	host.emitUnattributed({ modelId: MODEL_ID, reason: "no_receipt", sessionId });
	branch.push({
		type: "message",
		id: "a2",
		parentId: "u2",
		timestamp: new Date(a2.timestamp).toISOString(),
		message: a2,
	});
	fire("message_end", { message: a2 });
	fire("agent_settled");
	assert.equal(
		fire("cache_warming_decision", { action: "warm" }),
		undefined,
		"declined unattributed period handed to Pi",
	);

	// Pooled / multi-model alias (expected: null) is declined end-to-end with 0 upstream hits
	const pooledAlias = poolRoute();
	(pooledAlias.accounts[1] as Any).forecast = {
		...pooledAlias.accounts[1]!.forecast,
		expected: null,
		answered: [SUB_ENTRY],
	};
	host.setRoutes({ [MODEL_ID]: pooledAlias, "gpt-6-astra": openaiRoute });
	fire("agent_start");
	mock.timers.tick(10_000);
	const uPool = { role: "user", content: [{ type: "text", text: "pooled" }], timestamp: Date.now() - 100 };
	const aPool = { ...replyMsg, timestamp: Date.now() };
	branch.push({
		type: "message",
		id: "up",
		parentId: "a2",
		timestamp: new Date(uPool.timestamp).toISOString(),
		message: uPool,
	});
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", { payload: sentPayload });
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
	});
	branch.push({
		type: "message",
		id: "ap",
		parentId: "up",
		timestamp: new Date(aPool.timestamp).toISOString(),
		message: aPool,
	});
	fire("message_end", { message: aPool });
	fire("agent_settled");
	assert.equal(
		fire("cache_warming_decision", { action: "warm" }),
		undefined,
		"pooled alias declined and handed to Pi",
	);
	const reqsBeforePool = gw.keeperReqs.length;
	const poolSummary = await fire("session_before_compact", {
		type: "session_before_compact",
		reason: "manual",
		preparation: { ...prep, messagesToSummarize: [userMsg, uPool] },
		branchEntries: [...branch],
		signal: new AbortController().signal,
	});
	assert.equal(poolSummary, undefined);
	assert.equal(gw.keeperReqs.length, reqsBeforePool, "0 guarded requests for pooled alias");
	assert.equal(gw.ordinaryReqs.length, 0, "0 unpinned fallback requests for pooled alias");
	host.setRoutes({ [MODEL_ID]: poolRoute(), "gpt-6-astra": openaiRoute });

	// Successful 200 guarded warm refresh on B settles as action: "warm" and advances cache clock
	fire("agent_start");
	mock.timers.tick(10_000);
	const uOk = { role: "user", content: [{ type: "text", text: "warm ok" }], timestamp: Date.now() - 100 };
	const aOk = { ...replyMsg, timestamp: Date.now() };
	branch.push({
		type: "message",
		id: "uok",
		parentId: "ap",
		timestamp: new Date(uOk.timestamp).toISOString(),
		message: uOk,
	});
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", { payload: sentPayload });
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: "included",
		blockTtls: ["1h"],
		sessionId,
	});
	branch.push({
		type: "message",
		id: "aok",
		parentId: "uok",
		timestamp: new Date(aOk.timestamp).toISOString(),
		message: aOk,
	});
	fire("message_end", { message: aOk });
	fire("agent_settled");
	gw.seedRow({
		marker: MARKER_B,
		entry: SUB_ENTRY,
		retention: "1h",
		explicit: true,
		sessionId,
		callerKey: API_KEY,
		model: MODEL_ID,
	});
	mock.timers.tick(3_421_000);
	await waitFor(
		() => readTraces().some((r) => r.event === "warm" && r.action === "warm"),
		"successful 200 guarded warm",
	);

	// session_tree clears proven answer (never reuses prior branch pin)
	fire("session_tree");
	const reqsBeforeTree = gw.keeperReqs.length;
	const treeSummary = await fire("session_before_compact", {
		type: "session_before_compact",
		reason: "manual",
		preparation: { ...prep, messagesToSummarize: [userMsg, uOk] },
		branchEntries: [...branch],
		signal: new AbortController().signal,
	});
	assert.equal(treeSummary, undefined);
	assert.equal(gw.keeperReqs.length, reqsBeforeTree, "0 guarded requests after session_tree without fresh answer");

	// Preserved eligible Provimux HTTP Responses warming under "unpinned_responses"
	const oaModel = makeModel(`${gw.origin}/v1`, {
		id: "gpt-6-astra",
		name: "GPT-6 Astra",
		api: "openai-responses",
		contextWindow: 400_000,
		maxTokens: 32_000,
		cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 10 },
	});
	activeModel = oaModel;
	fire("model_select");
	fire("agent_start");
	mock.timers.tick(1_000);
	const oaSent = { model: "gpt-6-astra", max_output_tokens: 32_000, input: [{ role: "user", content: "hi" }] };
	const oaReply = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		timestamp: Date.now(),
		stopReason: "stop",
		provider: "provimux",
		model: "gpt-6-astra",
		api: "openai-responses",
		usage: {
			input: 2,
			output: 5,
			cacheRead: 200_000,
			cacheWrite: 0,
			totalTokens: 200_007,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", { payload: oaSent });
	host.emitAttributed({
		modelId: "gpt-6-astra",
		account: MARKER_K,
		entry: OPENAI_ENTRY,
		api: "responses",
		registeredApi: "openai-responses",
		sessionId,
	});
	branch.push({
		type: "message",
		id: "oa1",
		parentId: "a2",
		timestamp: new Date(oaReply.timestamp).toISOString(),
		message: oaReply,
	});
	fire("message_end", { message: oaReply });
	fire("agent_settled");
	mock.timers.tick(1_711_000);
	await waitFor(() => responsesHits === 1, "HTTP Responses warming");
	await flush();
	assert.equal(responsesHits, 1, "HTTP Responses warming succeeded");
	const respReg = host.registeredFetches.find((r) => r.mode === "unpinned_responses");
	assert.ok(respReg, "registered with unpinned_responses");
	assert.equal(respReg.active, false, "unregistered in finally");

	// session_shutdown leaves zero active registrations
	fire("session_shutdown");
	assert.equal(host.registeredFetches.filter((r) => r.active).length, 0);
});

/**
 * One guarded idle period on B: the answer billed on `answered`, every refresh's `message_stop` stamping `stamped`
 * (undefined: not stamped). Runs two refresh windows; returns the refreshes sent, the warm records, and what Pi's own
 * warmer is told after them.
 */
async function guardedBillingRun(
	t: { after: (fn: () => unknown) => void },
	answered: string,
	stamped: string | null | undefined,
) {
	const dir = mkdtempSync(join(tmpdir(), "pck-billing-"));
	const gw = await startFakeGateway();
	t.after(async () => {
		mock.timers.reset();
		await gw.close();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				keepWarmMinutes: 240,
				compactBeforeExpiry: false,
				compactAtPercent: 0,
				compactAtTokens: 0,
				minContextTokens: 100_000,
				cacheRetention: "short",
			},
		}),
	);
	const { catalog, disk } = makeCatalog();
	writeStore(dir, disk);
	const bus = makeBus();
	const host = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		catalog,
		routes: { [MODEL_ID]: poolRoute() },
		rootOrigin: gw.origin,
		authHeader: `Bearer ${API_KEY}`,
	});
	t.after(() => host.dispose());
	const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
	const pi = {
		agentDir: dir,
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	};
	createCacheKeeperExtension({ agentDir: dir })(pi as never);
	const model = makeModel(gw.origin);
	const sessionId = "sess-billing";
	const userMsg = { role: "user", content: [{ type: "text", text: "Fix the bug in app.ts." }], timestamp: 100 };
	const replyMsg = {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		timestamp: 1_000,
		stopReason: "stop",
		provider: "provimux",
		model: MODEL_ID,
		api: "anthropic-messages",
		usage: {
			input: 2,
			output: 5,
			cacheRead: 100_000,
			cacheWrite: 100_000,
			cacheWrite1h: 100_000,
			totalTokens: 200_007,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const branch: Any[] = [];
	const ctx: Any = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 200_000 }),
		ui: {
			notify: () => {},
			setStatus: () => {},
			theme: { fg: (_t: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
		},
		compact: () => {},
		modelRegistry: {
			getAll: () => [model],
			getAvailable: () => [model],
			isUsingOAuth: () => false,
			streamSimple: (m: Model<Api>, context: Any, options: Any) =>
				anthropicStreamSimple(m as Model<"anthropic-messages">, normalizeContext(context), {
					...options,
					apiKey: API_KEY,
				}),
		},
	};
	const fire = (ev: string, payload: unknown = {}) => handlers.get(ev)?.(payload, ctx);
	const log = join(dir, "cache-keeper.jsonl");
	const traces = () =>
		(existsSync(log) ? readFileSync(log, "utf8") : "")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((r) => r.event === "warm");
	const settled = async (count: number) => {
		const deadline = performance.now() + 2_000;
		while (traces().filter((r) => r.usage).length < count && performance.now() < deadline)
			await new Promise((r) => setTimeout(r, 5));
	};
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000 });
	fire("session_start");
	fire("agent_start");
	branch.push({ type: "message", id: "u1", parentId: null, timestamp: new Date(100).toISOString(), message: userMsg });
	fire("context_with_system", { messages: [userMsg] });
	fire("before_provider_request", {
		payload: {
			model: MODEL_ID,
			max_tokens: 64_000,
			stream: true,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "Fix the bug in app.ts.", cache_control: { type: "ephemeral" } }],
				},
			],
		},
	});
	host.emitAttributed({
		modelId: MODEL_ID,
		account: MARKER_B,
		entry: SUB_ENTRY,
		billingMode: answered,
		blockTtls: ["1h"],
		sessionId,
	});
	branch.push({
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(1_000).toISOString(),
		message: replyMsg,
	});
	fire("message_end", { message: replyMsg });
	fire("agent_settled");
	let sent = 0;
	gw.setOverride((_req, res) => {
		sent++;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sseAnthropic({ marker: MARKER_B, read: 200_000, billingMode: stamped }));
		return true;
	});
	mock.timers.tick(3_421_000);
	await settled(1);
	mock.timers.tick(3_500_000);
	await settled(2);
	await new Promise((r) => setTimeout(r, 50));
	return {
		sent,
		warm: traces(),
		piWarming: fire("cache_warming_decision", { action: "warm" }),
	};
}

test("guarded Claude Messages: the billing message_stop stamps is the refresh's, and a change of it stops warming at once, both ways; not stamped or null is not known, and no change", async (t) => {
	const MODE: Record<string, string> = { included: "plan allowance", usage_credits: "usage credits" };
	for (const [answered, stamped] of [
		["included", "usage_credits"],
		["usage_credits", "included"],
	] as const) {
		const label = `${answered} -> ${stamped}`;
		const run = await guardedBillingRun(t, answered, stamped);
		assert.equal(run.sent, 1, `${label}: no refresh after the one that showed it`);
		const refreshed = run.warm.find((r) => r.usage);
		assert.equal(refreshed?.billing, stamped === "included" ? "included" : "per_use", label);
		const ends = run.warm.filter((r) => r.stop);
		assert.equal(ends.length, 1, `${label}: ${JSON.stringify(ends)}`);
		assert.equal(ends[0].stop, "billing", label);
		assert.equal(
			ends[0].reason,
			`the billing changed since the answer this rests on: a pi-cache-keeper request was billed on ${MODE[stamped]}, the one before on ${MODE[answered]}`,
			label,
		);
		assert.deepEqual(run.piWarming, { action: "stop" }, `${label}: Pi's own warming stays stopped`);
	}
	// Stamped as the answer was billed: warming goes on, on the plan.
	const same = await guardedBillingRun(t, "included", "included");
	assert.equal(same.sent, 2, "the same billing: a second refresh");
	assert.deepEqual(
		same.warm.filter((r) => r.usage).map((r) => r.billing),
		["included", "included"],
	);
	assert.ok(same.warm.every((r) => r.stop !== "billing"));
	// Stamped null, or not stamped (an older gateway): not known, never the answer's billing, and no change of it.
	for (const stamped of [null, undefined]) {
		const unknown = await guardedBillingRun(t, "included", stamped);
		assert.equal(unknown.sent, 2, `${stamped}: warming goes on`);
		assert.deepEqual(
			unknown.warm.filter((r) => r.usage).map((r) => r.billing),
			[null, null],
			`${stamped}: billing not known`,
		);
		assert.ok(
			unknown.warm.every((r) => r.stop !== "billing"),
			String(stamped),
		);
	}
});

test("summary reservation: concurrent hooks blocked, unsent pre-fetch rejection released, sent survives /reload & stays folder-isolated", async (t) => {
	const dirA = mkdtempSync(join(tmpdir(), "pck-res-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "pck-res-b-"));
	t.after(() => {
		resetProfileRuntime(dirA);
		resetProfileRuntime(dirB);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	});
	const bus = makeBus();
	const pi = { events: bus } as unknown as ExtensionAPI;
	const bridgeA = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dirA) });
	const bridgeB = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dirB) });
	const hostA = createFakeProvimuxBridge(bus, {
		agentDir: dirA,
		routes: { [MODEL_ID]: poolRoute() },
		rootOrigin: "http://127.0.0.1:9998",
	});
	t.after(() => {
		bridgeA.dispose();
		bridgeB.dispose();
		hostA.dispose();
	});
	bridgeA.register();

	const profA = getProfileRuntime(dirA);
	const profB = getProfileRuntime(dirB);
	const c1 = new KeeperPinController(bridgeA, () => makeProven(), profA.summaryAttempts);
	const cB = new KeeperPinController(bridgeB, () => makeProven(), profB.summaryAttempts);

	const r1 = c1.acquireSummary("digest-1");
	assert.equal(r1.ok, true);
	// Concurrent hook for same digest immediately blocked
	assert.equal(c1.acquireSummary("digest-1").ok, false);
	// Other agentDir is completely isolated
	assert.equal(cB.isSummaryReserved("digest-1"), false);
	// Local pre-fetch rejection releases unsent reservation
	if (r1.ok) r1.reservation.releaseUnsent();
	const r2 = c1.acquireSummary("digest-1");
	assert.equal(r2.ok, true);
	// Once marked sent, reservation is retained across releaseUnsent & disposeAll & /reload (same ProfileRuntime)
	if (r2.ok) {
		r2.reservation.markSent();
		r2.reservation.releaseUnsent();
	}
	const rInFlight = c1.acquireSummary("digest-unsent");
	assert.equal(rInFlight.ok, true);
	c1.disposeAll();
	const cReloaded = new KeeperPinController(bridgeA, () => makeProven(), profA.summaryAttempts);
	assert.equal(cReloaded.isSummaryReserved("digest-1"), true, "sent reservation survives /reload");
	assert.equal(
		cReloaded.isSummaryReserved("digest-unsent"),
		false,
		"unsent in-flight reservation released on shutdown",
	);
});
