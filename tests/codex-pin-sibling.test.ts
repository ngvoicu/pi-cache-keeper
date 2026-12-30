// The keeper-pin of pi-provimux's own Codex stream end to end, beside a pi-provimux checkout (`../../pi-provimux`) that
// vouches for it (`keeperFetchSupportedApis`): its bridge host, gateway state and Codex stream as it composes them. What
// the gateway's model list says of each account (`accounts[].keeper_pin`) reaches this extension's eligibility through
// the real bridge; a pinned send through this extension's guarded fetch leaves once, over HTTP even where
// PROVIMUX_TRANSPORT says WebSocket, its body plain JSON, from Codex's own path to the keeper route, and settles on the
// receipt pi-provimux reports. Through the whole extension, on a plan's account the gateway pins: keep-warm, /compact
// and the summary before expiry each go that way, from the request Pi's hook saw before pi-provimux reshapes it.
// Skipped without the checkout.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient } from "../src/bridge-client.ts";
import { REFUSED } from "../src/dispatch.ts";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import { KEEPER_PIN_HEADER, KeeperPinController, PROVIMUX_STREAM_API } from "../src/keeper-pin.ts";
import type * as R from "../readings/index.ts";
import { getProfileRuntime } from "../src/runtime.ts";
import type { ProvenAnswer } from "../src/state-types.ts";
import { catalogOf, resetProcessModelData, summary } from "./data-fixture.ts";

const sibling = (path: string) => new URL(`../../pi-provimux/${path}`, import.meta.url);
const skip = !existsSync(sibling("extensions/codex-stream.ts")) && "no pi-provimux checkout beside this one";

const MODEL_ID = "gpt-6.2-sol";
const ENTRY = `openai-codex/${MODEL_ID}` as R.Ref;
const SESSION_ID = "session-codex-pin-sibling";
const API_KEY = "sk-codex-pin-sibling";
const CODEX_PATH = "/backend-api/codex/responses";
const KEEPER_PATH = "/v1/provimux/keeper/responses";

/** pi-provimux's own modules and test fixture, from the checkout beside this one. */
async function siblingModules() {
	const load = (path: string) => import(sibling(path).href);
	const [bridge, codex, config, gateway, instance, protocol3, readings, warmGuard, autoCompact, fixture] =
		await Promise.all([
			load("extensions/bridge.ts"),
			load("extensions/codex-stream.ts"),
			load("extensions/config.ts"),
			load("extensions/gateway.ts"),
			load("extensions/instance-transport.ts"),
			load("extensions/protocol3-transport.ts"),
			load("extensions/readings/index.ts"),
			load("extensions/warm-guard.ts"),
			load("extensions/auto-compact.ts"),
			load("test/provimux-fixture.ts"),
		]);
	return { bridge, codex, config, gateway, instance, protocol3, readings, warmGuard, autoCompact, fixture };
}
type Modules = Awaited<ReturnType<typeof siblingModules>>;

/** A completed Codex answer over SSE with the gateway's receipt for `account` among its frames (the plan included). */
function codexAnswer(
	m: Modules,
	requestId: string,
	account: string,
	text: string,
	usage = { input: 900, cached: 800 },
) {
	const receipt = m.fixture.answeredAttempt({
		request_id: requestId,
		account,
		entry: ENTRY,
		api: "responses",
		billing_mode: "included",
	});
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
	const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
	return [
		frame({ type: "response.created", response: { id: `resp_${requestId}`, status: "in_progress" } }),
		m.fixture.sseAnsweredFrame(receipt),
		frame({
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text, annotations: [] }] },
		}),
		frame({
			type: "response.completed",
			response: {
				id: `resp_${requestId}`,
				status: "completed",
				usage: {
					input_tokens: usage.input,
					output_tokens: 1,
					total_tokens: usage.input + 1,
					input_tokens_details: { cached_tokens: usage.cached },
				},
			},
		}),
	].join("");
}

interface Post {
	path: string;
	headers: IncomingMessage["headers"];
	text: string;
}

