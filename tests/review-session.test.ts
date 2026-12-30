// The review of the rewrite, its session replays: the extension takes a paid action (a refresh or a summary) only on
// values providers.dev publishes, and books it at providers.dev's prices. The harness is the review's (route-clock-flow's,
// every request built by Pi's real adapter and answered from an in-memory transport): what reaches the provider, and when.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-review-session-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const { default: cacheKeeper } = await import("../index.ts");
const R = await import("../readings/index.ts");
const {
	ANTHROPIC_RETENTION,
	createFakeProvimuxBridge,
	OPENAI_RETENTION,
	profileIds,
	resetProcessModelData,
	store: storeOf,
	summary: fixtureSummary,
	wireOf,
	writeStore,
} = await import("./data-fixture.ts");
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const catalogFile = new URL("../node_modules/@earendil-works/pi-ai/dist/models.generated.js", import.meta.url);
const warmerFile = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js",
	import.meta.url,
);
const { MODELS } = await import(catalogFile.href);
const { CacheWarmer } = await import(warmerFile.href);
// Pi's settings menu draws with Pi's theme.
const themeFile = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js",
	import.meta.url,
);
(await import(themeFile.href)).initTheme("dark", false);
const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as {
	normalizeContext: (context: unknown) => { messages: unknown[] };
};
const adapter = async (api: string) =>
	(await import(`@earendil-works/pi-ai/api/${api}`)) as {
		streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<Any> };
	};

const flush = () => new Promise((resolve) => setImmediate(resolve));
const START = 10_000;
let sessions = 0;
const sec = () => (Date.now() - START) / 1000;
const user = {
	role: "user",
	content: [{ type: "text", text: "Explain the changes in detail." }],
	timestamp: START - 100,
};
const tools = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
];
const transcript = normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools }).messages;

// A provider's answer, as its stream reports it: what was read from the cache, what was written and into which cache
// (Anthropic reports the 1-hour part; Chat Completions only what was read).
function answer(
	api: string,
	prompt: number,
	read: number,
	write: number,
	oneHour: number,
	output: number,
	toolCall = false,
): Response {
	const events: unknown[] =
		api === "anthropic-messages"
			? [
					{
						type: "message_start",
						message: {
							id: "m",
							type: "message",
							role: "assistant",
							model: "m",
							content: [],
							usage: {
								input_tokens: prompt - read - write,
								output_tokens: 1,
								cache_read_input_tokens: read,
								cache_creation_input_tokens: write,
								cache_creation: {
									ephemeral_5m_input_tokens: write - oneHour,
									ephemeral_1h_input_tokens: oneHour,
								},
							},
						},
					},
					...(toolCall
						? [
								{
									type: "content_block_start",
									index: 0,
									content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
								},
								{
									type: "content_block_delta",
									index: 0,
									delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' },
								},
							]
						: [
								{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
								{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checkpoint." } },
							]),
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: toolCall ? "tool_use" : "end_turn" },
						usage: { output_tokens: output },
					},
					{ type: "message_stop" },
				]
			: [
					{
						id: "c",
						model: "m",
						object: "chat.completion.chunk",
						created: 0,
						choices: [{ index: 0, delta: { role: "assistant", content: "Checkpoint." }, finish_reason: "stop" }],
					},
					{
						id: "c",
						model: "m",
						object: "chat.completion.chunk",
						created: 0,
						choices: [],
						usage: {
							prompt_tokens: prompt,
							completion_tokens: output,
							total_tokens: prompt + output,
							prompt_tokens_details: { cached_tokens: read },
						},
					},
				];
	const text =
		events
			.map(
				(e) =>
					`${api === "anthropic-messages" ? `event: ${(e as { type: string }).type}\n` : ""}data: ${JSON.stringify(e)}\n\n`,
			)
			.join("") + (api === "anthropic-messages" ? "" : "data: [DONE]\n\n");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

// The Codex format (Pi's openai-codex-responses adapter): a login's token shape, SSE, and its frames.
const CODEX_API = "openai-codex-responses";
const keyFor = (model: Any) =>
	model.api === CODEX_API
		? `fixture.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }))}.fixture`
		: "sk-fixture";
const codexOptions = (model: Any) => (model.api === CODEX_API ? { transport: "sse" } : {});
function codexFrames(id: string, prompt: number, read: number) {
	const item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		},
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text: "ok", annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: {
					input_tokens: prompt + 4,
					output_tokens: 1,
					total_tokens: prompt + 5,
					input_tokens_details: { cached_tokens: read },
				},
			},
		},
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
	/** What Pi counts in the context when it compacts (`preparation.tokensBefore`; by default the prompt). */
	tokensBefore?: number;
	/** What Pi's registry says an extension registered for the model's provider (`getRegisteredProviderConfig`). */
	registered?: { api?: string; streamSimple?: unknown };
	/** The provider's stream ignores the transport the extension passes (a registered handler with its own HTTP client). */
	bypass?: boolean;
	/** Pi's cache retention when the summary request is built (the setting changed after the answer). */
	summaryRet?: "short" | "long";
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
	/** Optional initial protocol-3 gateway routes for the session's fake bridge. */
	gatewayRoutes?: Record<string, Any>;
	/** At the session's start, before the period's run: what a proxy extension tells (its routes, say). */
	atStart?: (routes: (payload: unknown) => void) => void;
	/** What happens in the period's run after its answer, before Pi goes idle (a proxy's reports, say). */
	afterAnswer?: (run: {
		announce: (upstreams: readonly unknown[]) => void;
		until: (at: number) => Promise<void>;
	}) => Promise<void> | void;
}

