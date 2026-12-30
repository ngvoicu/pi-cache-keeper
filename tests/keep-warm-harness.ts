import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { calculateCost } from "@earendil-works/pi-ai";

// No network. A session_start with an interface fetches the model data from providers.dev; a real request outlives its
// test, and Pi's HTTP/2 dispatcher (undici) arms a ping interval under that test's mocked timers. When the session
// closes, in real time, during a later test, undici clears that stale interval, and the mock removes whatever timer
// sits at its old queue position in the later test: often the extension's one-second countdown, so a stop or an
// expiry was seen late (keep-warm-flow failed 3 times in 11 local runs, and on GitHub, under load). Here a request is
// never answered, as on a network that is slow: nothing settles. Tests that need an answer replace fetch themselves.
globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;

// The trace path and settings are read from the agent directory, so it is set before the extension loads.
export const dir = mkdtempSync(join(tmpdir(), "pcc-warm-"));

process.env.PI_CODING_AGENT_DIR = dir;

export const settings = (cacheKeeper: Record<string, unknown>) =>
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper }));

export const readSettings = () => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));

settings({ keepWarmMinutes: 120, minContextTokens: 100_000 });

export const { default: cacheKeeper } = await import("../index.ts");

export const { clockText } = await import("../src/footer.ts");

export const { formatRemaining } = await import("../src/format.ts");

export const { noticeOf } = await import("../src/warm-notice.ts");

const { writeStop: writeStopAt } = await import("../src/stop-record.ts");

export const writeStop = (at: number, target = dir) => writeStopAt(at, target);

export const { getProfileRuntime, resetProfileRuntime } = await import("../src/runtime.ts");

const { sentByRuntime } = await import("./runtime-seam.ts");

export const { canonicalDir, createReadingsCatalog, readingsCachePath } = await import("../readings/index.ts");

export const {
	createFakeProvimuxBridge,
	resetProcessModelData,
	sendThrough,
	store,
	storeForModels,
	summary,
	viaCaller,
	writeStore,
} = await import("./data-fixture.ts");

export const STOP_FILE = join(dir, "cache-keeper-stop.json");

export const HOUR = 3_600_000;

export const flush = () => new Promise((resolve) => setImmediate(resolve));

// Prices per million tokens: Claude-like with a cache-write price, GPT-like without one, and a subscription login.
export const WITH_WRITE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

export const WITHOUT_WRITE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 };

export const NO_PRICES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// The harness's request carries no cache marker, on Anthropic Messages, whose default for it is five minutes: on a route
// whose data gives the request another lifetime, only the period's own answer writing all of it into the cache of that
// lifetime confirms it (lifetime-evidence.ts), and a 150-second or 30-minute cache can't be confirmed at all. Where a
// test is about a period kept warm on such a lifetime, its route is one whose answers report no write breakdown (OpenAI
// Chat Completions), which goes by the data; or, on the hour, its answer confirms it.
export const NO_BREAKDOWN = { api: "openai-completions" } as const;

// The answer that confirms the hour: 120,000 of its 600,000-token prompt written, all of it to the 1-hour cache.
export const CONFIRMING_HOUR = { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 120_000 };

// An answer that read the cached prompt and wrote its last 1,000 tokens, all of it in one cache: the evidence compacting
// before expiry needs on a route declaring that lifetime for the tier asked.
export const FIVE_MINUTE_SLICE = { cacheRead: 599_000, cacheWrite: 1_000, cacheWrite1h: 0 };

export const REPORTED = 0.180021;

export const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// The ledger's words: what the refreshes cost is an estimate, display only.
export const E = "(estimated at providers.dev's published prices)";

export type Fields = Partial<Record<"input" | "cacheRead" | "cacheWrite" | "output", number>>;

