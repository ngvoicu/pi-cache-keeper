// The cache's clock through Pi's own adapters: the extension beside a gateway whose route changes, every request built by
// Pi's real adapter (Anthropic Messages, OpenAI Chat Completions) and answered from an in-memory transport that keeps the
// provider's cache as the provider would (what is read, what is written, how long it lasts). Pi's own warmer, where a
// case needs it, is Pi's real CacheWarmer. Nothing leaves the process: the global fetch throws.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-route-clock-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const { default: cacheKeeper } = await import("../index.ts");
const { createReadingsCatalog } = await import("../readings/index.ts");
const {
	createFakeProvimuxBridge,
	resetProcessModelData,
	store: storeOf,
	summary,
	valuesOfModel,
	viaCaller,
	writeStore,
} = await import("./data-fixture.ts");
const { formatRemaining } = await import("../src/format.ts");
const { unpinnedGateway } = await import("../src/compact-policy.ts");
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
	/** What happens while the period's request is out, after it was sent and before its answer ends (a proxy's report). */
	whileOut?: (announce: (upstreams: readonly unknown[]) => void) => void;
	/** The period's answer goes unreported (by default a gateway's answer names the account the gateway tries first). */
	unreported?: boolean;
	/** What happens in the period's run after its answer, before Pi goes idle (a proxy's reports, say). */
	afterAnswer?: (run: {
		announce: (upstreams: readonly unknown[]) => void;
		until: (at: number) => Promise<void>;
	}) => Promise<void> | void;
}

// An upstream as pi-provimux names it: the providers.dev entry of its provider and model (the model's own id by default),
// and the marker of its account (one account per provider, model and way in, as Provimux would mark it).
const markerOf = (upstream: Any, modelId: string) =>
	`a.${upstream.provider}.${upstream.model ?? modelId}.${upstream.subscription === true ? "login" : "key"}`.replace(
		/[^A-Za-z0-9._-]/g,
		"_",
	);
const named = (upstream: Any, modelId: string) =>
	upstream && typeof upstream === "object" && typeof upstream.provider === "string"
		? {
				...upstream,
				...(upstream.entry === undefined ? { entry: `${upstream.provider}/${upstream.model ?? modelId}` } : {}),
				...(upstream.account === undefined ? { account: markerOf(upstream, modelId) } : {}),
			}
		: upstream;
/**
 * The saved data a case describes, as the extension saves it: each upstream naming its entry; each provider's values
 * (`providers`, in Pi's words, with the model's window and output limit where they give none) as that entry publishes
 * them (a subscription where an upstream of it is a login); the
 * entries a configured route names that the case gives no values for publish the model's own (what models.json held for
 * the configured route); and the model, on its own provider, its own.
 */
function storeFor(
	old: Any,
	model: Any,
): { disk: ReturnType<typeof storeOf>; upstreams: Record<string, Record<string, Any>> } {
	const upstreams: Record<string, Record<string, Any>> = {};
	const logins = new Set<string>();
	const configured = new Set<string>();
	for (const [provider, models] of Object.entries((old.upstreams ?? {}) as Record<string, Record<string, Any>>)) {
		for (const [id, route] of Object.entries(models)) {
			const all = (list: Any[] | undefined) => (list ?? []).map((one) => named(one, id));
			const row = (one: Any, priority: number) => ({
				provider: one.provider,
				account: one.account,
				priority,
				subscription: one.subscription === true,
				answered: [],
				expected: one.entry ?? null,
				adds: {},
			});
			const fixed = {
				...route,
				upstreams: all(route.upstreams),
				...(route.fallbacks ? { fallbacks: all(route.fallbacks) } : {}),
				accounts: route.accounts
					? (route.accounts as Array<[Any, number]>).map(([one, priority]) => row(named(one, id), priority))
					: [
							...all(route.upstreams).map((one) => row(one, 1)),
							...all(route.fallbacks).map((one) => row(one, 0)),
							...Object.keys(old.providers ?? {})
								.filter(
									(other) =>
										![...(route.upstreams ?? []), ...(route.fallbacks ?? [])].some(
											(one: Any) => one.provider === other,
										),
								)
								.flatMap((other) =>
									[true, false].map((subscription) =>
										row(named({ provider: other, model: id, subscription }, id), 0),
									),
								),
						],
			};
			upstreams[provider] ??= {};
			upstreams[provider][id] = fixed;
			for (const one of [...fixed.upstreams, ...(fixed.fallbacks ?? [])]) {
				if (one.entry && one.subscription === true) logins.add(one.entry);
			}
			for (const one of fixed.upstreams) if (one.entry) configured.add(one.entry);
		}
	}
	const summaries = new Map<string, ReturnType<typeof summary>>();
	const add = (ref: string, values: Any) => {
		const login = logins.has(ref);
		const priced = values.cost && (values.cost.input > 0 || values.cost.output > 0);
		summaries.set(
			ref,
			summary(ref, {
				...values,
				piRef: null,
				...(login ? { access: "subscription", billing: priced ? "reference" : "not_applicable" } : {}),
			}),
		);
	};
	for (const [provider, models] of Object.entries((old.providers ?? {}) as Record<string, Record<string, Any>>)) {
		for (const [id, facts] of Object.entries(models))
			add(`${provider}/${id}`, {
				window: facts.window ?? model.contextWindow,
				maxOutput: facts.maxOutput ?? model.maxTokens,
				short: facts.short,
				long: facts.long,
				cost: facts.cost ?? model.cost,
			});
	}
	const own = valuesOfModel(model);
	for (const ref of configured) if (!summaries.has(ref)) add(ref, own);
	const ownRef = `${model.provider}/${model.id}`;
	if (!summaries.has(ownRef)) summaries.set(ownRef, summary(ownRef, own));
	else
		summaries.set(ownRef, {
			...summaries.get(ownRef)!,
			...summary(ownRef, { ...own, ...(old.providers?.[model.provider]?.[model.id] ?? {}) }),
		});
	const disk = storeOf([...summaries.values()], {
		piProviders: { [model.provider]: { apiKey: [model.provider], login: [model.provider] } },
	});
	return { disk, upstreams };
}