// One session: the period's request built by Pi's real adapter and answered at 0 s (Pi idle from then), the extension's
// refreshes and summaries through the same adapter, Pi's own warmer (when started) through it too.
async function session(s: Setup) {
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: s.ret ?? "short",
				compactAtPercent: 0,
				minContextTokens: 140_000,
				...s.settings,
			},
		}),
	);
	const disk = s.store as unknown as ReturnType<typeof storeOf>;
	writeStore(dir, disk);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	delete process.env.PI_CACHE_RETENTION;
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START - 100 });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const events = {
		on: (name: string, handler: (payload: unknown) => void) => {
			listeners.set(name, [...(listeners.get(name) ?? []), handler]);
			return () => {
				listeners.set(
					name,
					(listeners.get(name) ?? []).filter((fn) => fn !== handler),
				);
			};
		},
		emit: (name: string, payload: unknown) => {
			for (const fn of [...(listeners.get(name) ?? [])]) fn(payload);
		},
	};
	const toRouteViews = (models: Record<string, Any> | undefined) =>
		Object.fromEntries(
			Object.entries(models ?? {}).map(([id, r]) => [
				id,
				{
					modelId: id,
					ownedBy: null,
					registeredApi: s.model.api,
					accounts: ((r.accounts ?? []) as Any[]).map((a) => ({
						provider: (a.expected ?? a.answered?.[0] ?? r.upstreams?.[0]?.provider ?? "provimux").split("/")[0],
						kind: a.subscription ? ("oauth" as const) : ("apikey" as const),
						priority: a.priority,
						host: null,
						forecast: {
							gateway_protocol: 3 as const,
							account: a.account,
							model: id,
							answered: a.answered ?? [],
							expected: a.expected ?? null,
							adds: a.adds === undefined ? {} : a.adds,
							billing_mode: null,
						},
					})),
				},
			]),
		);
	resetProcessModelData();
	const isGw = s.model.provider === "provimux" || s.gatewayRoutes !== undefined;
	const bridge = isGw
		? createFakeProvimuxBridge(events, {
				agentDir: dir,
				providerId: s.model.provider,
				keeperPinFormats: [],
				catalog: R.createReadingsCatalog(
					disk.meta.body,
					Object.values(disk.providers).map((p) => p.body.data),
					true,
				),
				routes: toRouteViews(s.gatewayRoutes),
			})
		: undefined;
	let pendingEntry: { model: string; entry: string | null; account?: string } | undefined;
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events,
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) =>
			commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);
	entryEvent = (payload: Any) => {
		if (payload && typeof payload === "object") {
			pendingEntry = { model: payload.model, entry: payload.entry ?? null, account: payload.account };
		}
	};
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
			return new Response(
				JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: used.reject } }),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		}
		wires.push({ at: sec(), kind, read: used.read, write: used.write, cap });
		if ([CODEX_API, "openai-responses"].includes(s.model.api))
			return new Response(
				codexFrames(`r${wires.length}`, s.prompt, used.read)
					.map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
					.join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		return answer(
			s.model.api,
			s.prompt + 4,
			used.read,
			used.write,
			used.oneHour,
			kind === "summary" ? 20 : 1,
			used.toolCall,
		);
	};
	// The session's id, for Pi's adapter: it remembers per session that strict tools were rejected.
	const sessionId = `route-clock-${++sessions}`;
	const sent = s.tools
		? normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools: s.tools }).messages
		: transcript;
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
				menu = build(
					{ requestRender() {} },
					{ fg: (_c: string, text: string) => text, bold: (text: string) => text },
					null,
					() => {},
				);
			},
		},
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			appendUsage: (kind: string, provider: string, model: string, usage: unknown) => {
				const entry = {
					type: "usage",
					id: `w${branch.length}`,
					parentId: branch.at(-1)?.id ?? null,
					kind,
					provider,
					model,
					usage,
					timestamp: new Date().toISOString(),
				};
				branch.push(entry);
				return entry;
			},
		},
		modelRegistry: {
			isUsingOAuth: () => !!s.login,
			getProvider: () => ({ auth: { oauth: { isSubscription: !!s.login } } }),
			getAvailable: () => [s.model],
			getRegisteredProviderConfig: () => s.registered,
			streamSimple: (m: Any, context: unknown, options: Any) => {
				const kind: Kind = options.maxTokens === 1 ? "refresh" : "summary";
				// The extension's own transport where it gives one (the refresh's check at the send), on to the provider.
				globalThis.fetch = transport(kind) as typeof fetch;
				return streamSimple(m, context, {
					...options,
					apiKey: keyFor(s.model),
					...codexOptions(s.model),
					maxRetries: 0,
					cacheRetention: (kind === "summary" ? s.summaryRet : undefined) ?? s.ret ?? "short",
					onPayload: async (params: unknown) => {
						s.beforeHook?.(kind);
						return options.onPayload ? options.onPayload(params) : params;
					},
					fetch: s.bypass ? transport(kind) : (options.fetch ?? transport(kind)),
				});
			},
		},
		compact: () => {
			compactions.push(sec());
			compaction = emit("session_before_compact", {
				reason: "manual",
				branchEntries: [...branch],
				signal: new AbortController().signal,
				preparation: {
					tokensBefore: s.tokensBefore ?? s.prompt,
					firstKeptEntryId: "u",
					messagesToSummarize: [],
					turnPrefixMessages: [],
					isSplitTurn: false,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				},
			}) as Promise<unknown>;
		},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	// What a proxy says served a request of a model (by default the period's).
	const updateRoutes = (payload: Any) => {
		if (!bridge || !payload?.models) return;
		bridge.setRoutes(toRouteViews(payload.models));
		bridge.emitStartupUpdate();
	};
	const announceFor = (model: string, upstreams: readonly Any[]) => {
		if (!bridge) return;
		const pe = pendingEntry?.model === model ? pendingEntry : undefined;
		pendingEntry = undefined;
		if (upstreams.length === 0) {
			if (pe?.account) {
				bridge.emitAttributed({
					modelId: model,
					account: pe.account,
					entry: pe.entry as `${string}/${string}` | null,
				});
			} else {
				bridge.emitUnattributed({ modelId: model, reason: "no_receipt" });
			}
			return;
		}
		const head = upstreams[0];
		const account = pe?.account ?? head?.account;
		if (!account) {
			bridge.emitUnattributed({ modelId: model, reason: "no_receipt" });
			return;
		}
		const entry = (pe ? pe.entry : (head?.entry ?? null)) as `${string}/${string}` | null;
		bridge.emitAttributed({ modelId: model, account, entry });
	};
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
	s.atStart?.((payload) => updateRoutes(payload));
	// Pi's own warmer: its refreshes through the same adapter and provider; its questions to the extension, recorded.
	const decisions: { at: number; answer: string | undefined }[] = [];
	const warmer =
		s.piWarmer && CacheWarmer
			? new CacheWarmer(
					{
						streamSimple: (m: Any, context: unknown, options: Any) =>
							streamSimple(m, context, {
								...options,
								apiKey: keyFor(s.model),
								...codexOptions(s.model),
								maxRetries: 0,
								sessionId,
								fetch: transport("pi"),
							}),
					},
					ctx.sessionManager,
					() => "idle",
					async (event: { action: string }) => {
						const result = emit("cache_warming_decision", event) as { action?: string } | undefined;
						decisions.push({ at: Math.round(sec()), answer: result?.action });
						return result?.action ?? event.action;
					},
				)
			: undefined;
	// The period's run: its request, as Pi sends it, and its answer at 0 s.
	emit("agent_start");
	emit("context_with_system", { messages: sent });
	// A request of Pi's, through its adapter and the extension's payload hook (each form the adapter builds).
	const ask = (messages: unknown[], kind: Kind) =>
		streamSimple(
			s.model,
			{ messages },
			{
				apiKey: keyFor(s.model),
				...codexOptions(s.model),
				sessionId,
				maxTokens: 8192,
				cacheRetention: s.ret ?? "short",
				maxRetries: 0,
				onPayload: async (payload: Record<string, unknown>) =>
					(await emit("before_provider_request", { payload })) ?? payload,
				fetch: transport(kind),
			},
		).result();
	if (s.send) {
		mock.timers.setTime(START);
		branch.push({
			type: "message",
			id: "u",
			parentId: null,
			timestamp: new Date(START - 100).toISOString(),
			message: user,
		});
		let messages: unknown[] = sent;
		for (let leg = 1; leg <= s.send.legs; leg++) {
			const reply = await ask(messages, "answer");
			assert.notEqual(reply.stopReason, "error", reply.errorMessage);
			if (leg === s.send.legs) s.whileOut?.(announce);
			emit("message_end", { message: reply });
			branch.push({
				type: "message",
				id: leg === s.send.legs ? "a" : `a${leg}`,
				parentId: branch.at(-1).id,
				timestamp: new Date(START).toISOString(),
				message: reply,
			});
			if (leg === s.send.legs) break;
			const result = {
				role: "toolResult",
				toolCallId: "toolu_1",
				toolName: "read",
				content: [{ type: "text", text: "export {};" }],
				isError: false,
				timestamp: START,
			};
			branch.push({
				type: "message",
				id: `r${leg}`,
				parentId: branch.at(-1).id,
				timestamp: new Date(START).toISOString(),
				message: result,
			});
			messages = [...messages, reply, result];
			emit("context_with_system", { messages });
		}
		warmer?.start(
			{ model: s.model, context: { messages: sent }, options: { cacheRetention: s.ret ?? "short", sessionId } },
			() => true,
		);
	} else {
		let original: unknown;
		await streamSimple(
			s.model,
			{ messages: sent },
			{
				apiKey: keyFor(s.model),
				...codexOptions(s.model),
				sessionId,
				maxTokens: 8192,
				cacheRetention: s.ret ?? "short",
				maxRetries: 0,
				onPayload: async (payload: Record<string, unknown>) => {
					original = (await emit("before_provider_request", { payload })) ?? payload;
					throw new Error("captured without transport");
				},
			},
		).result();
		assert.ok(original, "the adapter built the period's request");
		warmer?.start({ model: s.model, context: { messages: sent }, options: { cacheRetention: "short" } }, () => true);
		mock.timers.setTime(START);
		const { read, write, oneHour } = s.answered;
		const usage = {
			input: s.prompt - read - write,
			output: 5,
			cacheRead: read,
			cacheWrite: write,
			...(s.model.api === "anthropic-messages" ? { cacheWrite1h: oneHour } : {}),
			totalTokens: s.prompt + 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, total: 0 },
		};
		const reply = {
			role: "assistant",
			content: [{ type: "text", text: "Here are the changes." }],
			api: s.model.api,
			provider: s.model.provider,
			model: s.model.id,
			timestamp: START,
			stopReason: "stop",
			usage,
		};
		s.whileOut?.(announce);
		emit("message_end", { message: reply });
		branch.push({
			type: "message",
			id: "u",
			parentId: null,
			timestamp: new Date(START - 100).toISOString(),
			message: user,
		});
		branch.push({
			type: "message",
			id: "a",
			parentId: "u",
			timestamp: new Date(START).toISOString(),
			message: reply,
		});
	}
	await s.afterAnswer?.({ announce, until });
	emit("agent_settled", { aborted: false });
	warmer?.onAgentSettled();
	const decide = () =>
		emit("cache_warming_decision", {
			type: "cache_warming_decision",
			warmCost: 0.18,
			missCost: 2.07,
			continuationProbability: 0.15,
			action: "warm",
		}) as { action?: string } | undefined;
	const command = async () => {
		notes.length = 0;
		await commands.get("cache-keeper")?.("", ctx);
		return notes.join("\n");
	};
	const traces = () =>
		readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line: string) => JSON.parse(line));
	// Keep-warm switched off in this window's settings menu: down to it, then through its values to off.
	const switchOffInMenu = async () => {
		await commands.get("cache-keeper-settings")?.("", ctx);
		assert.ok(menu, "Pi's settings menu");
		// The menu opens on this session: the first row switches it to the defaults for all sessions.
		menu.handleInput(" ");
		// Past compacting when full, its cap and compacting before expiry.
		for (let i = 0; i < 4; i++) menu.handleInput("\x1b[B");
		for (
			let i = 0;
			i < 24 && JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).cacheKeeper.keepWarmMinutes !== 0;
			i++
		)
			menu.handleInput(" ");
		assert.equal(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).cacheKeeper.keepWarmMinutes, 0);
	};
	// The next real message at `at`: what the provider reads for it (sent through Pi's adapter, outside the extension).
	const continueAt = async (at: number) => {
		await until(at);
		return streamSimple(
			s.model,
			{ messages: sent },
			{
				apiKey: keyFor(s.model),
				...codexOptions(s.model),
				sessionId,
				maxTokens: 8192,
				cacheRetention: s.ret ?? "short",
				maxRetries: 0,
				fetch: transport("answer"),
			},
		).result();
	};
	return {
		notes,
		routes: (payload: unknown) => updateRoutes(payload),
		/** The readings the gateway's pi-provimux holds from now on (its own refresh, or another window's). */
		gatewayReadings: (held: Any) =>
			bridge?.setCatalog(
				R.createReadingsCatalog(
					held.meta.body,
					Object.values(held.providers as Record<string, Any>).map((p) => p.body.data),
					true,
				),
			),
		ctx,
		emit,
		wires,
		decisions,
		announceFor,
		switchOffInMenu,
		statuses,
		compactions,
		branch,
		until,
		decide,
		command,
		announce,
		traces,
		streamSimple,
		continueAt,
		compaction: () => compaction,
		done: () => {
			warmer?.cancel();
			emit("session_shutdown");
			bridge?.dispose();
			mock.timers.reset();
		},
	};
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
	/** The gateway's accounts that name the entry, by marker (the first one answers); by default one. */
	markers?: string[];
	/** Each marker's priority at the gateway (by default 1 for each: alone, the top; several, a pool). */
	priorities?: number[];
	/** Each marker's entry (by default the model's own on its route). */
	entries?: string[];
	/** What the gateway adds on each marker's account (by default the hour on a Claude login, nothing on a key). */
	adds?: Array<Record<string, string> | null>;
	/** Called as the provider serves a request (a refresh or a summary), before it answers. */
	onServe?: (kind: string) => void;
	/** What a refresh reads and writes, where it is not the whole prompt read. */
	refreshServes?: { read: number; write: number; oneHour: number };
	/** The prompt's size (by default 200,000). */
	prompt?: number;
	/** pi-provimux has not listed the model's accounts (yet): its answers come before the listing. */
	unlisted?: boolean;
	/** The gateway's answer names no account (no marker). */
	noMarker?: boolean;
	/** The list as pi-provimux 106 gives it: the route's upstream is the entry (its provider the entry's), each account
	 * row names the entry it answered with, and the answer's upstream is the entry too. */
	listed106?: boolean;
	/** The Claude model, where not Opus 5.5 (its entries must be among the summaries). */
	claudeId?: string;
	/** Called just before the extension's payload hook of a request it sends. */
	beforeHook?: (kind: Kind) => void;
	/** What Pi counts in the context when it compacts. */
	tokensBefore?: number;
	registered?: { api?: string; streamSimple?: unknown };
	bypass?: boolean;
	summaryRet?: "short" | "long";
	/** The period's run sends its request(s) through Pi's adapter (two legs: a tool call between). */
	send?: { legs: 1 | 2 };
	/** What each of the run's answers reads and writes (the n-th answer), where it is not the default. */
	answerServes?: (n: number) => { read: number; write: number; oneHour: number };
}
function toFixtureReading(one: Any): ReturnType<typeof fixtureSummary> {
	const ref: string = one.ref ?? `${one.provider}/${one.model}`;
	const provider: string = one.provider;
	const ctrl = (one.request_controls?.items ?? []).find((item: Any) => item.id === "cache.retention");
	const baseOpts: Any[] = ctrl?.options ?? [];
	const isOpenAi = provider === "openai" || baseOpts.some((o: Any) => o.value === "12h" || o.value === "30m");
	let retention: typeof ANTHROPIC_RETENTION | null = null;
	if (baseOpts.length > 0) {
		const template = isOpenAi ? OPENAI_RETENTION : ANTHROPIC_RETENTION;
		const templateIds = profileIds(template);
		const wantedTiers = new Set(baseOpts.map((o: Any) => o.attributes?.profile));
		const tierOf = (profile: string) => (profile === templateIds.short ? "short" : "long");
		retention = { options: template.options.filter((o) => wantedTiers.has(tierOf(o.profile))) };
	}
	const ids = profileIds(retention);
	const ratesList: Any[] = one.price_at_publication?.rates ?? [];
	const findRate = (meter: string) => ratesList.find((r: Any) => r.meter === meter)?.amount ?? null;
	const writeRates = ratesList.filter((r: Any) => r.meter === "text.cache_write");
	const shortSec = isOpenAi ? 1800 : 300;
	const longSec = isOpenAi ? 43_200 : 3600;
	const cardOf = (
		input: number | null,
		output: number | null,
		cacheRead: number | null,
		cw: Record<string, number | null>,
	) => ({
		input,
		output,
		cache_read: cacheRead,
		cache_write: cw,
	});
	const baseWrite: Record<string, number | null> = {};
	if (writeRates.length > 0) {
		const ws =
			writeRates.find((r: Any) => r.lifetime_s === shortSec)?.amount ??
			writeRates.find((r: Any) => r.lifetime_s == null)?.amount ??
			null;
		const wl =
			writeRates.find((r: Any) => r.lifetime_s === longSec)?.amount ??
			writeRates.find((r: Any) => r.lifetime_s == null)?.amount ??
			null;
		if (ws !== null || wl !== null) {
			baseWrite[ids.short] = ws;
			if (ids.long !== null) baseWrite[ids.long] = wl;
		}
	}
	const textRates: Array<{ when: Record<string, unknown>; value: ReturnType<typeof cardOf> }> = [];
	const tiers: Any[] = [...(one.price_at_publication?.tiers ?? [])].sort(
		(a, b) => b.input_tokens_above - a.input_tokens_above,
	);
	for (const t of tiers) {
		const cwl: Any[] = t.cache_write_lifetimes ?? [];
		const tw: Record<string, number | null> =
			cwl.length > 0
				? {
						[ids.short]: cwl.find((x: Any) => x.lifetime_s === shortSec)?.price ?? null,
						...(ids.long !== null
							? { [ids.long]: cwl.find((x: Any) => x.lifetime_s === longSec)?.price ?? null }
							: {}),
					}
				: t.cache_write != null
					? { "*": t.cache_write }
					: {};
		textRates.push({
			when: { context_tokens_gt: t.input_tokens_above },
			value: cardOf(t.input ?? null, t.output ?? null, t.cache_read ?? null, tw),
		});
	}
	const baseIn = findRate("text.input");
	const baseOut = findRate("text.output");
	const baseRead = findRate("text.cache_read");
	if (baseIn !== null || baseOut !== null || baseRead !== null || Object.keys(baseWrite).length > 0) {
		textRates.push({ when: {}, value: cardOf(baseIn, baseOut, baseRead, baseWrite) });
	}
	const byThrough = new Map<string, number>();
	for (const l of (one.cache_lifetime?.lifetimes ?? []) as Any[]) {
		if (
			l.client === "agent+cliproxyapi" &&
			(l.retention_profile === "short" || l.retention_profile === "long") &&
			typeof l.lifetime_s === "number"
		) {
			const prev = byThrough.get(l.retention_profile);
			byThrough.set(l.retention_profile, prev === undefined ? l.lifetime_s : Math.min(prev, l.lifetime_s));
		}
	}
	const lifetimes = [...byThrough.entries()].map(([retention_profile, lifetime_s]) => ({
		retention_profile: retention_profile as "short" | "long",
		client: "agent+cliproxyapi",
		lifetime_s,
	}));
	const billing =
		one.pricing?.billing === "reference"
			? "reference"
			: one.pricing?.billing === "not_applicable"
				? "not_applicable"
				: "per_use";
	const priceFrom = one.price_from ?? one.pricing?.reference_ref ?? (billing === "reference" ? ref : null);
	return fixtureSummary(ref, {
		window: one.safe?.input_window?.value ?? null,
		maxOutput: one.safe?.max_output?.value ?? null,
		short: one.safe?.cache_short?.value ?? null,
		long: one.safe?.cache_long?.value ?? null,
		access: one.access ?? "api",
		billing,
		priceFrom,
		retention,
		textRates,
		lifetimes,
		piRef: null,
		...(isOpenAi ? { recommendedApi: "responses" } : {}),
	});
}