/** A loopback Provimux answering every Codex POST over SSE with its receipt; a WebSocket upgrade is refused. */
async function loopbackGateway(t: { after: (fn: () => Promise<void>) => void }, m: Modules, account: string) {
	const posts: Post[] = [];
	const upgrades: string[] = [];
	let seq = 0;
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			posts.push({ path: req.url ?? "", headers: req.headers, text: Buffer.concat(chunks).toString("utf8") });
			const requestId = `req-http-${++seq}`;
			res.writeHead(200, { "content-type": "text/event-stream", "X-Provimux-Request-Id": requestId });
			res.end(codexAnswer(m, requestId, account, "ok"));
		});
	});
	server.on("upgrade", (req: IncomingMessage, socket) => {
		upgrades.push(req.url ?? "");
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts, upgrades };
}

interface Setup {
	dir: string;
	origin: string;
	account: string;
	/** What the model list says of the model's one account (`"omitted"`: a row without `keeper_pin`). */
	rowKeeperPin: unknown;
	protocol3?: boolean;
	/** The readings pi-provimux's host serves (this extension reads them through the bridge); absent: none. */
	catalog?: R.ReadingsCatalog;
}

/** pi-provimux as it composes itself: its bridge host over a gateway state, and its Codex stream with the transport. */
async function piProvimux(t: { after: (fn: () => unknown) => void }, m: Modules, s: Setup) {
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
	const gateway = new m.gateway.GatewayState();
	const catalog = s.catalog;
	const readingsClient = catalog
		? { getCatalog: () => catalog, ensureProviders: async () => catalog }
		: new m.readings.ReadingsClient({ agentDir: s.dir, offline: () => true });
	// Set once the Codex stream has loaded, as pi-provimux's own start does.
	let keeperFetchSupported = false;
	const host = new m.bridge.ProvimuxBridgeHost({
		pi: { events: bus },
		agentDir: s.dir,
		gateway,
		readingsClient,
		lifetimes: new m.warmGuard.CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() }),
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput: s.origin, apiKey: API_KEY }),
		getModelById: () => undefined,
		codexKeeperFetchSupported: () => keeperFetchSupported,
	});
	const list = {
		object: "list",
		...(s.protocol3 === false ? {} : { gateway_protocol: 3 }),
		keeper_pin: ["messages", "responses"],
		data: [
			{
				id: MODEL_ID,
				object: "model",
				owned_by: "openai",
				accounts: [
					{
						...m.fixture.accountRow(
							{ account: s.account, answered: [ENTRY], expected: ENTRY, billing_mode: "included" },
							"codex-pin-sibling",
							MODEL_ID,
						),
						...(s.rowKeeperPin === "omitted" ? {} : { keeper_pin: s.rowKeeperPin }),
					},
				],
			},
		],
	};
	gateway.set(
		await m.gateway.fetchGatewaySources("http://gw.invalid/v1/models", API_KEY, 1_000, undefined, (async () =>
			Response.json(list)) as unknown as typeof fetch),
	);
	host.register();
	const streams = await m.codex.loadProvimuxCodexStreams([m.config.PROVIDER_ID], {
		instanceId: `codex-pin-sibling-${Math.random()}`,
		agentDir: s.dir,
	});
	keeperFetchSupported = streams.keeperFetchSupported;
	const { codexTransport } = m.instance.createInstanceTransport({
		agentDir: s.dir,
		instanceId: streams.instanceId,
		startState: { record: { connection: { baseUrlInput: s.origin, apiKey: API_KEY } } },
		gateway,
		getKeeperFetchMode: (fn: typeof fetch) => host.getKeeperFetchMode(fn),
		getKeeperFetchOutcome: (fn: typeof fetch) => host.getKeeperFetchOutcome(fn),
		onOutcome: (event: unknown) => host.onTurnOutcome(event),
	});
	const send = m.protocol3.wrapStreamWithProtocol3(
		new m.autoCompact.ProactiveCompactionController(s.dir, m.config.PROVIDER_ID).wrapStreamSimple(
			streams.streamSimple,
		),
		codexTransport,
	);
	const savedTransport = process.env.PROVIMUX_TRANSPORT;
	t.after(() => {
		host.dispose();
		streams.closeOpenAICodexWebSocketSessions();
		if (savedTransport === undefined) delete process.env.PROVIMUX_TRANSPORT;
		else process.env.PROVIMUX_TRANSPORT = savedTransport;
	});
	const model = {
		id: MODEL_ID,
		name: MODEL_ID,
		api: m.codex.PROVIMUX_CODEX_API,
		provider: m.config.PROVIDER_ID,
		baseUrl: `${s.origin}/backend-api`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 921_511,
		maxTokens: 128_000,
		thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high" },
	} as unknown as Model<Api>;
	return { bus, host, send, model };
}