async function session(s: Setup) {
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: { cacheRetention: "short", compactAtPercent: 0, minContextTokens: 140_000, ...s.settings },
		}),
	);
	const built = storeFor(s.store, s.model);
	writeStore(dir, built.disk);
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
	resetProcessModelData();
	const provRoutes = built.upstreams[s.model.provider];
	const bridge = provRoutes
		? createFakeProvimuxBridge(events, {
				agentDir: dir,
				providerId: s.model.provider,
				keeperPinFormats: [],
				catalog: createReadingsCatalog(
					built.disk.meta.body,
					Object.values(built.disk.providers).map((p) => p.body.data),
					true,
				),
				routes: Object.fromEntries(
					Object.entries(provRoutes).map(([id, r]) => [
						id,
						{
							modelId: id,
							ownedBy: null,
							registeredApi: s.model.api,
							accounts: (r.accounts as Any[]).map((a) => ({
								provider: a.provider ?? "provimux",
								kind: a.subscription ? ("oauth" as const) : ("apikey" as const),
								priority: a.priority,
								host: null,
								forecast: {
									gateway_protocol: 3 as const,
									account: a.account,
									model: id,
									answered: a.answered ?? [],
									expected: a.expected ?? null,
									adds: a.adds ?? {},
									billing_mode: null,
								},
							})),
						},
					]),
				),
			})
		: undefined;
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events,
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) =>
			commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);
	const { streamSimple } = await adapter(s.model.api);
	const wires: Wire[] = [];
	const statuses: string[] = [];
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
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [s.model],
			streamSimple: (m: Any, context: unknown, options: Any) => {
				const kind: Kind = options.maxTokens === 1 ? "refresh" : "summary";
				return streamSimple(m, context, {
					...options,
					apiKey: "sk-fixture",
					maxRetries: 0,
					cacheRetention: "short",
					onPayload: async (params: unknown) => {
						s.beforeHook?.(kind);
						return options.onPayload(params);
					},
					// The extension's transport, checked at the send, in front of the provider's.
					fetch: viaCaller(options.fetch, transport(kind) as never),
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
					tokensBefore: s.prompt,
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
	const announceFor = (model: string, upstreams: readonly unknown[]) => {
		if (!bridge) return;
		const mapped = upstreams.map((one) => named(one, model));
		if (mapped.length === 0) {
			bridge.emitUnattributed({ modelId: model, reason: "no_receipt" });
			return;
		}
		const head = mapped[0]!;
		bridge.emitAttributed({ modelId: model, account: head.account ?? "a.unknown", entry: head.entry ?? null });
	};
	const announce = (upstreams: readonly unknown[]) => announceFor(s.model.id, upstreams);
	// pi-provimux names the account of every answer (its marker): by default the one the gateway tries first.
	const first = (s.store.upstreams as Any)?.[s.model.provider]?.[s.model.id]?.upstreams?.[0];
	const reportFirst =
		first && !s.unreported ? (report: (upstreams: readonly unknown[]) => void) => report([first]) : undefined;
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
	// Pi's own warmer: its refreshes through the same adapter and provider; its questions to the extension, recorded.
	const decisions: { at: number; answer: string | undefined }[] = [];
	const warmer =
		s.piWarmer && CacheWarmer
			? new CacheWarmer(
					{
						streamSimple: (m: Any, context: unknown, options: Any) =>
							streamSimple(m, context, {
								...options,
								apiKey: "sk-fixture",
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
				apiKey: "sk-fixture",
				maxTokens: 8192,
				cacheRetention: "short",
				maxRetries: 0,
				sessionId,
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
			if (leg === s.send.legs) (s.whileOut ?? reportFirst)?.(announce);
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
			{ model: s.model, context: { messages: sent }, options: { cacheRetention: "short", sessionId } },
			() => true,
		);
	} else {
		let original: unknown;
		await streamSimple(
			s.model,
			{ messages: sent },
			{
				apiKey: "sk-fixture",
				maxTokens: 8192,
				cacheRetention: "short",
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
		(s.whileOut ?? reportFirst)?.(announce);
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
				apiKey: "sk-fixture",
				maxTokens: 8192,
				cacheRetention: "short",
				maxRetries: 0,
				sessionId,
				fetch: transport("answer"),
			},
		).result();
	};
	return {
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
			mock.timers.reset();
		},
	};
}

// Pi's warming asks at 270 s: it times its refreshes by the five minutes the request asked for, and the answer wrote the
// login's hour cache, so it is told to stop (a refresh 4.5 minutes into an hour).
const PI_MISTIMED =
	/Pi's own warming is told to stop when it asks: Pi times its refreshes by the short tier, 5 min \(PI_CACHE_RETENTION is not "long"\), but this session's cache is the long tier, 60 min: Pi's refresh would come long before the cache expires/;

const claudeGateway = (promptCache = { short: 3600, long: 3600 }) => ({
	...MODELS.anthropic["claude-sonnet-4-6"],
	provider: "gateway-fixture",
	baseUrl: "https://fixture.invalid",
	promptCache,
});
// The values models.json holds for a proxy configured with an API key: the key's.
const keyValues = { short: 300, long: 3600 };
// Its write price as providers.dev publishes one (the input price), where Pi's catalog has none: a published 0 would be a
// miss that costs nothing more, and nothing kept warm.
const deepseek = (provider: string, promptCache: { short: number; long: number }, cost?: Record<string, number>) => {
	const real = MODELS.openrouter["deepseek/deepseek-v4-pro"];
	return {
		...real,
		provider,
		baseUrl: "https://gateway.invalid/v1",
		promptCache,
		cost: cost ?? { ...real.cost, cacheWrite: real.cost.cacheWrite || real.cost.input },
	};
};
// The prices (dollars per million tokens) Pi 1.5.2's catalog gave this model, which the sequences with Pi's own warmer
// were written for: Pi's warmer weighs a refresh by them, so they are stated here and no later catalog change moves them.
// A miss is written at the input price: providers.dev publishes that as the write price (a published 0 would be a miss
// that costs nothing more, never the input price in its place).
const DEEPSEEK_PRICES = { input: 0.95526, output: 1.91052, cacheRead: 0.079605, cacheWrite: 0.95526 };
const CLAUDE_ID = "claude-sonnet-4-6";
const DEEPSEEK_ID = "deepseek/deepseek-v4-pro";

// ----------------------------------------------------------------------------- the first review's finding 1, and 2's first

for (const on of [11, 1]) {
	test(`an end for good, then a summary: the Anthropic gateway's refresh ${on} reads 570,000 and writes 30,000 into the five-minute cache`, async (t) => {
		const N = 600_000;
		let expires = 3600;
		let life = 3600;
		let refreshes = 0;
		const s = await session({
			model: claudeGateway(),
			// Current-format model data showing the route's published cache-read price: the budget is in dollars.
			store: {
				providers: {
					"gateway-fixture": { [CLAUDE_ID]: { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
				},
				upstreams: {},
			},
			settings: { keepWarmMinutes: 720, compactBeforeExpiry: true, modelData: true },
			prompt: N,
			answered: { read: 0, write: N, oneHour: N },
			serve: ({ kind, at }) => {
				if (kind === "refresh") refreshes++;
				// The gateway fell over to a route whose cache lasts five minutes: 95% of the prompt is still read there.
				const switched = kind === "refresh" && refreshes === on;
				if (switched) life = 300;
				const read = switched ? 570_000 : at < expires ? N : 0;
				expires = at + life;
				// Anthropic tells the split (a positive 1-hour part): on the five-minute route, 1 token there, the rest in five minutes.
				return { read, write: N - read, oneHour: life === 3600 ? N - read : N - read > 0 ? 1 : 0 };
			},
		});
		t.after(() => s.done());
		const step = 3420;
		const refreshedAt = Array.from({ length: on }, (_, i) => (i + 1) * step);
		const last = refreshedAt.at(-1)!;
		await s.until(last + 30);
		assert.deepEqual(
			s.wires.map((w) => [w.kind, w.at, w.cap]),
			refreshedAt.map((at) => ["refresh", at, 1]),
			"every refresh capped at one token",
		);
		const stops = s.traces().filter((r: Any) => r.stop);
		if (on === 11) {
			assert.deepEqual(
				stops.map((r: Any) => r.stop),
				["budget"],
				"warming ended on its budget",
			);
			assert.deepEqual(s.decide(), { action: "stop" }, "Pi's warming stays stopped");
		} else {
			assert.deepEqual(
				stops.map((r: Any) => [r.stop, r.reason]),
				[
					[
						"unable",
						"the extension's refresh reports a cache write partly in the 5-minute and partly in the 1-hour cache; the request's cache lasts 60 min by the route's data",
					],
				],
				"ended on evidence",
			);
			assert.deepEqual(s.decide(), { action: "stop" }, "Pi's warming stays stopped on evidence against");
		}
		// The countdown runs to five minutes after that refresh left.
		const expiry = last + 300;
		assert.ok(
			s.statuses.at(-1)?.startsWith(`cache warm · ${formatRemaining((expiry - sec()) * 1000)} left`),
			s.statuses.at(-1),
		);
		assert.match(
			await s.command(),
			new RegExp(
				`cache: ${formatRemaining((expiry - sec()) * 1000)} left \\(lifetime 5 min, the shortest lifetime read since\\)`,
			),
		);
		await s.until(41_300);
		const summaries = s.wires.filter((w) => w.kind === "summary");
		assert.deepEqual(
			summaries.map((w) => [w.at, w.read, w.write]),
			[[expiry - 20, N, 0]],
			"the summary leaves 20 s before that expiry and reads the whole prompt",
		);
		assert.ok(
			s.wires.every((w) => w.at < expiry),
			"nothing leaves at or after it (41,200 s on the second review)",
		);
		assert.deepEqual(s.wires.filter((w) => w.kind === "refresh").length, on, `no refresh after it (6,840 s)`);
	});
}

// A Chat Completions gateway whose period runs on the private account's hour; its public fallback's cache lasts 150 s.
const chatStore = (fallbackShort: number) => ({
	upstreams: {
		"switchable-gateway": {
			[DEEPSEEK_ID]: { upstreams: [{ provider: "private-account", model: DEEPSEEK_ID, subscription: false }] },
		},
	},
	providers: {
		"private-account": { [DEEPSEEK_ID]: { short: 3600, long: 3600 } },
		openrouter: { [DEEPSEEK_ID]: { short: fallbackShort } },
	},
});
const FALLBACK = [{ provider: "openrouter", model: DEEPSEEK_ID, subscription: false }];

test("a refresh that misses while the gateway announces its 150-second route: no summary at 3,580 s, as on 0.5.3", async (t) => {
	const N = 180_000;
	let expires = 3600;
	let life = 3600;
	let s: Awaited<ReturnType<typeof session>>;
	s = await session({
		model: deepseek("switchable-gateway", { short: 3600, long: 3600 }),
		store: chatStore(150),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: true },
		prompt: N,
		answered: { read: N, write: 0, oneHour: 0 },
		serve: ({ kind, at }) => {
			if (kind === "refresh") {
				// The private account failed: the public route answers, without the cache, and says so.
				life = 150;
				expires = at;
				s.announce(FALLBACK);
			}
			const read = at < expires ? N : 0;
			expires = at + life;
			return { read, write: 0, oneHour: 0 };
		},
	});
	t.after(() => s.done());
	await s.until(4000);
	assert.deepEqual(
		s.wires.map((w) => [w.kind, w.at, w.read]),
		[["refresh", 3420, 0]],
		"the refresh missed; nothing after it",
	);
	assert.deepEqual(s.compactions, [], "no summary: the route changed, so the cache's expiry is unknown");
	assert.match(
		await s.command(),
		/cache: expiry not known \(lifetime 3 min, the shortest lifetime read since\): the route changed/,
	);
	assert.match(s.statuses.at(-1) ?? "", /^cache cold/);
});

for (const route of [
	"the 150-second route is announced just before the summary's payload hook",
	"the route stays",
] as const) {
	test(`a covered period at 3,580 s, its answer reporting no cache write: no summary, ${route}`, async (t) => {
		const N = 180_000;
		let expires = 3600;
		let life = 3600;
		let s: Awaited<ReturnType<typeof session>>;
		const changes = route.startsWith("the 150");
		s = await session({
			model: deepseek("switchable-gateway", { short: 3600, long: 3600 }),
			store: chatStore(150),
			settings: { keepWarmMinutes: 30, compactBeforeExpiry: true },
			prompt: N,
			answered: { read: N, write: 0, oneHour: 0 },
			serve: ({ at }) => {
				const read = at < expires ? N : 0;
				expires = at + life;
				return { read, write: 0, oneHour: 0 };
			},
			// The credential lookup: the gateway fell over meanwhile, and says so before the payload hook.
			beforeHook: (kind) => {
				if (kind !== "summary" || !changes) return;
				life = 150;
				expires = sec();
				s.announce(FALLBACK);
			},
		});
		t.after(() => s.done());
		await s.until(4000);
		assert.deepEqual(
			s
				.traces()
				.filter((r: Any) => r.stop)
				.map((r: Any) => r.stop),
			["limit"],
			"the hour covers the 30 minutes",
		);
		// Chat Completions through Provimux has no send-time pin, so compacting before expiry is Pi's and nothing starts
		// at 3,580 s, whether the route changes or stays.
		assert.deepEqual(s.compactions, []);
		assert.deepEqual(
			s.wires.filter((w) => w.kind === "summary"),
			[],
			"nothing reaches the transport",
		);
		assert.deepEqual(
			s
				.traces()
				.filter((r: Any) => r.event === "expiry")
				.map((r: Any) => [r.action, r.reason]),
			[["skip", unpinnedGateway("openai-completions")]],
		);
	});
}

// ------------------------------------------------------------------------------- the third review's finding 2: routes

// A gateway with two accounts, each with its own cache: account A (the period's, an hour) and account B (five minutes for
// the short tier). From 3,400 s the gateway serves B; the refresh at 3,420 s hits B's own copy, and B is announced. At
// 3,450 s a helper request with another prefix is served by A, and A is announced again.
const A = { provider: "account-a", model: CLAUDE_ID, subscription: true };
const B = { provider: "account-b", model: CLAUDE_ID, subscription: false };
const accounts = (bShort: number) => ({
	upstreams: { "gateway-fixture": { [CLAUDE_ID]: { upstreams: [A] } } },
	providers: {
		"account-a": { [CLAUDE_ID]: { short: 3600, long: 3600 } },
		"account-b": { [CLAUDE_ID]: { short: bShort, long: 3600 } },
	},
});
for (const variant of ["reads everything", "reads 570,000 and writes 30,000 into the five-minute cache"] as const) {
	test(`a route that returns: the refresh at 3,420 s on route B ${variant}, route A is reported again at 3,450 s: no summary, no refresh, cold`, async (t) => {
		const N = 600_000;
		const expires = { a: 3600, b: 3500 };
		let active: "a" | "b" = "a";
		let s: Awaited<ReturnType<typeof session>>;
		s = await session({
			model: claudeGateway(),
			store: accounts(300),
			settings: { keepWarmMinutes: 120, compactBeforeExpiry: true },
			prompt: N,
			answered: { read: 0, write: N, oneHour: N },
			serve: ({ at }) => {
				const life = active === "a" ? 3600 : 300;
				let read = at < expires[active] ? N : 0;
				if (active === "b" && variant.startsWith("reads 570") && read) read -= 30_000;
				expires[active] = at + life;
				if (active === "b") s.announce([B]);
				// Anthropic tells the split (a positive 1-hour part): on the five-minute route, 1 token there, the rest in five minutes.
				return { read, write: N - read, oneHour: life === 3600 ? N - read : N - read > 0 ? 1 : 0 };
			},
		});
		t.after(() => s.done());
		await s.until(3400);
		active = "b";
		await s.until(3450);
		active = "a";
		s.announce([A]);
		await s.until(7100);
		assert.deepEqual(
			s.wires.map((w) => [w.kind, w.at]),
			[["refresh", 3420]],
			"no summary at 3,700 s or 7,000 s, no refresh at 6,840 s",
		);
		assert.deepEqual(s.compactions, []);
		assert.match(
			s.statuses.at(-1) ?? "",
			/^cache cold · next message full price · ⚠ keep-warm ended \(the request can't be re-sent\)/,
			"cold, and warming ended",
		);
		assert.match(
			await s.command(),
			/\ncache: expiry not known \(lifetime 5 min, the shortest lifetime read since\): the route changed \(the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache\); this extension counts it as expired and sends no refresh or summary on it\n/,
		);
	});
}

// Another route with the same hour, then the first one again: the evidence's judge still agrees, the route changed.
test("another route with the same hour announced at 100 s, the first again at 130 s: no summary at 3,580 s, the route changed", async (t) => {
	const N = 600_000;
	const s = await session({
		model: claudeGateway(),
		store: accounts(3600),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: true },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: ({ at }) => ({ read: at < 3600 ? N : 0, write: 0, oneHour: 0 }),
	});
	t.after(() => s.done());
	await s.until(100);
	s.announce([B]);
	await s.until(130);
	s.announce([A]);
	await s.until(3700);
	assert.deepEqual(s.wires, [], "no refresh, no summary");
	assert.deepEqual(s.compactions, []);
	const stops = s.traces().filter((r: Any) => r.stop);
	assert.deepEqual(
		stops.map((r: Any) => r.stop),
		["unable"],
	);
	// The two reports, whole, as the proxy sent them.
	assert.match(
		stops[0].reason,
		/^the period's answer was served by \{.*"account":"a\.account-a\.claude-sonnet-4-6\.login".*"entry":"account-a\/claude-sonnet-4-6".*\}( account [^ ,]+)?, and a request of the model was served by \{.*"account":"a\.account-b\.claude-sonnet-4-6\.key".*"entry":"account-b\/claude-sonnet-4-6".*\}( account [^ ]+)? since: a cache on one route says nothing about the other's$/,
	);
	assert.match(
		s.statuses.at(-1) ?? "",
		/^cache cold · next message full price · ⚠ keep-warm ended \(the request can't be re-sent\)/,
	);
	assert.match(
		await s.command(),
		/\ncache: expiry not known \(lifetime 60 min, published by providers\.dev: stated by providers\.dev\): the route changed \(the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache\); this extension counts it as expired and sends no refresh or summary on it\n/,
	);
});

// ------------------------------------------------------------------------------- the third review's finding 3: Pi's question

// A Chat Completions gateway whose 300-second route gives way at 100 s to another, announced, with a 150-second or a
// 600-second cache; a 1,000,000-token prompt. Pi's own warmer keeps the 270-second cadence of the first route. The
// period is Pi's from the announcement; Pi is stopped only once nothing seen says the cache is alive.
for (const [label, ttl] of [
	["150-second", 150],
	["600-second", 600],
] as const) {
	test(`Pi's real warmer after a hand-over: the ${label} route announced at 100 s`, async (t) => {
		const N = 1_000_000;
		let expires = 300;
		const s = await session({
			model: deepseek("test-gateway", { short: 300, long: 300 }, DEEPSEEK_PRICES),
			store: {
				upstreams: {
					"test-gateway": {
						[DEEPSEEK_ID]: {
							upstreams: [{ provider: "ordinary-account", model: DEEPSEEK_ID, subscription: false }],
						},
					},
				},
				providers: {
					"ordinary-account": { [DEEPSEEK_ID]: { short: 300 } },
					openrouter: { [DEEPSEEK_ID]: { short: ttl } },
				},
			},
			settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
			prompt: N,
			answered: { read: N, write: 0, oneHour: 0 },
			piWarmer: true,
			serve: ({ at }) => {
				const read = at < expires ? N : 0;
				expires = at + ttl;
				return { read, write: 0, oneHour: 0 };
			},
		});
		t.after(() => s.done());
		await s.until(100);
		expires = 100 + ttl;
		s.announce([{ provider: "openrouter", model: DEEPSEEK_ID, subscription: false }]);
		await s.until(1850);
		assert.deepEqual(
			s.wires.filter((w) => w.kind !== "pi"),
			[],
			"the extension sends nothing",
		);
		const pi = s.wires.filter((w) => w.kind === "pi");
		// Route change while idle ends warming and keeps Pi stopped (never hands over to Pi).
		assert.deepEqual(s.decisions, [{ at: 270, answer: "stop" }]);
		assert.deepEqual(pi, []);
	});
}

// The second review's covered period: the hour covers a 30-minute goal, so warming ended on its time limit at the start.
// Pi's refresh from the run is recorded at 273 s with a five-minute write, and the gateway names its API key's route. Pi
// asks at 543 s: its own refresh kept the cache alive until 573 s, so it is not stopped. Its refresh, recorded at 544 s,
// keeps it alive until 844 s; only after that is Pi stopped.
test("a covered period handed over: Pi's question at 543 s is not stopped, its own receipts count; stopped once nothing says the cache is alive", async (t) => {
	const N = 600_000;
	const s = await session({
		model: claudeGateway(),
		store: {
			upstreams: {
				"gateway-fixture": {
					[CLAUDE_ID]: { upstreams: [{ provider: "claude-subscription", model: CLAUDE_ID, subscription: true }] },
				},
			},
			providers: {
				"claude-subscription": { [CLAUDE_ID]: { short: 3600, long: 3600 } },
				anthropic: { [CLAUDE_ID]: { short: 300, long: 3600 } },
			},
		},
		settings: { keepWarmMinutes: 30, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: () => ({ read: N, write: 0, oneHour: 0 }),
	});
	t.after(() => s.done());
	const receipt = (fields: Record<string, number>) =>
		s.ctx.sessionManager.appendUsage("cache_warm", s.ctx.model.provider, s.ctx.model.id, {
			input: 5,
			output: 1,
			cacheRead: N,
			cacheWrite: 0,
			cacheWrite1h: 0,
			totalTokens: N + 6,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...fields,
		});
	await s.until(10);
	assert.deepEqual(
		s
			.traces()
			.filter((r: Any) => r.stop)
			.map((r: Any) => r.stop),
		["limit"],
	);
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped while the period holds");
	await s.until(273);
	receipt({ cacheRead: 570_000, cacheWrite: 30_000 });
	s.announce([{ provider: "anthropic", model: CLAUDE_ID, subscription: false }]);
	await s.until(543);
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped on route/write evidence against");
	await s.until(544);
	receipt({});
	await s.until(843);
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped");
	await s.until(845);
	assert.deepEqual(s.decide(), { action: "stop" }, "nothing seen says the cache is alive any more");
	assert.deepEqual(s.wires, [], "the extension sends nothing");
});

// ------------------------------------------------------------- the route's identity: per model, the whole report

// A Claude model behind a proxy configured with an API key; this session's requests are served by a subscription login,
// as the proxy reports during the run. The login's cache lasts an hour; the key's short tier five minutes.
const LOGIN = { provider: "claude-subscription", model: CLAUDE_ID, subscription: true };
const KEY = { provider: "anthropic", model: CLAUDE_ID, subscription: false };
const loginOverKey = () => ({
	// The gateway lists the login over the key (the login's priority higher): the login serves, the key is its fallback.
	upstreams: {
		"gateway-fixture": {
			[CLAUDE_ID]: {
				upstreams: [KEY],
				accounts: [
					[LOGIN, 1],
					[KEY, 0],
				],
			},
		},
	},
	providers: {
		anthropic: { [CLAUDE_ID]: { short: 300, long: 3600 } },
		"claude-subscription": { [CLAUDE_ID]: { short: 3600, long: 3600 } },
	},
});
// A provider, each account with a cache of its own; `account` says which one serves now.
const accountCaches = (N: number) => {
	const caches: Record<string, number> = { login: 3600 };
	let account = "login";
	return {
		use: (name: string) => (account = name),
		serve: ({ at }: { at: number }) => {
			const read = at < (caches[account] ?? 0) ? N : 0;
			caches[account] = at + 3600;
			return { read, write: N - read, oneHour: N - read };
		},
	};
};

test("a report about another model never touches the period: a helper's request on another model at 600 s, and the refresh at 3,420 s reads the hour cache", async (t) => {
	const N = 600_000;
	const provider = accountCaches(N);
	const s = await session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: provider.serve,
		whileOut: (announce) => announce([LOGIN]),
	});
	t.after(() => s.done());
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "the extension keeps it warm");
	await s.until(600);
	s.announceFor("different-model", [KEY]);
	await s.until(615);
	assert.match(await s.command(), /\ncache: 49m left \(lifetime 60 min, /, "the hour cache, 49 minutes left");
	await s.until(3500);
	assert.deepEqual(
		s.wires.map((w) => [w.kind, w.at, w.read]),
		[["refresh", 3420, N]],
		"the refresh reads the whole prompt (on the third review it was not sent; the next turn paid $3.60)",
	);
});

test("a reported switch from a subscription to an API key of one upstream is a change of route: no refresh into the key's empty cache", async (t) => {
	const N = 600_000;
	const provider = accountCaches(N);
	const login = { provider: "compat-upstream", model: CLAUDE_ID, subscription: true };
	const key = { provider: "compat-upstream", model: CLAUDE_ID, subscription: false };
	const s = await session({
		model: claudeGateway(),
		// The login over the key, one upstream: the login serves, the key is its fallback.
		store: {
			upstreams: {
				"gateway-fixture": {
					[CLAUDE_ID]: {
						upstreams: [key],
						accounts: [
							[login, 1],
							[key, 0],
						],
					},
				},
			},
			providers: { "compat-upstream": { [CLAUDE_ID]: { short: 3600, long: 3600 } } },
		},
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: provider.serve,
		whileOut: (announce) => announce([login]),
	});
	t.after(() => s.done());
	await s.until(600);
	provider.use("key");
	s.announce([key]);
	await s.until(615);
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped on route change");
	// Nothing is known of the key's cache: cold, whatever Pi sent (it read "49m left by Pi's own warming").
	assert.match(s.statuses.at(-1) ?? "", /^cache cold · /);
	assert.match(
		await s.command(),
		/\ncache: expiry not known \(lifetime 60 min, [^)]*\): the route changed \(the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache\); this extension counts it as expired and sends no refresh or summary on it\n/,
	);
	await s.until(3700);
	assert.deepEqual(s.wires, [], "no refresh (on the third review one wrote 600,000 into the key's cache for $3.60)");
});

for (const [label, later] of [
	["the API key is reported at 10 s, before Pi goes idle", [[10, KEY]]],
	[
		"the API key at 1 s, then the login again at 2 s, before Pi goes idle",
		[
			[1, KEY],
			[2, LOGIN],
		],
	],
] as const) {
	test(`the answer's own report is the login's, then ${label}: the period is Pi's, the route changed`, async (t) => {
		const N = 600_000;
		const provider = accountCaches(N);
		const s = await session({
			model: claudeGateway(keyValues),
			store: loginOverKey(),
			settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
			prompt: N,
			answered: { read: 0, write: N, oneHour: N },
			serve: provider.serve,
			whileOut: (announce) => announce([LOGIN]),
			afterAnswer: async ({ announce, until }) => {
				for (const [at, upstream] of later) {
					await until(at);
					announce([upstream]);
				}
			},
		});
		t.after(() => s.done());
		await s.until(270);
		assert.deepEqual(s.decide(), { action: "stop" }, "not taken; Pi's timing does not fit the hour cache");
		const shown = await s.command();
		assert.match(
			shown,
			/left to Pi's own warming: the proxy reported a route for this model after the last answer ended that is not the answer's own/,
		);
		assert.match(shown, PI_MISTIMED);
		await s.until(3700);
		assert.deepEqual(s.wires, [], "no refresh at 3,420 s");
	});
}

test("a model switch away and back keeps the route's report: 58 min on return; Pi's warming, timed by five minutes, is told to stop on the hour cache", async (t) => {
	const N = 600_000;
	const s = await session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: () => ({ read: N, write: 0, oneHour: 0 }),
		piWarmer: true,
		whileOut: (announce) => announce([LOGIN]),
	});
	t.after(() => s.done());
	await s.until(60);
	const own = s.ctx.model;
	s.ctx.model = { ...own, provider: "google", id: "gemini-3.8-pro", api: "google-generative-ai" };
	s.emit("model_select");
	await s.until(61);
	s.ctx.model = own;
	s.emit("model_select");
	const shown = await s.command();
	assert.match(shown, /\ncache: 58m left \(lifetime 60 min, /, "the hour cache, as on 0.5.3");
	assert.doesNotMatch(shown, /the route changed/);
	// Pi's warming asks at 270 s and is told to stop: before, its six refreshes (270 s to 1,620 s) renewed the hour
	// cache every 4.5 minutes. The answer's own hour has passed at 3,601 s.
	await s.until(3601);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "pi"),
		[],
	);
	assert.deepEqual(s.decisions, [{ at: 270, answer: "stop" }]);
	const atHour = await s.command();
	assert.match(
		atHour,
		/\ncache: expired \(lifetime 60 min, published by providers\.dev: stated by providers\.dev\); your next message pays full price to write it again\n/,
	);
	assert.match(atHour, PI_MISTIMED);
	assert.match(
		atHour,
		/\n\d\d:\d\d:\d\d told Pi's own idle warming to stop: Pi times its refreshes by the short tier, 5 min \(PI_CACHE_RETENTION is not "long"\), but this session's cache is the long tier, 60 min: Pi's refresh would come long before the cache expires \(Pi would have refreshed\)/,
	);
});

