// The lifetime a route really gives a request that states none, read from the answer from the first request on.
//
// Claude through Provimux on the Claude login: Pi sends `cache_control` without ttl (retention short), Provimux serves it
// for an hour, and the answer reports every write as a 1-hour write (tests/fixtures/provimux-claude-opus-5-5.json, the
// owner's recorded route, lifetimes and first answer). On Anthropic's own API the same request gets five minutes. The
// answers go through Pi's real Anthropic adapter, which reads Anthropic's `cache_creation` split as `cacheWrite1h`.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

// No network: a request is never answered.
globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
const dir = mkdtempSync(join(tmpdir(), "pck-route-lifetime-"));
process.env.PI_CODING_AGENT_DIR = dir;
const settings = (cacheKeeper: Record<string, unknown>) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper }));
settings({ keepWarmMinutes: 0, modelData: false, compactBeforeExpiry: false, cacheRetention: "short" });
const { default: cacheKeeper } = await import("../index.ts");
const { MODELS } = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/models.generated.js", import.meta.url).href);
const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as { normalizeContext: (context: unknown) => { messages: unknown[] } };
const anthropicAdapter = (await import("@earendil-works/pi-ai/api/anthropic-messages")) as { streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<Record<string, any>> } };

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const recorded = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "provimux-claude-opus-5-5.json"), "utf8"));
const REMEMBERED = join(dir, "cache-keeper-route-lifetimes.json");
const STORE = join(dir, "cache-keeper-models.json");
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Claude Opus 5.5 as Pi's catalog has it, on Anthropic's API (an API key), and as Provimux serves it (its models.json
// lifetimes: providers.dev's claude-subscription entry).
const direct = { ...MODELS.anthropic["claude-opus-5-5"] };
const provimux = { ...direct, provider: "provimux", baseUrl: "https://provimux.fixture.invalid", promptCache: recorded.promptCache };
const REPORT = { provider: "provimux", model: "claude-opus-5-5", upstreams: recorded.route.upstreams };
const PROMPT = recorded.firstAnswer.usage.input + recorded.firstAnswer.usage.cacheRead + recorded.firstAnswer.usage.cacheWrite;

const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const piContext = (text: string) => ({ messages: normalizeContext({ systemPrompt: "You are pi.", messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }], tools }).messages });

/** The request Pi's Anthropic adapter builds with retention short: `cache_control` without ttl. */
async function piPayload(model: Any, text: string): Promise<Record<string, unknown>> {
	let got: Record<string, unknown> | undefined;
	await anthropicAdapter
		.streamSimple(model, piContext(text), {
			apiKey: "sk-fixture",
			cacheRetention: "short",
			sessionId: "s1",
			maxRetries: 0,
			maxTokens: 8192,
			onPayload: (payload: Record<string, unknown>) => {
				got = payload;
				throw new Error("captured without transport");
			},
		})
		.result();
	assert.ok(got);
	return got;
}

/** An answer as Pi's Anthropic adapter reads it from Anthropic's events, with this usage in Anthropic's wire format. */
async function piAnswer(model: Any, wire: Record<string, unknown>): Promise<Any> {
	const events = [
		{ type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: model.id, content: [], stop_reason: null, usage: { ...wire, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: wire.output_tokens } },
		{ type: "message_stop" },
	];
	const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
	const fetch = async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
	return anthropicAdapter.streamSimple(model, piContext("answer"), { apiKey: "sk-fixture", cacheRetention: "short", maxRetries: 0, fetch }).result();
}
const PROVIMUX_HOUR = recorded.firstAnswer.anthropicUsage;
const DIRECT_FIVE_MINUTES = { ...PROVIMUX_HOUR, cache_creation: { ephemeral_5m_input_tokens: PROVIMUX_HOUR.cache_creation_input_tokens, ephemeral_1h_input_tokens: 0 } };

