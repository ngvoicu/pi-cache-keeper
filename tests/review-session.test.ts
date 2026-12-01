// The review of the rewrite, its session replays: the extension takes a paid action (a refresh or a summary) only on
// values providers.dev publishes, and books it at providers.dev's prices. The harness is the review's (route-clock-flow's,
// every request built by Pi's real adapter and answered from an in-memory transport): what reaches the provider, and when.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-review-session-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const { default: cacheKeeper } = await import("../index.ts");
const { store: storeOf } = await import("./data-fixture.ts");
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const catalogFile = new URL("../node_modules/@earendil-works/pi-ai/dist/models.generated.js", import.meta.url);
const warmerFile = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js", import.meta.url);
const { MODELS } = await import(catalogFile.href);
const { CacheWarmer } = await import(warmerFile.href);
// Pi's settings menu draws with Pi's theme.
const themeFile = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js", import.meta.url);
(await import(themeFile.href)).initTheme("dark", false);
const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as { normalizeContext: (context: unknown) => { messages: unknown[] } };
const adapter = async (api: string) => (await import(`@earendil-works/pi-ai/api/${api}`)) as { streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<Any> } };

const flush = () => new Promise((resolve) => setImmediate(resolve));
const START = 10_000;
let sessions = 0;
const sec = () => (Date.now() - START) / 1000;
const user = { role: "user", content: [{ type: "text", text: "Explain the changes in detail." }], timestamp: START - 100 };
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const transcript = normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools }).messages;

// A provider's answer, as its stream reports it: what was read from the cache, what was written and into which cache
// (Anthropic reports the 1-hour part; Chat Completions only what was read).
function answer(api: string, prompt: number, read: number, write: number, oneHour: number, output: number, toolCall = false): Response {
	const events: unknown[] =
		api === "anthropic-messages"
			? [
					{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: prompt - read - write, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write, cache_creation: { ephemeral_5m_input_tokens: write - oneHour, ephemeral_1h_input_tokens: oneHour } } } },
					...(toolCall
						? [
								{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
								{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' } },
							]
						: [
								{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
								{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checkpoint." } },
							]),
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: toolCall ? "tool_use" : "end_turn" }, usage: { output_tokens: output } },
					{ type: "message_stop" },
				]
			: [
					{ id: "c", model: "m", object: "chat.completion.chunk", created: 0, choices: [{ index: 0, delta: { role: "assistant", content: "Checkpoint." }, finish_reason: "stop" }] },
					{ id: "c", model: "m", object: "chat.completion.chunk", created: 0, choices: [], usage: { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output, prompt_tokens_details: { cached_tokens: read } } },
				];
	const text = events.map((e) => `${api === "anthropic-messages" ? `event: ${(e as { type: string }).type}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join("") + (api === "anthropic-messages" ? "" : "data: [DONE]\n\n");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

// The Codex format (Pi's openai-codex-responses adapter): a login's token shape, SSE, and its frames.
const CODEX_API = "openai-codex-responses";
const keyFor = (model: Any) => (model.api === CODEX_API ? `fixture.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }))}.fixture` : "sk-fixture");
const codexOptions = (model: Any) => (model.api === CODEX_API ? { transport: "sse" } : {});
function codexFrames(id: string, prompt: number, read: number) {
	const item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
		{ type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text: "ok", annotations: [] }] } },
		{ type: "response.completed", response: { id, status: "completed", usage: { input_tokens: prompt + 4, output_tokens: 1, total_tokens: prompt + 5, input_tokens_details: { cached_tokens: read } } } },
	];
}
type Kind = "refresh" | "summary" | "pi" | "answer";
interface Wire {
	at: number;
	kind: Kind;
	read: number;
	write: number;
	cap?: number;
	/** The provider rejected the request (a 400). */
	rejected?: true;
}
type Served = { read: number; write: number; oneHour: number; toolCall?: boolean } | { reject: string };
interface Setup {
	model: Any;
	/** The proxy's routes and providers.dev's lifetimes for them (the extension's saved data). */
	store: Record<string, unknown>;
	settings: Record<string, unknown>;
	/** The prompt's size; the period's answer, as the provider reports it. */
	prompt: number;
	answered: { read: number; write: number; oneHour: number };
	/** The provider: given what is sent and when (and the request's body), what is read and written, and into which
	 * cache; or that it rejects the request. */
	serve: (w: { kind: Kind; at: number; body: Any }) => Served;
	/** The tools in the period's context (the default: one plain `read` tool). */
	tools?: Any[];
	/** The period's run sends its request(s) to the provider through Pi's adapter, and its answer is the adapter's own
	 * message (with what the adapter noted on it): one request, or two where the first answer calls a tool. */
	send?: { legs: 1 | 2 };
	/** Called just before the extension's payload hook of a request it sends (a credential lookup, say). */
	beforeHook?: (kind: Kind) => void;
	/** Pi's own warmer runs beside the extension, started with the period's request, asking the extension each time. */
	piWarmer?: boolean;
	/** Pi's cache retention for the session ("short" by default). */
	ret?: "short" | "long";
	/** Pi signed in with a subscription login. */
	login?: boolean;
	/** What happens while the period's request is out, after it was sent and before its answer ends (a proxy's report). */
	whileOut?: (announce: (upstreams: readonly unknown[]) => void) => void;
	/** At the session's start, before the period's run: what a proxy extension tells (its routes, say). */
	atStart?: (routes: (payload: unknown) => void) => void;
	/** What happens in the period's run after its answer, before Pi goes idle (a proxy's reports, say). */
	afterAnswer?: (run: { announce: (upstreams: readonly unknown[]) => void; until: (at: number) => Promise<void> }) => Promise<void> | void;
}

