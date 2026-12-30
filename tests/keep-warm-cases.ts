import assert from "node:assert/strict";
import { mock } from "node:test";
import { adapterOf } from "../src/adapters.ts";
import {
	HOUR,
	cacheKeeper,
	dir,
	flush,
	getProfileRuntime,
	harness,
	sendThrough,
	traces,
	viaCaller,
	storeForModels,
	WITH_WRITE,
	writeStore,
	type Fields,
	type Options,
} from "./keep-warm-harness.ts";

// pi 1.5.2's own adapters, driven for each API the extension re-sends: the captured request is what the adapter built
// for an answer of up to 8,192 tokens; the refresh goes through the extension and the same adapter, which calls the
// payload hook (stopped there: nothing is sent). The outgoing limit must be the one the adapter built for a 1-token
// answer, in the key the captured request carried it in.
const catalogFile = new URL("../node_modules/@earendil-works/pi-ai/dist/models.generated.js", import.meta.url);

export const { MODELS } = await import(catalogFile.href);

const adapterUser = {
	role: "user",
	content: [{ type: "text", text: "Explain the changes in detail." }],
	timestamp: 1000,
};

// As every Pi session sends a request: a system prompt and at least one tool, carried by the leading system message the
// way Pi 1.5.2 builds it (normalizeContext). A leading system message in `messages` gives the system prompt.
export const piTools = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
];

const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as {
	normalizeContext: (context: unknown) => { messages: unknown[] };
};

export const piContext = (messages: unknown[] = [adapterUser], tools: unknown[] = piTools) => {
	const [first, ...rest] = messages as { role: string; content: unknown }[];
	const system = first?.role === "system" && typeof first.content === "string" ? first.content : undefined;
	return {
		messages: normalizeContext({
			systemPrompt: system ?? "You are pi.",
			messages: system === undefined ? messages : rest,
			tools,
		}).messages,
	};
};

const realAdapter = async (model: { api: string }) =>
	(await import(`@earendil-works/pi-ai/api/${model.api}`)) as {
		streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<unknown> };
	};

export async function adapterPayload(
	model: { api: string },
	options: Record<string, unknown>,
	messages: unknown[] = [adapterUser],
	tools: unknown[] = piTools,
): Promise<Record<string, unknown>> {
	const { streamSimple } = await realAdapter(model);
	let got: Record<string, unknown> | undefined;
	await streamSimple(model, piContext(messages, tools), {
		apiKey: "sk-fixture",
		cacheRetention: "short",
		sessionId: "s1",
		maxRetries: 0,
		...options,
		onPayload: (payload: Record<string, unknown>) => {
			got = payload;
			throw new Error("captured without transport");
		},
	}).result();
	assert.ok(got, "the adapter built a payload");
	return got;
}

// A provider's stream, in memory: server-sent events from objects (or a literal like "[DONE]").
export const sse = (events: unknown[]) =>
	new Response(
		events
			.map((e) =>
				typeof e === "string"
					? `data: ${e}\n\n`
					: `${(e as { type?: string }).type ? `event: ${(e as { type: string }).type}\n` : ""}data: ${JSON.stringify(e)}\n\n`,
			)
			.join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);

// The extension's refresh through Pi's real adapter to an in-memory transport (nothing leaves the process).
export function inMemory(model: { api: string }, cacheRetention: string, reply: () => Response) {
	return (options: Record<string, unknown> & { onPayload: (p: unknown) => unknown; signal: AbortSignal }) => ({
		result: async () => {
			const { streamSimple } = await realAdapter(model);
			return streamSimple(model, piContext(), {
				...options,
				apiKey: "sk-fixture",
				cacheRetention,
				maxRetries: 0,
				fetch: viaCaller(options.fetch as typeof fetch | undefined, async () => reply()),
			}).result();
		},
	});
}

export function viaRealAdapter(model: { api: string }) {
	return (options: Record<string, unknown> & { onPayload: (p: unknown) => unknown }) => {
		let stream: { result: () => Promise<unknown> } | undefined;
		return {
			result: async () => {
				const { streamSimple } = await realAdapter(model);
				stream = streamSimple(model, piContext(), {
					...options,
					apiKey: "sk-fixture",
					cacheRetention: "short",
					onPayload: async (params: unknown) => {
						await options.onPayload(params);
						throw new Error("captured without transport");
					},
				});
				return stream.result();
			},
		};
	};
}

export const noNetwork = (t: { after: (fn: () => void) => void }) => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => {
		throw new Error("no network in tests");
	}) as typeof fetch;
	t.after(() => (globalThis.fetch = realFetch));
};

export const withRetention = (t: { after: (fn: () => void) => void }, value: string | undefined) => {
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	if (value === undefined) delete process.env.PI_CACHE_RETENTION;
	else process.env.PI_CACHE_RETENTION = value;
};

// GPT-6.1 Sol with the values providers.dev gives it: a 30-minute conversation cache, and 12 hours with long retention.
export const GPT_DATA = { short: 1800, long: 43_200 };