// The second look's old-account receipt: the period was let go (a model switch away and back); Pi's refresh at 270 s
// hit the login's hour cache; at 400 s the proxy reports the API key. Nothing is known of the key's cache: the footer and
// /cache-keeper say none is warm (they claimed 57 minutes, and the next message wrote 600,000).
test("after a reported change of route, neither the footer nor /cache-keeper claims a warm cache, whatever Pi refreshed before it", async (t) => {
	const N = 600_000;
	const s = await session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: () => ({ read: N, write: 0, oneHour: 0 }),
		whileOut: (announce) => announce([LOGIN]),
	});
	t.after(() => s.done());
	await s.until(60);
	const own = s.ctx.model;
	s.ctx.model = { ...own, provider: "google", id: "gemini-3.8-pro", api: "google-generative-ai" };
	s.emit("model_select");
	s.ctx.model = own;
	s.emit("model_select");
	await s.until(270);
	s.ctx.sessionManager.appendUsage("cache_warm", own.provider, own.id, {
		input: 2,
		output: 1,
		cacheRead: N,
		cacheWrite: 0,
		cacheWrite1h: 0,
		totalTokens: N + 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	await s.until(400);
	s.announce([KEY]);
	await s.until(415);
	assert.doesNotMatch(s.statuses.at(-1) ?? "", /cache warm/, "the footer claims no warm cache");
	assert.match(
		await s.command(),
		/\ncache: expiry not known \(lifetime 5 min, [^)]*\): the route changed \(the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache\); this extension counts it as expired and sends no refresh or summary on it\n/,
	);
	assert.deepEqual(s.wires, []);
});

