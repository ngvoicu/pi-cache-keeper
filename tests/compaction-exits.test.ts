// The extension's session_before_compact handler, driven as Pi drives it, with a fake registry whose model answers canned
// text: where the cached path writes the summary, and the one exit of every other case (a compaction the extension started
// is cancelled; Pi's own is Pi's summarizer's). No request leaves.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

// The trace path and settings are read from the agent directory, so it is set before the extension loads.
const dir = mkdtempSync(join(tmpdir(), "pck-exits-"));
process.env.PI_CODING_AGENT_DIR = dir;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
const ALL_OFF = {
	compactAtPercent: 0,
	compactAtTokens: 0,
	compactBeforeExpiry: false,
	keepWarmMinutes: 0,
	cacheRetention: "short",
};
const writeSettings = (keeper: Record<string, unknown>) =>
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { ...ALL_OFF, ...keeper } }));
writeSettings({});
const { default: cacheKeeper } = await import("../index.ts");
const { resetProcessModelData, sendThrough, storeForModels, writeStore } = await import("./data-fixture.ts");
test.after(() => {
	globalThis.fetch = realFetch;
	delete process.env.PI_CODING_AGENT_DIR;
	rmSync(dir, { recursive: true, force: true });
});

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const HOUR = 3_600_000;

const cost = (input: number, output: number) => ({ input, output, cacheRead: input / 10, cacheWrite: 0 });
const opus = () => ({
	provider: "anthropic",
	id: "claude-opus-4-5",
	api: "anthropic-messages",
	promptCache: { short: 3600, long: 3600 } as unknown,
	contextWindow: 1_000_000,
	maxTokens: 64_000,
	reasoning: true,
	cost: { ...cost(5, 25), cacheWrite: 6.25 },
});

const usageOf = (input: number, output: number, total = 0) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});
const answer = (text: string | undefined, over: Record<string, unknown> = {}) => ({
	role: "assistant",
	content: text === undefined ? [] : [{ type: "text", text }],
	api: "google-generative-ai",
	provider: "google",
	model: "gemini-2.5-flash",
	usage: usageOf(48_000, 3_000, 0.0219),
	stopReason: "stop",
	timestamp: Date.now(),
	...over,
});