export interface Options {
	lifetime?: number;
	cost?: typeof WITH_WRITE;
	/** What the last answer read from the cache; the context size follows it. */
	cached?: number;
	thinking?: unknown;
	/** The model is Claude through pi-claude-bridge: no payload is ever seen. */
	bridge?: boolean;
	/** What the provider answers to the n-th refresh (from 1): another usage, or an error; by default a full read. */
	respond?: (n: number) => { stopReason?: string; errorMessage?: string; usage?: Fields };
	/** Which refreshes stay in flight until released or aborted. */
	hold?: (n: number) => boolean;
	/** Footer statuses and notices are recorded (Pi's UI is there). */
	ui?: boolean;
	/** Overrides of the model (api, provider, id, compat, promptCache, …). */
	model?: Record<string, unknown>;
	/** Other models already in the catalog when this process starts. */
	moreModels?: Record<string, unknown>[];
	/** The payload of the first request, as the provider adapter built it. */
	sent?: Record<string, unknown>;
	/** What the provider adapter builds for a refresh (maxTokens 1), handed to the extension's payload hook. */
	params?: unknown;
	/** Replaces the fake transport: given the extension's stream options, returns the stream (a real adapter). */
	stream?: (options: Record<string, unknown> & { onPayload: (p: unknown) => unknown; signal: AbortSignal }) => {
		result: () => Promise<unknown>;
	};
	/** The first answer's usage, over a full read of the cache (cacheWrite1h: the 1-hour writes Anthropic reports). */
	answer?: Fields & { cacheWrite1h?: number };
	/** Entries on the branch before the first request. */
	before?: unknown[];
	/** Pi's thinking level when the first request is sent (later changed through `thinkingLevel.value`). */
	level?: string;
	/** What a proxy reports served the first request, while it is out (`model-upstreams:answered`). */
	report?: unknown;
	/** The session's id (another session of the same Pi process, as after /new). */
	session?: string;
	/** Pi is signed in to the model's provider with a subscription login (its `-login` reading: billed on the plan). */
	login?: boolean;
	/**
	 * Pi starts the session (`session_start`) before the first message, as it always does: the extension then writes
	 * every request Pi's runtime sends (retention.ts), this first turn included. Without, the turn is the one given.
	 */
	started?: boolean;
	/** The provider's registration with a stream handler of its own (Pi's `getRegisteredProviderConfig`). */
	registered?: { api?: string; streamSimple?: unknown };
}

// The store the harnesses saved for their models (each model's own values, the last harness's for a model it shares),
// since the test's start: a later harness adds its own, never over one a test saved.
let harnessStore: string | undefined;

let harnessModels: Record<string, unknown>[] = [];

const keep = (one: Record<string, unknown>) => {
	harnessModels = [...harnessModels.filter((other) => other.provider !== one.provider || other.id !== one.id), one];
};