/** pi-provimux on a loopback gateway, with this extension's bridge client and keeper-pin controller beside it. */
async function stack(t: { after: (fn: () => unknown) => void }, rowKeeperPin: unknown, protocol3 = true) {
	const m = await siblingModules();
	const account = m.fixture.marker("codex-pin-sibling");
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-pin-sibling-"));
	const gatewayServer = await loopbackGateway(t as never, m, account);
	const pmx = await piProvimux(t, m, { dir, origin: gatewayServer.origin, account, rowKeeperPin, protocol3 });
	const bridge = new ProvimuxBridgeClient({
		pi: { events: pmx.bus } as unknown as ExtensionAPI,
		profile: getProfileRuntime(dir),
	});
	bridge.register();
	const proven: ProvenAnswer = {
		modelKey: `provimux/${MODEL_ID}`,
		account,
		entry: ENTRY,
		billingMode: "included",
		completedAt: "2026-12-18T12:00:00.000Z",
		upstreams: [{ provider: "codex", entry: ENTRY, account, billingMode: "included" }],
		receipt: m.fixture.answeredAttempt({ account, entry: ENTRY, api: "responses", billing_mode: "included" }),
	};
	const controller = new KeeperPinController(bridge, () => proven);
	t.after(() => {
		controller.disposeAll();
		bridge.dispose();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	return { ...gatewayServer, ...pmx, account, bridge, controller };
}

const QUOTE = {
	kind: "refresh" as const,
	entry: ENTRY,
	serviceTier: null,
	billing: "included" as const,
	lifetime: { value: null, seconds: 1800 },
	price: { input: 2, output: 8, cache_read: 0.2, cache_write: 2 },
	size: 900,
	window: 272_000,
	max_output: 128_000,
	expected: 0,
};
const transcript = {
	systemPrompt: "You are a test harness.",
	messages: [{ role: "user", content: [{ type: "text", text: "summarize" }], timestamp: 0 }],
};

test("pi-provimux's Codex stream beside this extension: a pinned send through its guarded fetch leaves once over HTTP, plain JSON, to the keeper route, and settles on the receipt", {
	skip,
}, async (t) => {
	const s = await stack(t, ["responses"]);
	assert.equal(PROVIMUX_STREAM_API, s.model.api, "the API pi-provimux registers its stream for");
	assert.deepEqual(s.bridge.getCapabilities()?.keeperFetchSupportedApis, [PROVIMUX_STREAM_API]);
	assert.deepEqual(s.bridge.getModelRoute(MODEL_ID)?.accounts[0]?.keeperPin, ["responses"]);
	const eligibility = s.controller.eligibility(s.model);
	assert.ok("ok" in eligibility && eligibility.ok, JSON.stringify(eligibility));
	assert.equal(eligibility.keeperUrl, `${s.origin}${KEEPER_PATH}`);

	process.env.PROVIMUX_TRANSPORT = "websocket";
	const handle = s.controller.prepareGuarded({
		model: s.model,
		sessionId: SESSION_ID,
		baseFetch: globalThis.fetch,
		beforeSend: () => ({ ok: true, quote: { ...QUOTE, marker: s.account } }),
	});
	assert.equal(s.host.getKeeperFetchMode(handle.fetch), "guarded_responses", "pi-provimux took the permit");
	const message = await s
		.send(s.model, transcript, {
			sessionId: SESSION_ID,
			fetch: handle.fetch,
			maxTokens: 1,
			maxRetries: 0,
		})
		.result();
	await Promise.resolve();
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.deepEqual(s.upgrades, [], "no WebSocket, whatever PROVIMUX_TRANSPORT says");
	assert.equal(s.posts.length, 1, "sent once");
	const [post] = s.posts;
	assert.equal(post!.path, KEEPER_PATH, `rewritten from ${CODEX_PATH}`);
	assert.equal(post!.headers[KEEPER_PIN_HEADER.toLowerCase()], `${s.account}; entry="${ENTRY}"`);
	assert.equal(post!.headers["content-encoding"], undefined, "plain JSON");
	assert.equal(post!.headers["x-provimux-protocol"], "3");
	assert.equal(post!.headers["x-client-request-id"], SESSION_ID);
	const body = JSON.parse(post!.text);
	assert.equal(body.model, MODEL_ID);
	assert.equal(body.max_output_tokens, 16, "Pi's Codex floor");
	assert.equal(body.prompt_cache_key, SESSION_ID);
	assert.equal(handle.outcome().sent, true);
	assert.deepEqual(handle.verifyReceipt(message, false), { ok: true, marker: s.account });
	handle.release();
});

test("pi-provimux's Codex stream beside this extension: an account the gateway lists with no Responses pin, or a row without keeper_pin, is refused before any send", {
	skip,
}, async (t) => {
	for (const [label, rowKeeperPin, lists] of [
		["keeper_pin []", [], "its keeper-pin lists no format"],
		["keeper_pin [messages]", ["messages"], "its keeper-pin lists messages"],
		["no keeper_pin", "omitted", "its keeper-pin lists no format"],
	] as const) {
		const s = await stack(t, rowKeeperPin);
		const eligibility = s.controller.eligibility(s.model);
		assert.ok("ok" in eligibility && !eligibility.ok, `${label}: ${JSON.stringify(eligibility)}`);
		assert.equal(eligibility.reason, `${REFUSED.accountUnpinned} (${s.account}, codex oauth: ${lists})`, label);
		assert.equal(s.posts.length, 0, label);
	}
	// Without protocol 3 pi-provimux does not vouch for its stream: refused as any custom stream handler.
	const unconfirmed = await stack(t, ["responses"], false);
	assert.deepEqual(unconfirmed.bridge.getCapabilities()?.keeperFetchSupportedApis, []);
	const eligibility = unconfirmed.controller.eligibility(unconfirmed.model);
	assert.ok(
		"ok" in eligibility && !eligibility.ok && eligibility.reason === REFUSED.registeredHandler,
		JSON.stringify(eligibility),
	);
});

// Through the whole extension, on providers.dev-like values for the plan (its card, 30 min measured, included).
const ORIGIN = "http://127.0.0.1:19131";
const START = Date.parse("2026-12-18T10:00:00.000Z");
const PLAN = {
	window: 921_511,
	maxOutput: 128_000,
	short: 1800,
	retention: null,
	source: { short: "measured" },
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	piRef: null,
} as const;

interface Sent {
	url: string;
	headers: Headers;
	/** The body as it left: a string, or bytes (zstd where its header says so). */
	raw: unknown;
	body: Record<string, unknown>;
}

/**
 * One ordinary turn through pi-provimux's Codex stream over SSE (the extension's hook seeing its request as Pi's does),
 * its receipt from the plan's account, then Pi idles: keep-warm (`refresh`), the summary before the measured 30 min
 * (`idle`) or /compact (`manual`), with PROVIMUX_TRANSPORT=websocket from then on. The gateway is `globalThis.fetch`.
 */
async function throughTheExtension(
	t: { after: (fn: () => unknown) => void },
	flow: "refresh" | "idle" | "manual",
	rowKeeperPin: unknown = ["responses"],
	/** The session's effort, raised in a second turn (`supportsMidConvoEffort`): a trailing `configuration_update`. */
	effort?: "high",
) {
	const m = await siblingModules();
	const account = m.fixture.marker("codex-pin-extension");
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-pin-extension-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "short",
				compactAtPercent: 0,
				minContextTokens: 1000,
				keepWarmMinutes: flow === "refresh" ? 120 : 0,
				modelData: true,
				compactBeforeExpiry: flow === "idle",
			},
		}),
	);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	resetProcessModelData();
	const catalog = catalogOf([
		summary(`openai/${MODEL_ID}`, PLAN),
		summary(ENTRY, { ...PLAN, access: "subscription", billing: "reference", priceFrom: `openai/${MODEL_ID}` }),
	]);
	const pmx = await piProvimux(t, m, { dir, origin: ORIGIN, account, rowKeeperPin, catalog });
	if (effort) pmx.model = { ...pmx.model, compat: { supportsMidConvoEffort: true } } as Model<Api>;

	const sent: Sent[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const raw = init?.body;
		const bytes = typeof raw === "string" ? Buffer.from(raw) : Buffer.from(raw as Uint8Array);
		const text = (headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString("utf8");
		const body = JSON.parse(text) as Record<string, unknown>;
		sent.push({ url: String(input instanceof Request ? input.url : input), headers, raw, body });
		const requestId = `req-${sent.length}`;
		const answer = codexAnswer(m, requestId, account, body.max_output_tokens === 16 ? "" : "The summary.", {
			input: 200_040,
			cached: 200_000,
		});
		return new Response(answer, {
			status: 200,
			headers: { "content-type": "text/event-stream", "x-provimux-request-id": requestId },
		});
	}) as typeof fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: START - 100 });
	t.after(() => mock.timers.reset());

	const branch: SessionEntry[] = [];
	const pending: { compaction?: unknown } = {};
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
		events: pmx.bus,
		on: (event: string, fn: (e: unknown, c: unknown) => unknown) => extension.set(event, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => effort ?? "off",
	} as never);
	const statuses: string[] = [];
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: dir,
		model: pmx.model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 200_040 }),
		ui: {
			setStatus: (_key: string, text: string | undefined) => text && statuses.push(text),
			notify: () => {},
			theme: { fg: (_c: string, x: string) => x, bold: (x: string) => x },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => SESSION_ID,
			getSessionFile: () => undefined,
			appendUsage: () => {},
		},
		compact: () => {
			pending.compaction = emitCompact();
		},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [pmx.model],
			// pi-provimux registers its provider with its own stream handler.
			getRegisteredProviderConfig: (provider: string) =>
				provider === pmx.model.provider ? { api: pmx.model.api, streamSimple: pmx.send } : undefined,
			streamSimple: (model: Model<Api>, context: unknown, options: unknown) => pmx.send(model, context, options),
		},
	};
	function emit(event: string, payload: unknown = {}) {
		return extension.get(event)?.(payload, ctx);
	}
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

	// The ordinary turns: Pi's hook sees each request before pi-provimux reshapes it; pi-provimux reports the receipt. Pi
	// carries its system prompt as the transcript's first message (`context_with_system` sees it there). With an effort,
	// a second turn raises it: Pi carries the change as a trailing `configuration_update`, which pi-provimux moves.
	process.env.PROVIMUX_TRANSPORT = "sse";
	const system = { role: "system", content: "You are a test harness.", timestamp: START - 300 };
	const turns: { reasoning?: "low" | "high"; text: string }[] = effort
		? [
				{ reasoning: "low", text: "Explain the module layout." },
				{ reasoning: effort, text: "And the tests?" },
			]
		: [{ text: "Explain the module layout." }];
	const transcript: unknown[] = [system];
	let hookSaw: Record<string, unknown> | undefined;
	emit("session_start");
	for (const [index, turn] of turns.entries()) {
		const last = index === turns.length - 1;
		const user = { role: "user", content: [{ type: "text", text: turn.text }], timestamp: START - 200 + index * 50 };
		transcript.push(user);
		emit("agent_start");
		emit("context_with_system", { messages: [...transcript] });
		const answer = await pmx
			.send(
				pmx.model,
				{ messages: [...transcript] },
				{
					sessionId: SESSION_ID,
					maxRetries: 0,
					...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
					onPayload: async (payload: unknown) => {
						const replaced = await emit("before_provider_request", { payload });
						hookSaw = structuredClone((replaced ?? payload) as Record<string, unknown>);
						return replaced ?? undefined;
					},
				},
			)
			.result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		if (last) mock.timers.setTime(START);
		const reply = { ...answer, timestamp: last ? START : user.timestamp + 25 };
		transcript.push(reply);
		branch.push(
			...([
				{
					type: "message",
					id: `u${index + 1}`,
					parentId: (branch.at(-1) as { id?: string } | undefined)?.id ?? null,
					timestamp: new Date(user.timestamp).toISOString(),
					message: user,
				},
				{
					type: "message",
					id: `a${index + 1}`,
					parentId: `u${index + 1}`,
					timestamp: new Date(reply.timestamp).toISOString(),
					message: reply,
				},
			] as never as SessionEntry[]),
		);
		emit("message_end", { message: reply });
		emit("agent_settled", { aborted: false });
	}
	assert.equal(sent.length, turns.length, "the ordinary turns");

	process.env.PROVIMUX_TRANSPORT = "websocket";
	if (flow === "manual") pending.compaction = emitCompact();
	else {
		// Two refreshes of the measured 30 min, or the summary 20 s before it expires.
		const until = flow === "idle" ? 1_900 : 3_700;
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
	globalThis.fetch = realFetch;
	mock.timers.reset();
	return { account, sent, hookSaw: hookSaw!, traces, compaction, statuses };
}