// The conversation to summarize: a user's ask, an answer with a tool call, a long tool result.
const history = [
	{ role: "user", content: [{ type: "text", text: "Fix the bug in src/a.ts." }], timestamp: 10 },
	{
		role: "assistant",
		content: [
			{ type: "text", text: "Reading it." },
			{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/a.ts" } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-5",
		usage: usageOf(0, 0),
		stopReason: "toolUse",
		timestamp: 11,
	},
	{
		role: "toolResult",
		toolCallId: "t1",
		toolName: "read",
		content: [{ type: "text", text: "x".repeat(50_000) }],
		isError: false,
		timestamp: 12,
	},
];
const preparation = (over: Record<string, unknown> = {}) => ({
	firstKeptEntryId: "u",
	messagesToSummarize: history,
	turnPrefixMessages: [],
	isSplitTurn: false,
	tokensBefore: 600_000,
	previousSummary: undefined,
	fileOps: { read: new Set(["src/a.ts"]), written: new Set<string>(), edited: new Set(["src/b.ts"]) },
	settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	...over,
});
// A compaction Pi wrote earlier, whose file lists Pi would not carry forward into an extension's summary.
const earlier = {
	type: "compaction",
	id: "c0",
	parentId: null,
	timestamp: new Date(0).toISOString(),
	summary: "Earlier work.",
	firstKeptEntryId: "u",
	tokensBefore: 300_000,
	details: { readFiles: ["src/old.ts"], modifiedFiles: ["src/older.ts"] },
};

interface Call {
	model: Any;
	context: Any;
	options: Any;
}
interface Options {
	/** Other settings over ALL_OFF (a retired fallbackCompactionModel included). */
	settings?: Record<string, unknown>;
	/** The models the registry lists (the session's own and gemini by default). */
	models?: Any[];
	subscriptions?: string[];
	/** The session model's API (anthropic-messages by default). */
	api?: string;
	/** The session model's answer to the cached path's request. */
	sessionAnswer?: "summary" | Error | Record<string, unknown>;
	/** No request before the compaction. */
	noRequest?: boolean;
	/** Over the first answer's usage (a full read of the cache by default). */
	answerUsage?: Record<string, number>;
	/** The model has no cache lifetime. */
	noLifetime?: boolean;
	/** providers.dev publishes no context window for the session's model. */
	noWindow?: boolean;
	/** providers.dev publishes no output limit for any model the registry lists (the review's case). */
	noOutput?: boolean;
	hasUI?: boolean;
}

function harness(o: Options = {}) {
	writeSettings({ ...o.settings });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const spies = { setModel: 0, setThinkingLevel: 0, appended: [] as Any[] };
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events: { on: () => () => {}, emit: () => {} },
		registerCommand: () => {},
		appendEntry: (type: string, data: unknown) => spies.appended.push({ type, data }),
		getThinkingLevel: () => "high",
		setModel: async () => {
			spies.setModel++;
			return true;
		},
		setThinkingLevel: () => {
			spies.setThinkingLevel++;
		},
	};
	const session = { ...opus(), ...(o.api ? { api: o.api } : {}) };
	if (o.noLifetime) session.promptCache = undefined;
	if (o.noWindow) session.contextWindow = 0;
	const models = o.models ?? [session];
	// providers.dev's values for every model the registry lists, and for the models a test switches to: each model's own
	// (the fetch has no network here).
	writeStore(
		dir,
		storeForModels([
			...models.map((model) => (o.noOutput ? { ...model, maxTokens: undefined } : model)),
			{ ...opus(), id: "claude-sonnet-4-6" },
			{ ...opus(), id: "claude-haiku-4-5", contextWindow: 200_000 },
		]),
	);
	resetProcessModelData();
	cacheKeeper(pi as never);
	const user = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 };
	const reply = {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		timestamp: 1_000,
		stopReason: "stop",
		provider: "anthropic",
		model: "claude-opus-4-5",
		api: session.api,
		usage: {
			input: 2,
			output: 5,
			cacheRead: 600_000,
			cacheWrite: 0,
			totalTokens: 600_007,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...o.answerUsage,
		},
	};
	const branch: Any[] = [
		{ type: "message", id: "u", parentId: null, timestamp: new Date(0).toISOString(), message: user },
		{ type: "message", id: "a", parentId: "u", timestamp: new Date(1_000).toISOString(), message: reply },
	];
	const sent = {
		model: "claude-opus-4-5",
		max_tokens: 64_000,
		system: "s",
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const calls: Call[] = [];
	const sessionCalls = () =>
		calls.filter((call) => call.model.provider === session.provider && call.model.id === session.id);
	const registry = {
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => true,
		isUsingOAuth: (m: Any) => (o.subscriptions ?? []).includes(m.provider),
		getProvider: (provider: string) =>
			(o.subscriptions ?? []).includes(provider) ? { auth: { oauth: { isSubscription: true } } } : undefined,
		streamSimple: (model: Any, context: Any, options: Any) => {
			const call = { model, context, options };
			calls.push(call);
			const result = (async () => {
				const how = o.sessionAnswer ?? "summary";
				if (how instanceof Error) throw how;
				await options.onPayload?.({
					...sent,
					messages: [...sent.messages, { role: "user", content: "Summarize." }],
				});
				await sendThrough(options);
				if (how === "summary")
					return {
						...answer("The cached summary."),
						api: session.api,
						provider: session.provider,
						model: session.id,
						usage: { ...usageOf(5, 2_000), cacheRead: 600_000 },
					};
				return { ...answer(undefined), provider: session.provider, model: session.id, ...how };
			})();
			result.catch(() => {});
			return { result: () => result };
		},
	};
	const ctx: Any = {
		hasUI: o.hasUI ?? false,
		ui: {
			notify: () => {},
			setStatus: () => {},
			theme: { fg: (_tone: string, text: string) => text, bold: (text: string) => text },
		},
		cwd: dir,
		model: session,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 600_000 }),
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			buildSessionProjection: () => ({ messages: history }),
		},
		modelRegistry: registry,
		compact: () => {},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	if (!o.noRequest) {
		emit("context_with_system", { messages: [user] });
		emit("before_provider_request", { payload: sent });
		emit("message_end", { message: reply });
	}
	const compaction = (
		reason: "manual" | "threshold" | "overflow",
		e: { preparation?: Any; customInstructions?: string; signal?: AbortSignal; entries?: Any[] } = {},
	) =>
		emit("session_before_compact", {
			type: "session_before_compact",
			reason,
			preparation: e.preparation ?? preparation(),
			branchEntries: e.entries ?? [...branch],
			customInstructions: e.customInstructions,
			signal: e.signal ?? new AbortController().signal,
		}) as Promise<Any>;
	// Compacting when full: the extension starts it after a turn (with the Pi interface), and Pi calls the handler.
	const full = (e: { entries?: Any[] } = {}) => {
		let started: Promise<Any> | undefined;
		ctx.compact = () => {
			started = compaction("manual", e);
		};
		ctx.hasUI = true;
		emit("agent_settled");
		assert.ok(started, "compacting when full started");
		return started as Promise<Any>;
	};
	return { ctx, emit, compaction, full, calls, sessionCalls, spies, session, models };
}