// One session: the period's request built by Pi's real adapter and answered at 0 s (Pi idle from then), the extension's
// refreshes and summaries through the same adapter, Pi's own warmer (when started) through it too.
async function session(s: Setup) {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { cacheRetention: s.ret ?? "short", compactAtPercent: 0, minContextTokens: 140_000, ...s.settings } }));
	writeFileSync(join(dir, "cache-keeper-models.json"), JSON.stringify(s.store));
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-cache-keeper.warm-misses")];
	delete process.env.PI_CACHE_RETENTION;
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START - 100 });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const bus = new Map<string, (payload: unknown) => void>();
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events: { on: (name: string, handler: (payload: unknown) => void) => (bus.set(name, handler), () => {}), emit: () => {} },
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);
	// What pi-provimux tells before an answer (its entry and account) reaches the extension's own handler.
	entryEvent = (payload) => bus.get("model-upstreams:answered-entry")?.(payload);
	const { streamSimple } = await adapter(s.model.api);
	const wires: Wire[] = [];
	const statuses: Any[] = [];
	const notes: string[] = [];
	const branch: Any[] = [];
	let compaction: Promise<unknown> | undefined;
	const compactions: number[] = [];
	// Pi's settings menu, as /cache-keeper-settings builds it.
	let menu: Any;
	// The in-memory provider: what each request reads and writes.
	const transport = (kind: Kind) => async (_input: unknown, init?: { body?: unknown }) => {
		const body = JSON.parse(String(init?.body));
		const used = s.serve({ kind, at: sec(), body });
		const cap = body.max_tokens ?? body.max_completion_tokens;
		if ("reject" in used) {
			wires.push({ at: sec(), kind, read: 0, write: 0, cap, rejected: true });
			return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: used.reject } }), { status: 400, headers: { "content-type": "application/json" } });
		}
		wires.push({ at: sec(), kind, read: used.read, write: used.write, cap });
		if ([CODEX_API, "openai-responses"].includes(s.model.api)) return new Response(codexFrames(`r${wires.length}`, s.prompt, used.read).map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		return answer(s.model.api, s.prompt + 4, used.read, used.write, used.oneHour, kind === "summary" ? 20 : 1, used.toolCall);
	};
	// The session's id, for Pi's adapter: it remembers per session that strict tools were rejected.
	const sessionId = `route-clock-${++sessions}`;
	const sent = s.tools ? normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools: s.tools }).messages : transcript;
	const ctx: Any = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model: s.model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: s.prompt }),
		ui: {
			setStatus: (key: string, text: string) => key === "cache-keeper" && statuses.push(text),
			notify: (text: string) => notes.push(text),
			theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
			custom: async (build: Any) => {
				menu = build({ requestRender() {} }, { fg: (_c: string, text: string) => text, bold: (text: string) => text }, null, () => {});
			},
		},
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			appendUsage: (kind: string, provider: string, model: string, usage: unknown) => {
				const entry = { type: "usage", id: `w${branch.length}`, parentId: branch.at(-1)?.id ?? null, kind, provider, model, usage, timestamp: new Date().toISOString() };
				branch.push(entry);
				return entry;
			},
		},
		modelRegistry: {
			isUsingOAuth: () => !!s.login,
			getProvider: () => ({ auth: { oauth: { isSubscription: !!s.login } } }),
			getAvailable: () => [s.model],
			streamSimple: (m: Any, context: unknown, options: Any) => {
				const kind: Kind = options.maxTokens === 1 ? "refresh" : "summary";
				return streamSimple(m, context, {
					...options,
					apiKey: keyFor(s.model), ...codexOptions(s.model),
					maxRetries: 0,
					cacheRetention: s.ret ?? "short",
					onPayload: async (params: unknown) => {
						s.beforeHook?.(kind);
						return options.onPayload(params);
					},
					fetch: transport(kind),
				});
			},
		},
		compact: () => {
			compactions.push(sec());
			compaction = emit("session_before_compact", {
				reason: "manual",
				branchEntries: [...branch],
				signal: new AbortController().signal,
				preparation: { tokensBefore: s.prompt, firstKeptEntryId: "u", messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 } },
			}) as Promise<unknown>;
		},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	// What a proxy says served a request of a model (by default the period's).
	const announceFor = (model: string, upstreams: readonly unknown[]) => bus.get("model-upstreams:answered")?.({ provider: s.model.provider, model, upstreams });
	const announce = (upstreams: readonly unknown[]) => announceFor(s.model.id, upstreams);
	const until = async (at: number, each?: () => void | Promise<void>) => {
		while (sec() < at) {
			mock.timers.tick(1000);
			await flush();
			await flush();
			await each?.();
		}
		if (compaction) await compaction;
	};
	emit("session_start");
	s.atStart?.((payload) => bus.get("model-upstreams")?.(payload));
	// Pi's own warmer: its refreshes through the same adapter and provider; its questions to the extension, recorded.
	const decisions: { at: number; answer: string | undefined }[] = [];
	const warmer =
		s.piWarmer && CacheWarmer
			? new CacheWarmer({ streamSimple: (m: Any, context: unknown, options: Any) => streamSimple(m, context, { ...options, apiKey: keyFor(s.model), ...codexOptions(s.model), maxRetries: 0, sessionId, fetch: transport("pi") }) }, ctx.sessionManager, () => "idle", async (event: { action: string }) => {
					const result = emit("cache_warming_decision", event) as { action?: string } | undefined;
					decisions.push({ at: Math.round(sec()), answer: result?.action });
					return result?.action ?? event.action;
				})
			: undefined;
	// The period's run: its request, as Pi sends it, and its answer at 0 s.
	emit("agent_start");
	emit("context_with_system", { messages: sent });
	// A request of Pi's, through its adapter and the extension's payload hook (each form the adapter builds).
	const ask = (messages: unknown[], kind: Kind) =>
		streamSimple(s.model, { messages }, {
			apiKey: keyFor(s.model), ...codexOptions(s.model),
			sessionId, maxTokens: 8192,
			cacheRetention: s.ret ?? "short",
			maxRetries: 0,
			onPayload: async (payload: Record<string, unknown>) => (await emit("before_provider_request", { payload })) ?? payload,
			fetch: transport(kind),
		}).result();
	if (s.send) {
		mock.timers.setTime(START);
		branch.push({ type: "message", id: "u", parentId: null, timestamp: new Date(START - 100).toISOString(), message: user });
		let messages: unknown[] = sent;
		for (let leg = 1; leg <= s.send.legs; leg++) {
			const reply = await ask(messages, "answer");
			assert.notEqual(reply.stopReason, "error", reply.errorMessage);
			if (leg === s.send.legs) s.whileOut?.(announce);
			emit("message_end", { message: reply });
			branch.push({ type: "message", id: leg === s.send.legs ? "a" : `a${leg}`, parentId: branch.at(-1).id, timestamp: new Date(START).toISOString(), message: reply });
			if (leg === s.send.legs) break;
			const result = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "export {};" }], isError: false, timestamp: START };
			branch.push({ type: "message", id: `r${leg}`, parentId: branch.at(-1).id, timestamp: new Date(START).toISOString(), message: result });
			messages = [...messages, reply, result];
			emit("context_with_system", { messages });
		}
		warmer?.start({ model: s.model, context: { messages: sent }, options: { cacheRetention: s.ret ?? "short", sessionId } }, () => true);
	} else {
		let original: unknown;
		await streamSimple(s.model, { messages: sent }, {
			apiKey: keyFor(s.model), ...codexOptions(s.model),
			sessionId, maxTokens: 8192,
			cacheRetention: s.ret ?? "short",
			maxRetries: 0,
			onPayload: async (payload: Record<string, unknown>) => {
				original = (await emit("before_provider_request", { payload })) ?? payload;
				throw new Error("captured without transport");
			},
		}).result();
		assert.ok(original, "the adapter built the period's request");
		warmer?.start({ model: s.model, context: { messages: sent }, options: { cacheRetention: "short" } }, () => true);
		mock.timers.setTime(START);
		const { read, write, oneHour } = s.answered;
		const usage = { input: s.prompt - read - write, output: 5, cacheRead: read, cacheWrite: write, ...(s.model.api === "anthropic-messages" ? { cacheWrite1h: oneHour } : {}), totalTokens: s.prompt + 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, total: 0 } };
		const reply = { role: "assistant", content: [{ type: "text", text: "Here are the changes." }], api: s.model.api, provider: s.model.provider, model: s.model.id, timestamp: START, stopReason: "stop", usage };
		s.whileOut?.(announce);
		emit("message_end", { message: reply });
		branch.push({ type: "message", id: "u", parentId: null, timestamp: new Date(START - 100).toISOString(), message: user });
		branch.push({ type: "message", id: "a", parentId: "u", timestamp: new Date(START).toISOString(), message: reply });
	}
	await s.afterAnswer?.({ announce, until });
	emit("agent_settled", { aborted: false });
	warmer?.onAgentSettled();
	const decide = () => emit("cache_warming_decision", { type: "cache_warming_decision", warmCost: 0.18, missCost: 2.07, continuationProbability: 0.15, action: "warm" }) as { action?: string } | undefined;
	const command = async () => {
		notes.length = 0;
		await commands.get("cache-keeper")?.("", ctx);
		return notes.join("\n");
	};
	const traces = () => readFileSync(join(dir, "cache-keeper.jsonl"), "utf8").split("\n").filter(Boolean).map((line: string) => JSON.parse(line));
	// Keep-warm switched off in this window's settings menu: down to it, then through its values to off.
	const switchOffInMenu = async () => {
		await commands.get("cache-keeper-settings")?.("", ctx);
		assert.ok(menu, "Pi's settings menu");
		// The menu opens on this session: the first row switches it to the defaults for all sessions.
		menu.handleInput(" ");
		// Past compacting when full, its cap, the fallback compaction model (0.10.0) and compacting before expiry.
		for (let i = 0; i < 5; i++) menu.handleInput("\x1b[B");
		for (let i = 0; i < 24 && JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).cacheKeeper.keepWarmMinutes !== 0; i++) menu.handleInput(" ");
		assert.equal(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).cacheKeeper.keepWarmMinutes, 0);
	};
	// The next real message at `at`: what the provider reads for it (sent through Pi's adapter, outside the extension).
	const continueAt = async (at: number) => {
		await until(at);
		return streamSimple(s.model, { messages: sent }, { apiKey: keyFor(s.model), ...codexOptions(s.model), sessionId, maxTokens: 8192, cacheRetention: s.ret ?? "short", maxRetries: 0, fetch: transport("answer") }).result();
	};
	return { routes: (payload: unknown) => bus.get("model-upstreams")?.(payload), ctx, emit, wires, decisions, announceFor, switchOffInMenu, statuses, compactions, branch, until, decide, command, announce, traces, streamSimple, continueAt, compaction: () => compaction, done: () => (warmer?.cancel(), emit("session_shutdown"), mock.timers.reset()) };
}