async function replay(c: Case, warm: boolean) {
	let answers = 0;
	const claude = c.claude ?? true;
	const provider = claude ? "anthropic" : c.login ? "openai-codex" : "openai";
	const id = claude ? (c.claudeId ?? "claude-opus-5-5") : "gpt-6.2-sol";
	const ref = `${claude && c.login ? "claude-subscription" : provider}/${id}`;
	const model = {
		...MODELS[provider][id],
		...(c.gateway ? { provider: "provimux" } : {}),
		...(c.piCost ? { cost: c.piCost } : {}),
	};
	const upstream = c.listed106
		? { provider: ref.split("/")[0], model: id, subscription: !!c.login, entry: ref }
		: { provider, entry: ref, subscription: !!c.login };
	const accounts = (c.markers ?? ["a.aaaaaaaaaaaaaaaaaaaa"]).map((account, i) => ({
		account,
		priority: c.priorities?.[i] ?? 1,
		subscription: !!c.login,
		answered: c.listed106 ? [c.entries?.[i] ?? ref] : [],
		expected: c.entries?.[i] ?? ref,
		adds:
			c.adds !== undefined && i < c.adds.length
				? (c.adds[i] as Record<string, string> | null)
				: c.login && claude
					? { "cache.retention": "1h" }
					: {},
	}));
	const prompt = c.prompt ?? PROMPT;
	const gatewayRoutes = c.gateway && !c.unlisted ? { [id]: { upstreams: [upstream], accounts } } : undefined;
	const fixtureReadings = (c.summaries ?? dataset.summaries).map(toFixtureReading);
	const store = storeOf(fixtureReadings, { piProviders: dataset.piProviders, checkedAt: 1 });
	const named = c.named === undefined ? ref : c.named;
	const w = await session({
		model,
		store,
		gatewayRoutes,
		login: c.login,
		ret: c.ret ?? "short",
		settings: { keepWarmMinutes: warm ? 120 : 0, compactBeforeExpiry: !warm, ...c.settings },
		prompt,
		...(c.beforeHook ? { beforeHook: c.beforeHook } : {}),
		...(c.tokensBefore !== undefined ? { tokensBefore: c.tokensBefore } : {}),
		...(c.registered ? { registered: c.registered } : {}),
		...(c.bypass ? { bypass: true } : {}),
		...(c.summaryRet ? { summaryRet: c.summaryRet } : {}),
		...(c.send ? { send: c.send } : {}),
		answered: { read: prompt - 100, write: claude ? 100 : 0, oneHour: c.hour ? 100 : 0 },
		serve: ({ kind }) => {
			if (kind === "answer" && c.answerServes) return c.answerServes(++answers);
			if (kind !== "answer") c.onServe?.(kind);
			if (kind === "refresh" && c.refreshServes) return c.refreshServes;
			return { read: prompt, write: 0, oneHour: 0 };
		},
		whileOut: c.gateway
			? (announce) => {
					entryEvent?.({
						provider: "provimux",
						model: id,
						entry: named,
						...(c.noMarker ? {} : { account: accounts[0].account }),
					});
					announce(named === null ? [] : [{ ...upstream, entry: named }]);
				}
			: undefined,
	});
	return Object.assign(w, {
		tell: (account: string) => {
			entryEvent?.({ provider: "provimux", model: id, entry: ref, account });
			w.announce([upstream]);
		},
	});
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
				assert.match(
					shown,
					/keep warm while you are away: on, but model data from providers\.dev is off, so this extension sends no refresh; keeping the cache warm is left to Pi/,
				);
			} else {
				// The try before expiry is skipped (with model data off nothing is known, so an earlier check may say so first).
				assert.ok(w.traces().some((r: Any) => r.event === "expiry" && r.action === "skip"));
				assert.ok(!w.traces().some((r: Any) => r.event === "expiry" && r.action === "compact"));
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
			// An answer that names no entry is no other route: the footer has no warning, and /cache-keeper says the last
			// answer's values plainly, unknown as in the footer, never the route's $4/$20 alone.
			assert.doesNotMatch(w.statuses.at(-1), /⚠/);
			const shown = await w.command();
			assert.doesNotMatch(shown, /the last answer came from/);
			assert.match(
				shown,
				/model data from providers\.dev: claude-subscription\/claude-opus-5-5: [^;]*; the last answer: no providers\.dev entry for this model[^\n]*\. The footer shows the last answer's values/,
			);
		} finally {
			w.done();
		}
	}
	// The same answer naming its entry: the summary goes out at 3,580 s (20 s before the hour).
	const named = await replay({ gateway: true, login: true, hour: true }, false);
	try {
		await named.until(3600);
		assert.deepEqual(
			summaries(named).map((one: Wire) => one.at),
			[3580],
		);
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
			assert.ok(near(first.budget.missCost, 0.96), "a miss on the 5-minute write ($5) less the read");
			assert.equal(first.budget.limit, 23, "as many refreshes as the miss pays for: $0.96 / $0.04002");
		} finally {
			w.done();
		}
	}
});

// Item 5. The budget follows the lifetime the request reached the provider with (R5): a short request whose answer
// wrote its whole prompt to the 1-hour cache was on the hour, so a miss is the hour's write ($8): 200,000 at $8 less the
// read at $0.20 = $1.56.
test("the miss budget follows the lifetime R5 gives: a 1-hour request whose answer confirms a 1-hour write has a $1.56 budget, and an unadvertised 1-hour write on a short request is declined", async () => {
	const w = await replay({ hour: true, ret: "long" }, true);
	try {
		await w.until(3600);
		const [first] = refreshes(w);
		assert.ok(first, "refreshed before the hour");
		assert.ok(near(first.budget.missCost, 1.56), JSON.stringify(first.budget));
		assert.equal(first.budget.limit, 38, "$1.56 / $0.04002");
		assert.match(w.statuses.at(-1), /of 38 refreshes/);
	} finally {
		w.done();
	}
	// No reportedMs upgrade when a short request receives an unadvertised 1h write.
	const unadvertised = await replay({ hour: true }, true);
	try {
		await unadvertised.until(3600);
		assert.deepEqual(refreshes(unadvertised), []);
	} finally {
		unadvertised.done();
	}
});

// Item 11. A price providers.dev does not publish (the entry's rates and tiers removed): no refresh, and no summary
// before expiry (before: refreshed at 275 s as 1 of 10, summarized at 280 s).
test("an unknown price: no refresh at 275 s and no summary at 280 s", async () => {
	const unpriced = dataset.summaries.map((one: Any) => ({
		...one,
		price_at_publication: { ...one.price_at_publication, rates: [], tiers: [] },
	}));
	for (const warm of [true, false]) {
		const w = await replay({ summaries: unpriced }, warm);
		try {
			await w.until(300);
			assert.deepEqual(w.wires, [], warm ? "no refresh" : "no summary");
			if (warm) assert.match(w.statuses.at(-1), /keep-warm: Pi's \(price unknown\)/);
			else
				assert.ok(
					w
						.traces()
						.some(
							(r: Any) =>
								r.event === "expiry" &&
								r.action === "skip" &&
								/^providers\.dev publishes no complete price for this request/.test(r.reason),
						),
				);
		} finally {
			w.done();
		}
	}
});

// ---- The second review: one gate, read fresh at the moment of sending (dispatch.ts).
const { saveConfig } = await import("../src/config.ts");
const { noticeOf } = await import("../src/warm-notice.ts");
const A = "a.aaaaaaaaaaaaaaaaaaaa";
const B = "a.bbbbbbbbbbbbbbbbbbbb";
const restore = () =>
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { cacheRetention: "short" } }));