const records = () =>
	readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((r) => r.event === "compact");
const lastRecord = () => records().at(-1);

// Each test starts its clock at 1 s, the reply's landing, with the cache warm for an hour.
const clock = (t: { after: (fn: () => void) => void }) => {
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	t.after(() => mock.timers.reset());
};
const expire = () => mock.timers.tick(HOUR + 1_000);

const CANCEL = { cancel: true };

test("a warm cache: the cached path writes the summary on the session's model; Pi's record carries the ledger's estimate", async (t) => {
	clock(t);
	const h = harness();
	const result = await h.compaction("manual");
	assert.match(result.compaction.summary, /^The cached summary\./);
	assert.equal(h.sessionCalls().length, 1);
	assert.equal(lastRecord().outcome, "cached");
	// 5 in at $5, 600,000 read at $0.5, 2,000 out at $25: the estimate at providers.dev's prices, as Pi stores it.
	const cost = result.compaction.usage.cost;
	assert.ok(Math.abs(cost.total - (5 * 5 + 600_000 * 0.5 + 2_000 * 25) / 1e6) < 1e-9, JSON.stringify(cost));
});

test("the extension's compaction landing: its result keeps the cost the extension booked, not one priced from the entry", async (t) => {
	clock(t);
	const h = harness();
	const result = await h.compaction("manual");
	const booked = lastRecord().response.usage;
	assert.equal(booked.costUnknown, undefined);
	// The entry's usage with 50,000 more tokens written: priced from it, the cost would differ from the booked one.
	const usage = { ...result.compaction.usage, cacheWrite: 50_000 };
	h.emit("session_compact", {
		reason: "manual",
		fromExtension: true,
		compactionEntry: { id: "k-booked", summary: "s", tokensBefore: 600_000, usage },
	});
	const landed = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.find((r) => r.event === "result" && r.entryId === "k-booked");
	assert.deepEqual(landed.usage, {
		input: 5,
		cacheRead: 600_000,
		cacheWrite: 50_000,
		output: 2_000,
		cost: booked.cost,
	});
});