const clock = (now = 1_000) => {
	mock.timers.reset();
	mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now });
};
/** A new Pi process with nothing kept: no remembered lifetimes, the route as pi-provimux last named it. */
const fresh = (keepWarmMinutes = 0) => {
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-cache-keeper.warm-misses")];
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-cache-keeper.stop-seen")];
	rmSync(REMEMBERED, { force: true });
	writeFileSync(STORE, JSON.stringify({ version: 1, providers: {}, upstreams: { provimux: { "claude-opus-5-5": recorded.route } }, written: {} }));
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	settings({ keepWarmMinutes, modelData: false, compactBeforeExpiry: false, cacheRetention: "short" });
};

/**
 * One Pi window on a session (`branch`, empty for a new one): the extension as Pi runs it, a footer, and Pi's transport
 * for the extension's refreshes (a full read of the cache).
 */
function window(model: Any, o: { login: boolean; branch?: Any[] }) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const bus = new Map<string, (payload: unknown) => void>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const branch: Any[] = o.branch ?? [];
	const statuses: (string | undefined)[] = [];
	const notes: string[] = [];
	const warms: { at: number; payload: unknown }[] = [];
	const state = { idle: true };
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events: { on: (name: string, handler: (payload: unknown) => void) => (bus.set(name, handler), () => {}), emit: () => {} },
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => commands.set(name, command.handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data, id: `c${branch.length}`, parentId: null, timestamp: new Date().toISOString() }),
		getThinkingLevel: () => "off",
	} as never);
	const ctx = {
		hasUI: true,
		mode: "print",
		ui: { setStatus: (key: string, text: string | undefined) => key === "cache-keeper" && statuses.push(text), notify: (text: string) => notes.push(text), theme: { fg: (_tone: string, text: string) => text } },
		cwd: dir,
		model,
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: PROMPT }),
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			appendUsage: (kind: string, provider: string, modelId: string, usage: unknown) => branch.push({ type: "usage", id: `w${branch.length}`, parentId: null, kind, provider, model: modelId, usage, timestamp: new Date().toISOString() }),
		},
		modelRegistry: {
			isUsingOAuth: () => o.login,
			getProvider: () => (o.login ? { auth: { oauth: { isSubscription: true } } } : undefined),
			// Pi's transport for the extension's refresh: the payload hook, then a full read of the cache.
			streamSimple: (_model: unknown, _context: unknown, options: { onPayload: (p: unknown) => unknown }) => ({
				result: async () => {
					warms.push({ at: Date.now(), payload: await options.onPayload({ model: model.id, max_tokens: 1, messages: [] }) });
					return { stopReason: "stop", usage: { input: 2, output: 1, cacheRead: PROMPT - 2, cacheWrite: 0, totalTokens: PROMPT + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0021 } } };
				},
			}),
		},
		compact: () => {},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	emit("session_start", { reason: "startup" });
	let turns = 0;
	return {
		branch,
		warms,
		footer: () => statuses.at(-1),
		/**
		 * One run with one request: Pi sends `sent`; Provimux reports what serves it with the first byte (`report`); the
		 * answer lands and Pi goes idle. Returns the footer while the request was out and after the run.
		 */
		async request(sent: Record<string, unknown>, wire: Record<string, unknown>, report?: unknown) {
			turns++;
			state.idle = false;
			emit("agent_start");
			const user = { role: "user", content: [{ type: "text", text: `turn ${turns}` }], timestamp: Date.now() };
			branch.push({ type: "message", id: `u${turns}`, parentId: null, timestamp: new Date().toISOString(), message: user });
			emit("context_with_system", { messages: [user] });
			emit("before_provider_request", { payload: sent });
			if (report) bus.get("model-upstreams:answered")?.(report);
			const out = statuses.at(-1);
			const answer = { ...(await piAnswer(model, wire)), timestamp: Date.now() };
			branch.push({ type: "message", id: `a${turns}`, parentId: null, timestamp: new Date().toISOString(), message: answer });
			emit("message_end", { message: answer });
			state.idle = true;
			emit("agent_settled", { aborted: false });
			return { out, after: statuses.at(-1), answer };
		},
		/** Pi compacts: a compaction entry on the branch, then Pi's event. */
		compact() {
			const entry = { type: "compaction", id: `k${branch.length}`, parentId: null, timestamp: new Date().toISOString(), summary: "summary", firstKeptEntryId: "x", tokensBefore: PROMPT };
			branch.push(entry);
			emit("session_compact", { compactionEntry: entry, fromExtension: false, reason: "manual" });
			return statuses.at(-1);
		},
		decide: (action = "warm") => emit("cache_warming_decision", { type: "cache_warming_decision", warmCost: 0.002, missCost: 0.05, continuationProbability: 0.15, action }),
		command: async (name: string) => {
			notes.length = 0;
			await commands.get(name)?.("", ctx);
			return notes.join("\n");
		},
		/** The idle clock, second by second, letting each refresh land. */
		async idle(ms: number) {
			await flush();
			for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
				const before = warms.length;
				mock.timers.tick(1000);
				if (warms.length > before) await flush();
			}
			await flush();
		},
		close: () => emit("session_shutdown"),
	};
}
const remembered = () => (existsSync(REMEMBERED) ? JSON.parse(readFileSync(REMEMBERED, "utf8")).routes : {});
const SUB = "sub, counted at $4/$20 per M";
const API = "api $4/$20 per M";