// Item 2: another window turns model data off after the period started (its settings saved to disk). The gate reads the
// setting from disk at the send: no refresh at 275 s, no summary at 280 s, from that moment on.
test("model data turned off in another window (on disk): no refresh at 275 s and no summary at 280 s", async () => {
	for (const warm of [true, false]) {
		const w = await replay({}, warm);
		try {
			saveConfig({ modelData: false }, dir);
			await w.until(300);
			assert.deepEqual(w.wires, [], warm ? "no refresh" : "no summary");
		} finally {
			w.done();
			restore();
		}
	}
});

// Item 4: through Provimux two accounts name the one entry; A answers, then the gateway names B (idle, or during the
// first refresh). The period rests on A: a change of marker ends it, and paid actions wait for the next answer (no
// summary before expiry either). /cache-keeper names each account by its marker.
test("the pool rule, in the gate: A and B at one priority send nothing after A answers; with B a lower fallback, A's answer is kept warm, and B named since stops paid actions", async () => {
	// A pool: either may serve the next request, so its price is not known before it leaves, also after A answered.
	const pool = await replay({ gateway: true, markers: [A, B] }, true);
	try {
		await pool.until(300);
		assert.deepEqual(pool.wires, [], "no refresh in a pool");
		assert.match(pool.statuses.at(-1), /keep-warm: Pi's \(several accounts\)/);
		assert.match(
			await pool.command(),
			/left to Pi's own warming: more than one account shares the top priority \(a pool\)/,
		);
	} finally {
		pool.done();
	}
	// A over B: A's answer is the top account's, alone there: kept warm.
	const top = await replay({ gateway: true, markers: [A, B], priorities: [5, 1] }, true);
	try {
		// A is the account tried first: no warning, so /cache-keeper names no other answer either.
		assert.doesNotMatch(top.statuses.at(-1), /⚠/);
		assert.doesNotMatch(await top.command(), /the last answer came from/);
		await top.until(280);
		assert.deepEqual(
			top.wires.map((one: Wire) => [one.kind, one.at]),
			[["refresh", 275]],
		);
	} finally {
		top.done();
	}
	// B, the fallback, named while idle: the latest answer is no longer the top account's: nothing more is sent (nor a
	// summary before expiry), and /cache-keeper names B by its marker.
	const fell = await replay(
		{ gateway: true, markers: [A, B], priorities: [5, 1], settings: { compactBeforeExpiry: true } },
		true,
	);
	try {
		fell.tell(B);
		await fell.until(300);
		assert.deepEqual(fell.wires, [], "no refresh, and no summary before expiry");
		assert.match(await fell.command(), new RegExp(`via account ${B.replace(/\./g, "\\.")}:`));
	} finally {
		fell.done();
	}
});

// The bound: one paid request may land on the fallback. The refresh at 275 s is answered by B (an API key below the
// login): booked at B's entry, as the write it was, and nothing more is sent until the next real answer.
test("a refresh the fallback answers: booked at the answering entry, as a write, and paid actions stop until the next answer", async () => {
	let w: Any;
	w = await replay(
		{
			gateway: true,
			login: true,
			hour: true,
			markers: [A, B],
			priorities: [5, 1],
			entries: ["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"],
			// The key has no copy of the login's cache: it writes the whole context, into its own 5-minute cache.
			refreshServes: { read: 0, write: PROMPT, oneHour: 0 },
			onServe: (kind) => {
				if (kind === "refresh" && w) {
					entryEvent?.({
						provider: "provimux",
						model: "claude-opus-5-5",
						entry: "anthropic/claude-opus-5-5",
						account: B,
					});
					w.announce([{ provider: "anthropic", entry: "anthropic/claude-opus-5-5", subscription: false }]);
				}
			},
		},
		true,
	);
	try {
		await w.until(3600 + 600);
		const sent = w.wires.filter((one: Wire) => one.kind === "refresh");
		assert.deepEqual(
			sent.map((one: Wire) => one.at),
			[3420],
			"one refresh, and none after it landed on the fallback",
		);
		const [first] = refreshes(w);
		// As the write it was, at the API key's price: its split not told (a 1-hour count of 0 is never five minutes), so at
		// the lifetime R5 gives it, what the gateway adds on the key's row (here the hour, $8): 4 in at $4, 200,000 written
		// at $8, 1 out at $20.
		assert.ok(near(first.usage.cost, (4 * 4 + 200_000 * 8 + 20) / 1e6), JSON.stringify(first.usage));
		assert.ok(near(first.budget.spent, first.usage.cost), "booked as said");
		assert.match(
			first.reason,
			/^the refresh was answered by another account \(a\.b+\) than a\.a+; through a gateway with a fallback account, at most one refresh or summary can be served by the fallback \(for example a paid API key while your subscription is exhausted\)\. It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message$/,
		);
	} finally {
		w.done();
	}
});

// Item 5: every text says the cost the refresh was booked at, the gate's quote: never Pi's own (here $100 a million).
test("the transcript says the booked cost, the quote's: $0.04, never Pi's $20.00", async () => {
	const w = await replay({ piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }, true);
	try {
		await w.until(280);
		const [first] = refreshes(w);
		assert.ok(near(first.usage.cost, 0.040036), JSON.stringify(first.usage));
		assert.equal(
			noticeOf(first)?.text,
			"Cache warmed (pi-cache-keeper, refresh 1): 99% of 200k from the cache, $0.04; 1 of 23 refreshes, $0.04 spent (estimated at providers.dev's published prices), a miss costs $0.96",
		);
	} finally {
		w.done();
	}
});

// R3, the review's case: GPT-6.2 Sol on OpenAI's API at 272,000 tokens, the edge of its price by size. Its refresh
// reported 272,004 (above 272,000) and was billed in the tier above. A refresh within 1% under a published boundary
// (TIER_MARGIN) is refused at the gate: the period is left to Pi, and nothing is sent. Further under it (268,000), the
// refresh goes out, and is booked at its own size's tier.
test("a refresh within 1% under a price tier boundary is never sent; further under it, it is, booked at its own tier", async () => {
	const w = await replay({ claude: false, prompt: 272_000 }, true);
	try {
		await w.until(1800);
		assert.equal(refreshes(w).length, 0);
		assert.equal(w.wires.filter((one: Wire) => one.kind === "refresh").length, 0, "nothing sent");
		assert.match(
			await w.command(),
			/within 1% under a published price tier boundary, so the price it is billed at is not known before it leaves/,
		);
	} finally {
		w.done();
	}
	const under = await replay({ claude: false, prompt: 268_000 }, true);
	try {
		await under.until(1800);
		const [first] = refreshes(under);
		assert.ok(first, "refreshed at 1,710 s");
		assert.ok(near(first.usage.cost, first.budget.spent), "booked and said at one cost");
		// 4 in at $2, 268,000 read at $0.10, 1 out at $10: the base tier of its own size.
		assert.ok(near(first.usage.cost, 0.026818), `${first.usage.cost}`);
	} finally {
		under.done();
	}
});

// Item 6: /cache-keeper for a direct session reads the price at the request's size, as the footer does: GPT-6.2 Sol at
// 300,000 tokens is $4/$15, above its 272,000-token tier.
test("/cache-keeper reads the price at the request's own size: $4/$15 at 300,000 tokens, as the footer", async () => {
	const w = await replay({ claude: false, prompt: 300_000 }, true);
	try {
		assert.match(w.statuses.at(-1), /api \$4\/\$15 per M above 272k$/);
		assert.match(
			await w.command(),
			/model data from providers\.dev: openai\/gpt-6\.2-sol: API, [^;]*\$4\/\$15 per million in\/out/,
		);
	} finally {
		w.done();
	}
});

// Item 11: the one-hour write price removed from the published Opus entry; the answer wrote its whole prompt to the
// 1-hour cache, so a request reaches the provider on the hour, whose write price is unknown. No summary when full, none
// for /compact through the cached path, no refresh.
test("no published price for the lifetime the answer showed (the hour): no summary when full, none on /compact, no refresh", async () => {
	const one = structuredClone(dataset.summaries.find((x: Any) => x.ref === "anthropic/claude-opus-5-5"));
	one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600);
	const summariesWithout = dataset.summaries.map((x: Any) => (x.ref === one.ref ? one : x));
	const full = await replay(
		{ hour: true, summaries: summariesWithout, settings: { compactBeforeExpiry: false, compactAtTokens: 145_000 } },
		false,
	);
	try {
		await full.until(100);
		assert.deepEqual(full.wires, [], "no summary when full");
		assert.equal(full.compactions.length, 0, "not even started");
	} finally {
		full.done();
	}
	const manual = await replay(
		{ hour: true, ret: "long", summaries: summariesWithout, settings: { compactBeforeExpiry: false } },
		false,
	);
	try {
		await manual.until(60);
		manual.ctx.compact();
		await manual.compaction();
		assert.deepEqual(manual.wires, [], "no summary on /compact: Pi's own compaction");
		const record = manual.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record.outcome, "fallback");
		assert.match(record.reason, /^providers\.dev publishes no complete price for this request/);
	} finally {
		manual.done();
	}
	const warm = await replay({ hour: true, summaries: summariesWithout }, true);
	try {
		await warm.until(3600);
		assert.deepEqual(warm.wires, [], "no refresh");
	} finally {
		warm.done();
	}
});

// The advisor's 5: a compaction this extension started (before expiry) that the gate refuses at the send is cancelled,
// never left to Pi's summarizer. Here model data goes off between the start and the summary request.
test("a compaction the extension started and the gate refuses is cancelled, not handed to Pi's summarizer", async () => {
	const w = await replay({}, false);
	try {
		const compact = w.ctx.compact;
		w.ctx.compact = (...args: Any[]) => {
			saveConfig({ modelData: false }, dir);
			return compact(...args);
		};
		await w.until(300);
		assert.deepEqual(w.wires, [], "no summary request");
		assert.equal(w.compactions.length, 1, "the extension started one at 280 s");
		assert.deepEqual(await w.compaction(), { cancel: true });
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record.outcome, "cancelled");
		assert.match(record.reason, /model data from providers\.dev is off/);
	} finally {
		w.done();
		restore();
	}
});

// The owner's own setup (the advisor's replay): Opus 5.5 through Provimux, his Claude login at priority 5 (the gateway adds
// the hour there) and an Anthropic API key at priority 1 as its fallback, on another entry (it adds nothing); Pi's
// cacheRetention "short". The login answers and writes its whole prompt to the hour. The request's tier and lifetime are
// read on the login's row, its addition included (never on both accounts' listed route, which read "short, 300 s"): kept
// warm for the hour, refreshed at 3,420 s; with keep-warm off, the summary before expiry at 3,580 s.
const SUB = "s.ssssssssssssssssssss";
const KEY = "k.kkkkkkkkkkkkkkkkkkkk";
const owner: Case = {
	gateway: true,
	login: true,
	hour: true,
	ret: "short",
	markers: [SUB, KEY],
	priorities: [5, 1],
	entries: ["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"],
	adds: [{ "cache.retention": "1h" }, {}],
};
test("the owner's shape (login at priority 5 adding the hour, a key at priority 1 adding nothing, Pi short): refreshed at 3,420 s; the summary before expiry at 3,580 s", async () => {
	const warm = await replay(owner, true);
	try {
		assert.match(warm.statuses.at(-1), /long 1h \(in use\)/, "the tier the login's row gives");
		await warm.until(3600);
		assert.deepEqual(
			warm.wires.map((one: Wire) => [one.kind, one.at]),
			[["refresh", 3420]],
		);
		const [first] = refreshes(warm);
		assert.equal(first.lifetimeSeconds, 3600);
		assert.ok(near(first.budget.missCost, 1.56), "a miss at the hour's write");
	} finally {
		warm.done();
	}
	const expiry = await replay(owner, false);
	try {
		await expiry.until(3600);
		assert.deepEqual(
			summaries(expiry).map((one: Wire) => one.at),
			[3580],
		);
	} finally {
		expiry.done();
	}
});