// Keep-warm off throughout: a report changes nothing until the countdown's next ordinary read, every 15 s, exactly as on
// 0.5.3. A 1,000,000-token Chat Completions prompt on the private account's hour; the public route's cache lasts 150 s.
// Pi goes idle at 1 s, so the countdown reads at 15 s, 30 s, … as 0.5.3's does in the reviewer's runs.
const offPeriod = async (t: { after: (fn: () => void) => void }) => {
	const N = 1_000_000;
	const expiry: Record<string, number> = { A: 3600, B: 0 };
	let current = "A";
	const s = await session({
		model: deepseek("switchable-gateway", { short: 3600, long: 3600 }),
		store: chatStore(150),
		settings: { keepWarmMinutes: 0, compactBeforeExpiry: true },
		prompt: N,
		answered: { read: N, write: 0, oneHour: 0 },
		serve: ({ at }) => {
			const read = at < expiry[current] ? N : 0;
			expiry[current] = at + (current === "A" ? 3600 : 150);
			return { read, write: N - read, oneHour: 0 };
		},
		afterAnswer: ({ until }) => until(1),
	});
	t.after(() => s.done());
	const to = (account: "A" | "B") => {
		current = account;
		s.announce(
			account === "A" ? [{ provider: "private-account", model: DEEPSEEK_ID, subscription: false }] : FALLBACK,
		);
	};
	return { s, N, to };
};