export function harness(options: Options = {}) {
	const respond = options.respond;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const renderers = new Map<string, unknown>();
	const entries: { customType: string; data: { level: string; text: string } }[] = [];
	// What the transcript shows, in order: notices and saved entries.
	const transcript: { via: "notice" | "entry"; level: string; text: string }[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	// Events between extensions (provimux:bridge:v5 for gateway routes).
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
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: (type: string, render: unknown) => renderers.set(type, render),
		events,
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) =>
			commands.set(name, command.handler),
		// Saved entries: on the branch, as Pi appends them, and in the order they came.
		appendEntry: (customType: string, data: unknown) => {
			// After the leaf, as Pi appends it.
			const entry = {
				type: "custom",
				customType,
				data,
				id: `c${branch.length}`,
				parentId: (branch.at(-1) as { id?: string } | undefined)?.id ?? null,
				timestamp: new Date().toISOString(),
			};
			branch.push(entry as never);
			entries.push({ customType, data: data as never });
			const line = data as { level: string; text: string };
			transcript.push({ via: "entry", level: line.level, text: line.text });
		},
		getThinkingLevel: () => thinkingLevel.value,
	};
	const thinkingLevel = { value: options.level ?? "high" };

	const lifetime = options.lifetime ?? 3600;
	const cached = options.cached ?? 600_000;
	const model = {
		provider: gatewayBridgeSetup ? "provimux" : "direct",
		id: "sub/claude",
		api: options.bridge ? "claude-bridge" : "anthropic-messages",
		promptCache: { short: lifetime, long: lifetime },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: options.cost ?? NO_PRICES,
		...options.model,
	} as Record<string, unknown> & { provider: string; id: string; api: string };
	// providers.dev's values for the model are the model's own (its entry, by its ref), unless the test saved others; so
	// are those of each model the session switches to.
	const storeFile = readingsCachePath(dir);
	const saveModels = () => {
		writeStore(dir, storeForModels(harnessModels as never));
		harnessStore = readFileSync(storeFile, "utf8");
	};
	const harnessOwned = () => !existsSync(storeFile) || readFileSync(storeFile, "utf8") === harnessStore;
	keep(model);
	for (const other of options.moreModels ?? []) keep(other);
	if (harnessOwned()) saveModels();
	resetProcessModelData();
	const bridge = gatewayBridgeSetup ? gatewayBridgeSetup(events) : undefined;
	cacheKeeper(pi as never);
	const user = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 };
	const by = { provider: model.provider, model: model.id };
	const reply = {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		timestamp: 1_000,
		stopReason: "stop",
		...by,
		usage: { input: 2, output: 5, cacheRead: cached, cacheWrite: 0, ...options.answer },
	};
	const branch = [
		...((options.before ?? []) as {
			type: string;
			id: string;
			parentId: null;
			timestamp: string;
			message: unknown;
		}[]),
		{ type: "message", id: "u", parentId: null, timestamp: new Date(0).toISOString(), message: user },
		{ type: "message", id: "a", parentId: "u", timestamp: new Date(1_000).toISOString(), message: reply },
	];
	const baseSent: Record<string, unknown> & { messages: unknown[] } = (options.sent as never) ?? {
		model: model.id,
		max_tokens: 64_000,
		system: "s",
		messages: [{ role: "user", content: "hi" }],
		thinking: options.thinking ?? { type: "adaptive" },
	};
	const sent: Record<string, unknown> & { messages: unknown[] } =
		typeof baseSent.model === "string" ? { ...baseSent, model: model.id } : baseSent;
	const warms: { payload: unknown; options: Record<string, unknown>; at: number; attempt?: number }[] = [];
	// What the provider reports for a refresh: the cached prompt read back, priced at the model's prices.
	const refreshUsage = (fields: Fields = {}) => {
		const usage = {
			input: 2,
			output: 1,
			cacheRead: cached,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...fields,
		};
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		calculateCost(model as never, usage as never);
		return usage;
	};
	let pending: (() => void) | undefined;
	const state = {
		compacts: 0,
		compactedAt: 0,
		idle: true,
		pending: false,
		abortReports: true,
		ignoresAbort: false,
		attempts: 0,
		beforePayload: undefined as (() => void) | undefined,
	};
	// Pi's model runtime: the fake transport each call reaches, through retention.ts's wrapper once a session binds it.
	const runtime: Record<string, unknown> = {
		streamSimple: (
			_model: unknown,
			_context: unknown,
			options2: Record<string, unknown> & { onPayload: (p: unknown) => unknown; signal: AbortSignal },
		) => {
			state.attempts++;
			state.beforePayload?.();
			if (options.stream) {
				return options.stream({
					...options2,
					onPayload: async (params: unknown) => {
						const out = await options2.onPayload(params);
						warms.push({ payload: out, options: options2, at: Date.now(), attempt: state.attempts });
						return out;
					},
				});
			}
			let payload: unknown;
			let thrown: unknown;
			try {
				payload = options2.onPayload(options.params ?? { model: "rebuilt", max_tokens: 1, messages: [] });
			} catch (error) {
				thrown = error;
			}
			if (thrown) return { result: () => Promise.reject(thrown) };
			// The adapter's send: through the extension's transport, checked there.
			let refusedAtSend: unknown;
			const sentThrough = sendThrough(options2 as never).catch((error) => (refusedAtSend = error));
			warms.push({ payload, options: options2, at: Date.now(), attempt: state.attempts });
			const n = warms.length;
			const answer = respond?.(n) ?? {};
			const usage = refreshUsage(answer.usage);
			const response = { stopReason: answer.stopReason ?? "stop", errorMessage: answer.errorMessage, usage };
			return {
				result: () =>
					sentThrough.then(() => {
						if (refusedAtSend) throw refusedAtSend;
						return options.hold?.(n)
							? new Promise((resolve) => {
									pending = () => resolve(response);
									// A transport that does not pass the cancellation on keeps the request open.
									if (!state.ignoresAbort)
										options2.signal.addEventListener("abort", () =>
											resolve({
												stopReason: "aborted",
												usage: state.abortReports
													? usage
													: refreshUsage({ input: 0, output: 0, cacheRead: 0 }),
											}),
										);
								})
							: response;
					}),
			};
		},
	};
	const statuses: { at: number; text: string | undefined }[] = [];
	const notes: string[] = [];
	// Every notice with its level, also those a command's output clears from `notes`.
	const said: { text: string; level: string }[] = [];
	const ctx = {
		hasUI: options.ui === true,
		mode: "print",
		ui: {
			setStatus: (key: string, text: string | undefined) =>
				key === "cache-keeper" && statuses.push({ at: Date.now(), text }),
			notify: (text: string, level = "info") => {
				notes.push(text);
				said.push({ text, level });
				transcript.push({ via: "notice", level, text });
			},
			theme: { fg: (_color: string, text: string) => text },
		},
		cwd: dir,
		model,
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: cached }),
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => options.session ?? "s1",
			getSessionFile: () => undefined,
			// Pi's own warming records its refreshes as usage entries.
			appendUsage: (kind: string, provider: string, modelId: string, usage: unknown) => {
				const entry = {
					type: "usage",
					id: `w${branch.length}`,
					parentId: null,
					kind,
					provider,
					model: modelId,
					usage,
					timestamp: new Date().toISOString(),
				};
				branch.push(entry as never);
				return entry;
			},
		},
		modelRegistry: {
			...(options.registered
				? {
						getRegisteredProviderConfig: (provider: string) =>
							provider === model.provider ? options.registered : undefined,
					}
				: {}),
			isUsingOAuth: () => options.login === true,
			getProvider: () => (options.login ? { auth: { oauth: { isSubscription: true } } } : undefined),
			getAvailable: () => [ctx.model],
			runtime,
			// Pi's registry hands every call to its runtime (model-registry.js), where retention.ts writes the request.
			streamSimple: (...args: unknown[]) => (runtime.streamSimple as (...a: unknown[]) => unknown)(...args),
		},
		compact: () => {
			state.compacts++;
			state.compactedAt = Date.now();
		},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	// Pi's turn passes the runtime too: the request as the bound instance writes it is the one sent.
	const asSent = (payload: unknown) => sentByRuntime(runtime, ctx.model as never, payload);
	// One real request: Pi builds the context, sends the payload (the bridge sends none), the answer lands.
	const request = (messages: unknown[], payload: unknown, answer: unknown) => {
		emit("context_with_system", { messages });
		if (options.bridge) emit("message_start", { message: answer });
		else {
			const body = asSent(payload);
			if (first) firstPayload = body;
			emit("before_provider_request", { payload: body });
		}
		const report = options.report ?? gatewayReport;
		if (first && report) deliverGatewayReport(bridge, report);
		first = false;
		emit("message_end", { message: answer });
	};
	let firstPayload: unknown;
	let first = true;
	if (options.started) {
		const turn = branch.splice(-2);
		emit("session_start", { type: "session_start", reason: "startup" });
		emit("agent_start");
		branch.push(...turn);
	}
	request([user], sent, reply);
	// A run after the first: false is cancelled before any request goes out; true sends one whose answer reads the
	// cache; "aborted" sends one that is aborted after reading the cache; "error" sends one that fails before using it;
	// "uncached" sends one answered successfully without using the cache.
	let runs = 0;
	const run = (answer: boolean | "aborted" | "error" | "uncached", beforeSettled?: () => void) => {
		state.idle = false;
		emit("agent_start");
		runs++;
		const message = { role: "user", content: [{ type: "text", text: `more ${runs}` }], timestamp: Date.now() };
		branch.push({
			type: "message",
			id: `u${runs}`,
			parentId: null,
			timestamp: new Date().toISOString(),
			message,
		} as never);
		if (answer) {
			const used =
				answer === "error"
					? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
					: answer === "uncached"
						? { input: 900, output: 5, cacheRead: 0, cacheWrite: 0 }
						: { input: 2, output: 5, cacheRead: cached, cacheWrite: 0 };
			const reply2 = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				timestamp: Date.now(),
				stopReason: answer === true || answer === "uncached" ? "stop" : answer,
				...by,
				usage: used,
			};
			const list = Array.isArray(sent.messages) ? "messages" : "input";
			request(
				[user, message],
				{
					...sent,
					...(typeof sent.model === "string" ? { model: ctx.model.id } : {}),
					[list]: [
						...((sent as Record<string, unknown[]>)[list] ?? []),
						{ role: "user", content: `more ${runs}` },
					],
				},
				reply2,
			);
			branch.push({
				type: "message",
				id: `a${runs}`,
				parentId: null,
				timestamp: new Date().toISOString(),
				message: reply2,
			} as never);
		}
		beforeSettled?.();
		state.idle = true;
		emit("agent_settled", { aborted: answer !== true && answer !== "uncached" });
	};
	// Runs the idle clock second by second, letting each refresh land, until a compaction starts or `ms` passed.
	const idle = async (ms: number) => {
		// A refresh started before (by agent_settled, say) lands before the clock moves on, as it would in Pi.
		await flush();
		for (let elapsed = 0; elapsed < ms && state.compacts === 0; elapsed += 1000) {
			const before = state.attempts;
			mock.timers.tick(1000);
			if (state.attempts > before) await flush();
		}
	};
	const decide = (action = "warm") =>
		emit("cache_warming_decision", {
			type: "cache_warming_decision",
			warmCost: 0.18,
			missCost: 2.07,
			continuationProbability: 0.15,
			action,
		});
	const command = async (name: string) => {
		notes.length = 0;
		await commands.get(name)?.("", ctx);
		return notes.join("\n");
	};
	const signal = (name: string, payload: unknown) => {
		if (name === "model-upstreams:answered") {
			deliverGatewayReport(bridge, payload);
			return;
		}
		events.emit(name, payload);
	};
	// The user's message (Pi's `input`), from a source, idle or into a run.
	const input = (source = "interactive", streamingBehavior?: string) =>
		emit("input", { type: "input", text: "more", source, streamingBehavior });
	// providers.dev's values for the model change (new data saved): the model's own, with these over them.
	const data = (change: Record<string, unknown>) => {
		keep({ ...model, ...change });
		saveModels();
	};
	return {
		data,
		emit,
		idle,
		warms,
		state,
		sent,
		firstPayload,
		model,
		branch,
		statuses,
		notes,
		said,
		entries,
		transcript,
		renderers,
		handlers,
		commands,
		command,
		decide,
		run,
		input,
		usage: refreshUsage,
		ctx,
		thinkingLevel,
		release: () => pending?.(),
		signal,
		/** The fake Provimux bridge `useGateway` set up, if any. */
		gateway: bridge,
	};
}