test("before the first answer, through Provimux: the lifetime in use is unknown till the answer, then the route's hour, remembered for the next first request (after a compaction, in a new session)", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const sent = await piPayload(provimux, "turn 1");
	assert.deepEqual((sent.system as Any[]).at(-1).cache_control, { type: "ephemeral" }, "Pi asks for the short tier: no ttl");
	const w = window(provimux, { login: true });
	t.after(() => w.close());
	const first = await w.request(sent, PROVIMUX_HOUR, REPORT);
	assert.equal(first.answer.usage.cacheWrite1h, recorded.firstAnswer.usage.cacheWrite1h, "Pi reads Anthropic's split as cacheWrite1h");
	// 0.11.3 said "cache in use · short 5m (in use) · long 1h · sent short · …": the footer the owner saw.
	assert.equal(first.out, `cache in use · lifetime in use: unknown till the answer · short 5m · long 1h · sent short · ${SUB}`);
	assert.equal(first.after, `cache warm · 60m left · long 1h (in use) · short 5m · sent short, 1h by the route · ${SUB}`);
	// Kept for the route that answered and the route as configured: both are claude-subscription here.
	assert.deepEqual(remembered(), { "provimux/claude-opus-5-5 @ claude-subscription/claude-opus-5-5": { ms: 3_600_000, at: Date.now() } });
	// After a compaction: nothing on the branch says it yet; the route's last answer does.
	mock.timers.tick(60_000);
	// 0.11.3 said "short 5m (in use) · long 1h · …".
	assert.equal(w.compact(), `long 1h (in use) · short 5m · ${SUB}`);
	mock.timers.tick(1_000);
	const next = await w.request(await piPayload(provimux, "turn 2"), PROVIMUX_HOUR, REPORT);
	assert.equal(next.out, `cache in use · long 1h (in use) · short 5m · sent short, 1h by the route · ${SUB}`);
	// A new session in a new Pi process (the file is read again): its first request.
	const later = window(provimux, { login: true });
	t.after(() => later.close());
	const again = await later.request(await piPayload(provimux, "turn 1"), PROVIMUX_HOUR, REPORT);
	assert.equal(again.out, `cache in use · long 1h (in use) · short 5m · sent short, 1h by the route · ${SUB}`);
});

test("after a 1-hour write through Provimux, a request without ttl is no mistake: \"sent short, 1h by the route\", no ⚠; a stated 5 minutes the answer contradicts keeps its ⚠", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const w = window(provimux, { login: true });
	t.after(() => w.close());
	const { after } = await w.request(await piPayload(provimux, "turn 1"), PROVIMUX_HOUR, REPORT);
	// 0.11.3 said "cache warm · 60m left · long 1h (in use) · short 5m · ⚠ sent short · …".
	assert.equal(after, `cache warm · 60m left · long 1h (in use) · short 5m · sent short, 1h by the route · ${SUB}`);
	assert.doesNotMatch(after ?? "", /⚠/);
	// A request that states 5 minutes, answered with the hour: a stated lifetime the answer contradicts.
	clock();
	fresh();
	const stated = await piPayload(provimux, "turn 1");
	(stated.system as Any[]).at(-1).cache_control = { type: "ephemeral", ttl: "5m" };
	const s = window(provimux, { login: true });
	t.after(() => s.close());
	assert.equal((await s.request(stated, PROVIMUX_HOUR, REPORT)).after, `cache warm · 60m left · long 1h (in use) · short 5m · ⚠ sent 5m · ${SUB}`);
	assert.deepEqual(remembered(), {}, "a request that states its lifetime teaches nothing");
});