let entryEvent: ((payload: unknown) => void) | undefined;
process.env.PI_OFFLINE = "1";
// providers.dev's entries for Opus 5.5 and GPT-6.2 Sol, and its match of Pi's providers (dataset e6ea64df).
const dataset = JSON.parse(readFileSync(new URL("./fixtures/review-dataset.json", import.meta.url), "utf8"));
const PROMPT = 200_000;
interface Case {
	claude?: boolean;
	gateway?: boolean;
	login?: boolean;
	/** The answer wrote its whole write to the 1-hour cache. */
	hour?: boolean;
	settings?: Record<string, unknown>;
	ret?: "short" | "long";
	/** What the gateway says of the answer: its entry (null: it names none), or the expected one by default. */
	named?: string | null;
	/** The summaries as saved (by default the dataset's). */
	summaries?: Any[];
	/** Pi's registered price for the model, in place of its catalog's. */
	piCost?: Any;
}
async function replay(c: Case, warm: boolean) {
	const claude = c.claude ?? true;
	const provider = claude ? "anthropic" : c.login ? "openai-codex" : "openai";
	const id = claude ? "claude-opus-5-5" : "gpt-6.2-sol";
	const ref = `${claude && c.login ? "claude-subscription" : provider}/${id}`;
	const model = { ...MODELS[provider][id], ...(c.gateway ? { provider: "provimux" } : {}), ...(c.piCost ? { cost: c.piCost } : {}) };
	const upstream = { provider, entry: ref, subscription: !!c.login };
	const accounts = [{ account: "a.aaaaaaaaaaaaaaaaaaaa", subscription: !!c.login, answered: [], expected: ref, adds: c.login && claude ? { "cache.retention": "1h" } : {} }];
	const upstreams = c.gateway ? { provimux: { [id]: { upstreams: [upstream], accounts } } } : {};
	const store = storeOf(c.summaries ?? dataset.summaries, { piProviders: dataset.piProviders, upstreams, checkedAt: 1 });
	const named = c.named === undefined ? ref : c.named;
	const w = await session({
		model,
		store,
		login: c.login,
		ret: c.ret ?? "short",
		settings: { keepWarmMinutes: warm ? 120 : 0, compactBeforeExpiry: !warm, ...c.settings },
		prompt: PROMPT,
		answered: { read: PROMPT - 100, write: claude ? 100 : 0, oneHour: c.hour ? 100 : 0 },
		serve: () => ({ read: PROMPT, write: 0, oneHour: 0 }),
		whileOut: c.gateway
			? (announce) => {
					entryEvent?.({ provider: "provimux", model: id, entry: named, account: accounts[0].account });
					announce(named === null ? [] : [{ ...upstream, entry: named }]);
				}
			: undefined,
	});
	return w;
}
const lifetimeOf = (c: Case) => ((c.claude ?? true) ? (c.hour ? 3600 : 300) : 1800);
const refreshes = (w: Any) => w.traces().filter((r: Any) => r.event === "warm" && r.refresh);
const summaries = (w: Any) => w.wires.filter((one: Wire) => one.kind === "summary");
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// Item 2. Model data off: no refresh and no summary of the extension's, whatever the answer reports (here its whole
// write in the 1-hour cache, with Pi asking for the longer cache); the footer and /cache-keeper say the same.
test("model data off: no refresh and no summary, though the answer reports a whole 1-hour write; the footer and /cache-keeper agree", async () => {
	for (const warm of [true, false]) {
		const c: Case = { hour: true, ret: "long", settings: { modelData: false } };
		const w = await replay(c, warm);
		try {
			const shown = await w.command();
			await w.until(lifetimeOf(c));
			assert.deepEqual(w.wires, [], `${warm ? "keep-warm" : "compact before expiry"}: nothing sent`);
			assert.ok(!w.traces().some((r: Any) => r.event === "compact"), "no summary");
			if (warm) {
				assert.match(w.statuses.at(-1), /keep-warm: Pi's \(model data off\)/);
				assert.match(shown, /keep warm while you are away: on, but model data from providers\.dev is off, so this extension sends no refresh; keeping the cache warm is left to Pi/);
			} else {
				assert.ok(w.traces().some((r: Any) => r.event === "expiry" && r.action === "skip" && /model data from providers\.dev is off/.test(r.reason)));
			}
		} finally {
			w.done();
		}
	}
});

// Item 3. Through Provimux on the Claude login (the gateway adds the hour), the answer names no entry (entry: null,
// upstreams: []). That answer's values are unknown: no summary at 3,580 s, and no $4/$20 in the footer.
test("an answer that names no entry has unknown values: no summary at 3,580 s, no keep-warm, and no $4/$20 in the footer", async () => {
	for (const warm of [true, false]) {
		const c: Case = { gateway: true, login: true, hour: true, named: null };
		const w = await replay(c, warm);
		try {
			await w.until(lifetimeOf(c));
			assert.deepEqual(w.wires, [], "nothing sent");
			assert.ok(!w.statuses.at(-1).includes("$4/$20"), w.statuses.at(-1));
			assert.match(w.statuses.at(-1), /price unknown/);
			assert.match(await w.command(), /model data from providers\.dev: claude-subscription\/claude-opus-5-5: [^;]*; the last answer came from [^:]*: no providers\.dev entry for this model/);
		} finally {
			w.done();
		}
	}
	// The same answer naming its entry: the summary goes out at 3,580 s (20 s before the hour).
	const named = await replay({ gateway: true, login: true, hour: true }, false);
	try {
		await named.until(3600);
		assert.deepEqual(summaries(named).map((one: Wire) => one.at), [3580]);
	} finally {
		named.done();
	}
});

// Item 5. A refresh is booked at providers.dev's prices for the request, never at the cost Pi worked out from its own
// registered price (here $100 a million for everything): 200,000 read at $0.20, 4 in at $4, 1 out at $20 = $0.040036.
test("a refresh is booked at providers.dev's prices, not Pi's: $0.040036, whatever Pi's registered price", async () => {
	for (const piCost of [undefined, { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 }]) {
		const w = await replay({ ...(piCost ? { piCost } : {}) }, true);
		try {
			await w.until(280);
			const [first] = refreshes(w);
			assert.ok(first, "refreshed at 275 s");
			assert.ok(near(first.budget.spent, 0.040036), JSON.stringify(first.budget));
			assert.ok(near(first.budget.limit, 0.96), "a miss on the 5-minute write ($5) less the read");
		} finally {
			w.done();
		}
	}
});

// Item 5. The budget follows the lifetime the request reached the provider with (R5): a short request whose answer
// wrote its whole prompt to the 1-hour cache was on the hour, so a miss is the hour's write ($8): 200,000 at $8 less the
// read at $0.20 = $1.56.
test("the miss budget follows the lifetime R5 gives: a short request whose answer reports a whole 1-hour write has a $1.56 budget", async () => {
	const w = await replay({ hour: true }, true);
	try {
		await w.until(3600);
		const [first] = refreshes(w);
		assert.ok(first, "refreshed before the hour");
		assert.ok(near(first.budget.limit, 1.56), JSON.stringify(first.budget));
		assert.match(w.statuses.at(-1), /of \$1\.56/);
	} finally {
		w.done();
	}
});

// Item 11. A price providers.dev does not publish (the entry's rates and tiers removed): no refresh, and no summary
// before expiry (before: refreshed at 275 s as 1 of 10, summarized at 280 s).
test("an unknown price: no refresh at 275 s and no summary at 280 s", async () => {
	const unpriced = dataset.summaries.map((one: Any) => ({ ...one, price_at_publication: { ...one.price_at_publication, rates: [], tiers: [] } }));
	for (const warm of [true, false]) {
		const w = await replay({ summaries: unpriced }, warm);
		try {
			await w.until(300);
			assert.deepEqual(w.wires, [], warm ? "no refresh" : "no summary");
			if (warm) assert.match(w.statuses.at(-1), /keep-warm: Pi's \(price unknown\)/);
			else assert.ok(w.traces().some((r: Any) => r.event === "expiry" && r.action === "skip" && /price is unknown/.test(r.reason)));
		} finally {
			w.done();
		}
	}
});