// Cut 1: the fallback compaction model is gone in 0.12. A saved fallbackCompactionModel is read as none: no other model is
// asked, and Pi's own compaction (or, for a compaction the extension started, a cancel) follows.
test("a saved fallbackCompactionModel is read as none: on a cold cache only Pi's own compaction runs, and nothing is sent", async (t) => {
	for (const trigger of ["manual", "threshold", "overflow", "full"] as const) {
		mock.timers.reset();
		clock(t);
		const h = harness({
			settings: {
				fallbackCompactionModel: "google/gemini-2.5-flash",
				...(trigger === "full" ? { compactAtPercent: 50 } : {}),
			},
		});
		for (const name of ["getAvailable", "find", "hasConfiguredAuth"])
			h.ctx.modelRegistry[name] = () => assert.fail(`${name} was called`);
		expire();
		const result = await (trigger === "full" ? h.full() : h.compaction(trigger));
		assert.deepEqual(result, trigger === "full" ? CANCEL : undefined, trigger);
		assert.deepEqual(h.calls, [], `${trigger}: nothing sent`);
		assert.equal(lastRecord().cold, undefined);
		assert.equal(
			lastRecord().reason,
			trigger === "overflow" ? "the last request overflowed the context window" : "the prompt cache has expired",
			trigger,
		);
	}
});

// The one exit: every refusal or failure of a compaction the extension started is a cancel; Pi's own is Pi's.
test("one exit: the cache cold, a model change, the session's model refusing or failing the summary; cancelled when the extension started it, Pi's otherwise", async (t) => {
	const small = { ...opus(), id: "claude-haiku-4-5", contextWindow: 200_000 };
	const cases: [string, Options, (h: ReturnType<typeof harness>) => void, string][] = [
		["the cache cold", {}, () => expire(), "the prompt cache has expired"],
		[
			"no request yet",
			{ noRequest: true },
			() => {},
			"no request since the session started or compacted, or since the model or branch changed",
		],
		[
			"the model changed",
			{},
			(h) => (h.models.push(small), (h.ctx.model = small)),
			"the model changed since the last request",
		],
		[
			"a thrown rate limit",
			{ sessionAnswer: new Error("429 rate limited") },
			() => {},
			"the summary request failed: 429 rate limited",
		],
		[
			"an error answer",
			{ sessionAnswer: { stopReason: "error", errorMessage: "You have reached your weekly usage limit" } },
			() => {},
			"You have reached your weekly usage limit",
		],
		[
			"a tool call",
			{
				sessionAnswer: {
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "t", name: "read", arguments: {} }],
				},
			},
			() => {},
			"the model called a tool instead of writing the summary",
		],
		[
			"no summary text",
			{ sessionAnswer: { stopReason: "stop", content: [] } },
			() => {},
			"the model returned no summary text",
		],
	];
	for (const [label, options, before, why] of cases) {
		for (const trigger of ["threshold", "full"] as const) {
			mock.timers.reset();
			clock(t);
			const h = harness({ ...options, settings: trigger === "full" ? { compactAtPercent: 50 } : {} });
			before(h);
			const result = await (trigger === "full" ? h.full() : h.compaction(trigger));
			assert.deepEqual(result, trigger === "full" ? CANCEL : undefined, `${label}, ${trigger}`);
			assert.deepEqual(
				[lastRecord().outcome, lastRecord().reason],
				[trigger === "full" ? "cancelled" : "fallback", why],
				`${label}, ${trigger}`,
			);
		}
	}
	// Too little room for a cached summary: Pi's own.
	mock.timers.reset();
	clock(t);
	const h = harness();
	assert.equal(await h.compaction("threshold", { preparation: preparation({ tokensBefore: 990_000 }) }), undefined);
	assert.equal(lastRecord().reason, "only 6k tokens of the context window are left for the summary (it needs 16k)");
	assert.equal(h.calls.length, 0);
});

// Fix 3a: /compact with instructions of your own is Pi's (the review's case: a 7,000-word focus took a 268,000-token
// request over the 272,000-token price boundary).
test("/compact with instructions of your own: Pi's own compaction writes the summary, and nothing is sent", async (t) => {
	clock(t);
	const h = harness();
	assert.equal(await h.compaction("manual", { customInstructions: " banana".repeat(7_000) }), undefined);
	assert.equal(h.calls.length, 0);
	assert.equal(
		lastRecord().reason,
		"/compact was given instructions of your own, so Pi's own compaction writes the summary (this extension sends no summary request for it)",
	);
	// Blank instructions are none.
	assert.ok((await h.compaction("manual", { customInstructions: "  " })).compaction);
});