test("keep-warm off: the 150-second route reported at 143 s sends nothing, as on 0.5.3 (no cold summary at 144 s)", async (t) => {
	const { s, to } = await offPeriod(t);
	await s.until(143);
	to("B");
	await s.until(400);
	assert.deepEqual(s.wires, [], "no summary (a cold million-token one cost $0.96)");
	assert.deepEqual(s.compactions, []);
});

test("keep-warm off: route B reported at 600 s and A again at 602 s: no summary at 3,580 s, the answer reported no cache write", async (t) => {
	const { s, to } = await offPeriod(t);
	await s.until(600);
	to("B");
	await s.until(602);
	to("A");
	await s.until(3600);
	assert.deepEqual(s.wires, [], "compacting before expiry is left to Pi");
});

// ------------------------------------------------------------------------------- keep-warm switched off mid-period

// The third review's sequence: a 1,000,000-token Chat Completions prompt on a 300-second route; at 50 s the gateway
// reports another account (its cache empty), so the period's expiry is unknown and it is Pi's; at 100 s keep-warm is
// switched off. From then on the cache is read as with keep-warm off: Pi's six refreshes keep it to 1,920 s, and the
// summary leaves at 1,900 s reading all of it, as on 0.5.3.
for (const how of ["in this window's settings menu", "saved from another window"] as const) {
	test(`keep-warm switched off ${how} after the route changed: the countdown runs again; no summary at 1,900 s, the answer reported no cache write`, async (t) => {
		const N = 1_000_000;
		const expiry: Record<string, number> = { A: 300, B: 0 };
		let current = "A";
		const original = { provider: "private-account", model: DEEPSEEK_ID, subscription: false };
		const other = { provider: "openrouter", model: DEEPSEEK_ID, subscription: false };
		const s = await session({
			model: deepseek("switchable-gateway", { short: 300, long: 300 }, DEEPSEEK_PRICES),
			store: {
				upstreams: { "switchable-gateway": { [DEEPSEEK_ID]: { upstreams: [original] } } },
				providers: {
					"private-account": { [DEEPSEEK_ID]: { short: 300, long: 300 } },
					openrouter: { [DEEPSEEK_ID]: { short: 300, long: 300 } },
				},
			},
			settings: { keepWarmMinutes: 120, compactBeforeExpiry: true },
			prompt: N,
			answered: { read: N, write: 0, oneHour: 0 },
			piWarmer: true,
			serve: ({ at }) => {
				const read = at < expiry[current] ? N : 0;
				expiry[current] = at + 300;
				return { read, write: 0, oneHour: 0 };
			},
		});
		t.after(() => s.done());
		await s.until(50);
		current = "B";
		s.announce([other]);
		await s.until(100);
		if (how === "in this window's settings menu") await s.switchOffInMenu();
		else
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify({
					cacheKeeper: {
						modelData: false,
						cacheRetention: "short",
						compactAtPercent: 0,
						minContextTokens: 140_000,
						keepWarmMinutes: 0,
						compactBeforeExpiry: true,
					},
				}),
			);
		await s.until(1800);
		assert.match(
			s.statuses.at(-1) ?? "",
			/^cache warm · 2m left/,
			"the footer counts Pi's last refresh, as /cache-keeper does",
		);
		assert.match(await s.command(), /\ncache: 2m left \(/);
		await s.until(1930);
		assert.deepEqual(
			s.wires.map((w) => [w.kind, Math.round(w.at), w.read]),
			[...[270, 540, 810, 1080, 1350, 1620].map((at, i) => ["pi", at, i === 0 ? 0 : N])],
		);
		assert.deepEqual(s.compactions, [], "compacting before expiry is left to Pi");
	});
}