// ------------------------------------------------------------------------------- the review of 2026-12-01

const { REFUSED } = await import("../src/dispatch.ts");

// A1. pi-provimux's answers can come before its listing of the model's accounts (and a resumed session reads the last
// answer's record before any listing): a gateway's route without its listing is refused in the gate itself, with or
// without a marker. Before: refreshed at 275 s and summarized at 280 s on the answer's route alone.
test("a gateway's answer before its account listing: no refresh and no summary, with or without a marker", async () => {
	for (const noMarker of [false, true]) {
		for (const warm of [true, false]) {
			const w = await replay({ gateway: true, unlisted: true, ...(noMarker ? { noMarker } : {}) }, warm);
			try {
				await w.until(300);
				const label = `${noMarker ? "no marker" : "a marker"}, ${warm ? "keep-warm" : "compact before expiry"}`;
				assert.deepEqual(
					w.wires.filter((one: Wire) => one.kind !== "answer"),
					[],
					`${label}: nothing sent`,
				);
				if (noMarker && !warm) {
					// Protocol 3 clears unattributed_ordinary answers; with no account listing either, lifetime is unknown so no expiry summary timer arms.
					assert.match(await w.command(), /cache: lifetime unknown/);
				} else {
					assert.ok(
						w
							.traces()
							.some(
								(r: Any) =>
									r.reason === REFUSED.noRows ||
									r.notOwned === REFUSED.noRows ||
									(typeof r.reason === "string" &&
										(r.reason.includes(REFUSED.noRows) ||
											(noMarker && r.reason.includes("did not name the route")))),
							),
						`${label}: ${JSON.stringify(w.traces())}`,
					);
				}
			} finally {
				w.done();
			}
		}
	}
});

// A5. Model data switched off after the summary request was built, before it was sent (the review's case, during the
// adapter's credential lookup): the gate reads again at the send (`fetch`), so it does not leave, and the compaction the
// extension started is cancelled. Before: sent at 280 s with model data off.
test("the cached summary is quoted again at its send: model data off after its payload was built, it does not leave", async () => {
	const w = await replay({ beforeHook: (kind) => kind === "summary" && saveConfig({ modelData: false }, dir) }, false);
	try {
		await w.until(300);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "summary"),
			[],
			"nothing sent",
		);
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.deepEqual(
			[record?.trigger, record?.outcome, record?.reason],
			["expiry", "cancelled", REFUSED.modelDataOff],
		);
		assert.deepEqual(await w.compaction(), { cancel: true });
	} finally {
		w.done();
	}
});

// C. Pi stores the usage an extension's summary returns as given: its cost is the ledger's estimate at providers.dev's
// published prices, never the figure Pi worked out from its own registered price (here $100 a million for everything,
// $20.0024): 4 in at $4, 200,000 read at $0.20, 20 out at $20 = $0.040416.
test("Pi's record of an extension summary carries the ledger's estimate as its cost", async () => {
	const w = await replay({ piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }, false);
	try {
		await w.until(300);
		const result = (await w.compaction()) as Any;
		assert.ok(result?.compaction, JSON.stringify(result));
		const cost = result.compaction.usage.cost;
		assert.ok(near(cost.total, 0.040416), JSON.stringify(cost));
		assert.ok(
			near(cost.cacheRead, 0.04) && near(cost.input, 0.000016) && near(cost.output, 0.0004),
			JSON.stringify(cost),
		);
		assert.equal(cost.totalFromProvider, false);
	} finally {
		w.done();
	}
});

test("Pi's record of an extension summary clears cost to zero when failover answers with entry: null while keeping tokens", async () => {
	let w: Any;
	w = await replay(
		{
			gateway: true,
			piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 },
			markers: [A, B],
			priorities: [5, 1],
			onServe: (kind) => {
				if (kind === "summary" && w) {
					entryEvent?.({ provider: "provimux", model: "claude-opus-5-5", entry: null, account: B });
					w.announce([{ provider: "anthropic", entry: null, account: B, subscription: false }]);
				}
			},
		},
		false,
	);
	try {
		await w.until(300);
		const result = (await w.compaction()) as Any;
		assert.ok(result?.compaction, JSON.stringify(result));
		assert.equal(result.compaction.usage.cacheRead, PROMPT);
		assert.equal(result.compaction.usage.output, 20);
		assert.deepEqual(result.compaction.usage.cost, {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
			totalFromProvider: false,
		});
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record?.response?.usage?.costUnknown, true, JSON.stringify(record?.response?.usage));
	} finally {
		w.done();
	}
});

// B. The ledger is display only, each call at its own reported usage. A refresh the fallback key answered, the key's
// entry publishing no cache-write price (the review's case, booked before at the quote's $1.60): unknown, said so; and
// the limit is not moved by it (paid actions stop on the fallback answer, as before).
test("the ledger: a fallback key's write with no published price is unknown, said so; the bound still stops paid actions", async () => {
	const dataset = JSON.parse(readFileSync(new URL("./fixtures/review-dataset.json", import.meta.url), "utf8"));
	const KEY = "anthropic/claude-opus-5-5";
	const unpriced = dataset.summaries.map((one: Any) =>
		one.ref === KEY
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.meter !== "text.cache_write"),
						tiers: [],
					},
				}
			: one,
	);
	let w: Any;
	w = await replay(
		{
			gateway: true,
			login: true,
			hour: true,
			summaries: unpriced,
			markers: [A, B],
			priorities: [5, 1],
			entries: ["claude-subscription/claude-opus-5-5", KEY],
			refreshServes: { read: 0, write: PROMPT, oneHour: 0 },
			onServe: (kind) => {
				if (kind === "refresh" && w) {
					entryEvent?.({ provider: "provimux", model: "claude-opus-5-5", entry: KEY, account: B });
					w.announce([{ provider: "anthropic", entry: KEY, subscription: false }]);
				}
			},
		},
		true,
	);
	try {
		await w.until(3600 + 600);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
		const [first] = refreshes(w);
		assert.equal(first.usage.costUnknown, true, JSON.stringify(first.usage));
		assert.equal(first.budget.spent, null);
		assert.match(noticeOf(first)?.text ?? "", /cost unknown/);
		assert.match(first.reason, /answered by another account/);
	} finally {
		w.done();
	}
});

// B. Writes by the bucket they were reported in: a refresh that wrote 100,000 tokens in each cache (the review's case,
// booked before at one write price): the 5-minute part at $5, the hour's at $8.
test("the ledger books writes by their reported bucket: 5 minutes at $5, the hour at $8", async () => {
	const w = await replay({ refreshServes: { read: 0, write: PROMPT, oneHour: 100_000 } }, true);
	try {
		await w.until(300);
		const [first] = refreshes(w);
		// 4 in at $4, 100,000 at $5, 100,000 at $8, 1 out at $20.
		assert.ok(near(first.usage.cost, (4 * 4 + 100_000 * 5 + 100_000 * 8 + 20) / 1e6), JSON.stringify(first.usage));
		assert.equal(first.stop, "missed", "a refresh that wrote the context is a miss");
	} finally {
		w.done();
	}
});

// ------------------------------------------------------------------------------- the review of 2026-12-01, the fourth

// Fix 6, the review's owner-unknown case: the owner's route (the login at priority 5 adding the hour, a key at 1), the
// login entry's hour write rate removed, and an answer whose split was left out (Pi reads it as a 1-hour count of 0).
// Pi's 0 is never five minutes: the request reaches the provider on the hour the gateway adds, whose write price is not
// published, so nothing is sent, when full or kept warm (before: a summary priced at the 5 minutes wrote 200,000 at the hour).
test("the owner's route with the hour's write rate removed and the split left out: nothing is sent", async () => {
	const LOGIN = "claude-subscription/claude-opus-5-5";
	const noHour = dataset.summaries.map((one: Any) =>
		one.ref === LOGIN
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	for (const warm of [true, false]) {
		const w = await replay(
			{ ...owner, hour: false, summaries: noHour, settings: warm ? {} : { compactAtTokens: 145_000 } },
			warm,
		);
		try {
			await w.until(3610);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind !== "answer"),
				[],
				`${warm ? "keep-warm" : "when full"}: nothing sent`,
			);
		} finally {
			w.done();
		}
	}
	// Even with the hour's rate published, omitting the split (`hour: false`) is unconfirmed -> 0 refreshes.
	const unconfirmed = await replay({ ...owner, hour: false }, true);
	try {
		await unconfirmed.until(3600);
		assert.deepEqual(
			unconfirmed.wires.filter((one: Wire) => one.kind === "refresh"),
			[],
		);
	} finally {
		unconfirmed.done();
	}
	// With the hour's rate published and a confirmed 1h write, the answer is kept warm on the hour: refreshed at 3,420 s.
	const priced = await replay({ ...owner, hour: true }, true);
	try {
		await priced.until(3600);
		assert.deepEqual(
			priced.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
	} finally {
		priced.done();
	}
});

// A summary is refused where a published price boundary lies between 0.8 and 1.25 times its estimated size (the
// reported prompt and what Pi counts since, the summary instruction included): Opus 5.5 with a price by size above
// 272,000 tokens, on /compact after a 200,000-token answer. The review's two directions: reasoning tokens Pi counts that
// are not sent (Pi's 280,005 against 260,504 on the wire) and a trailing tool result Pi counts low (Pi's 6,000 against
// 24,004 on the wire): both refused. With little added (500), sent.
test("a cached summary is refused where a price boundary lies between 0.8 and 1.25 times its estimated size, both ways", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const tiered = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						tiers: [
							{
								input_tokens_above: 272_000,
								input: 8,
								output: 30,
								cache_read: 0.4,
								cache_write: 10,
								cache_write_lifetimes: [],
							},
						],
					},
				}
			: one,
	);
	for (const [tokensBefore, sent] of [
		[280_005, false],
		[220_000, false],
		[200_500, true],
	] as const) {
		const w = await replay({ prompt: 200_000, tokensBefore, summaries: tiered }, false);
		try {
			await w.until(5);
			w.ctx.compact();
			await w.compaction();
			const summaries = w.wires.filter((one: Wire) => one.kind === "summary");
			assert.equal(summaries.length, sent ? 1 : 0, `${tokensBefore}: ${JSON.stringify(w.traces())}`);
			if (!sent)
				assert.equal(
					w.traces().findLast((r: Any) => r.event === "compact")?.reason,
					REFUSED.summaryTier,
					`${tokensBefore}`,
				);
		} finally {
			w.done();
		}
	}
});