// Cut 2: Pi's Codex adapter tries a WebSocket first, so the checked fetch may never run: no summary request of the
// extension's on it. pi-provimux's copy of it leaves only through a pinned permit pi-provimux took (keeper-pin), so
// without one (no Provimux bridge here) its stream is never called.
test("the Codex adapters: no summary request of the extension's on openai-codex-responses; none on provimux-codex-responses without a pinned permit pi-provimux took", async (t) => {
	const reasons: Record<string, string> = {
		"openai-codex-responses":
			"its requests (openai-codex-responses) go over a WebSocket, which the gate can't check at the moment they are sent, and whether a summary sent over HTTP reads the cache a WebSocket turn wrote is unmeasured, so this extension sends none",
		"provimux-codex-responses":
			"pi-provimux is not connected on provimux:bridge:v5, so nothing paid is sent through the Provimux gateway until pi-provimux is loaded or updated and Pi is restarted",
	};
	for (const api of ["openai-codex-responses", "provimux-codex-responses"]) {
		for (const trigger of ["manual", "full"] as const) {
			mock.timers.reset();
			clock(t);
			const h = harness({ api, settings: trigger === "full" ? { compactAtPercent: 50 } : {} });
			if (api === "provimux-codex-responses" && trigger === "full") {
				// Disconnected gateway refuses early in compactWhenFull before ctx.compact is even called.
				assert.equal(h.calls.length, 0);
				continue;
			}
			const result = await (trigger === "full" ? h.full() : h.compaction(trigger));
			assert.deepEqual(result, trigger === "full" ? CANCEL : undefined, `${api}, ${trigger}`);
			assert.equal(h.calls.length, 0, `${api}: nothing sent, its stream never called`);
			assert.equal(lastRecord().reason, reasons[api]);
		}
	}
});

// A model providers.dev publishes no context window or output limit for: no summary request.
test("no published window or output limit: no summary request, whatever triggers it", async (t) => {
	for (const [options, why] of [
		[{ noWindow: true }, "the model's context window is unknown (providers.dev publishes none for it)"],
		[{ noOutput: true }, "the model's output limit is unknown (providers.dev publishes none for it)"],
	] as const) {
		for (const reason of ["threshold", "manual", "overflow"] as const) {
			mock.timers.reset();
			clock(t);
			const h = harness(options);
			assert.equal(await h.compaction(reason), undefined, reason);
			assert.deepEqual(h.calls, [], reason);
			assert.deepEqual([lastRecord().outcome, lastRecord().reason], ["fallback", why], reason);
		}
	}
	// Compacting when full is never started without a window.
	mock.timers.reset();
	clock(t);
	const h = harness({ noWindow: true, settings: { compactAtPercent: 50 } });
	let started = 0;
	h.ctx.compact = () => started++;
	h.ctx.hasUI = true;
	h.emit("agent_settled");
	assert.equal(started, 0);
});

// The cached summary is quoted again at its send: model data off by then, it does not leave.
test("the cached summary is quoted again at its send: model data switched off after it was built, it does not leave", async (t) => {
	for (const trigger of ["threshold", "full"] as const) {
		mock.timers.reset();
		clock(t);
		const h = harness({ settings: trigger === "full" ? { compactAtPercent: 50 } : {} });
		const stream = h.ctx.modelRegistry.streamSimple;
		h.ctx.modelRegistry.streamSimple = (model: Any, context: Any, options: Any) =>
			stream(model, context, {
				...options,
				onPayload: async (payload: Any) => {
					writeSettings({ modelData: false, ...(trigger === "full" ? { compactAtPercent: 50 } : {}) });
					return options.onPayload(payload);
				},
			});
		const result = await (trigger === "full" ? h.full() : h.compaction(trigger));
		assert.deepEqual(result, trigger === "full" ? CANCEL : undefined, trigger);
		assert.match(lastRecord().reason, /^model data from providers\.dev is off/, trigger);
	}
});