// ------------------------------------------------------------------------- the summary's last check, on the live branch

// The third review's late receipt: an hour period covering a 30-minute goal; compacting before expiry starts at 3,580 s;
// during the summary's 3-second preparation Pi's refresh is recorded, reporting a write into the five-minute cache. The
// last check reads the branch as it is then: the cache counted five minutes from the answer is long gone, so nothing
// leaves (on the third review the summary wrote 600,000 for $2.25).
test("a receipt of Pi's recorded during the summary's preparation is read at its last check: nothing leaves", async (t) => {
	const N = 600_000;
	let s: Awaited<ReturnType<typeof session>>;
	s = await session({
		model: claudeGateway(),
		store: {},
		settings: { keepWarmMinutes: 30, compactBeforeExpiry: true },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: () => ({ read: 0, write: N, oneHour: 0 }),
		beforeHook: (kind) => {
			if (kind !== "summary") return;
			mock.timers.tick(2000);
			s.ctx.sessionManager.appendUsage("cache_warm", s.ctx.model.provider, s.ctx.model.id, {
				input: 5,
				output: 1,
				cacheRead: 570_000,
				cacheWrite: 30_000,
				cacheWrite1h: 1_000,
				totalTokens: N + 6,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			mock.timers.tick(1000);
		},
	});
	t.after(() => s.done());
	await s.until(3600);
	assert.deepEqual(s.compactions, [3580]);
	assert.deepEqual(s.wires, [], "nothing reaches the transport");
	const record = s.traces().find((r: Any) => r.event === "compact");
	assert.deepEqual(
		[record.outcome, record.reason],
		["cancelled", "the prompt cache expired before the summary request left"],
	);
});

// ------------------------------------------------------------ whose report it is: only one that came while the request was out

// A proxy configured with a subscription login whose short tier lasts an hour; an API key serves a helper's requests on
// the same model, with a cache of its own (empty). A report carries no request id: it is the period's own only where it
// came while the period's request was out.
const loginConfigured = () => ({
	upstreams: { "gateway-fixture": { [CLAUDE_ID]: { upstreams: [LOGIN] } } },
	providers: {
		"claude-subscription": { [CLAUDE_ID]: { short: 3600, long: 3600 } },
		anthropic: { [CLAUDE_ID]: { short: 300, long: 3600 } },
	},
});
const helperSession = (o: Partial<Setup>) => {
	const N = 600_000;
	const provider = accountCaches(N);
	return session({
		model: claudeGateway(),
		store: loginConfigured(),
		settings: { keepWarmMinutes: 240, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: provider.serve,
		...o,
	});
};

test("the answer's own route unreported, a helper's request on the API key reported after the answer and before Pi goes idle: the period is Pi's, no refresh at 3,420 s", async (t) => {
	const s = await helperSession({
		afterAnswer: async ({ announce, until }) => {
			await until(2);
			announce([KEY]);
		},
	});
	t.after(() => s.done());
	await s.until(270);
	assert.equal(s.decide(), undefined, "not taken");
	assert.match(
		await s.command(),
		/left to Pi's own warming: the proxy reported a route for this model after the last answer ended that is not the answer's own \(or none for the answer itself\)/,
	);
	await s.until(3700);
	assert.deepEqual(s.wires, [], "no refresh (on the second look one wrote 600,000 on the key for $3.60)");
});

test("the helper's report after Pi went idle: the configured login stands in, and the key's report is a change of route: no refresh, as before", async (t) => {
	const s = await helperSession({});
	t.after(() => s.done());
	await s.until(14);
	s.announce([KEY]);
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "Pi stays stopped on route change");
	await s.until(3700);
	assert.deepEqual(s.wires, []);
});

test("the stable short-hour route with its own report while the request was out: refreshed at 3,420 s and 6,840 s, each reading all 600,000", async (t) => {
	const s = await helperSession({ whileOut: (announce) => announce([LOGIN]) });
	t.after(() => s.done());
	await s.until(7000);
	assert.deepEqual(
		s.wires.map((w) => [w.kind, w.at, w.read, w.cap]),
		[
			["refresh", 3420, 600_000, 1],
			["refresh", 6840, 600_000, 1],
		],
	);
});

// ---------------------------------------------- an answer whose request Pi re-sent in another form: the period is Pi's

// A tool whose filters are all optional: in strict form each one is a union with null. With the plain `read` tool, the
// request carries `unions` of them; the provider rejects strict tools over 16 (a 400), and Pi's adapter re-sends the
// request without strict tools, noting it on the answer (`anthropic_strict_tools_fallback`).
const searchTool = (unions: number) => ({
	name: "search",
	description: "Search the catalog",
	parameters: {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: unions }, (_, i) => [`filter${i}`, { type: "string" }])),
		required: [],
	},
	constrainedSampling: { type: "json_schema", strict: "prefer" },
});
const unionsIn = (schema: unknown): number =>
	Array.isArray(schema)
		? schema.reduce((n: number, v) => n + unionsIn(v), 0)
		: schema && typeof schema === "object"
			? ("anyOf" in schema ? 1 : 0) + Object.values(schema).reduce((n: number, v) => n + unionsIn(v), 0)
			: 0;