// Fix 7, the review's limits cases: a published zero write price (a miss that costs nothing more: never the input price
// in its place) is not kept warm (before: 18 refreshes on a $0.76 miss); a published zero read price keeps a finite
// count, what fits in the period, and the time limit ends it.
test("a published zero write price is not kept warm; a published zero read price is warmed to the time limit", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const at = (meter: string) =>
		dataset.summaries.map((one: Any) =>
			one.ref === OPUS
				? {
						...one,
						price_at_publication: {
							...one.price_at_publication,
							rates: one.price_at_publication.rates.map((rate: Any) =>
								rate.meter === meter ? { ...rate, amount: 0 } : rate,
							),
						},
					}
				: one,
		);
	const zeroWrite = await replay({ summaries: at("text.cache_write") }, true);
	try {
		await zeroWrite.until(600);
		assert.deepEqual(
			zeroWrite.wires.filter((one: Wire) => one.kind === "refresh"),
			[],
			"nothing kept warm",
		);
		assert.match(
			await zeroWrite.command(),
			/left to Pi's own warming: providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read/,
		);
	} finally {
		zeroWrite.done();
	}
	const zeroRead = await replay({ summaries: at("text.cache_read") }, true);
	try {
		await zeroRead.until(2 * 3600 + 300);
		const sent = zeroRead.wires.filter((one: Wire) => one.kind === "refresh");
		// Every 275 s for two hours: 26 refreshes, the count (28, what fits) never reached; the time limit ends it.
		assert.equal(sent.length, 26);
		const stop = zeroRead.traces().find((r: Any) => r.stop);
		assert.deepEqual([stop?.stop, stop?.budget.limit], ["limit", 28]);
	} finally {
		zeroRead.done();
	}
});

// ------------------------------------------------------------------------------- the review of 2026-12-01, the fifth

// (a), the review's registered-transport case: the model's provider registered by an extension with a stream handler of
// its own for the model's API (Pi then sends through that handler, which may use its own HTTP client): no refresh and no
// summary. pi-provimux's registration (its stream for provimux-codex-responses only) leaves its Opus route to Pi's
// built-in Anthropic adapter: still kept warm, refreshed at 3,420 s.
test("a provider registered with a stream of its own for the model's API: no refresh, no summary; pi-provimux's Opus route still sends", async () => {
	const own = { api: "anthropic-messages", streamSimple: () => undefined };
	for (const warm of [true, false]) {
		const w = await replay({ registered: own }, warm);
		try {
			await w.until(305);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind !== "answer"),
				[],
				`${warm ? "keep-warm" : "before expiry"}: nothing sent`,
			);
			assert.ok(
				w
					.traces()
					.some((r: Any) => r.reason === REFUSED.registeredHandler || r.notOwned === REFUSED.registeredHandler) ||
					/an extension registered this model's provider/.test(await w.command()),
				JSON.stringify(w.traces()),
			);
		} finally {
			w.done();
		}
	}
	const provimux = await replay(
		{ ...owner, registered: { api: "provimux-codex-responses", streamSimple: () => undefined } },
		true,
	);
	try {
		await provimux.until(3600);
		assert.deepEqual(
			provimux.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
	} finally {
		provimux.done();
	}
});

// The backstop: a refresh that left without the gate's check at its send (its adapter ignored the extension's transport)
// stops paid actions until the next message, and says so; no second refresh.
test("a refresh that bypassed the transport checked at its send: warming ends, paid actions stop, and the text says it covers refreshes", async () => {
	const w = await replay({ bypass: true }, true);
	try {
		await w.until(900);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[275],
			"one, then nothing",
		);
		const stop = w.traces().find((r: Any) => r.stop);
		assert.equal(stop?.stop, "unable");
		assert.match(
			stop?.reason ?? "",
			/^a paid request \(a refresh or a summary\) left without the gate's check at its send/,
		);
	} finally {
		w.done();
	}
});

// (b), the review's retention switch between the answer and /compact, both ways: the summary as built carries another
// lifetime than the one it was quoted on, so it does not leave (Pi's own compaction runs). And where the entry publishes
// no write price for one of its retention options, no quote at all.
test("the retention switched between the answer and /compact: the summary as built carries another lifetime, and does not leave", async () => {
	for (const [ret, summaryRet, hour] of [
		["short", "long", false],
		["long", "short", true],
	] as const) {
		const w = await replay({ ret, summaryRet, hour }, false);
		try {
			await w.until(5);
			w.ctx.compact();
			assert.equal(await w.compaction(), undefined, `${ret} to ${summaryRet}: Pi's own`);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind === "summary"),
				[],
				`${ret} to ${summaryRet}: nothing sent`,
			);
			const reason: string = w.traces().findLast((r: Any) => r.event === "compact")?.reason ?? "";
			assert.ok(reason.startsWith(REFUSED.sentLifetime), reason);
			assert.match(reason, ret === "short" ? /quoted on 5m, sent with 1h$/ : /quoted on 1h, sent with 5m$/);
		} finally {
			w.done();
		}
	}
	// The same retention: sent.
	const same = await replay({ ret: "short", summaryRet: "short" }, false);
	try {
		await same.until(5);
		same.ctx.compact();
		await same.compaction();
		assert.equal(same.wires.filter((one: Wire) => one.kind === "summary").length, 1);
	} finally {
		same.done();
	}
	// The hour's write price not published (the review's fixture): no quote before anything is built.
	const OPUS = "anthropic/claude-opus-5-5";
	const noHour = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	const unpriced = await replay({ ret: "short", summaryRet: "long", summaries: noHour }, false);
	try {
		await unpriced.until(5);
		unpriced.ctx.compact();
		await unpriced.compaction();
		assert.deepEqual(
			unpriced.wires.filter((one: Wire) => one.kind === "summary"),
			[],
		);
		assert.equal(unpriced.traces().findLast((r: Any) => r.event === "compact")?.reason, REFUSED.retentionPrices);
	} finally {
		unpriced.done();
	}
});

// (c), the review's two-call tool loop: the first call wrote 100 tokens to the hour, the second only read. Evidence comes
// from the model's latest answer only, which wrote nothing: none is carried across it, so the summary is quoted on the
// lifetime its request carries (5 minutes), the one it is sent with.
test("a tool loop whose latest call only read: no evidence carried across it; the summary is quoted and sent on its own lifetime", async () => {
	const { latestWrite } = await import("../src/cache-state.ts");
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	const answer = (usage: Any) => ({
		type: "message",
		message: { role: "assistant", provider: model.provider, model: model.id, usage },
	});
	const hourWrite = answer({ input: 4, output: 1, cacheRead: 199_900, cacheWrite: 100, cacheWrite1h: 100 });
	const readOnly = answer({ input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0, cacheWrite1h: 0 });
	assert.equal(latestWrite([hourWrite] as never, model), "hour");
	assert.equal(latestWrite([hourWrite, readOnly] as never, model), undefined, "never across a read-only answer");
	const other = {
		type: "message",
		message: {
			role: "assistant",
			provider: "openai",
			model: "gpt",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 10 },
		},
	};
	assert.equal(latestWrite([hourWrite, other] as never, model), undefined, "nor across another model's");
	const w = await replay(
		{
			send: { legs: 2 },
			answerServes: (n) =>
				n === 1 ? { read: 199_900, write: 100, oneHour: 100 } : { read: 200_000, write: 0, oneHour: 0 },
		},
		false,
	);
	try {
		await w.until(5);
		w.ctx.compact();
		await w.compaction();
		assert.equal(w.wires.filter((one: Wire) => one.kind === "summary").length, 1, JSON.stringify(w.traces()));
	} finally {
		w.done();
	}
});

// The review's bug 4: the answer's whole write in the hour, and providers.dev publishes no 1-hour option (nor its price)
// for the entry: no quote, nothing sent (before: the summary went out a second later and wrote 100 at the hour).
test("the hour told with no 1-hour option published: no summary", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const noOption = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					request_controls: {
						...one.request_controls,
						items: one.request_controls.items.map((item: Any) =>
							item.id === "cache.retention"
								? { ...item, options: item.options.filter((o: Any) => o.attributes?.profile !== "long") }
								: item,
						),
					},
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	const w = await replay({ hour: true, summaries: noOption }, false);
	try {
		await w.until(5);
		w.ctx.compact();
		await w.compaction();
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "summary"),
			[],
		);
		assert.equal(w.traces().findLast((r: Any) => r.event === "compact")?.reason, REFUSED.hourOption);
	} finally {
		w.done();
	}
});

// ------------------------------------------------------------------- what the gateway adds, unknown (`adds: null`)

// Provimux's contract 2 states what it adds to a request on each account: {} (nothing), an object (what it adds), or null
// (unknown: a payload rule configured there can reach the request's cache fields, Codex's prompt_cache_options or
// prompt_cache_retention, Claude's cache_control). On null the lifetime the request gets is unknown: no countdown, no
// refresh and no summary, and the footer and /cache-keeper say why. The three forms, end to end through the gate, on a
// gateway route to Codex (the plan, whose requests the extension never sends: the gate's verdict and the footer), to
// OpenAI's API (the same cache control, sent through fetch: kept warm) and to Claude (the login: kept warm, summarized).
const CODEX_REF = "openai-codex/gpt-6.2-sol";
const SOL = dataset.summaries.find((one: Any) => one.ref === "openai/gpt-6.2-sol");
// The Codex entry with Codex's cache control (30 minutes by default, 12 hours as its long option), its writes at $10 and $20.
const codexPriced = dataset.summaries.map((one: Any) =>
	one.ref === CODEX_REF
		? {
				...one,
				request_controls: SOL.request_controls,
				safe: { ...one.safe, cache_short: SOL.safe.cache_short, cache_long: SOL.safe.cache_long },
				cache_lifetime: SOL.cache_lifetime,
				price_at_publication: {
					...one.price_at_publication,
					rates: one.price_at_publication.rates.map((rate: Any) =>
						rate.meter === "text.cache_write" ? { ...rate, amount: rate.lifetime_s === 1800 ? 10 : 20 } : rate,
					),
				},
			}
		: one,
);
const ADDS_ROUTES: Array<{
	name: string;
	c: Case;
	object: Record<string, string>;
	plain: string;
	added: string;
	sends: boolean;
	refreshAt?: { plain: number; added: number | null };
	summaryAt?: { plain: number; added: number };
}> = [
	{
		name: "Codex (the plan)",
		c: { gateway: true, claude: false, login: true, summaries: codexPriced },
		object: { "cache.retention": "12h" },
		plain: "short 30m (in use)",
		added: "long 12h (in use)",
		sends: false,
	},
	{
		name: "OpenAI (a key)",
		c: { gateway: true, claude: false },
		object: { "cache.retention": "12h" },
		plain: "short 30m (in use)",
		added: "long 12h (in use)",
		sends: true,
		refreshAt: { plain: 1710, added: null },
	},
	{
		name: "Claude (the login)",
		c: { gateway: true, login: true },
		object: { "cache.retention": "1h" },
		plain: "short 5m (in use)",
		added: "long 1h (in use)",
		sends: true,
		refreshAt: { plain: 275, added: 3420 },
		summaryAt: { plain: 280, added: 3580 },
	},
];
const paid = (w: Any) => w.wires.filter((one: Wire) => one.kind !== "answer").map((one: Wire) => [one.kind, one.at]);