export const allTraces = () =>
	readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

export const traces = () => allTraces().filter((record) => record.event === "warm" || record.event === "expiry");

// The models a missed refresh left to Pi belong to the Pi process (R9); each test starts as a new process.
export const newProcess = () => {
	resetProfileRuntime();
};

// The footer as it reads without PI_OFFLINE (with it, it adds that no model data was fetched).
export const online = (t: { after: (fn: () => void) => void }) => {
	const saved = process.env.PI_OFFLINE;
	delete process.env.PI_OFFLINE;
	t.after(() => {
		if (saved !== undefined) process.env.PI_OFFLINE = saved;
	});
};

// Each test starts with no model data saved: the harness saves its model's own values as providers.dev's, unless the
// test saved others first.
export const fresh = (keepWarm: Record<string, unknown> = {}) => {
	newProcess();
	rmSync(STOP_FILE, { force: true, recursive: true });
	settings({ keepWarmMinutes: 120, minContextTokens: 100_000, ...keepWarm });
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	rmSync(readingsCachePath(dir), { force: true });
	harnessModels = [];
	gatewayReport = undefined;
	gatewayBridgeSetup = undefined;
};

// What pi-provimux tells of the period's answer through the gateway (set by `gateway`): the login, by its marker.
let gatewayReport: unknown;