/** Each send after the ordinary turn: once to the keeper route, pinned, plain JSON, the Codex body as it was. */
function assertPinned(out: Awaited<ReturnType<typeof throughTheExtension>>, label: string) {
	// The ordinary turns on Codex's own path, then the extension's sends on the keeper route, nothing else.
	const ordinary = out.sent.filter((request) => request.url === `${ORIGIN}${CODEX_PATH}`).at(-1);
	const keeper = out.sent.filter((request) => request.url === `${ORIGIN}${KEEPER_PATH}`);
	assert.ok(ordinary, `${label}: the ordinary turn on Codex's own path`);
	assert.ok(keeper.length > 0, `${label}: something was sent: ${JSON.stringify(out.traces)}`);
	assert.equal(out.sent.indexOf(keeper[0]!), out.sent.length - keeper.length, `${label}: the keeper sends come last`);
	for (const request of keeper) {
		assert.equal(request.url, `${ORIGIN}${KEEPER_PATH}`, label);
		assert.equal(request.headers.get(KEEPER_PIN_HEADER), `${out.account}; entry="${ENTRY}"`, label);
		assert.equal(typeof request.raw, "string", `${label}: plain JSON`);
		assert.equal(request.headers.get("content-encoding"), null, label);
		assert.equal(request.headers.get("x-provimux-protocol"), "3", label);
		assert.equal(request.headers.get("x-client-request-id"), SESSION_ID, label);
		assert.equal(request.body.prompt_cache_key, ordinary!.body.prompt_cache_key, `${label}: the same cache key`);
	}
	return { ordinary: ordinary!, keeper };
}

