// Protocol-3 gateway flows: every lifetime, price, budget, and footer comes strictly from providers.dev
// readings for the entry named by `onConfirmedTurnOutcome`, never from Pi's registered fallback figures on the
// proxy model. Runs through Pi's real adapters and an in-memory provider transport with global fetch throwing.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-sends-nothing-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

import type { ModelRouteView } from "../index.ts";
const { createCacheKeeperExtension } = await import("../index.ts");
const { catalogOf, createFakeProvimuxBridge, resetProcessModelData, summary, viaCaller } = await import(
	"./data-fixture.ts"
);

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
const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as {
	normalizeContext: (c: unknown) => { messages: unknown[] };
};
const adapter = async (api: string) =>
	(await import(`@earendil-works/pi-ai/api/${api}`)) as {
		streamSimple: (m: unknown, c: unknown, o: unknown) => { result: () => Promise<Any> };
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

function sseAnswer(prompt: number, read: number, write: number, oneHour: number, output: number): Response {
	const events = [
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
					cache_creation: { ephemeral_5m_input_tokens: write - oneHour, ephemeral_1h_input_tokens: oneHour },
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checkpoint." } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } },
		{ type: "message_stop" },
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function responsesSseAnswer(prompt: number, read: number, output: number): Response {
	const item = {
		id: "msg_1",
		type: "message",
		status: "completed",
		role: "assistant",
		content: [{ type: "output_text", text: "Checkpoint.", annotations: [] }],
	};
	const events = [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", delta: "Checkpoint." },
		{ type: "response.output_item.done", item },
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				output: [item],
				usage: {
					input_tokens: prompt,
					output_tokens: output,
					input_tokens_details: { cached_tokens: read },
					output_tokens_details: { reasoning_tokens: 0 },
					total_tokens: prompt + output,
				},
			},
		},
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const LOGIN_ACCOUNT = "a.cccccccccccccccccccc";
const KEY_ACCOUNT = "a.dddddddddddddddddddd";
const PRICES: Record<
	string,
	{ input: number; output: number; cacheRead: number; cacheWrite: number; short: number; long?: number }
> = {
	"claude-subscription/claude-fable-5-2": {
		input: 4,
		output: 20,
		cacheRead: 0.4,
		cacheWrite: 5,
		short: 3600,
		long: 3600,
	},
	"openrouter/anthropic/claude-fable-5.2": {
		input: 10,
		output: 50,
		cacheRead: 0.5,
		cacheWrite: 12.5,
		short: 150,
		long: 3600,
	},
	"openai-codex/gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2, short: 300 },
	"openrouter/openai/gpt-6.2-sol": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 4, short: 300 },
	"claude-subscription/claude-opus-5-5": {
		input: 4,
		output: 20,
		cacheRead: 0.4,
		cacheWrite: 5,
		short: 3600,
		long: 3600,
	},
	"anthropic/claude-fable-5m": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, short: 300, long: 3600 },
};
const PUBLISHED = Object.entries(PRICES).map(([ref, p]) =>
	summary(ref, {
		short: p.short,
		long: p.long ?? null,
		cost: { input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite },
		window: 1_000_000,
		maxOutput: 64_000,
		piRef: null,
	}),
);
const CATALOG = catalogOf(PUBLISHED);

const mkAcc = (account: string, priority: number, kind: "oauth" | "apikey", entry: `${string}/${string}`) => ({
	provider: entry.slice(0, entry.indexOf("/")),
	kind,
	priority,
	host: null,
	keeperPin: ["messages", "responses"] as const,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: "m",
		answered: [entry],
		expected: entry,
		adds: {},
		billing_mode: null,
	},
});

const fableBase = (
	promptCache: { short?: number; long?: number },
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number },
) => ({
	...MODELS.anthropic["claude-sonnet-4-6"],
	provider: "provimux",
	id: "claude-fable-5-2",
	baseUrl: "https://fixture.invalid",
	promptCache,
	cost,
});