// The provider: an hour cache per form of the request (its tools and how many messages it has), renewed by each read; a
// longer request of the same form reads the shorter one's and writes the rest (10,000). Strict tools over 16 unions are
// rejected. Where `toolFirst`, the period's first request is answered with a call of `read`.
const strictProvider = (N: number, toolFirst = false) => {
	const caches = new Map<string, number>();
	return ({ kind, at, body }: { kind: Kind; at: number; body: Any }): Served => {
		const strict = (body.tools ?? []).filter((tool: Any) => tool.strict);
		const unions = strict.reduce((n: number, tool: Any) => n + unionsIn(tool.input_schema), 0);
		if (unions > 16)
			return { reject: `Schemas contains too many parameters with union types (${unions}), maximum 16` };
		const form = JSON.stringify(body.tools);
		const key = `${form}#${body.messages.length}`;
		const alive = (k: string) => at < (caches.get(k) ?? -1);
		const read = alive(key)
			? N
			: [...caches.keys()].some((k) => k.startsWith(`${form}#`) && alive(k))
				? N - 10_000
				: 0;
		caches.set(key, at + 3600);
		return {
			read,
			write: N - read,
			oneHour: N - read,
			toolCall: toolFirst && kind === "answer" && body.messages.length === 1,
		};
	};
};
const strictSession = (unions: number, o: Partial<Setup> = {}) => {
	const N = 600_000;
	// Pi's model holds the API key's values (five minutes: Pi's own warming renews every 270 s); the login that serves
	// it, reported while the request is out, an hour.
	return session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 240, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		tools: [tools[0], searchTool(unions)],
		send: { legs: 1 },
		serve: strictProvider(N),
		whileOut: (announce) => announce([LOGIN]),
		...o,
	});
};

test("Pi re-sent the answer's request without strict tools (17 unions, a 400): the period is Pi's, no refresh at 3,420 s; Pi's warming, timed by five minutes, is told to stop on the hour cache, which the message at 4,000 s writes again", async (t) => {
	const s = await strictSession(17, { piWarmer: true });
	t.after(() => s.done());
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "answer").map((w) => [w.rejected ?? false, w.write]),
		[
			[true, 0],
			[false, 600_000],
		],
		"the strict form rejected, the plain one wrote the hour cache",
	);
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "not taken; Pi's timing does not fit the hour cache");
	const shown = await s.command();
	assert.match(shown, /left to Pi's own warming: Pi re-sent the last answer's request in another form/);
	assert.match(shown, PI_MISTIMED);
	assert.match(s.statuses.at(-1) ?? "", /keep-warm: Pi's \(request re-sent\)/);
	await s.until(3700);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "refresh"),
		[],
		"no refresh (it re-sent the rejected form at 3,420 s and got a 400 again)",
	);
	assert.deepEqual(s.decisions, [{ at: 270, answer: "stop" }], "Pi asked once, at 270 s, and was told to stop");
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "pi"),
		[],
		"no renewal every 4.5 minutes",
	);
	// As where Pi times by the hour (PI_CACHE_RETENTION=long): its refresh at 3,240 s is past its 30-minute idle limit.
	const next = await s.continueAt(4000);
	assert.equal(next.usage.cacheRead, 0, "the hour cache expired at 3,600 s: the message at 4,000 s writes it again");
});