test("through the extension beside pi-provimux: keep-warm on a codex/oauth plan the gateway pins replays the ordinary turn's body, limit aside, pinned, and each refresh reads the cache", {
	skip,
}, async (t) => {
	const out = await throughTheExtension(t, "refresh");
	assert.equal(typeof out.hookSaw.max_output_tokens, "number", "Pi's request carries its output limit");
	const { ordinary, keeper } = assertPinned(out, "refresh");
	const refreshes = out.traces.filter((r) => r.event === "warm" && r.action === "warm");
	assert.deepEqual(
		refreshes.map((r) => [r.verdict, r.billing]),
		keeper.map(() => ["hit", "included"]),
		JSON.stringify(out.traces),
	);
	assert.ok(keeper.length >= 2, `two refreshes in the hour: ${keeper.length}`);
	for (const request of keeper) {
		assert.equal(request.body.max_output_tokens, 16, "Pi's Codex floor, the refresh cap");
		assert.deepEqual(
			{ ...request.body, max_output_tokens: undefined },
			{ ...ordinary.body, max_output_tokens: undefined },
			"the ordinary turn's body as it left, limit aside",
		);
	}
});

test("through the extension beside pi-provimux: /compact and the summary before expiry on a codex/oauth plan the gateway pins leave pinned and are read from the cache", {
	skip,
}, async (t) => {
	for (const flow of ["manual", "idle"] as const) {
		const out = await throughTheExtension(t, flow);
		const { ordinary, keeper } = assertPinned(out, flow);
		assert.equal(keeper.length, 1, `${flow}: one summary`);
		const input = keeper[0]!.body.input as unknown[];
		assert.deepEqual(input.slice(0, (ordinary.body.input as unknown[]).length), ordinary.body.input, flow);
		const record = out.traces.find((r) => r.event === "compact");
		assert.equal(record?.outcome, "cached", `${flow}: ${JSON.stringify(out.traces)}`);
		assert.equal(record?.trigger, flow === "manual" ? "manual" : "expiry", flow);
	}
});

