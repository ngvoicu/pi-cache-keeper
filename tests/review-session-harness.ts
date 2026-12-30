// Pi's real adapters build each request. An in-memory transport records its timing and returns a fixture response.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

// Node runs each suite in a separate process. Set its agent directory before importing the extension.
export const dir = mkdtempSync(join(tmpdir(), "pck-review-session-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const { default: cacheKeeper } = await import("../index.ts");
const R = await import("../readings/index.ts");
export const { REFUSED } = await import("../src/dispatch.ts");
const {
	ANTHROPIC_RETENTION,
	createFakeProvimuxBridge,
	OPENAI_RETENTION,
	profileIds,
	resetProcessModelData,
	store: storeOf,
	summary: fixtureSummary,
	writeStore,
} = await import("./data-fixture.ts");
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

export type Any = any;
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
export interface Wire {
	at: number;
	kind: Kind;
	read: number;
	write: number;
	cap?: number;
	/** The provider rejected the request (a 400). */
	rejected?: true;
}
type Served = { read: number; write: number; oneHour: number; toolCall?: boolean } | { reject: string };
export interface Setup {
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
export async function session(s: Setup) {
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

export let entryEvent: ((payload: unknown) => void) | undefined;
process.env.PI_OFFLINE = "1";
// providers.dev's entries for Opus 5.5 and GPT-6.2 Sol, and its match of Pi's providers (dataset e6ea64df).
export const dataset = JSON.parse(readFileSync(new URL("./fixtures/review-dataset.json", import.meta.url), "utf8"));
export const PROMPT = 200_000;
export interface Case {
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
export function toFixtureReading(one: Any): ReturnType<typeof fixtureSummary> {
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

export async function replay(c: Case, warm: boolean) {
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
export const lifetimeOf = (c: Case) => ((c.claude ?? true) ? (c.hour ? 3600 : 300) : 1800);
export const refreshes = (w: Any) => w.traces().filter((r: Any) => r.event === "warm" && r.refresh);
export const summaries = (w: Any) => w.wires.filter((one: Wire) => one.kind === "summary");
export const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

export const A = "a.aaaaaaaaaaaaaaaaaaaa";
export const B = "a.bbbbbbbbbbbbbbbbbbbb";

// The owner's own setup (the advisor's replay): Opus 5.5 through Provimux, his Claude login at priority 5 (the gateway adds
// the hour there) and an Anthropic API key at priority 1 as its fallback, on another entry (it adds nothing); Pi's
// cacheRetention "short". The login answers and writes its whole prompt to the hour. The request's tier and lifetime are
// read on the login's row, its addition included (never on both accounts' listed route, which read "short, 300 s"): kept
// warm for the hour, refreshed at 3,420 s; with keep-warm off, the summary before expiry at 3,580 s.
const SUB = "s.ssssssssssssssssssss";
const KEY = "k.kkkkkkkkkkkkkkkkkkkk";
export const owner: Case = {
	gateway: true,
	login: true,
	hour: true,
	ret: "short",
	markers: [SUB, KEY],
	priorities: [5, 1],
	entries: ["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"],
	adds: [{ "cache.retention": "1h" }, {}],
};