// What /cache-keeper says of Pi's warming on GPT_DATA with PI_CACHE_RETENTION=long and a 30-minute conversation cache.
export const GPT_MISTIMED =
	/Pi's own warming is told to stop when it asks: Pi times its refreshes by the long tier, 12 h \(PI_CACHE_RETENTION is "long"\), but this session's cache is the short tier, 30 min: Pi's refresh would come after the cache expired, so it would write the cache again/;

export const systemAndUser = [{ role: "system", content: "You are pi.", timestamp: 0 }, adapterUser];

// Owned, and when the first refresh goes out (the answer is at 1 s).
export async function ownedRefresh(h: ReturnType<typeof harness>, within = 2 * HOUR) {
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "owned");
	await h.idle(within);
	await flush();
	return h.warms[0]?.at;
}

export const claude = () => MODELS.anthropic["claude-sonnet-4-6"];

export const MODEL_KEY = "direct/sub/claude";

// Half the prompt read from the cache: a miss that stays within the budget, so it ends the period as "missed".
export const HALF_MISS = { usage: { input: 0, cacheRead: 300_000, cacheWrite: 300_000 } };

export const misses = () => getProfileRuntime(dir).warmMisses;

export const countOf = (model = MODEL_KEY) => misses()?.counts.get(model) ?? 0;

export const keepWarmLineOf = async (h: ReturnType<typeof harness>) =>
	(await h.command("cache-keeper")).split("\n").find((l) => l.startsWith("keep warm while you are away:"));

export const RULE =
	"keep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for (the miss's cost divided by a refresh's expected cost, at providers.dev's prices for the request) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier";

// One idle period: Pi goes idle after a real answer, the extension decides, the refresh is due 25 s before expiry.
export async function nextPeriod(h: ReturnType<typeof harness>, first = false, ms = 300_000) {
	if (!first) {
		mock.timers.tick(1000);
		h.run(true);
	} else h.emit("agent_settled");
	const decided = h.decide();
	const before = h.warms.length;
	await h.idle(ms);
	await flush();
	return { decided, refreshed: h.warms.length - before };
}

// A proxy that serves a Claude subscription login (the harness's provimux/sub/claude), whose data gives both tiers an
// hour: with `cacheRetention: "short"` Pi sends Anthropic's plain marker, which states no lifetime.
export const plainMarker = {
	model: "claude",
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
};

export const HOUR_WRITE = { cacheWrite: 120_000, cacheWrite1h: 120_000 };

export const FIVE_MINUTE_WRITE = { cacheWrite: 120_000, cacheWrite1h: 0 };

export const refreshesOf = (h: ReturnType<typeof harness>) =>
	h.warms.filter((w) => (w.options as { maxTokens?: number }).maxTokens === 1);

export const STATED_HOUR = {
	model: "claude",
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
};

export const UNCONFIRMED =
	/the request states no cache lifetime .* the answer did not report a cache write, all of it in that cache, that confirms it/;

export const lastFooter = (h: ReturnType<typeof harness>) => h.statuses.at(-1)?.text;

/** A clock time as the extension writes the time a stop was given. */
export const hhmm = (at: number) => new Date(at).toTimeString().slice(0, 5);

export const stopRecords = () => traces().filter((r) => r.stop === "stopped");

/** /reload as Pi does it: the instance shuts down and a new one starts the session, with the same context and branch. */
export function reloadStopped(h: ReturnType<typeof harness>, t: { after: (fn: () => void) => void }) {
	const marker = process.env.PI_CACHE_KEEPER_RETENTION;
	const retention = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (marker === undefined) delete process.env.PI_CACHE_KEEPER_RETENTION;
		else process.env.PI_CACHE_KEEPER_RETENTION = marker;
		if (retention === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = retention;
	});
	h.emit("session_shutdown");
	h.handlers.clear();
	h.commands.clear();
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => h.handlers.set(event, handler),
		registerEntryRenderer: (type: string, render: unknown) => h.renderers.set(type, render),
		events: { on: () => () => {}, emit: () => {} },
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) =>
			h.commands.set(name, command.handler),
		appendEntry: (customType: string, data: unknown) => {
			h.branch.push({
				type: "custom",
				customType,
				data,
				id: `c${h.branch.length}`,
				parentId: (h.branch.at(-1) as { id?: string } | undefined)?.id ?? null,
				timestamp: new Date().toISOString(),
			} as never);
			h.entries.push({ customType, data: data as never });
		},
		getThinkingLevel: () => "high",
	} as never);
	h.emit("session_start", { reason: "reload" });
	t.after(() => h.emit("session_shutdown"));
}