test("through the extension beside pi-provimux: an account the gateway lists with no Responses pin gets nothing, by any of the three", {
	skip,
}, async (t) => {
	for (const flow of ["refresh", "idle", "manual"] as const) {
		const out = await throughTheExtension(t, flow, []);
		assert.equal(out.sent.length, 1, `${flow}: the ordinary turn alone: ${JSON.stringify(out.traces)}`);
		assert.ok(
			JSON.stringify(out.traces).includes(REFUSED.accountUnpinned) ||
				out.statuses.some((status) => status.includes("not pinned")),
			`${flow}: the refusal is said: ${JSON.stringify(out.traces)} ${JSON.stringify(out.statuses)}`,
		);
	}
});

test("through the extension beside pi-provimux: with the effort raised mid-conversation, which pi-provimux moves on the wire after the hook saw it, all three still leave pinned and read the cache", {
	skip,
}, async (t) => {
	for (const flow of ["refresh", "manual", "idle"] as const) {
		const out = await throughTheExtension(t, flow, ["responses"], "high");
		const { ordinary, keeper } = assertPinned(out, `${flow}, effort`);
		const hookInput = out.hookSaw.input as { type?: string }[];
		assert.equal(hookInput.at(-1)?.type, "configuration_update", `${flow}: the hook saw the effort last`);
		assert.notDeepEqual(ordinary.body.input, hookInput, `${flow}: pi-provimux reshaped it on the wire`);
		if (flow === "refresh") {
			const refreshes = out.traces.filter((r) => r.event === "warm" && r.action === "warm");
			assert.ok(keeper.length >= 2 && refreshes.every((r) => r.verdict === "hit"), JSON.stringify(out.traces));
			for (const request of keeper)
				assert.deepEqual(
					{ ...request.body, max_output_tokens: undefined },
					{ ...ordinary.body, max_output_tokens: undefined },
					"the ordinary turn's wire body, limit aside",
				);
		} else {
			const record = out.traces.find((r) => r.event === "compact");
			assert.equal(record?.outcome, "cached", `${flow}: ${JSON.stringify(out.traces)}`);
			assert.equal(keeper.length, 1, flow);
			// On the wire, the summary begins with the ordinary turn's input as pi-provimux sent it, item for item.
			const turn = ordinary.body.input as unknown[];
			const summary = keeper[0]!.body.input as unknown[];
			assert.ok(summary.length > turn.length, `${flow}: the summary adds its instruction`);
			assert.deepEqual(summary.slice(0, turn.length), turn, `${flow}: the ordinary turn's wire input, first`);
		}
	}
});