let gatewayBridgeSetup:
	| ((events: {
			on: (ch: string, fn: (d: unknown) => void) => () => void;
			emit: (ch: string, d: unknown) => void;
	  }) => ReturnType<typeof createFakeProvimuxBridge>)
	| undefined;

const deliverGatewayReport = (bridge: ReturnType<typeof createFakeProvimuxBridge> | undefined, report: unknown) => {
	if (!bridge || !report || typeof report !== "object") return;
	const r = report as {
		model: string;
		api?: string;
		upstreams?: Array<{ account?: string; entry?: string | null; billingMode?: string }>;
	};
	const list = r.upstreams ?? [];
	if (list.length === 0) {
		bridge.emitUnattributed({ modelId: r.model, reason: "no_receipt" });
		return;
	}
	const first = list[0]!;
	bridge.emitAttributed({
		modelId: r.model,
		api: r.api,
		account: first.account ?? "a.unknown",
		entry: (first.entry ?? null) as `${string}/${string}` | null,
		...(first.billingMode !== undefined ? { billingMode: first.billingMode } : {}),
	});
};

export const clock = (now = 1_000) => {
	mock.timers.reset();
	mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now });
};

// Pi's own warmer, as Pi 1.5.2 runs it (not exported from the package root),
// beside the extension with a fake transport. Its decisions go through the extension's cache_warming_decision handler,
// as Pi's extension runner sends them.
const warmerFile = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js",
	import.meta.url,
);