const responsesBase = (
	promptCache: { short?: number; long?: number },
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number },
) => ({
	...(Object.values(MODELS.openai as Record<string, Any>).find((m) => m.api === "openai-responses") ??
		MODELS.anthropic["claude-sonnet-4-6"]),
	api: "openai-responses",
	provider: "provimux",
	id: "gpt-6.2-sol",
	baseUrl: "https://fixture.invalid/v1",
	promptCache,
	cost,
});

interface Case {
	name: string;
	modelId: string;
	api?: "anthropic-messages" | "openai-responses";
	accounts: ModelRouteView["accounts"];
	answer: { account: string; entry: `${string}/${string}` };
	refreshedBy?: { account: string; entry: `${string}/${string}` };
	refreshOperation?: "keeper_paid" | "builtin_warm";
	keeperPinFormats?: readonly ("messages" | "responses")[];
	keeperOutcomesSupported?: boolean;
	expectSingleRefresh?: boolean;
	reload?: ModelRouteView["accounts"];
	switchAt?: number;
	piWarmer?: boolean;
	minutes: number;
	until: number;
}

const loginAcc = mkAcc(LOGIN_ACCOUNT, 10, "oauth", "claude-subscription/claude-fable-5-2");
const keyAcc = mkAcc(KEY_ACCOUNT, 1, "apikey", "openrouter/anthropic/claude-fable-5.2");
const shortAcc = mkAcc(LOGIN_ACCOUNT, 10, "apikey", "anthropic/claude-fable-5m");
const solLoginAcc = mkAcc(LOGIN_ACCOUNT, 10, "oauth", "openai-codex/gpt-6.2-sol");
const solKeyAcc = mkAcc(KEY_ACCOUNT, 1, "apikey", "openrouter/openai/gpt-6.2-sol");

const CASES: Case[] = [
	{
		name: "owner fallback, keep-warm 30 min",
		modelId: "claude-fable-5-2",
		accounts: [loginAcc, keyAcc],
		answer: { account: KEY_ACCOUNT, entry: "openrouter/anthropic/claude-fable-5.2" },
		minutes: 30,
		until: 600,
	},
	{
		name: "top account answers turn and every refresh",
		modelId: "claude-fable-5-2",
		accounts: [loginAcc, keyAcc],
		answer: { account: LOGIN_ACCOUNT, entry: "claude-subscription/claude-fable-5-2" },
		minutes: 30,
		until: 1200,
	},
	{
		name: "login answers turn, OpenRouter answers refresh (keeper_paid)",
		modelId: "gpt-6.2-sol",
		api: "openai-responses",
		accounts: [solLoginAcc, solKeyAcc],
		answer: { account: LOGIN_ACCOUNT, entry: "openai-codex/gpt-6.2-sol" },
		refreshedBy: { account: KEY_ACCOUNT, entry: "openrouter/openai/gpt-6.2-sol" },
		refreshOperation: "keeper_paid",
		keeperOutcomesSupported: true,
		expectSingleRefresh: true,
		minutes: 30,
		until: 1200,
	},
	{
		name: "login answers turn, OpenRouter answers refresh (builtin_warm)",
		modelId: "claude-fable-5m",
		accounts: [shortAcc, keyAcc],
		answer: { account: LOGIN_ACCOUNT, entry: "anthropic/claude-fable-5m" },
		refreshedBy: { account: KEY_ACCOUNT, entry: "openrouter/anthropic/claude-fable-5.2" },
		refreshOperation: "builtin_warm",
		keeperPinFormats: [],
		expectSingleRefresh: true,
		minutes: 30,
		until: 1200,
	},
	{
		name: "key demoted while Pi is open",
		modelId: "claude-fable-5-2",
		accounts: [
			{ ...keyAcc, priority: 10 },
			{ ...loginAcc, priority: 1 },
		],
		answer: { account: KEY_ACCOUNT, entry: "openrouter/anthropic/claude-fable-5.2" },
		reload: [loginAcc, keyAcc],
		minutes: 30,
		until: 1200,
	},
	{
		name: "fallback with switch away and back",
		modelId: "claude-fable-5-2",
		accounts: [loginAcc, keyAcc],
		answer: { account: KEY_ACCOUNT, entry: "openrouter/anthropic/claude-fable-5.2" },
		switchAt: 400,
		minutes: 30,
		until: 900,
	},
	{
		name: "custom alias opus with switch away and back",
		modelId: "opus",
		accounts: [mkAcc(LOGIN_ACCOUNT, 10, "oauth", "claude-subscription/claude-opus-5-5")],
		answer: { account: LOGIN_ACCOUNT, entry: "claude-subscription/claude-opus-5-5" },
		switchAt: 600,
		minutes: 30,
		until: 1200,
	},
	{
		name: "three hours of keep-warm",
		modelId: "claude-fable-5-2",
		accounts: [loginAcc, keyAcc],
		answer: { account: LOGIN_ACCOUNT, entry: "claude-subscription/claude-fable-5-2" },
		minutes: 180,
		until: 11_000,
	},
];