/** The request Pi's adapter builds again from `sent`: a refresh, or a summary with its instruction after the messages. */
export function rebuilt(api: string, sent: Record<string, unknown>, maxTokens: number): Record<string, unknown> {
	const row = adapterOf(api)!;
	const key = row.prefixKey;
	if (maxTokens !== 1) {
		const instruction =
			key === "contents"
				? { role: "user", parts: [{ text: "Summarize." }] }
				: { role: "user", content: "Summarize." };
		const limit = row.limitPaths.find(([field]) => field in sent) ?? row.limitPaths[0]!;
		const [field, nested] = limit;
		const value = nested ? { ...(sent[field] as object), [nested]: maxTokens } : maxTokens;
		return { ...sent, [field]: value, [key]: [...(sent[key] as unknown[]), instruction] };
	}
	// The one-token limit where the request carries one, and its own per-request values (a new abort signal).
	const fresh = (path: readonly string[], value: unknown, into: Record<string, unknown>): Record<string, unknown> => {
		const [field, ...rest] = path as [string, ...string[]];
		if (!(field in into)) return into;
		return {
			...into,
			[field]: rest.length === 0 ? value : fresh(rest, value, into[field] as Record<string, unknown>),
		};
	};
	let out = sent;
	for (const path of row.limitPaths) out = fresh(path, 1, out);
	for (const path of row.perRequestPaths) out = fresh(path, new AbortController().signal, out);
	return out;
}

/**
 * Pi's compaction stood in for: `h.ctx.compact` calls the extension's session_before_compact handler as Pi calls it, and
 * the model's stream builds what Pi's adapter builds, as the format's row says (a refresh with its one-token answer where
 * the request carries its limit, and its own abort signal; a summary with its instruction after the request's message
 * array) and sends it through the extension's checked
 * transport. `lookupMs`: a credential lookup the summary waits for before its payload is built; `summaryUsage`: what
 * the summary's answer reports over the cached prompt read back; `held`: the summary answers only once it settles (Pi
 * compacting meanwhile); `land`: a summary that comes back is put on the branch and announced as Pi does.
 */
export function withCompaction(
	options: Options,
	standIn: { lookupMs?: number; summaryUsage?: Fields; held?: Promise<unknown>; land?: boolean } = {},
) {
	const summaries: { at: number; payload: unknown }[] = [];
	let compaction: Promise<unknown> | undefined;
	const h = harness({
		...options,
		stream: (o) => ({
			result: async () => {
				const summary = (o as { maxTokens?: number }).maxTokens !== 1;
				if (summary && standIn.lookupMs) mock.timers.tick(standIn.lookupMs);
				let payload: unknown;
				try {
					payload = await o.onPayload(rebuilt(h.model.api, h.sent, Number(o.maxTokens)));
					// Gemini's SDK moves the generation settings out of Pi's config before fetch.
					const body =
						h.model.api === "google-generative-ai" || h.model.api === "google-vertex"
							? { generationConfig: (payload as { config: unknown }).config }
							: payload;
					await sendThrough(o as never, body);
				} catch (error) {
					return {
						stopReason: "error",
						errorMessage: (error as Error).message,
						content: [],
						usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				}
				if (summary) summaries.push({ at: Date.now(), payload });
				if (summary && standIn.held) await standIn.held;
				return {
					stopReason: "stop",
					content: [{ type: "text", text: summary ? "The summary." : "" }],
					usage: h.usage(summary ? standIn.summaryUsage : undefined),
				};
			},
		}),
	});
	const landed = (result: unknown) => {
		const entry = (result as { compaction?: { summary: string; tokensBefore: number } } | undefined)?.compaction;
		if (!standIn.land || !entry) return result;
		const id = `k${h.state.compacts}`;
		const at = new Date().toISOString();
		h.branch.push({
			type: "compaction",
			id,
			parentId: null,
			timestamp: at,
			firstKeptEntryId: "u",
			...entry,
		} as never);
		h.emit("session_compact", { compactionEntry: { id, ...entry }, fromExtension: true, reason: "manual" });
		return result;
	};
	// As Pi's ctx.compact: the compaction runs, then onComplete (or onError where it threw).
	h.ctx.compact = (callbacks?: { onComplete?: (result: unknown) => void; onError?: (error: Error) => void }) => {
		h.state.compacts++;
		compaction = (
			h.emit("session_before_compact", {
				reason: "manual",
				branchEntries: [...h.branch],
				signal: new AbortController().signal,
				preparation: {
					tokensBefore: 600_000,
					firstKeptEntryId: "u",
					messagesToSummarize: [],
					turnPrefixMessages: [],
					isSplitTurn: false,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				},
			}) as Promise<unknown>
		)
			.then(landed)
			.then(
				(result) => {
					callbacks?.onComplete?.(result);
					return result;
				},
				(error: Error) => {
					callbacks?.onError?.(error);
					return undefined;
				},
			);
	};
	return { h, summaries, compaction: () => compaction };
}

/**
 * providers.dev's values for the harness's model (provimux/sub/claude, Claude Messages unless `change` says otherwise)
 * saved before the harness starts, every cache profile published with `source`.
 */
export function saveStamped(change: Record<string, unknown>, source: string | null = "measured") {
	const model = {
		provider: "direct",
		id: "sub/claude",
		api: "anthropic-messages",
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: WITH_WRITE,
		...change,
	};
	const disk = storeForModels([model] as never);
	for (const shard of Object.values(disk.providers)) {
		for (const reading of shard.body.data.readings) {
			for (const profile of Object.values(reading.cache?.profiles ?? {})) {
				Object.assign(profile, { source, date: "2026-12-08" });
			}
		}
	}
	writeStore(dir, disk);
}