export const { CacheWarmer } = await import(warmerFile.href);

export function withPiWarmer(h: ReturnType<typeof harness>) {
	const piRefreshes: number[] = [];
	const decisions: { at: number; pi: string; answer: unknown }[] = [];
	const answer = () => ({ stopReason: "stop", provider: h.model.provider, model: h.model.id, usage: h.usage() });
	const transport = {
		streamSimple: () => {
			piRefreshes.push(Date.now());
			return { result: () => Promise.resolve(answer()) };
		},
	};
	const warmer = new CacheWarmer(
		transport,
		h.ctx.sessionManager,
		() => "idle",
		async (event: { action: string }) => {
			const result = h.emit("cache_warming_decision", event) as { action?: string } | undefined;
			decisions.push({ at: Date.now(), pi: event.action, answer: result });
			return result?.action ?? event.action;
		},
	);
	// Pi starts its warmer with each real request.
	const start = () => warmer.start({ model: h.model, context: { messages: [] }, options: {} }, () => true);
	const advance = async (ms: number) => {
		for (let elapsed = 0; elapsed < ms && h.state.compacts === 0; elapsed += 1000) {
			mock.timers.tick(1000);
			await flush();
			await flush();
		}
	};
	return { warmer, start, piRefreshes, decisions, advance };
}

// A gateway (the harness's provimux/sub/claude) whose model comes from a Claude login, with the API key's facts
// beside it: the key route's short cache lasts `keyShort` seconds.
// The login's lifetimes are `login` (both tiers), its price and the key's `cost`.
const LOGIN_MARKER = "a.llllllllllllllllllll";

const KEY_MARKER = "a.kkkkkkkkkkkkkkkkkkkk";

export const LOGIN_UPSTREAM = {
	provider: "claude-subscription",
	model: "claude-sonnet-5-5",
	subscription: true,
	entry: "claude-subscription/claude-sonnet-5-5",
	account: LOGIN_MARKER,
};

export const KEY_UPSTREAM = {
	provider: "anthropic",
	model: "claude-sonnet-5-5",
	subscription: false,
	entry: "anthropic/claude-sonnet-5-5",
	account: KEY_MARKER,
};