test("keep-warm through Provimux: a request without ttl whose answer reports the 1-hour write is kept warm for the hour, refreshed 3 min before it ends", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh(120);
	const w = window(provimux, { login: true });
	t.after(() => w.close());
	const { answer } = await w.request(await piPayload(provimux, "turn 1"), PROVIMUX_HOUR, REPORT);
	// 0.11.3 left it to Pi: "an answer of this model reports a 60 min cache write; the request's cache lasts 5 min by the route's data".
	assert.deepEqual(w.decide(), { action: "stop" }, "the extension keeps it warm");
	mock.timers.tick(1_000);
	assert.match(w.footer() ?? "", /^cache warm · 59m left · keep-warm 2h until \S+, \$0 spent of \$0\.0\d+ · long 1h \(in use\) · short 5m · sent short, 1h by the route · sub, counted at \$4\/\$20 per M$/);
	assert.match(await w.command("cache-keeper"), /\ncache: 59m left \(lifetime 60 min, reported by the provider\)\n/);
	await w.idle(3_430_000);
	assert.deepEqual(
		w.warms.map((r) => r.at - answer.timestamp),
		[3_420_000],
		"one refresh, 5% (3 min) before the hour",
	);
});

test("Claude on Anthropic's API: a request without ttl gets 5 minutes and stays \"short 5m\", before and after the first answer; nothing is kept warm for longer", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh(120);
	const w = window(direct, { login: false });
	t.after(() => w.close());
	const { answer, after } = await w.request(await piPayload(direct, "turn 1"), DIRECT_FIVE_MINUTES);
	assert.equal(answer.usage.cacheWrite1h, 0);
	assert.match(after ?? "", /^cache warm · 5m left · keep-warm 2h until .* · short 5m \(in use\) · long 1h · sent short · api \$4\/\$20 per M$/);
	assert.deepEqual(remembered(), { "anthropic/claude-opus-5-5 @ anthropic/claude-opus-5-5": { ms: 300_000, at: Date.now() } });
	assert.deepEqual(w.decide(), { action: "stop" });
	await w.idle(280_000);
	assert.deepEqual(w.warms.map((r) => r.at - answer.timestamp), [275_000], "refreshed 25 s before the five minutes");
	// After a compaction the route's five minutes, as before.
	assert.equal(w.compact(), `keep-warm: Pi's (you switched model or branch, or compacted) · short 5m (in use) · long 1h · ${API}`);
});

test("a compacted session opened where nothing was kept: unknown till the answer, through Provimux and on Anthropic's API alike", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	for (const [model, login, price] of [
		[provimux, true, SUB],
		[direct, false, API],
	] as const) {
		fresh();
		const old = { role: "assistant", content: [], api: "anthropic-messages", provider: model.provider, model: model.id, stopReason: "stop", timestamp: 500, usage: { ...recorded.firstAnswer.usage, totalTokens: PROMPT, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		const branch = [
			{ type: "message", id: "u0", parentId: null, timestamp: new Date(0).toISOString(), message: { role: "user", content: "hi", timestamp: 0 } },
			{ type: "message", id: "a0", parentId: "u0", timestamp: new Date(500).toISOString(), message: old },
			{ type: "compaction", id: "k0", parentId: "a0", timestamp: new Date(900).toISOString(), summary: "summary", firstKeptEntryId: "a0", tokensBefore: PROMPT },
		];
		const w = window(model, { login, branch });
		assert.equal(w.footer(), `lifetime in use: unknown till the answer · short 5m · long 1h · ${price}`, `${model.provider}`);
		w.close();
	}
});