test("strict tools within the provider's limits (16 unions): the request is sent as captured, refreshed at 3,420 s reading all 600,000", async (t) => {
	const s = await strictSession(16);
	t.after(() => s.done());
	assert.deepEqual(
		s.wires.map((w) => [w.kind, w.rejected ?? false]),
		[["answer", false]],
	);
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "taken");
	await s.until(3700);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "refresh").map((w) => [w.at, w.read, w.cap, w.rejected ?? false]),
		[[3420, 600_000, 1, false]],
	);
});

test("after Pi re-sent the first leg without strict tools, the run's later tool leg is built that way from the start: its period is taken, refreshed at 3,420 s reading all 600,000", async (t) => {
	const s = await strictSession(17, { send: { legs: 2 }, serve: strictProvider(600_000, true) });
	t.after(() => s.done());
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "answer").map((w) => w.rejected ?? false),
		[true, false, false],
		"only the first leg's strict form was rejected",
	);
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "taken");
	await s.until(3700);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "refresh").map((w) => [w.at, w.read, w.cap, w.rejected ?? false]),
		[[3420, 600_000, 1, false]],
	);
});

// ------------------------------------------------------------------- an answer whose route the proxy does not name

// A proxy reports `upstreams: []` for an answer its proxy would not name. Before 0.7.0 the empty list was dropped, the
// silence let the configured upstreams stand in, and a period was warmed on a guessed route: the reviewer's probe sent a
// refresh at 3,420 s that wrote all 600,000 tokens again ($2.25 where a hit costs $0.18). Now it is a route of its own.
test("an unnamed answer during a period is a change of route: the helper's answer at 600 s, no refresh at 3,420 s into a cache nobody can name", async (t) => {
	const N = 600_000;
	const provider = accountCaches(N);
	const s = await session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: ({ kind, at }) => (kind === "answer" ? { read: 0, write: 0, oneHour: 0 } : provider.serve({ at })),
		whileOut: (announce) => announce([LOGIN]),
	});
	t.after(() => s.done());
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "the extension keeps the login's hour warm");
	await s.until(600);
	provider.use("key");
	const reply = await s.continueAt(600);
	assert.equal(reply.stopReason, "stop");
	s.announce([]);
	await s.until(615);
	assert.match(s.statuses.at(-1) ?? "", /^cache cold/, "nothing says which cache is warm");
	assert.match(
		await s.command(),
		/cache: lifetime unknown, so no countdown[\s\S]*the prompt cache's expiry is unknown: the route changed/,
	);
	await s.until(3500);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "refresh"),
		[],
		"no refresh on a guessed route",
	);
	// Warming ended once (not handed over to Pi on evidence against).
	assert.deepEqual(
		s
			.traces()
			.filter((r: { stop?: string }) => r.stop)
			.map((r: { stop: string; handedOver?: string }) => [r.stop, r.handedOver]),
		[["unable", undefined]],
	);
});

test("an answer whose own report names no route: the period is Pi's from its start, and two unnamed reports are never one route", async (t) => {
	const N = 600_000;
	const s = await session({
		model: claudeGateway(keyValues),
		store: loginOverKey(),
		settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
		prompt: N,
		answered: { read: 0, write: N, oneHour: N },
		serve: () => ({ read: N, write: 0, oneHour: 0 }),
		whileOut: (announce) => announce([]),
	});
	t.after(() => s.done());
	await s.until(270);
	assert.deepEqual(s.decide(), { action: "stop" }, "not taken; Pi's timing does not fit the hour cache");
	const shown = await s.command();
	assert.match(
		shown,
		/this session is left to Pi's own warming: the proxy did not name the route that served the last answer, so which route's cache it wrote is not known/,
	);
	assert.match(shown, PI_MISTIMED);
	assert.match(s.statuses.at(-1) ?? "", /keep-warm: Pi's \(the route is unknown\)/);
	await s.until(3500);
	assert.deepEqual(
		s.wires.filter((w) => w.kind === "refresh"),
		[],
	);
});

// The review's probe: DeepSeek on Chat Completions through a gateway, otherwise kept warm by the extension. An answer
// whose report names no route is Pi's for that reason, said as such, not as a missing lifetime.
for (const unnamed of [false, true]) {
	test(`an otherwise replayable openai-completions gateway period: ${unnamed ? "an unnamed answer is Pi's, the route is unknown" : "its answer naming its account is kept warm; unreported (no marker), it is Pi's"}`, async (t) => {
		const N = 600_000;
		const routed = deepseek("gateway-fixture", { short: 300, long: 3600 }, DEEPSEEK_PRICES);
		const s = await session({
			model: routed,
			store: {
				providers: { deepseek: { [routed.id]: { short: 300, long: 3600 } } },
				upstreams: {
					"gateway-fixture": { [routed.id]: { upstreams: [{ provider: "deepseek", model: routed.id }] } },
				},
			},
			settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
			prompt: N,
			answered: { read: N, write: 0, oneHour: 0 },
			serve: () => ({ read: N, write: 0, oneHour: 0 }),
			...(unnamed ? { whileOut: (announce: (upstreams: readonly unknown[]) => void) => announce([]) } : {}),
		});
		t.after(() => s.done());
		await s.until(280);
		const refreshes = s.wires.filter((w) => w.kind === "refresh").length;
		if (!unnamed) {
			assert.equal(refreshes, 1);
			// Unreported: no answer named its account (no marker), so which account serves is not known: Pi's.
			const quiet = await session({
				model: routed,
				store: {
					providers: { deepseek: { [routed.id]: { short: 300, long: 3600 } } },
					upstreams: {
						"gateway-fixture": { [routed.id]: { upstreams: [{ provider: "deepseek", model: routed.id }] } },
					},
				},
				settings: { keepWarmMinutes: 120, compactBeforeExpiry: false },
				prompt: N,
				answered: { read: N, write: 0, oneHour: 0 },
				serve: () => ({ read: N, write: 0, oneHour: 0 }),
				unreported: true,
			});
			try {
				await quiet.until(280);
				assert.equal(quiet.wires.filter((w) => w.kind === "refresh").length, 0);
				assert.match(
					await quiet.command(),
					/left to Pi's own warming: the latest answer named no account \(no marker\)/,
				);
			} finally {
				quiet.done();
			}
			return;
		}
		assert.equal(refreshes, 0);
		assert.match(s.statuses.at(-1) ?? "", /keep-warm: Pi's \(the route is unknown\)/);
		assert.match(
			await s.command(),
			/this session is left to Pi's own warming: the proxy did not name the route that served the last answer/,
		);
	});
}