/**
 * A Provimux gateway for the next harness: pi-provimux's bridge listing `routes`, the readings it serves (saved on disk as
 * well), and what it reports served the first answer.
 */
export const useGateway = (
	t: { after: (fn: () => void) => void },
	setup: {
		readings: ReturnType<typeof summary>[];
		routes: NonNullable<Parameters<typeof createFakeProvimuxBridge>[1]["routes"]>;
		report: unknown;
		/** The formats the gateway pins; none where not given. */
		keeperPinFormats?: readonly ("messages" | "responses")[];
		/** Rebinding from the start, before the first turn. */
		rebindPending?: boolean;
		/** The APIs pi-provimux's own stream sends a Keeper request through the fetch passed; none where not given. */
		keeperFetchSupportedApis?: readonly string[];
		keeperOutcomesSupported?: boolean;
	},
) => {
	const path = readingsCachePath(dir);
	const disk = store(setup.readings);
	writeStore(dir, disk);
	gatewayBridgeSetup = (events) =>
		createFakeProvimuxBridge(events, {
			agentDir: dir,
			keeperPinFormats: setup.keeperPinFormats ?? [],
			rebindPending: setup.rebindPending,
			keeperFetchSupportedApis: setup.keeperFetchSupportedApis,
			keeperOutcomesSupported: setup.keeperOutcomesSupported,
			catalog: createReadingsCatalog(
				disk.meta.body,
				Object.values(disk.providers).map((p) => p.body.data),
				true,
			),
			routes: setup.routes,
		});
	t.after(() => {
		rmSync(path, { force: true });
		gatewayBridgeSetup = undefined;
	});
	gatewayReport = setup.report;
};

// GPT through Provimux: on one account, or on a pool of two, each answering the model's own entry per use.
export const PMX_GPT = { provider: "provimux", id: "gpt-6.1-sol", api: "openai-responses" };
export const PMX_GPT_REF = `openai/${PMX_GPT.id}`;
export const PMX_ACCOUNT = "a.oooooooooooooooooooo";
export const PMX_OTHER = "a.pppppppppppppppppppp";
/** The fake bridge's gateway origin, and its keeper Responses route. */
export const GATEWAY_ORIGIN = "http://127.0.0.1:8787";
export const KEEPER_RESPONSES_URL = `${GATEWAY_ORIGIN}/v1/provimux/keeper/responses`;

/**
 * The gateway: the formats it pins at send (Claude Messages where none are given), its accounts, and the billing mode
 * it states for them (Provimux states none on Responses: `null` on the forecast and on every receipt).
 */
export const responsesGateway = (
	t: { after: (fn: () => void) => void },
	reading: ReturnType<typeof summary>,
	pins?: readonly ("messages" | "responses")[],
	pool = false,
	billingMode: string | null = "per_use",
) =>
	useGateway(t, {
		readings: [reading],
		keeperPinFormats: pins ?? ["messages"],
		report: {
			provider: "provimux",
			model: PMX_GPT.id,
			upstreams: [{ account: PMX_ACCOUNT, entry: PMX_GPT_REF, billingMode }],
		},
		routes: {
			[PMX_GPT.id]: {
				modelId: PMX_GPT.id,
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: (pool ? [PMX_ACCOUNT, PMX_OTHER] : [PMX_ACCOUNT]).map((account) => ({
					provider: "openai",
					kind: "apikey" as const,
					priority: 10,
					host: null,
					forecast: {
						gateway_protocol: 3 as const,
						account,
						model: PMX_GPT.id,
						answered: [PMX_GPT_REF as never],
						expected: PMX_GPT_REF as never,
						adds: {},
						billing_mode: billingMode,
					},
				})),
			},
		},
	});

/** The gateway now lists the GPT route's accounts as billed on `billingMode` (a change of billing since the answer). */
export const listGptBilling = (bridge: ReturnType<typeof createFakeProvimuxBridge>, billingMode: string) => {
	const route = bridge.bridge.getModelRoute(PMX_GPT.id)!;
	bridge.setRoutes({
		[PMX_GPT.id]: {
			...route,
			accounts: route.accounts.map((account) => ({
				...account,
				forecast: { ...account.forecast!, billing_mode: billingMode },
			})),
		},
	});
};