test("adds {} and an object on a gateway route: timed and kept warm (or summarized) on the request's own lifetime, or the one added", async () => {
	for (const r of ADDS_ROUTES) {
		for (const [form, adds] of [
			["{}", {}],
			["an object", r.object],
		] as const) {
			for (const warm of [true, false]) {
				// On Claude the answer writes its whole prompt to the hour the gateway added (Anthropic reports the bucket).
				const w = await replay(
					{ ...r.c, adds: [adds], ...(form === "an object" && r.c.claude !== false ? { hour: true } : {}) },
					warm,
				);
				try {
					const label = `${r.name}, ${form}, ${warm ? "keep-warm" : "compact before expiry"}`;
					const status = w.statuses.at(-1);
					assert.match(status, /^cache warm · \d+[mh]/, `${label}: a countdown: ${status}`);
					assert.ok(status.includes(form === "{}" ? r.plain : r.added), `${label}: ${status}`);
					// Codex's requests are never sent by the extension; OpenAI's answers report no write, so compacting before
					// expiry is left to Pi there (as before).
					const at = warm ? r.refreshAt : r.summaryAt;
					if (!r.sends || !at) continue;
					const first = form === "{}" ? at.plain : at.added;
					// The 12 hours outlast keep-warm's 2 hours: nothing to refresh, said so.
					if (first === null) {
						await w.until(7300);
						assert.deepEqual(paid(w), [], label);
						assert.ok(
							w
								.traces()
								.some(
									(one: Any) =>
										one.event === "warm" &&
										/the cache lasts to the end of the 2 h limit/.test(one.reason ?? ""),
								),
							`${label}: ${JSON.stringify(w.traces())}`,
						);
						continue;
					}
					await w.until(first + 1);
					assert.deepEqual(
						paid(w)[0],
						[warm ? "refresh" : "summary", first],
						`${label}: ${JSON.stringify(paid(w))}`,
					);
				} finally {
					w.done();
				}
			}
		}
	}
});

test("adds null on a gateway route: no countdown, no refresh, no summary; the footer and /cache-keeper say why in plain words", async () => {
	for (const r of ADDS_ROUTES) {
		for (const warm of [true, false]) {
			const w = await replay({ ...r.c, adds: [null] }, warm);
			try {
				const label = `${r.name}, ${warm ? "keep-warm" : "compact before expiry"}`;
				const status = w.statuses.at(-1);
				assert.doesNotMatch(
					status,
					/left|cache warm|cache cold|\(in use\)/,
					`${label}: no countdown and no tier claimed: ${status}`,
				);
				assert.match(status, /cache lifetime unknown: the gateway may change it/, `${label}: ${status}`);
				if (warm)
					assert.match(status, /keep-warm: stopped \(the gateway may change the cache\)/, `${label}: ${status}`);
				const shown = await w.command();
				assert.ok(
					shown.includes(`cache: lifetime unknown (${REFUSED.addsUnknown}), so no countdown`),
					`${label}: ${shown}`,
				);
				if (warm)
					assert.ok(
						shown.includes(
							"sends none for this model and stops idle warming (the gateway says a payload rule set up for its account can change a request's cache settings",
						),
						`${label}: ${shown}`,
					);
				// Well past both lifetimes the request could have had.
				await w.until(warm ? 3700 : 1900);
				assert.deepEqual(paid(w), [], `${label}: nothing sent`);
				if (warm)
					assert.ok(
						w.traces().some((one: Any) => one.event === "warm" && one.reason === REFUSED.addsUnknown),
						`${label}: ${JSON.stringify(w.traces())}`,
					);
				// /compact by hand: the cached path's summary meets the gate, which refuses it (Codex's requests never reach it).
				w.ctx.compact();
				await w.compaction();
				assert.deepEqual(paid(w), [], `${label}: no summary`);
				if (r.sends)
					assert.equal(
						w.traces().findLast((one: Any) => one.event === "compact")?.reason,
						REFUSED.addsUnknown,
						`${label}: ${JSON.stringify(w.traces())}`,
					);
			} finally {
				w.done();
			}
		}
	}
});
// The provider's own report of the write (here Claude's whole prompt in the 1-hour cache) is not timed on either: Pi's own
// refreshes go through the same gateway rule, so the lifetime the cache gets from them is unknown too.
test("adds null with the answer's whole write in the 1-hour cache: still no countdown, nothing sent", async () => {
	for (const warm of [true, false]) {
		const w = await replay({ gateway: true, login: true, hour: true, adds: [null] }, warm);
		try {
			const label = warm ? "keep-warm" : "compact before expiry";
			assert.doesNotMatch(w.statuses.at(-1), /left|cache warm|\(in use\)/, `${label}: ${w.statuses.at(-1)}`);
			assert.match(w.statuses.at(-1), /cache lifetime unknown: the gateway may change it/);
			assert.ok(
				(await w.command()).includes(`cache: lifetime unknown (${REFUSED.addsUnknown}), so no countdown`),
				label,
			);
			await w.until(3700);
			assert.deepEqual(paid(w), [], `${label}: nothing sent`);
		} finally {
			w.done();
		}
	}
});