async function runCase(c: Case, bogusPiModelFigures: boolean) {
	const N = 4000;
	const modelApi = c.api ?? "anthropic-messages";
	const mkBase = modelApi === "openai-responses" ? responsesBase : fableBase;
	const model = {
		...mkBase(
			bogusPiModelFigures ? { short: 9999, long: 9999 } : { short: 300, long: 3600 },
			bogusPiModelFigures
				? { input: 999, output: 999, cacheRead: 99, cacheWrite: 999 }
				: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		),
		id: c.modelId,
	};
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "short",
				compactAtPercent: 0,
				minContextTokens: 140_000,
				keepWarmMinutes: c.minutes,
				modelData: true,
				compactBeforeExpiry: false,
			},
		}),
	);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	resetProcessModelData();
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START - 100 });

	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const events = {
		on: (ch: string, fn: (payload: unknown) => void) => {
			listeners.set(ch, [...(listeners.get(ch) ?? []), fn]);
			return () => {
				listeners.set(
					ch,
					(listeners.get(ch) ?? []).filter((x) => x !== fn),
				);
			};
		},
		emit: (ch: string, payload: unknown) => {
			for (const fn of [...(listeners.get(ch) ?? [])]) fn(payload);
		},
	};
	const bridge = createFakeProvimuxBridge(events, {
		agentDir: dir,
		catalog: CATALOG,
		...(c.keeperPinFormats !== undefined ? { keeperPinFormats: c.keeperPinFormats } : {}),
		...(c.keeperOutcomesSupported !== undefined ? { keeperOutcomesSupported: c.keeperOutcomesSupported } : {}),
		routes: {
			[c.modelId]: {
				modelId: c.modelId,
				ownedBy: modelApi === "openai-responses" ? "openai" : "anthropic",
				registeredApi: modelApi,
				accounts: c.accounts,
			},
		},
	});
	createCacheKeeperExtension({ agentDir: dir })({
		on: (e: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(e, fn),
		registerEntryRenderer: () => {},
		events,
		registerCommand: (n: string, cmd: { handler: (a: string, ctx: unknown) => unknown }) =>
			commands.set(n, cmd.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const { streamSimple } = await adapter(modelApi);
	const wires: Array<{ at: number; kind: string }> = [];
	const statuses: string[] = [];
	const notes: string[] = [];
	const branch: Any[] = [];
	const sessionId = `s-${++sessions}`;
	const transport = (kind: string) => async () => {
		wires.push({ at: sec(), kind });
		if (kind === "refresh" && c.refreshedBy) {
			if ((c.refreshOperation ?? "builtin_warm") === "keeper_paid") {
				const delivered = bridge.emitKeeperOutcome({
					modelId: c.modelId,
					account: c.refreshedBy.account,
					entry: c.refreshedBy.entry,
					api: "responses",
					registeredApi: modelApi,
					sessionId,
				});
				assert.equal(delivered, 1, "per-fetch keeper_paid callback registered");
			} else {
				bridge.emitAttributed({
					modelId: c.modelId,
					account: c.refreshedBy.account,
					entry: c.refreshedBy.entry,
					operation: "builtin_warm",
				});
			}
		}
		return modelApi === "openai-responses" ? responsesSseAnswer(N + 4, N, 1) : sseAnswer(N + 4, N, 0, 0, 1);
	};
	const ctx: Any = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: N }),
		ui: {
			setStatus: (k: string, t: string) => k === "cache-keeper" && statuses.push(t),
			notify: (t: string) => notes.push(t),
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			appendUsage: () => {},
		},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [model],
			streamSimple: (m: Any, context: unknown, options: Any) =>
				streamSimple(m, context, {
					...options,
					apiKey: "sk-fixture",
					maxRetries: 0,
					cacheRetention: "short",
					fetch: viaCaller(options.fetch, transport("refresh") as never),
				}),
		},
		compact: () => {},
	};
	const emit = (e: string, payload: unknown = {}) => handlers.get(e)?.(payload, ctx);
	const until = async (at: number) => {
		while (sec() < at) {
			mock.timers.tick(1000);
			await flush();
			await flush();
		}
	};
	const warmer = c.piWarmer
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
				async (ev: { action: string }) =>
					(emit("cache_warming_decision", ev) as { action?: string } | undefined)?.action ?? ev.action,
			)
		: undefined;

	try {
		emit("session_start");
		emit("agent_start");
		emit("context_with_system", { messages: transcript });
		await streamSimple(
			model,
			{ messages: transcript },
			{
				apiKey: "sk-fixture",
				maxTokens: 8192,
				cacheRetention: "short",
				maxRetries: 0,
				onPayload: async (payload: Record<string, unknown>) => {
					await emit("before_provider_request", { payload });
					throw new Error("captured");
				},
			},
		).result();
		mock.timers.setTime(START);
		const reply = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: modelApi,
			provider: "provimux",
			model: c.modelId,
			timestamp: START,
			stopReason: "stop",
			usage: {
				input: 0,
				output: 5,
				cacheRead: N,
				cacheWrite: 0,
				cacheWrite1h: 0,
				totalTokens: N + 5,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		bridge.emitAttributed({
			modelId: c.modelId,
			account: c.answer.account,
			entry: c.answer.entry,
			api: modelApi === "openai-responses" ? "responses" : "messages",
			registeredApi: modelApi,
		});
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
		emit("agent_settled", { aborted: false });

		if (c.reload) {
			await until(30);
			bridge.setRoutes({
				[c.modelId]: {
					modelId: c.modelId,
					ownedBy: "anthropic",
					registeredApi: "anthropic-messages",
					accounts: c.reload,
				},
			});
			bridge.emitStartupUpdate();
		}
		if (c.switchAt) {
			await until(c.switchAt);
			ctx.model = { ...model, id: "another-model" };
			emit("model_select");
			await until(c.switchAt + 60);
			ctx.model = model;
			emit("model_select");
		}
		await until(c.until);
		const booked = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((r) => r.event === "warm" && r.usage)
			.map((r) => ({ refresh: r.refresh, cost: r.usage.cost, spent: r.budget?.spent, limit: r.budget?.limit }));
		notes.length = 0;
		await commands.get("cache-keeper")?.("", ctx);
		return { wires, booked, shown: statuses, note: notes.join("\n") };
	} finally {
		warmer?.cancel();
		emit("session_shutdown");
		bridge.dispose();
		mock.timers.reset();
	}
}

for (const c of CASES) {
	test(`registered model figures change nothing sent, booked, or shown: ${c.name}`, async () => {
		const clean = await runCase(c, false);
		const bogus = await runCase(c, true);
		assert.deepEqual(bogus.shown, clean.shown, "every footer identical");
		assert.equal(bogus.note, clean.note, "/cache-keeper output identical");
		assert.deepEqual(bogus.wires, clean.wires);
		assert.deepEqual(bogus.booked, clean.booked);
		const { input, output } = PRICES[c.answer.entry]!;
		assert.ok(
			clean.shown.some((text) => text.includes(`$${input}/$${output}`)),
			`${c.name}: ${clean.shown.at(-1)}`,
		);
		if (c.expectSingleRefresh) {
			assert.equal(
				clean.wires.filter((w) => w.kind === "refresh").length,
				1,
				`${c.name}: at most one fallback refresh`,
			);
			assert.ok(
				clean.shown.some((text) => text.includes("⚠ answered by")),
				`${c.name}: footer warns on fallback`,
			);
		}
	});
}