/** A request as it reached the gateway. */
export interface WireRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/**
 * Send a Responses request through the extension's `fetch` as Pi's adapter does through Provimux (to `/v1/responses`,
 * the session id as `x-client-request-id`, pi-provimux's protocol header), the gateway answering with `answer`.
 */
export const sendResponses = (
	caller: typeof fetch,
	payload: unknown,
	sessionId: string,
	answer: (request: WireRequest) => Response,
) =>
	viaCaller(caller, async (input, init) =>
		answer({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }),
	)(`${GATEWAY_ORIGIN}/v1/responses`, {
		method: "POST",
		headers: { "x-provimux-protocol": "3", "x-client-request-id": sessionId },
		body: JSON.stringify(payload),
	});

/** The gateway answers a pinned send, and pi-provimux reports its `provimux_answered_attempt` receipt to Keeper. */
export const pinnedAnswer =
	(
		bridge: () => ReturnType<typeof createFakeProvimuxBridge> | undefined,
		sent: WireRequest[],
		receipt: { model?: string; account?: string; entry?: string; billingMode?: string | null } = {},
	) =>
	(request: WireRequest) => {
		sent.push(request);
		bridge()!.emitKeeperOutcome({
			modelId: receipt.model ?? PMX_GPT.id,
			account: receipt.account ?? PMX_ACCOUNT,
			entry: (receipt.entry ?? PMX_GPT_REF) as never,
			billingMode: receipt.billingMode === undefined ? "per_use" : receipt.billingMode,
			usage: { input: 2, output: 5, cacheRead: 600_000 },
		});
		return new Response("{}");
	};

/** The gateway refuses the pin before any send (412): nothing reaches an account, nothing is reported. */
export const pinRefused = (sent: WireRequest[]) => (request: WireRequest) => {
	sent.push(request);
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "provimux_keeper_pin_refused",
				message: "The requested account cannot serve this conversation.",
			},
		}),
		{ status: 412, headers: { "content-type": "application/json" } },
	);
};

export const gateway = (
	t: { after: (fn: () => void) => void },
	keyShort: number,
	login = 3600,
	cost: typeof WITH_WRITE = WITH_WRITE,
) => {
	const readings = [
		summary("claude-subscription/claude-sonnet-5-5", {
			window: 1_000_000,
			maxOutput: 64_000,
			short: login,
			long: login,
			cost,
			access: "subscription",
			billing: "reference",
			priceFrom: "anthropic/claude-sonnet-5-5",
			piRef: null,
		}),
		summary("anthropic/claude-sonnet-5-5", {
			window: 1_000_000,
			maxOutput: 64_000,
			short: keyShort,
			long: 3600,
			cost,
			piRef: null,
		}),
	];
	useGateway(t, {
		readings,
		report: { provider: "provimux", model: "sub/claude", upstreams: [LOGIN_UPSTREAM] },
		routes: {
			"sub/claude": {
				modelId: "sub/claude",
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [
					{
						provider: "claude-subscription",
						kind: "oauth",
						priority: 1,
						host: null,
						forecast: {
							gateway_protocol: 3,
							account: LOGIN_MARKER,
							model: "sub/claude",
							answered: [],
							expected: "claude-subscription/claude-sonnet-5-5",
							adds: {},
							billing_mode: null,
						},
					},
					{
						provider: "anthropic",
						kind: "apikey",
						priority: 0,
						host: null,
						forecast: {
							gateway_protocol: 3,
							account: KEY_MARKER,
							model: "sub/claude",
							answered: [],
							expected: "anthropic/claude-sonnet-5-5",
							adds: {},
							billing_mode: null,
						},
					},
				],
			},
		},
	});
	const keyRoute = (h: ReturnType<typeof harness>) =>
		h.signal("model-upstreams:answered", { provider: "provimux", model: "sub/claude", upstreams: [KEY_UPSTREAM] });
	return keyRoute;
};

// At exit rather than in a root after-hook: that hook can run while a test still awaits a real adapter.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