// The warming design (task C): the list pi-provimux 106 gives for a Claude login (its account row expected and named the
// login's entry) with what the gateway adds there. Pi asks the short tier. With the hour added (adds 1h), the request
// reaches Anthropic with the hour: the countdown runs on the hour, the refresh and the summary go out before it, and
// compacting before expiry does not skip with "the short tier the request asked for is declared 300 s". On usage credits
// (adds {}), the request's own 5 minutes. With adds null, unknown: no countdown and no paid action.
test("pi-provimux 106's list, a Claude login asking the short tier: adds 1h is timed on the hour, {} on 5 minutes, null on nothing", async () => {
	const DECLARED = /tier the request asked for is declared 300 s/;
	const cases: Array<{
		adds: Record<string, string>;
		hour: boolean;
		status: RegExp;
		refresh: number;
		summary: number;
	}> = [
		{
			adds: { "cache.retention": "1h" },
			hour: true,
			status: /^cache warm · 60m left · (.* · )?long 1h \(in use\)/,
			refresh: 3420,
			summary: 3580,
		},
		{
			adds: {},
			hour: false,
			status: /^cache warm · 5m left · (.* · )?short 5m \(in use\)/,
			refresh: 275,
			summary: 280,
		},
	];
	for (const k of cases) {
		for (const warm of [true, false]) {
			const label = `adds ${JSON.stringify(k.adds)}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay({ gateway: true, login: true, listed106: true, hour: k.hour, adds: [k.adds] }, warm);
			try {
				assert.match(w.statuses.at(-1), k.status, `${label}: ${w.statuses.at(-1)}`);
				assert.doesNotMatch(w.statuses.at(-1), /⚠/, `${label}: the login tried first answered`);
				assert.match(
					await w.command(),
					new RegExp(`cache: ${k.hour ? 60 : 5}m left \\(lifetime ${k.hour ? 60 : 5} min`),
					label,
				);
				const at = warm ? k.refresh : k.summary;
				await w.until(at + 1);
				assert.deepEqual(paid(w)[0], [warm ? "refresh" : "summary", at], `${label}: ${JSON.stringify(paid(w))}`);
				assert.ok(
					!w.traces().some((one: Any) => DECLARED.test(JSON.stringify(one))),
					`${label}: ${JSON.stringify(w.traces())}`,
				);
			} finally {
				w.done();
			}
		}
	}
	for (const warm of [true, false]) {
		const label = `adds null, ${warm ? "keep-warm" : "compact before expiry"}`;
		const w = await replay({ gateway: true, login: true, listed106: true, hour: true, adds: [null] }, warm);
		try {
			assert.match(w.statuses.at(-1), /cache lifetime unknown: the gateway may change it/, label);
			assert.doesNotMatch(w.statuses.at(-1), /left|cache warm|\(in use\)/, label);
			await w.until(3700);
			assert.deepEqual(paid(w), [], `${label}: nothing sent`);
		} finally {
			w.done();
		}
	}
});

// Fable 5.2 through Provimux on the Claude login (the review of pi-provimux's warming change): providers.dev publishes
// 3,300 s as the hour's lifetime to rely on for Pi with pi-provimux through Provimux (measured; Opus 5.5's is 3,600). The
// answer reports its whole write in the 1-hour cache: which cache was written, not how long to rely on it. One value,
// providers.dev's, everywhere: the countdown, keep-warm's refresh and compaction before expiry, none refused for it.
const FABLE_ID = "claude-fable-5-2";
// providers.dev's published Fable 5.2 rows (the API key's and the Claude login's): on the login, 3,600 s for its long
// tier direct, 3,300 s through Provimux (the lowest of its measurements with pi-provimux's client).
const FABLE_ROWS: Any[] = JSON.parse(readFileSync(new URL("./fixtures/fable-5-2.json", import.meta.url), "utf8"));
const fableLogin = FABLE_ROWS.find((one: Any) => one.ref === `claude-subscription/${FABLE_ID}`);
const withFable = [...dataset.summaries, ...FABLE_ROWS];
test("Fable 5.2 on the Claude login through Provimux (106's list, adds 1h): the countdown, the refresh and the summary all run on providers.dev's 3,300 s; Opus 5.5 on its 3,600 s", async () => {
	for (const r of [
		{ id: "claude-opus-5-5", s: 3600 },
		{ id: FABLE_ID, s: 3300 },
	]) {
		for (const warm of [true, false]) {
			const label = `${r.id}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay(
				{
					gateway: true,
					login: true,
					listed106: true,
					hour: true,
					adds: [{ "cache.retention": "1h" }],
					claudeId: r.id,
					summaries: withFable,
				},
				warm,
			);
			try {
				const minutes = r.s / 60;
				const status = w.statuses.at(-1);
				const shown = await w.command();
				assert.match(status, new RegExp(`^cache warm · ${minutes}m left · `), `${label}: ${status}`);
				assert.match(
					shown,
					new RegExp(
						`cache: ${minutes}m left \\(lifetime ${minutes} min, published by providers\\.dev: measured by providers\\.dev\\)`,
					),
					label,
				);
				assert.match(
					shown,
					new RegExp(
						`model data from providers\\.dev: claude-subscription/${r.id}: [^;]*cache ${r.s === 3600 ? "1 h" : `${minutes} min`}, `,
					),
					label,
				);
				// The request states no lifetime and its answer wrote the 1-hour cache: no warning about what was sent.
				assert.doesNotMatch(status, /⚠/, `${label}: ${status}`);
				// Keep-warm refreshes 5% of the lifetime before it ends (180 s of the hour, 165 s of 3,300 s); a summary 20 s before.
				const at = warm ? r.s - Math.floor(r.s * 0.05) : r.s - 20;
				await w.until(at + 1);
				assert.deepEqual(
					paid(w)[0],
					[warm ? "refresh" : "summary", at],
					`${label}: ${JSON.stringify(paid(w))} ${JSON.stringify(w.traces().filter((one: Any) => one.reason))}`,
				);
				assert.ok(
					!w.traces().some((one: Any) => /is declared \d+ s/.test(one.reason ?? "")),
					`${label}: nothing refused for the two numbers`,
				);
			} finally {
				w.done();
			}
		}
	}
});

// The cases 0.12.2 leaves exactly as 0.12.1 has them, for 0.13: these tests pin today's behaviour, so that 0.13 changes
// them knowingly. Through Provimux, pi-provimux 105.0.13's list: the Claude login's account row adds the hour.
const VIA_PROVIMUX: Case = { gateway: true, login: true, listed106: true, adds: [{ "cache.retention": "1h" }] };
const modelsOnDisk = () => JSON.parse(readFileSync(R.readingsCachePath(dir), "utf8"));
const fableNoLong = (() => {
	const one = structuredClone(fableLogin);
	one.safe.cache_long = { value: null, source: null, date: null, unknown_reason: "not measured" };
	one.cache_lifetime.lifetimes = one.cache_lifetime.lifetimes.filter((item: Any) => item.retention_profile !== "long");
	return one;
})();

// For 0.13: a request that itself asks the hour (Pi's long retention, `ttl: "1h"`). As in 0.12.1, a stated lifetime that
// differs from providers.dev's is left to Pi: direct on the Claude login Fable 5.2 is published at the hour, so it is kept
// warm at 3,420 s; through Provimux at 3,300 s, so keep-warm is Pi's (`lifetime differs from the data`, `⚠ sent 1h`).
// Compacting before expiry reads the answer's whole 1-hour write on the published value (3,280 s through Provimux; 0.12.1
// sent none there, refusing on the two numbers). No lifetime published for the long tier: the stated hour, as in 0.12.1.
test("for 0.13: Fable 5.2 with the request asking the hour (ttl 1h) is as in 0.12.1: kept warm direct on its published hour, Pi's through Provimux; no long lifetime published, the stated hour; adds unknown, nothing", async () => {
	const cases: Array<
		[string, Case, { minutes: number; warm: Array<[string, number]>; summary: Array<[string, number]> }]
	> = [
		[
			"direct",
			{ login: true, summaries: withFable },
			{ minutes: 60, warm: [["refresh", 3420]], summary: [["summary", 3580]] },
		],
		["Provimux", { ...VIA_PROVIMUX, summaries: withFable }, { minutes: 55, warm: [], summary: [["summary", 3280]] }],
		[
			"direct, no long lifetime published",
			{ login: true, summaries: [...dataset.summaries, fableNoLong] },
			{ minutes: 60, warm: [], summary: [] },
		],
		[
			"Provimux, no long lifetime published",
			{ ...VIA_PROVIMUX, summaries: [...dataset.summaries, fableNoLong] },
			{ minutes: 60, warm: [], summary: [] },
		],
		// `adds: null` fails closed unconditionally even with explicit `ttl: "1h"`.
		[
			"Provimux, adds unknown",
			{ ...VIA_PROVIMUX, adds: [null], summaries: withFable },
			{ minutes: 0, warm: [], summary: [] },
		],
	];
	for (const [via, route, k] of cases) {
		for (const warm of [true, false]) {
			const label = `${via}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay({ ...route, hour: true, ret: "long", claudeId: FABLE_ID }, warm);
			try {
				const status = w.statuses.at(-1);
				const safetyDeclinedWarm = warm && k.warm.length === 0;
				if (k.minutes === 0)
					assert.match(status, /cache lifetime unknown: the gateway may change it/, `${label}: ${status}`);
				else if (safetyDeclinedWarm) {
					assert.doesNotMatch(status, /^cache warm|left/, `${label}: ${status}`);
					assert.match(status, /keep-warm: stopped \(/, `${label}: ${status}`);
				} else assert.match(status, new RegExp(`^cache warm · ${k.minutes}m left · `), `${label}: ${status}`);
				if (via === "Provimux") {
					assert.match(status, / · ⚠ sent 1h · /, `${label}: ${status}`);
					if (warm)
						assert.match(
							await w.command(),
							/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request's cache lifetime does not match the model data/,
							label,
						);
				}
				await w.until(3601);
				assert.deepEqual(paid(w), warm ? k.warm : k.summary, label);
			} finally {
				w.done();
			}
		}
	}
});

// The review's case on the gateway-added path: an answer whose whole write went into the 5-minute cache (a login on usage
// credits), which Pi records as 0 in the hour part. No refresh and no summary, as in 0.12.1: the hour is not confirmed.
test("Fable 5.2 through Provimux with the hour the gateway adds, an answer whose whole write went into the 5-minute cache: no refresh and no summary", async () => {
	const fiveMinuteWrite = { read: 0, write: PROMPT, oneHour: 0 };
	for (const warm of [true, false]) {
		const label = warm ? "keep-warm" : "compact before expiry";
		const w = await replay(
			{
				...VIA_PROVIMUX,
				claudeId: FABLE_ID,
				summaries: withFable,
				send: { legs: 1 },
				answerServes: () => fiveMinuteWrite,
				refreshServes: fiveMinuteWrite,
			},
			warm,
		);
		try {
			if (warm) {
				assert.match(
					w.statuses.at(-1),
					/keep-warm: stopped \(route's lifetime unconfirmed\)/,
					`${label}: ${w.statuses.at(-1)}`,
				);
				assert.doesNotMatch(w.statuses.at(-1), /^cache warm|left/, `${label}: ${w.statuses.at(-1)}`);
			}
			await w.until(3601);
			assert.deepEqual(paid(w), [], `${label}: ${JSON.stringify(paid(w))}`);
		} finally {
			w.done();
		}
	}
});

// When the gateway changes what it adds on the account while Pi is idle, warming stops immediately.
test("the account's addition changes while idle (adds 1h becomes nothing, or 5m under a stated hour): warming stops (0 refreshes)", async () => {
	const cases: Array<{
		label: string;
		id: string;
		ret: "short" | "long";
		adds: Record<string, string>;
	}> = [
		{ label: "Fable 5.2, adds 1h, then nothing", id: FABLE_ID, ret: "short", adds: {} },
		{
			label: "Opus 5.5, ttl 1h and adds 1h, then adds 5m",
			id: "claude-opus-5-5",
			ret: "long",
			adds: { "cache.retention": "5m" },
		},
	];
	for (const k of cases) {
		const w = await replay(
			{
				...VIA_PROVIMUX,
				hour: true,
				ret: k.ret,
				claudeId: k.id,
				summaries: withFable,
				refreshServes: { read: PROMPT - 100, write: 100, oneHour: 0 },
			},
			true,
		);
		try {
			assert.match(w.statuses.at(-1), /keep-warm 2h until/, `${k.label}: ${w.statuses.at(-1)}`);
			await w.until(100);
			w.routes({
				provider: "provimux",
				models: {
					[k.id]: {
						accounts: [
							{
								account: "a.aaaaaaaaaaaaaaaaaaaa",
								priority: 1,
								subscription: true,
								answered: [`claude-subscription/${k.id}`],
								expected: `claude-subscription/${k.id}`,
								adds: k.adds,
							},
						],
					},
				},
			});
			await w.until(7000);
			assert.deepEqual(paid(w), [], k.label);
		} finally {
			w.done();
		}
	}
});

// pi-provimux takes its gateway's shorter 3,300 s (its own refresh, or another window's) for a period that started on
// 3,600 s. The live check reads the gateway's readings through the bridge, sees the shorter lifetime and stops
// keep-warm (0 refreshes); /cache-keeper names the gateway's dataset now read.
test("a shorter lifetime the gateway's readings take while idle (3,600 s, then 3,300 s): keep-warm stops", async () => {
	const hour = structuredClone(fableLogin);
	for (const item of hour.cache_lifetime.lifetimes)
		if (item.retention_profile === "long" && item.client === "agent+cliproxyapi") item.lifetime_s = 3600;
	for (const warm of [true, false]) {
		const label = warm ? "keep-warm" : "compact before expiry";
		const w = await replay(
			{
				...VIA_PROVIMUX,
				adds: [{ "cache.retention": "1h" }],
				hour: true,
				claudeId: FABLE_ID,
				summaries: [...dataset.summaries, ...FABLE_ROWS.filter((one: Any) => one.ref !== fableLogin.ref), hour],
			},
			warm,
		);
		try {
			assert.match(w.statuses.at(-1), /^cache warm · 60m left · /, `${label}: ${w.statuses.at(-1)}`);
			await w.until(60);
			const disk = modelsOnDisk();
			disk.providers["claude-subscription"].body.data.readings = disk.providers[
				"claude-subscription"
			].body.data.readings.map((one: Any) => (one.model === FABLE_ID ? wireOf(toFixtureReading(fableLogin)) : one));
			disk.snapshot.dataset_version = "with-3300";
			disk.meta.body.dataset_version = "with-3300";
			for (const shard of Object.values(disk.providers) as Any[]) shard.body.meta.dataset_version = "with-3300";
			w.gatewayReadings(disk);
			await w.until(62);
			assert.match(await w.command(), /dataset with-330, read through the Provimux gateway/, label);
			await w.until(7000);
			assert.deepEqual(paid(w), warm ? [] : [["summary", 3280]], label);
		} finally {
			w.done();
		}
	}
});

// Both at once, or one after the other, while Pi is idle: `adds` drifts AND the gateway's readings take a shorter 3,300 s.
// `adds` drift invalidates the period so neither refresh nor compaction leaves.
test("an account addition drift and a shorter lifetime the gateway's readings take while idle stop warming and compaction", async () => {
	const hour = structuredClone(fableLogin);
	for (const item of hour.cache_lifetime.lifetimes)
		if (item.retention_profile === "long" && item.client === "agent+cliproxyapi") item.lifetime_s = 3600;
	for (const mode of ["one after the other", "both at once"]) {
		const w = await replay(
			{
				...VIA_PROVIMUX,
				adds: [{ "cache.retention": "1h" }],
				hour: true,
				claudeId: FABLE_ID,
				settings: { compactBeforeExpiry: true, keepWarmMinutes: 30 },
				refreshServes: { read: PROMPT - 100, write: 100, oneHour: 0 },
				summaries: [...dataset.summaries, ...FABLE_ROWS.filter((one: Any) => one.ref !== fableLogin.ref), hour],
			},
			true,
		);
		try {
			assert.match(w.statuses.at(-1), /^cache warm · 60m left · /, `${mode}: ${w.statuses.at(-1)}`);
			await w.until(60);
			w.routes({
				provider: "provimux",
				models: {
					[FABLE_ID]: {
						accounts: [
							{
								account: "a.aaaaaaaaaaaaaaaaaaaa",
								priority: 1,
								subscription: true,
								answered: [`claude-subscription/${FABLE_ID}`],
								expected: `claude-subscription/${FABLE_ID}`,
								adds: {},
							},
						],
					},
				},
			});
			if (mode === "one after the other") await w.until(91);
			const disk = modelsOnDisk();
			disk.providers["claude-subscription"].body.data.readings = disk.providers[
				"claude-subscription"
			].body.data.readings.map((one: Any) => (one.model === FABLE_ID ? wireOf(toFixtureReading(fableLogin)) : one));
			disk.snapshot.dataset_version = "with-3300";
			disk.meta.body.dataset_version = "with-3300";
			for (const shard of Object.values(disk.providers) as Any[]) shard.body.meta.dataset_version = "with-3300";
			w.gatewayReadings(disk);
			await w.until(100);
			assert.match(await w.command(), /dataset with-330, read through the Provimux gateway/, mode);
			await w.until(7600);
			assert.deepEqual(paid(w), [], mode);
		} finally {
			w.done();
		}
	}
});
