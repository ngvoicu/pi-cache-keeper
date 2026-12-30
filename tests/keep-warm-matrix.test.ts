import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { loginToken } from "./codex-login.ts";

// The keep-warm matrix: every model in pi's bundled catalog, through pi's real adapter for its API, with each cache
// retention, with and without a cache lifetime as providers.dev would supply it, and with thinking off and (where the
// model has it) on. For each combination the extension's ownership decision is taken and, where it owns the period,
// one refresh is driven up to the transport. Four rules (Rule) are asserted for every combination: never uncapped,
// never late, owned or left alone (never in between), nothing throws. The same run writes docs/keep-warm-coverage.md.
//
// The whole sweep runs with `npm test` (about 15 s). `CACHE_KEEPER_MATRIX=update npm test` writes the coverage document
// again; without it a document that differs from the sweep fails. Offline and deterministic: fetch and WebSocket throw,
// the clock is mocked, the agent folder is a temporary one.

const dir = mkdtempSync(join(tmpdir(), "pck-matrix-"));
process.env.PI_CODING_AGENT_DIR = dir;
const SETTINGS = { keepWarmMinutes: 120, compactBeforeExpiry: false, minContextTokens: 100_000 };

const tracePath = join(dir, "cache-keeper.jsonl");
const { default: cacheKeeper } = await import("../index.ts");
const { resetProcessModelData, OPENAI_RETENTION, store, storeForModels, writeStore } = await import(
	"./data-fixture.ts"
);
const { sentByRuntime, watchedByRuntime } = await import("./runtime-seam.ts");

// No request ever leaves this process.
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
(globalThis as Record<string, unknown>).WebSocket = class {
	constructor() {
		throw new Error("no network in tests");
	}
};

const piAi = new URL("../node_modules/@earendil-works/pi-ai/", import.meta.url);
const catalogFile = new URL("dist/models.generated.js", piAi);
const PI_VERSION: string = JSON.parse(readFileSync(new URL("package.json", piAi), "utf8")).version;
type CatalogModel = Record<string, unknown> & {
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
	reasoning?: boolean;
	promptCache?: { short?: number; long?: number };
};
const MODELS: Record<string, Record<string, CatalogModel>> = (await import(catalogFile.href)).MODELS;
const ALL = Object.values(MODELS).flatMap((models) => Object.values(models));

type Adapter = {
	streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<unknown> };
};
const adapters = new Map<string, Adapter>();
for (const api of new Set(ALL.map((m) => m.api)))
	adapters.set(api, (await import(`@earendil-works/pi-ai/api/${api}`)) as Adapter);

// What Pi's model registry adds to a request: a credential, and the settings an API cannot do without. Fixtures, not
// credentials: Codex reads an account id out of a JWT, Google Interactions requires an OAuth Authorization header,
// Azure needs a base URL (read from the environment, as in Pi).
const FAKE_JWT = loginToken("acct-fixture");
/** Direct Codex, which this extension re-sends only after a turn it verified: on the login, whatever the transport. */
const isCodex = (model: CatalogModel) => model.api === "openai-codex-responses";
const credentials = (model: CatalogModel) =>
	model.api === "google-interactions"
		? { headers: { authorization: "Bearer sk-fixture" } }
		: { apiKey: isCodex(model) ? FAKE_JWT : "sk-fixture" };
process.env.AZURE_OPENAI_BASE_URL = "https://fixture.openai.azure.com/openai/v1";
delete process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP;
writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: SETTINGS }));
const NO_TRANSPORT = "stopped at the transport: nothing is sent in tests";

/**
 * The output limit a refresh may carry per API, as this test states it (independent of the extension's own table), as
 * dotted paths; `perRequest`: what a refresh takes from its own request (Gemini's abort signal inside `config`).
 */
const GEMINI_CAP = { keys: ["config.maxOutputTokens"], max: 1, perRequest: ["config.abortSignal"] };
const API_CAPS: Record<string, { keys: string[]; max: number; perRequest?: string[] }> = {
	"anthropic-messages": { keys: ["max_tokens"], max: 1 },
	"openai-completions": { keys: ["max_tokens", "max_completion_tokens"], max: 1 },
	"openai-responses": { keys: ["max_output_tokens"], max: 16 },
	"openai-codex-responses": { keys: ["max_output_tokens"], max: 16 },
	"azure-openai-responses": { keys: ["max_output_tokens"], max: 16 },
	"mistral-conversations": { keys: ["maxTokens"], max: 1 },
	"google-interactions": { keys: ["generation_config.max_output_tokens"], max: 1 },
	"google-generative-ai": GEMINI_CAP,
	"google-vertex": GEMINI_CAP,
};
const LIMIT_KEYS = [
	"max_tokens",
	"max_output_tokens",
	"max_completion_tokens",
	"maxTokens",
	"maxOutputTokens",
	"config.maxOutputTokens",
	"generation_config.max_output_tokens",
];
const pathValue = (payload: unknown, path: string): unknown =>
	path
		.split(".")
		.reduce<unknown>(
			(node, key) =>
				typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined,
			payload,
		);
/** A copy without the dotted paths, the objects along them copied. */
function withoutPaths(payload: Record<string, unknown>, paths: string[]): Record<string, unknown> {
	const out = { ...payload };
	for (const path of paths) {
		const [key, ...rest] = path.split(".") as [string, ...string[]];
		if (rest.length === 0) delete out[key];
		else if (typeof out[key] === "object" && out[key] !== null)
			out[key] = withoutPaths(out[key] as Record<string, unknown>, [rest.join(".")]);
	}
	return out;
}

/**
 * Every cache lifetime a request states, wherever it sits, read here independently of the extension (milliseconds).
 * Anthropic's marker without a ttl states none: it counts as its documented 5 minutes, or as the hour where the answer
 * reported writing the 1-hour tier (`answeredLong`), the only proof of a longer lifetime for it.
 */
function statedLifetimes(payload: unknown, answeredLong: boolean): number[] {
	const out: number[] = [];
	const duration = (value: unknown) => {
		const match = typeof value === "string" ? /^(\d+)(s|m|h)$/.exec(value) : null;
		return match ? Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"] : undefined;
	};
	const visit = (value: unknown) => {
		if (Array.isArray(value)) value.forEach(visit);
		else if (value && typeof value === "object") {
			for (const [key, field] of Object.entries(value)) {
				if (
					key === "cache_control" &&
					field &&
					typeof field === "object" &&
					(field as Record<string, unknown>).ttl === undefined
				)
					out.push(answeredLong ? 3_600_000 : 300_000);
				if (key === "ttl" || key === "prompt_cache_retention") {
					const ms = duration(field);
					if (ms !== undefined) out.push(ms);
				}
				visit(field);
			}
		}
	};
	visit(payload);
	return out;
}

/** The tiers a request's cache markers ask for, as a provider that reports its writes per tier would write them. */
function markerTiers(payload: unknown): Set<"short" | "long"> {
	const tiers = new Set<"short" | "long">();
	const visit = (value: unknown) => {
		if (Array.isArray(value)) value.forEach(visit);
		else if (value && typeof value === "object") {
			for (const [key, field] of Object.entries(value)) {
				if ((key === "cache_control" || key === "cachePoint") && field && typeof field === "object")
					tiers.add((field as Record<string, unknown>).ttl === "1h" ? "long" : "short");
				visit(field);
			}
		}
	};
	visit(payload);
	return tiers;
}
/**
 * The request without its tools' definitions: what a provider reads as cache instructions is never inside a tool's
 * schema, so the two readers above read this. A tool keeps its own cache marker (Pi puts one on the last tool).
 */
function withoutSchemas(payload: unknown): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
	const out: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
	const own = (tool: unknown) =>
		tool && typeof tool === "object" && "cache_control" in tool
			? { cache_control: (tool as Record<string, unknown>).cache_control }
			: {};
	if (Array.isArray(out.tools)) out.tools = out.tools.map(own);
	if (Array.isArray(out.input))
		out.input = out.input.map((item) =>
			item && typeof item === "object" && (item as Record<string, unknown>).type === "additional_tools"
				? { ...(item as Record<string, unknown>), tools: [] }
				: item,
		);
	return out;
}
// The APIs whose adapter in pi reports the 1-hour share of a cache write (cacheWrite1h).
const REPORTS_TIER = new Set(["anthropic-messages", "bedrock-converse-stream"]);

const PROMPT = 600_000;
const ANSWER_AT = 1_000;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const user = { role: "user", content: [{ type: "text", text: "Explain the changes in detail." }], timestamp: 500 };
const tools = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
];
// As Pi 1.5.2 sends it: the system prompt and the tools in a leading system message, then the conversation.
const { normalizeContext } = (await import("@earendil-works/pi-ai/utils/transcript")) as {
	normalizeContext: (context: unknown) => { messages: unknown[] };
};
const transcript = normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools }).messages;
const context = { messages: transcript };

// providers.dev's lifetimes for the model: the only ones the extension counts with. Without them ("no providers.dev
// data"), every lifetime is unknown, whatever Pi's catalog says.
const DATA = { short: 300, long: 3600 };
// Two routes whose tiers do not last what the tier names suggest: one whose short tier lasts an hour, as a subscription
// login serves it, whose answers report the 1-hour write for any marker; one whose long tier lasts 30 minutes, whose
// answers report the bucket the markers name.
const ROUTES = {
	"short tier 1 h": { short: 3600, long: 3600, bucket: "1h" as const },
	"long tier 30 min": { short: 300, long: 1800, bucket: undefined },
};

type Retention = "short" | "long";
// Independent test capability table (never derived from production `ADAPTERS` / `FETCH_APIS`).
// Each format the extension re-sends is swept on the two extra routes below. Direct Codex (`openai-codex-responses`)
// needs a verified turn: here one over Pi's default WebSocket. Its transports, its one SSE request and every refusal run
// through Pi's real session in `tests/direct-codex-ws-hybrid.test.ts`.
const RESENT = (api: string): boolean => Object.hasOwn(API_CAPS, api);
const dataOf = (data: Exclude<Data, "catalog">) => (data === "providers.dev" ? DATA : ROUTES[data]);
type Data = "catalog" | "providers.dev" | keyof typeof ROUTES;
type Thinking = "off" | "high";
interface Combo {
	model: CatalogModel;
	retention: Retention;
	data: Data;
	thinking: Thinking;
}
interface Outcome {
	key: string;
	provider: string;
	api: string;
	id: string;
	retention: Retention;
	data: Data;
	thinking: Thinking;
	owned: boolean;
	/** True when declined for lifetime safety with Pi's idle warmer stopped too (neither warms). */
	stopped: boolean;
	/** The lifetime of an owned period, in seconds, and where it comes from. */
	lifetime?: number;
	source?: string;
	/** Why a period is stopped or left to Pi, as /cache-keeper says it. */
	reason?: string;
	refreshed: boolean;
	/** How an owned period that sent no refresh ended. */
	ended?: string;
	/** When the refresh left, in seconds after the answer. */
	refreshedAt?: number;
	violations: { rule: Rule; what: string }[];
	/** The request as it left (kept for a run with tools of its own only). */
	body?: unknown;
}
type Rule = "never uncapped" | "never late" | "owned or left alone" | "nothing throws";

/**
 * Decline reasons that reflect an unconfirmed, contradicted, unpublished/zero, or unknown-rewrite cache lifetime,
 * where Pi's built-in idle warmer MUST be stopped (`{ action: "stop" }`) and the unproven countdown cleared.
 * Every other decline reason (thinking enabled, missing price, unsupported API, no entry, low discount, two
 * lifetimes, etc.) MUST leave Pi's warmer free (`undefined`).
 */
const SAFETY_DECLINE_REASONS: readonly RegExp[] = [
	/^the request's cache lifetime does not match the model data$/,
	/^the request states no cache lifetime .* that confirms it$/,
	/^the request states a \d+ (?:s|min|h) cache lifetime, and no answer on this branch reported a confirmed 1-hour cache write$/,
	/^an answer of this model reports a .* cache write; the request's cache lasts /,
	/^the answer reports cache writes in both tiers/,
	/^providers\.dev publishes no cache lifetime for this request$/,
	/^providers\.dev publishes a cache lifetime of 0 seconds for this request/,
	/^the gateway says a payload rule set up for the account/,
	/^the latest answer wrote all of it to the 1-hour cache, and providers\.dev publishes no 1-hour option/,
];
const isSafetyDeclineReason = (reason: string): boolean => SAFETY_DECLINE_REASONS.some((re) => re.test(reason));

const comboKey = (c: {
	model: { provider: string; id: string; api: string };
	retention: string;
	data: string;
	thinking: string;
}) =>
	`${c.model.provider}/${c.model.id} (${c.model.api}), ${c.retention} retention, ${c.data === "catalog" ? "no providers.dev data" : c.data === "providers.dev" ? "with providers.dev lifetimes" : `on a route whose ${c.data}`}, thinking ${c.thinking}`;

function setRetention(retention: Retention) {
	if (retention === "long") process.env.PI_CACHE_RETENTION = "long";
	else delete process.env.PI_CACHE_RETENTION;
}

/** A run with another tool than the sweep's (`tools`), on an entry with another cache-retention control (`control`). */
interface Variant {
	tools?: unknown[];
	control?: Record<string, unknown>;
	/** The entry's lifetimes instead of the sweep's (DATA, ROUTES), in seconds. */
	lifetimes?: { short: number; long: number };
	/** A change to the request as Pi's adapter built it, before the extension sees it. */
	edit?: (payload: Record<string, unknown>) => void;
}

async function runCombo(combo: Combo, variant: Variant = {}): Promise<Outcome> {
	const runTranscript = variant.tools
		? normalizeContext({ systemPrompt: "You are pi.", messages: [user], tools: variant.tools }).messages
		: transcript;
	const runContext = variant.tools ? { messages: runTranscript } : context;
	const violations: Outcome["violations"] = [];
	const fail = (rule: Rule, what: string) => violations.push({ rule, what });
	const outcome: Outcome = {
		key: comboKey(combo),
		provider: combo.model.provider,
		api: combo.model.api,
		id: combo.model.id,
		retention: combo.retention,
		data: combo.data,
		thinking: combo.thinking,
		owned: false,
		stopped: false,
		refreshed: false,
		violations,
	};
	mock.timers.reset();
	mock.timers.enable({ apis: ["setInterval", "Date"], now: ANSWER_AT - 500 });
	writeFileSync(tracePath, "");
	setRetention(combo.retention);
	// Pi's model as Pi has it; providers.dev's values for it, saved as the extension saves them (none: no data).
	const model: CatalogModel = combo.model;
	if (model.api === "azure-openai-responses") {
		const azureRegions = { [`https://fixture.openai.azure.com/${model.id}`]: "global" };
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { ...SETTINGS, azureRegions } }));
	}
	const adapter = adapters.get(model.api) as Adapter;
	// The write price as providers.dev publishes one where Pi's catalog has none (the input price: Kimi K3's $3, GPT's
	// rates): a published 0 would be a miss that costs nothing more, and nothing kept warm. On OpenRouter it stays
	// unpublished: whether an entry publishes one decides there whether its cache is kept warm at all (mayTime).
	const withWrite = (rates: Record<string, any>) => ({
		...rates,
		cacheWrite: rates.cacheWrite || (model.provider === "openrouter" ? null : rates.input),
	});
	const cost = (model as { cost?: Record<string, any> }).cost;
	const published = cost
		? { ...withWrite(cost), ...(Array.isArray(cost.tiers) ? { tiers: cost.tiers.map(withWrite) } : {}) }
		: undefined;
	writeStore(
		dir,
		combo.data === "catalog"
			? store([])
			: storeForModels([
					{
						...model,
						...(published ? { cost: published } : {}),
						promptCache: variant.lifetimes ?? { short: dataOf(combo.data).short, long: dataOf(combo.data).long },
						...(variant.control ? { retention: variant.control } : {}),
					} as never,
				]),
	);

	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const notes: string[] = [];
	resetProcessModelData();
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events: { on: () => () => {}, emit: () => {} },
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) =>
			commands.set(name, command.handler),
		appendEntry: () => {},
		getThinkingLevel: () => combo.thinking,
	} as never);
	const branch: unknown[] = [];
	const state = { attempts: 0 };
	const refreshes: { at: number; payload: unknown }[] = [];
	let inflight: Promise<unknown> | undefined;
	// Pi's model runtime: the extension's refresh goes through pi's real adapter for the model's API, its payload hook
	// the last thing before the transport, which is stopped there. Once the session starts, retention.ts wraps it.
	const runtime: Record<string, unknown> = {
		streamSimple: (
			m: CatalogModel,
			llmContext: unknown,
			options: Record<string, unknown> & { onPayload: (p: unknown) => unknown },
		) => {
			state.attempts++;
			const stream = adapters.get(m.api)!.streamSimple(m, llmContext, {
				...options,
				...credentials(m),
				onPayload: async (params: unknown) => {
					const out = await options.onPayload(params);
					refreshes.push({ at: Date.now(), payload: out });
					throw new Error(NO_TRANSPORT);
				},
			});
			inflight = stream.result();
			return { result: () => inflight };
		},
	};
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: {
			setStatus: () => {},
			notify: (text: string) => notes.push(text),
			theme: { fg: (_color: string, text: string) => text },
		},
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: PROMPT }),
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
			appendUsage: () => undefined,
		},
		// Pi's registry hands every call to its runtime (model-registry.js).
		modelRegistry: {
			isUsingOAuth: () => isCodex(model),
			getProvider: () => (isCodex(model) ? { auth: { oauth: { isSubscription: true } } } : undefined),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getApiKeyForProvider: async () => FAKE_JWT,
			runtime,
			streamSimple: (...args: unknown[]) => (runtime.streamSimple as (...a: unknown[]) => unknown)(...args),
		},
		compact: () => {},
	};
	const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx);
	const decide = (action: string) =>
		emit("cache_warming_decision", {
			type: "cache_warming_decision",
			warmCost: 0.18,
			missCost: 2.07,
			continuationProbability: 0.15,
			action,
		});
	const keepWarmLine = async () => {
		notes.length = 0;
		await commands.get("cache-keeper")?.("", ctx);
		return (
			notes
				.join("\n")
				.split("\n")
				.find((line) => line.startsWith("keep warm while you are away:")) ?? ""
		);
	};
	const traces = () =>
		readFileSync(tracePath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	try {
		// The request, as Pi sends it: the session starts, the context reaches the extension, the adapter builds the
		// payload, the runtime writes it (retention.ts), the extension's before_provider_request may replace it, and what
		// it returns is what goes out.
		await emit("session_start", { type: "session_start", reason: "startup" });
		emit("context_with_system", { type: "context_with_system", messages: runTranscript });
		let sent: Record<string, unknown> | undefined;
		const turn: Record<string, any> = watchedByRuntime(runtime, model as never, {
			...credentials(model),
			sessionId: "s1",
			maxRetries: 0,
			...(combo.thinking === "off" ? {} : { reasoning: combo.thinking }),
			onPayload: async (payload: Record<string, unknown>) => {
				const replaced = await emit("before_provider_request", { type: "before_provider_request", payload });
				sent = (replaced as Record<string, unknown> | undefined) ?? payload;
				return sent;
			},
		});
		await turn.transformHeaders?.({});
		await adapter
			.streamSimple(model, runContext, {
				...turn,
				onPayload: async (payload: Record<string, unknown>, sentTo: unknown) => {
					variant.edit?.(payload);
					await turn.onPayload(sentByRuntime(runtime, model as never, payload), sentTo);
					throw new Error(NO_TRANSPORT);
				},
			})
			.result();
		if (!sent) throw new Error("pi's adapter built no payload");
		const captured = structuredClone(sent);
		if (variant.tools) outcome.body = captured;

		// The answer reports a read of the cached prompt and a small write; where pi's adapter reports the 1-hour share of
		// a write, it is the share the request's markers ask for.
		mock.timers.setTime(ANSWER_AT);
		const tiers = markerTiers(withoutSchemas(sent));
		const write = 2_000;
		const routeBucket = combo.data in ROUTES ? ROUTES[combo.data as keyof typeof ROUTES].bucket : undefined;
		const write1h = REPORTS_TIER.has(model.api)
			? {
					cacheWrite1h:
						routeBucket === "1h" || tiers.has("long")
							? tiers.has("short") && routeBucket !== "1h"
								? write / 2
								: write
							: 0,
				}
			: {};
		const usage = {
			input: 2,
			output: 5,
			cacheRead: PROMPT - write - 2,
			cacheWrite: write,
			...write1h,
			totalTokens: PROMPT + 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const answer = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			...(isCodex(model) ? { responseId: "resp_1" } : {}),
			usage,
			stopReason: "stop",
			timestamp: ANSWER_AT,
		};
		// The answer's last event, which Codex reports its usage in.
		await turn.onProviderStreamEvent?.(
			{
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: {
						input_tokens: PROMPT,
						output_tokens: usage.output,
						total_tokens: usage.totalTokens,
						input_tokens_details: { cached_tokens: usage.cacheRead, cache_write_tokens: write },
					},
				},
			},
			model,
		);
		emit("message_end", { type: "message_end", message: answer });
		branch.push(
			{ type: "message", id: "u", parentId: null, timestamp: new Date(500).toISOString(), message: user },
			{ type: "message", id: "a", parentId: "u", timestamp: new Date(ANSWER_AT).toISOString(), message: answer },
		);
		emit("agent_settled", { type: "agent_settled" });

		// The decision: Pi's idle warming asks, to refresh and to stop.
		const onWarm = decide("warm");
		const onStop = decide("stop");
		const line = await keepWarmLine();
		const cacheLine =
			notes
				.join("\n")
				.split("\n")
				.find((l) => l.startsWith("cache:")) ?? "";
		const allTraces = traces();
		const stopped = allTraces.find((r) => r.action === "pi-stopped");
		const stoppedReason = /warming is stopped for this idle period \(Pi's own warming is told to stop\): (.+)$/
			.exec(line)?.[1]
			?.trim();
		const leftReason = /this session is left to Pi's own warming: (.+)$/.exec(line)?.[1]?.trim();
		const owned = stoppedReason === undefined && leftReason === undefined;
		outcome.owned = owned;
		const stated = statedLifetimes(
			withoutSchemas(captured),
			((usage as { cacheWrite1h?: number }).cacheWrite1h ?? 0) > 0,
		);
		const earliest = stated.length ? Math.min(...stated) : Infinity;

		if (owned) {
			if (JSON.stringify(onWarm) !== JSON.stringify({ action: "stop" }))
				fail("owned or left alone", `owned, but Pi's "warm" decision was answered ${JSON.stringify(onWarm)}`);
			if (JSON.stringify(onStop) !== JSON.stringify({ action: "stop" }))
				fail("owned or left alone", `owned, but Pi's "stop" decision was answered ${JSON.stringify(onStop)}`);
			if (/left to Pi's own warming|warming is stopped for this idle period/.test(line))
				fail("owned or left alone", `owned, but /cache-keeper says: ${line}`);
			const lifetime = Number(stopped?.lifetimeSeconds);
			outcome.lifetime = lifetime;
			outcome.source = String(stopped?.lifetimeSource);
			if (!(lifetime > 0)) fail("never late", "owned without a lifetime the countdown can count");
			if (lifetime * 1000 > earliest)
				fail(
					"never late",
					`owned at ${lifetime} s, but the request states a cache lifetime of ${earliest / 1000} s`,
				);
			// The idle hours pass: nothing happens before the warm lead (the time limit is past one lifetime), so the
			// clock jumps to 30 s before it (the countdown's skipped ticks run at that time) and then runs second by second
			// to the expiry.
			const expiresAt = ANSWER_AT + lifetime * 1000;
			const lead = Math.max(25_000, Math.floor(lifetime * 1000 * 0.05));
			mock.timers.setTime(Math.max(Date.now(), expiresAt - lead - 30_000));
			while (Date.now() < expiresAt + 2_000 && refreshes.length === 0) {
				const before = state.attempts;
				mock.timers.tick(1000);
				if (state.attempts > before) {
					await inflight?.catch(() => undefined);
					await flush();
				}
			}
			await flush();
			const refresh = refreshes[0];
			if (refresh) {
				outcome.refreshed = true;
				outcome.refreshedAt = (refresh.at - ANSWER_AT) / 1000;
				const out = refresh.payload as Record<string, unknown>;
				const cap = API_CAPS[model.api];
				const keys = LIMIT_KEYS.filter((key) => out && pathValue(out, key) !== undefined);
				if (!cap)
					fail("never uncapped", `a refresh reached the transport on ${model.api}, an API with no proven cap`);
				else if (keys.length !== 1 || !cap.keys.includes(keys[0]))
					fail(
						"never uncapped",
						`the refresh carries its output limit in ${JSON.stringify(keys)}, not one of ${JSON.stringify(cap.keys)}`,
					);
				else {
					const value = pathValue(out, keys[0]);
					if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > cap.max)
						fail(
							"never uncapped",
							`the refresh asks for up to ${String(value)} output tokens (${keys[0]}), above ${cap.max}`,
						);
					const fresh = [keys[0], ...(cap.perRequest ?? [])];
					const rest = withoutPaths(out, fresh);
					const was = withoutPaths(captured, fresh);
					try {
						assert.deepStrictEqual(rest, was);
					} catch {
						const differ = [...new Set([...Object.keys(rest), ...Object.keys(was)])].filter(
							(k) => JSON.stringify(rest[k]) !== JSON.stringify(was[k]),
						);
						fail("never uncapped", `the refresh differs from the captured request in ${differ.join(", ")}`);
					}
					if (pathValue(captured, keys[0]) === undefined)
						fail("never uncapped", `the captured request carried no ${keys[0]}`);
				}
				if (refresh.at >= expiresAt)
					fail(
						"never late",
						`the refresh left at ${refresh.at - ANSWER_AT} ms, at or after the period's lifetime of ${lifetime} s`,
					);
				if (refresh.at >= ANSWER_AT + earliest)
					fail(
						"never late",
						`the refresh left at ${refresh.at - ANSWER_AT} ms, after the request's own lifetime of ${earliest / 1000} s`,
					);
				if (refreshes.length > 1)
					fail("never uncapped", `${refreshes.length} refreshes reached the transport for one expiry`);
			} else {
				// Owned or left alone, never in between: an owned period sends its refresh before the cache expires.
				const end = traces().find((r) => r.stop);
				if (end) outcome.ended = `${String(end.stop)}: ${String(end.reason)}`;
				fail(
					"owned or left alone",
					`owned, but no refresh left before the cache expired${end ? ` (warming ended: ${outcome.ended})` : ""}`,
				);
			}
		} else {
			const reason = stoppedReason ?? leftReason;
			outcome.reason = reason;
			if (!reason)
				fail("owned or left alone", `not owned, but /cache-keeper names no reason: ${JSON.stringify(line)}`);
			const expectSafetyStop = reason !== undefined && isSafetyDeclineReason(reason);
			outcome.stopped = expectSafetyStop;
			if (expectSafetyStop && stoppedReason === undefined)
				fail("owned or left alone", `safety-declined reason "${reason}" was reported as left to Pi: ${line}`);
			if (expectSafetyStop && /leaves keeping it warm to Pi|left to Pi/i.test(line))
				fail("owned or left alone", `safety-declined period status line claims Pi warms it: ${line}`);
			if (!expectSafetyStop && leftReason === undefined)
				fail("owned or left alone", `non-safety reason "${reason}" was reported as safety-stopped: ${line}`);
			// Left to Pi, but Pi times its refreshes by another tier's lifetime than the cache in use: told to stop too.
			const mistimed = !expectSafetyStop && /; Pi's own warming is told to stop when it asks: /.test(line);
			const expectedDecision = expectSafetyStop || mistimed ? { action: "stop" } : undefined;
			if (JSON.stringify(onWarm) !== JSON.stringify(expectedDecision))
				fail(
					"owned or left alone",
					`not owned (${expectSafetyStop ? "safety-declined" : "left to Pi"}: ${reason}), expected Pi "warm" decision ${JSON.stringify(expectedDecision)}, got ${JSON.stringify(onWarm)}`,
				);
			if (JSON.stringify(onStop) !== JSON.stringify(expectedDecision))
				fail(
					"owned or left alone",
					`not owned (${expectSafetyStop ? "safety-declined" : "left to Pi"}: ${reason}), expected Pi "stop" decision ${JSON.stringify(expectedDecision)}, got ${JSON.stringify(onStop)}`,
				);
			if (expectSafetyStop && !cacheLine.startsWith("cache: lifetime unknown"))
				fail("owned or left alone", `safety-declined period still showed a countdown: ${cacheLine}`);
			if (expectSafetyStop && allTraces.some((r) => r.action === "left"))
				fail("owned or left alone", `safety-declined period logged action "left" instead of "declined"`);
			if (!expectSafetyStop && allTraces.some((r) => r.action === "declined"))
				fail("owned or left alone", `non-safety decline logged action "declined" instead of "left"`);
			// Idle hours: the countdown (where there is one) runs to its expiry; the extension sends nothing.
			const lifetime = (() => {
				const m = /lifetime (\d+(?:\.\d+)?) (s|min|h)\b/.exec(notes.join("\n"));
				return m ? Number(m[1]) * { s: 1_000, min: 60_000, h: 3_600_000 }[m[2] as "s" | "min" | "h"] : undefined;
			})();
			const until = ANSWER_AT + (lifetime ?? 300_000);
			const lead = Math.max(25_000, Math.floor((lifetime ?? 0) * 0.05));
			mock.timers.setTime(Math.max(Date.now(), until - lead - 30_000));
			while (Date.now() < until + 2_000) mock.timers.tick(1000);
			await flush();
			if (state.attempts > 0)
				fail("owned or left alone", `not owned, but the extension sent ${state.attempts} request(s)`);
		}
	} catch (error) {
		fail("nothing throws", error instanceof Error ? `${error.message}` : String(error));
	} finally {
		emit("session_shutdown", { type: "session_shutdown" });
		mock.timers.reset();
	}
	return outcome;
}

// ------------------------------------------------------------------------------------------------- the combinations

function combos(models: CatalogModel[]): Combo[] {
	return models.flatMap((model) =>
		(["short", "long"] as const).flatMap((retention) =>
			(
				[
					"catalog",
					"providers.dev",
					...(RESENT(model.api) ? (Object.keys(ROUTES) as (keyof typeof ROUTES)[]) : []),
				] as const
			).flatMap((data) =>
				(model.reasoning ? (["off", "high"] as const) : (["off"] as const)).map((thinking) => ({
					model,
					retention,
					data,
					thinking,
				})),
			),
		),
	);
}

const models = [...ALL].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
const all = combos(models);
const savedRetention = process.env.PI_CACHE_RETENTION;
const started = performance.now();
const outcomes: Outcome[] = [];
for (const combo of all) outcomes.push(await runCombo(combo));
const seconds = (performance.now() - started) / 1000;
if (savedRetention === undefined) delete process.env.PI_CACHE_RETENTION;
else process.env.PI_CACHE_RETENTION = savedRetention;
console.log(`keep-warm matrix: ${models.length} models, ${all.length} combinations, ${seconds.toFixed(1)} s`);

// ------------------------------------------------------------------------------------------ a tool's schema is data

// A provider reads cache instructions on the request, its messages and their blocks, and a tool definition's own
// fields; never inside a tool's schema. A tool whose JSON schema holds something named like a cache instruction (a
// default, an example, a property of that name, at any depth) changes nothing: the decision, the lifetime, the refresh
// and the request outside its tools are those of the same request with the sweep's tool. Each request goes through
// Pi's adapter for its API, with providers.dev's lifetimes; the GPT entries with OpenAI's control and its published
// lifetimes (30 minutes, 12 hours), OpenRouter's as providers.dev publishes them.
const OPENAI_LIFETIMES = { short: 1800, long: 43200 };
const LOOKALIKES: Record<string, unknown>[] = [
	{ prompt_cache_retention: "24h" },
	{ prompt_cache_retention: "in_memory" },
	{ prompt_cache_options: { ttl: "12h" } },
	{ prompt_cache_options: { mode: "explicit", ttl: "30m" } },
	{ prompt_cache_breakpoint: { ttl: "30m" } },
	{ prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } },
	{ cache_control: { type: "ephemeral", ttl: "1h" } },
	{ cache_control: { type: "ephemeral" } },
	{ cache_control: "not a marker" },
];
const path = { path: { type: "string" } };
const PLACES: Record<string, (lookalike: Record<string, unknown>) => Record<string, unknown>> = {
	"a property's default": (x) => ({
		type: "object",
		properties: { ...path, options: { type: "object", default: x } },
		required: ["path"],
	}),
	"a default three objects down": (x) => ({
		type: "object",
		properties: {
			...path,
			a: {
				type: "object",
				properties: { b: { type: "object", properties: { c: { type: "object", default: x } } } },
			},
		},
	}),
	"an array's items and default": (x) => ({
		type: "object",
		properties: { ...path, list: { type: "array", items: { type: "object", default: x }, default: [x] } },
	}),
	"examples, const and enum": (x) => ({
		type: "object",
		properties: { ...path, x: { type: "object", examples: [x], const: x }, e: { enum: [x] } },
	}),
	"the schema's own fields": (x) => ({ type: "object", ...x, properties: path }),
	"a property of that name": (x) => ({
		type: "object",
		properties: {
			...path,
			...Object.fromEntries(Object.entries(x).map(([key, value]) => [key, { type: "object", default: value }])),
		},
	}),
};
const DECOY_MODELS: { ref: string; control?: Record<string, unknown>; lifetimes?: { short: number; long: number } }[] =
	[
		{ ref: "openai/gpt-6-astra-healthcare", lifetimes: OPENAI_LIFETIMES },
		{ ref: "openai/gpt-6.1-sol-healthcare", lifetimes: OPENAI_LIFETIMES },
		{ ref: "openai/gpt-6.2-astra", lifetimes: OPENAI_LIFETIMES },
		{ ref: "openai/gpt-6.2-astra-healthcare", lifetimes: OPENAI_LIFETIMES },
		{ ref: "openrouter/openai/gpt-6.1-sol", control: OPENAI_RETENTION, lifetimes: OPENAI_LIFETIMES },
		{ ref: "openrouter/openai/gpt-6.1-terra", control: OPENAI_RETENTION, lifetimes: OPENAI_LIFETIMES },
		{ ref: "anthropic/claude-opus-4-5" },
		{ ref: "moonshotai/kimi-k3" },
	];
const toolWith = (parameters: Record<string, unknown>) => [{ name: "read", description: "Read a file", parameters }];
/**
 * What a run decided, and the request outside its tools' definitions and its output limit (an adapter that sizes the
 * limit by the prompt, Kimi's, gives a larger tool a few tokens less; a refresh carries its own limit).
 */
const decided = (o: Outcome) => {
	const body = withoutPaths({ ...(withoutSchemas(o.body) as Record<string, unknown>) }, LIMIT_KEYS);
	return {
		owned: o.owned,
		stopped: o.stopped,
		lifetime: o.lifetime,
		source: o.source,
		reason: o.reason,
		refreshed: o.refreshed,
		ended: o.ended,
		violations: o.violations,
		body,
	};
};
const lookalikeKey = (x: Record<string, unknown>) => Object.keys(x)[0] as string;
const occurrences = (body: unknown, key: string) => JSON.stringify(body).split(`"${key}"`).length - 1;
interface DecoyRun {
	key: string;
	place: string;
	lookalike: Record<string, unknown>;
	plain: Outcome;
	decoy: Outcome;
}
const decoyRuns: DecoyRun[] = [];
const plainRuns = new Map<string, Outcome>();
for (const { ref, control, lifetimes } of DECOY_MODELS) {
	const model = ALL.find((m) => `${m.provider}/${m.id}` === ref);
	if (!model) throw new Error(`${ref} is not in pi ${PI_VERSION}'s catalog`);
	for (const retention of ["short", "long"] as const) {
		const combo: Combo = { model, retention, data: "providers.dev", thinking: "off" };
		const plain = await runCombo(combo, {
			tools,
			...(control ? { control } : {}),
			...(lifetimes ? { lifetimes } : {}),
		});
		plainRuns.set(comboKey(combo), plain);
		for (const [place, schema] of Object.entries(PLACES)) {
			for (const lookalike of LOOKALIKES) {
				const decoy = await runCombo(combo, {
					tools: toolWith(schema(lookalike)),
					...(control ? { control } : {}),
					...(lifetimes ? { lifetimes } : {}),
				});
				decoyRuns.push({ key: comboKey(combo), place, lookalike, plain, decoy });
			}
		}
	}
}
if (savedRetention === undefined) delete process.env.PI_CACHE_RETENTION;
else process.env.PI_CACHE_RETENTION = savedRetention;

test(`a tool's schema is data: ${decoyRuns.length} requests whose tool holds a cache-instruction look-alike decide, refresh and send as with the sweep's tool`, () => {
	assert.equal(decoyRuns.length, DECOY_MODELS.length * 2 * Object.keys(PLACES).length * LOOKALIKES.length);
	const differ: string[] = [];
	// Each look-alike in each place reached the request as Pi's adapter built it (inside the tool only), for most of the
	// models: Pi's Anthropic adapter keeps only a schema's properties and required fields, so the schema's own fields
	// reach the other APIs only.
	const reached = new Map<string, number>();
	for (const run of decoyRuns) {
		const key = lookalikeKey(run.lookalike);
		const pair = `${JSON.stringify(run.lookalike)} in ${run.place}`;
		if (occurrences(run.decoy.body, key) > occurrences(run.plain.body, key))
			reached.set(pair, (reached.get(pair) ?? 0) + 1);
		else if (!(run.place === "the schema's own fields" && run.key.includes("(anthropic-messages)")))
			differ.push(`${run.key}, ${pair}: the look-alike is not in the request`);
	}
	assert.equal(reached.size, Object.keys(PLACES).length * LOOKALIKES.length);
	for (const run of decoyRuns) {
		const what = `${run.key}, ${JSON.stringify(run.lookalike)} in ${run.place}`;
		try {
			assert.deepStrictEqual(decided(run.decoy), decided(run.plain));
		} catch {
			const a = decided(run.decoy);
			const b = decided(run.plain);
			differ.push(
				`${what}: ${JSON.stringify({ ...a, body: undefined })} instead of ${JSON.stringify({ ...b, body: undefined })}${JSON.stringify(a.body) === JSON.stringify(b.body) ? "" : " (and the request outside its tools differs)"}`,
			);
		}
	}
	assert.deepEqual(differ.slice(0, 20), [], `${differ.length} runs differ`);
});

test("a tool's schema is data: the review's two requests (OpenRouter GPT-6.1 Sol short, GPT-6.1 Terra long)", () => {
	const run = (ref: string, retention: string, lookalike: Record<string, unknown>) => {
		const found = decoyRuns.find(
			(r) =>
				r.key.startsWith(`${ref} (`) &&
				r.key.includes(`, ${retention} retention,`) &&
				r.place === "a property's default" &&
				JSON.stringify(r.lookalike) === JSON.stringify(lookalike),
		);
		assert.ok(found, ref);
		return found.decoy;
	};
	// The request states the published 30-minute option (retention.ts writes it over what Pi's adapter set): kept warm
	// on it and refreshed; the 24 hours in the tool's default asks for nothing.
	const sol = run("openrouter/openai/gpt-6.1-sol", "short", { prompt_cache_retention: "24h" });
	const statesThe30mOption = (o: Outcome) => {
		assert.equal(o.owned, true);
		assert.equal(o.refreshed, true);
		assert.equal(o.lifetime, OPENAI_LIFETIMES.short);
		assert.deepEqual((o.body as Record<string, unknown>).prompt_cache_options, { ttl: "30m" });
		assert.equal((o.body as Record<string, unknown>).prompt_cache_retention, undefined);
	};
	statesThe30mOption(sol);
	// Long gains nothing on Chat Completions here (the 12-hour option is published for Responses only), so the request is
	// sent in the short tier with the 30-minute option, where Pi's 24 hours went out and were refused. The 30-minute
	// breakpoint in the tool's default is no value of the route's control and changes nothing.
	const terra = run("openrouter/openai/gpt-6.1-terra", "long", { prompt_cache_breakpoint: { ttl: "30m" } });
	statesThe30mOption(terra);
});

test("a tool's schema is data: with the sweep's tool, a request with no cache instruction is kept warm as 0.12.2 keeps it, and one asking for 24 hours on a short default is Pi's", () => {
	for (const [key, o] of plainRuns) {
		const body = o.body as Record<string, unknown>;
		if (key.includes(", short retention,") && key.startsWith("openrouter/"))
			assert.ok(o.owned && o.refreshed && o.lifetime === OPENAI_LIFETIMES.short, key);
		if (
			body.prompt_cache_retention === "24h" &&
			!("prompt_cache_options" in body && body.prompt_cache_options !== undefined)
		) {
			assert.equal(o.owned, false, key);
			assert.equal(o.reason, "the request's cache lifetime does not match the model data", key);
		}
	}
});

// A Responses request whose tool result carries the breakpoint, as OpenAI's multi-turn agent example places it: on an
// `input_text` block of a `function_call_output` item's `output` (Pi sends that output as a list when a tool returns
// text and an image). GPT-6.1 Sol on OpenAI's API with its published lifetimes, in OpenAI's explicit mode, a 2-hour
// warm window. The 12-hour breakpoint is the request's lifetime, so nothing is sent within the window; a 30-minute one
// is refreshed at 1,710 s, as 0.12.2 does.
const outputRuns = new Map<string, Outcome>();
{
	const model = ALL.find((m) => m.provider === "openai" && m.id === "gpt-6.1-sol");
	if (!model) throw new Error(`openai/gpt-6.1-sol is not in pi ${PI_VERSION}'s catalog`);
	for (const ttl of ["12h", "30m"]) {
		const edit = (payload: Record<string, unknown>) => {
			payload.prompt_cache_options = {
				...(payload.prompt_cache_options as Record<string, unknown> | undefined),
				mode: "explicit",
			};
			(payload.input as unknown[]).push(
				{ type: "function_call", name: "read", call_id: "call_read_1", arguments: '{"path":"file.txt"}' },
				{
					type: "function_call_output",
					call_id: "call_read_1",
					output: [
						{
							type: "input_text",
							text: "A successfully read file.",
							prompt_cache_breakpoint: { mode: "explicit", ttl },
						},
					],
				},
			);
		};
		outputRuns.set(
			ttl,
			await runCombo(
				{ model, retention: "short", data: "providers.dev", thinking: "off" },
				{ tools, lifetimes: { short: 1800, long: 43200 }, edit },
			),
		);
	}
	if (savedRetention === undefined) delete process.env.PI_CACHE_RETENTION;
	else process.env.PI_CACHE_RETENTION = savedRetention;
}

test("a breakpoint on a tool result's output block (Responses function_call_output) is the request's lifetime: 12 hours sends nothing in a 2-hour window, 30 minutes is refreshed at 1,710 s", () => {
	const long = outputRuns.get("12h") as Outcome;
	assert.equal(
		(long.body as { input: { type?: string; output?: unknown }[] }).input.some(
			(item) => item.type === "function_call_output" && Array.isArray(item.output),
		),
		true,
	);
	assert.equal(long.owned, true, long.reason);
	assert.equal(long.lifetime, 43_200);
	assert.equal(long.refreshed, false);
	// The sweep's rule counts an owned period without a refresh as a fault; here the cache outlasts the warm window,
	// and warming ends at its time limit having sent nothing.
	assert.equal(long.ended, "limit: the cache lasts to the end of the 2 h limit after Pi went idle");
	const short = outputRuns.get("30m") as Outcome;
	assert.equal(short.owned, true, short.reason);
	assert.equal(short.lifetime, 1_800);
	assert.equal(short.refreshed, true);
	assert.equal(short.refreshedAt, 1_710);
	assert.deepEqual(short.violations, []);
});

// ---------------------------------------------------------------------------------------------- known failures

/**
 * Combinations that break a rule today, kept here (with why) so the sweep stays green while the fix is decided
 * separately. Each entry names the combination as comboKey writes it, the rule, and what broke. Each is also a todo test
 * named "KNOWN FAILURE …", and an entry that no longer fails fails "known failures still fail", so the list stays honest.
 * Empty: with pi 1.11.0's catalog no combination breaks a rule.
 */
const KNOWN_FAILURES: { key: string; rule: Rule; what: RegExp; note: string }[] = [];

const isKnown = (o: Outcome, v: Outcome["violations"][number]) =>
	KNOWN_FAILURES.some((k) => k.key === o.key && k.rule === v.rule && k.what.test(v.what));

for (const rule of ["never uncapped", "never late", "owned or left alone", "nothing throws"] as Rule[]) {
	test(`keep-warm matrix, ${rule}: every combination (${models.length} models of pi ${PI_VERSION}, ${all.length} combinations)`, () => {
		assert.ok(all.length > 0);
		const broken = outcomes.flatMap((o) =>
			o.violations.filter((v) => v.rule === rule && !isKnown(o, v)).map((v) => `${o.key}: ${v.what}`),
		);
		assert.deepEqual(broken.slice(0, 40), [], `${broken.length} combinations break "${rule}"`);
	});
}
for (const known of KNOWN_FAILURES) {
	test(`KNOWN FAILURE (${known.rule}): ${known.key}`, {
		skip: !outcomes.some((o) => o.key === known.key),
		todo: known.note,
	}, () => {
		const o = outcomes.find((x) => x.key === known.key)!;
		assert.ok(
			!o.violations.some((v) => v.rule === known.rule && known.what.test(v.what)),
			o.violations.map((v) => v.what).join("; "),
		);
	});
}
test("keep-warm matrix: known failures still fail (an entry that passes is taken out of KNOWN_FAILURES)", () => {
	for (const known of KNOWN_FAILURES) {
		const o = outcomes.find((x) => x.key === known.key);
		assert.ok(o, `${known.key} is a combination of the sweep`);
		assert.ok(
			o.violations.some((v) => v.rule === known.rule && known.what.test(v.what)),
			`${known.key} no longer breaks "${known.rule}"`,
		);
	}
});

// ------------------------------------------------------------------------------------------- the coverage document

const COVERAGE = new URL("../docs/keep-warm-coverage.md", import.meta.url);
const REGENERATE = "CACHE_KEEPER_MATRIX=update npm test";

/** A reason as /cache-keeper gives it, without what differs from one model to the next. */
const reasonOf = (reason: string) =>
	reason
		.replace(/ \((?:anthropic|openai|google|mistral|bedrock|azure|pi)-[a-z-]+\)$/, "")
		.replace(/ \(\d+ s\) is under a minute, /, " is under a minute, ")
		.replace(/ with a budget of \d+ tokens\)/, ")");
/** The short label a reason has in the per-provider table. */
const SHORT: [RegExp, string][] = [
	[/^the cache lifetime is unknown$/, "no lifetime"],
	[/^providers\.dev publishes no complete price for this request/, "no price"],
	[/^on OpenRouter this extension refreshes a cache/, "OpenRouter model not timed"],
	[/^no providers\.dev entry serves the request$/, "no entry"],
	[
		/^more than one (account|providers\.dev entry) can serve the request|^more than one providers\.dev entry may serve/,
		"several accounts",
	],
	[/^model data from providers\.dev is off/, "model data off"],
	[/^this API's requests are not re-sent/, "API not re-sent"],
	[/^the request turns thinking on/, "thinking enabled"],
	[/^at this model's prices a refresh costs as much as a miss$/, "refresh costs a miss"],
	[
		/^providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read/,
		"a miss costs nothing",
	],
	[/^the request carries a cache marker the extension does not read/, "unread marker"],
	[/^the request's cache lifetime does not match the model data$/, "stated lifetime ≠ data"],
	[
		/^the request states no cache lifetime .* the answer did not report a cache write, all of it in that cache, that confirms it$/,
		"route's lifetime unconfirmed",
	],
	[
		/^the request states a \d+ (?:s|min|h) cache lifetime, and no answer on this branch reported a confirmed 1-hour cache write$/,
		"route's lifetime unconfirmed",
	],
	[/^providers\.dev publishes no cache lifetime for this request$/, "no published lifetime"],
	[/^providers\.dev publishes a cache lifetime of 0 seconds for this request/, "0s lifetime"],
	[/^an answer of this model reports a .* cache write; the request's cache lasts /, "write ≠ request's lifetime"],
	[/^the answer reports cache writes in both tiers/, "both buckets written"],
	[/^the request carries more than one cache lifetime$/, "two lifetimes"],
	[/^the request carries no output limit/, "no output limit"],
	[/is under a minute, the shortest this extension keeps warm$/, "under a minute"],
];
const shortOf = (reason: string) => SHORT.find(([re]) => re.test(reason))?.[1] ?? reason;
const duration = (s: number) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
const main = outcomes.filter((o) => o.data === "catalog" || o.data === "providers.dev");
const SETUPS: [Retention, Data][] = [
	["short", "catalog"],
	["short", "providers.dev"],
	["long", "catalog"],
	["long", "providers.dev"],
];
const setupLabel = ([retention, data]: [Retention, Data]) =>
	`${retention}, ${data === "catalog" ? "no data" : "with lifetimes"}`;
const n = (x: number) => x.toLocaleString("en-US");
const sum = (list: Outcome[]) => {
	const warm = list.filter((o) => o.owned);
	const lifetimes = [...new Set(warm.map((o) => o.lifetime!))].sort((a, b) => a - b).map(duration);
	const bucket = (subset: Outcome[]) => {
		const counts = new Map<string, number>();
		for (const o of subset) {
			const label = shortOf(reasonOf(o.reason ?? ""));
			counts.set(label, (counts.get(label) ?? 0) + 1);
		}
		return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	};
	const stoppedList = list.filter((x) => !x.owned && x.stopped);
	const piList = list.filter((x) => !x.owned && !x.stopped);
	return {
		warm: warm.length,
		lifetimes,
		stoppedCount: stoppedList.length,
		stopped: bucket(stoppedList),
		piCount: piList.length,
		pi: bucket(piList),
	};
};
const formatBucket = (prefix: string, items: [string, number][]) =>
	items.length
		? `${prefix} ${items.reduce((a, [, c]) => a + c, 0)} (${items.map(([label, c]) => (items.length > 1 ? `${label} ${c}` : label)).join(", ")})`
		: "";

function coverageDocument(): string {
	const outcomes = main;
	const lines: string[] = [];
	const push = (...l: string[]) => lines.push(...l);
	const providers = new Set(outcomes.map((o) => o.provider));
	push(
		"# Keep-warm coverage",
		"",
		`<!-- Generated by tests/keep-warm-matrix.test.ts; do not edit. \`${REGENERATE}\` writes it again; \`npm test\` fails while it is out of date. -->`,
		"",
		`Who keeps an idle cache warm, for every model in the catalog of pi-ai ${PI_VERSION} (${n(models.length)} models of ${providers.size} providers), as the sweep in \`tests/keep-warm-matrix.test.ts\` finds it: ${n(outcomes.length)} combinations of`,
		"",
		"- cache retention `short` and `long` (`PI_CACHE_RETENTION`, as the extension sets it): each request asks the tier's published option;",
		`- model data: none from providers.dev (every lifetime unknown, whatever Pi's catalog says), or providers.dev's entry for the model with a cache lifetime for both tiers (the extension counts with providers.dev's values only; the sweep uses ${DATA.short} s and ${n(DATA.long)} s, so this shows the extension's behaviour with data, not the data);`,
		"- thinking off, and `high` where the model has it.",
		"",
		"Prices come from Pi's catalog; where it has no cache-write price the sweep uses the input price, except on OpenRouter. The OpenRouter rows are not the list of models Keeper times there: that follows the cache-write prices providers.dev publishes.",
		"",
		"Each request is built by pi's own adapter for the model's API, with a system prompt, one tool and one user message, and passes through the extension as Pi sends it. Its answer reads the cached prompt and writes a little, reporting the 1-hour share of the write where pi's adapter reports one (Anthropic Messages, Bedrock). Keep-warm is on for 2 hours. \"Kept warm\" means the extension owns the idle period (Pi's own idle warming is told to stop) and builds one capped refresh checked at the `onPayload`/transport boundary (this synthetic sweep throws at the transport without issuing HTTP; real mock-fetch send checks including zstd decode, `redirect: \"error\"`, and account-tag verification live in `tests/direct-codex-ws-hybrid.test.ts`, `tests/direct-codex-sse.test.ts` and `tests/adapter-replay.test.ts`); \"Stopped\" means the extension declined the period for lifetime safety and told Pi's own idle warmer to stop too (neither warms, and no unproven countdown is shown); \"Pi\" means it is left to Pi's own warming and the extension sends nothing; where Pi would time its refreshes by another tier's lifetime than the cache in use (`PI_CACHE_RETENTION` names the tier Pi times by, the extension may ask for the other), the reason ends in what `/cache-keeper` says of it, and Pi's own warming is told to stop too.",
		"",
		"## Transport & conditional coverage notes (V3 vs Pi)",
		"",
		"- **Bedrock Converse (`bedrock-converse-stream`):** disabled across Keep-warm, Cached compaction, and Compact before expiry — Pi 1.11.0 rejects custom `options.fetch` before `onPayload` on all 215/215 models, and the SDK exposes no per-attempt veto before signed dispatch. `piApiToReadingsApi` maps it to V3 `converse` and `mayDispatch` enforces explicit `reading.apis` membership so non-Converse or omitted-`apis` entries never falsely approve.",
		"- **Direct Codex (`openai-codex-responses`):** Pi's turns stay on the transport Pi chooses, a WebSocket by default. Keep-warm, Cached compaction, and Compact before expiry each send one SSE `POST` to `https://chatgpt.com/backend-api/codex/responses`, and only after an ordinary turn whose whole request, account and terminal receipt Keeper verified (`src/codex-turn.ts`, `src/codex-sse.ts`). Nothing is sent with another address, an overridden provider, a `previous_response_id`, a changed account or request, or after a redirect or a missing receipt. The sweep verifies each turn over the default WebSocket; real sessions on every transport, and each refusal, run in `tests/direct-codex-ws-hybrid.test.ts`.",
		"- **Radius (`pi-messages`):** disabled — Pi posts a relay envelope with no mapped V3 provider.",
		"- **Provimux Codex (`provimux-codex-responses`):** gateway-only pinned path (`keeper-pin` over `provimux:bridge:v5`) when the gateway vouches for it and pins Responses on the answering account.",
		"",
		"## Totals",
		"",
		"| Retention, model data | Combinations | Kept warm (lifetimes) | Stopped (Pi stopped) | Left to Pi |",
		"| --- | --- | --- | --- | --- |",
	);
	for (const setup of SETUPS) {
		const list = outcomes.filter((o) => o.retention === setup[0] && o.data === setup[1]);
		const t = sum(list);
		push(
			`| ${setupLabel(setup)} | ${n(list.length)} | ${n(t.warm)} (${t.lifetimes.join(", ") || "none"}) | ${n(t.stoppedCount)} | ${n(t.piCount)} |`,
		);
	}
	const total = sum(outcomes);
	push(
		`| all | ${n(outcomes.length)} | ${n(total.warm)} | ${n(total.stoppedCount)} | ${n(total.piCount)} |`,
		"",
		"A period the extension keeps warm always sends its refresh: where the model's prices make one refresh cost at least as much as the cache miss it would avoid (a cached read priced like an uncached one, or no discount at all), the period is left to Pi (*refresh costs a miss*) unless a lifetime safety check stops warming first.",
		"",
	);
	const pushReasonTable = (title: string, subset: Outcome[]) => {
		push(
			`## ${title}`,
			"",
			`| Reason (as \`/cache-keeper\` says it) | ${SETUPS.map(setupLabel).join(" | ")} | All |`,
			`| --- | ${SETUPS.map(() => "---").join(" | ")} | --- |`,
		);
		const reasons = new Map<string, Outcome[]>();
		for (const o of subset)
			reasons.set(reasonOf(o.reason ?? ""), [...(reasons.get(reasonOf(o.reason ?? "")) ?? []), o]);
		for (const [reason, list] of [...reasons].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
			const per = SETUPS.map(([r, d]) => n(list.filter((o) => o.retention === r && o.data === d).length));
			push(`| ${reason} (*${shortOf(reason)}*) | ${per.join(" | ")} | ${n(list.length)} |`);
		}
		push("");
	};
	pushReasonTable(
		"Stopped (Pi stopped), by reason",
		outcomes.filter((x) => !x.owned && x.stopped),
	);
	pushReasonTable(
		"Left to Pi, by reason",
		outcomes.filter((x) => !x.owned && !x.stopped),
	);
	push(
		"## Per provider and API",
		"",
		"Counted in model setups: each model once with thinking off, and once more with thinking on where it has thinking. *Warm* is kept warm by the extension, at the lifetimes given; *stopped* is declined for lifetime safety with Pi's idle warmer stopped too; *Pi* is left to Pi, with the reasons in the short form of the tables above.",
		"",
		`| Provider | API | Models | ${SETUPS.map(setupLabel).join(" | ")} |`,
		`| --- | --- | --- | ${SETUPS.map(() => "---").join(" | ")} |`,
	);
	const groups = new Map<string, Outcome[]>();
	for (const o of outcomes)
		groups.set(`${o.provider}\u0000${o.api}`, [...(groups.get(`${o.provider}\u0000${o.api}`) ?? []), o]);
	for (const [group, list] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
		const [provider, api] = group.split("\u0000");
		const cells = SETUPS.map(([r, d]) => {
			const t = sum(list.filter((o) => o.retention === r && o.data === d));
			const warm = t.warm ? `warm ${t.warm} (${t.lifetimes.join(", ")})` : "";
			const stopped = formatBucket("stopped", t.stopped);
			const pi = formatBucket("Pi", t.pi);
			return [warm, stopped, pi].filter(Boolean).join(" · ");
		});
		push(`| ${provider} | ${api} | ${new Set(list.map((o) => o.id)).size} | ${cells.join(" | ")} |`);
	}
	push("");
	routesSection(push);
	return lines.join("\n");
}

// The two routes whose tiers last otherwise than their names suggest, in a section of their own.
function routesSection(push: (...l: string[]) => number) {
	const setups: [Retention, Data][] = Object.keys(ROUTES).flatMap((route) =>
		(["short", "long"] as const).map((r): [Retention, Data] => [r, route as Data]),
	);
	const label = ([r, d]: [Retention, Data]) => `${r}, ${d}`;
	const extra = outcomes.filter((o) => o.data in ROUTES);
	const routeApis = [...new Set(extra.map((o) => o.api))].sort();
	push(
		"## Routes whose tiers last otherwise",
		"",
		`The ${n(extra.length)} combinations across the ${routeApis.length} APIs the extension re-sends (${routeApis.map((a) => `\`${a}\``).join(", ")}; on every other API a period is Pi's whatever the data) on two more routes, with the lifetimes providers.dev would publish for them (the only ones counted with): *short tier 1 h* (${ROUTES["short tier 1 h"].short} s and ${n(ROUTES["short tier 1 h"].long)} s, as a subscription login serves Claude; its answers report the 1-hour write for any marker) and *long tier 30 min* (${ROUTES["long tier 30 min"].short} s and ${n(ROUTES["long tier 30 min"].long)} s; its answers report the bucket the markers name). A request's lifetime is the one a marker states, else the route's for the tier asked; a write bucket an answer reports is evidence of a lifetime, and a period is kept warm only where it agrees (otherwise warming is stopped and Pi's idle warmer is told to stop too, even when thinking is enabled or prices are missing).`,
		"",
		"| Retention, route | Combinations | Kept warm (lifetimes) | Stopped (Pi stopped) | Left to Pi |",
		"| --- | --- | --- | --- | --- |",
	);
	for (const setup of setups) {
		const list = extra.filter((o) => o.retention === setup[0] && o.data === setup[1]);
		const t = sum(list);
		push(
			`| ${label(setup)} | ${n(list.length)} | ${n(t.warm)} (${t.lifetimes.join(", ") || "none"}) | ${n(t.stoppedCount)} | ${n(t.piCount)} |`,
		);
	}
	push("", `| API | ${setups.map(label).join(" | ")} |`, `| --- | ${setups.map(() => "---").join(" | ")} |`);
	for (const api of routeApis) {
		const cells = setups.map(([r, d]) => {
			const t = sum(extra.filter((o) => o.api === api && o.retention === r && o.data === d));
			const warm = t.warm ? `warm ${t.warm} (${t.lifetimes.join(", ")})` : "";
			const stopped = formatBucket("stopped", t.stopped);
			const pi = formatBucket("Pi", t.pi);
			return [warm, stopped, pi].filter(Boolean).join(" · ");
		});
		push(`| ${api} | ${cells.join(" | ")} |`);
	}
	push("");
}

test(`the coverage document (docs/keep-warm-coverage.md) is the one this sweep writes (\`${REGENERATE}\` writes it again)`, () => {
	const written = coverageDocument();
	if (process.env.CACHE_KEEPER_MATRIX === "update") writeFileSync(COVERAGE, written);
	assert.ok(existsSync(COVERAGE), `docs/keep-warm-coverage.md is missing: ${REGENERATE}`);
	assert.equal(
		readFileSync(COVERAGE, "utf8"),
		written,
		`docs/keep-warm-coverage.md is out of date (another pi version, or the extension changed): ${REGENERATE}`,
	);
});

// The table "Which sessions it keeps warm" (docs/keep-warm.md), row by row, against the sweep.
test("the table of who keeps a session warm (docs/keep-warm.md) holds for the models it names, and points to the coverage document", () => {
	const readme = readFileSync(new URL("../docs/keep-warm.md", import.meta.url), "utf8");
	assert.match(readme, /\| Provider and request \| Who keeps it warm \|/);
	assert.match(readme, /\[docs\/keep-warm-coverage\.md\]\(keep-warm-coverage\.md\)/);
	const where = (f: (o: Outcome) => boolean) => {
		const list = main.filter(f);
		assert.ok(list.length > 0);
		return list;
	};
	const tierLifetime = (o: Outcome) => (o.retention === "long" ? 3600 : 300);
	const withData = (o: Outcome) => o.data === "providers.dev";
	// Claude on the Anthropic API, with providers.dev's lifetimes: the tier's (1 hour, 5 minutes with short); Pi with
	// budget-based thinking. Without them: Pi (a refresh is paid, and no price is published).
	for (const o of where((x) => x.provider === "anthropic")) {
		if (o.owned) assert.equal(o.lifetime, tierLifetime(o), o.key);
		else
			assert.match(
				o.reason ?? "",
				withData(o)
					? /^the request turns thinking on \(thinking: \{ type: "enabled" \} with a budget of \d+ tokens\)/
					: /^(the cache lifetime is unknown|providers\.dev publishes no complete price|no providers\.dev entry serves the request|the request turns thinking on)/,
				o.key,
			);
		assert.ok(!o.owned || withData(o), o.key);
	}
	// Kimi K3 on Moonshot's API: providers.dev's lifetime for the tier; without data, Pi (its answers report no write).
	for (const o of where(
		(x) => (x.provider === "moonshotai" || x.provider === "moonshotai-cn") && x.id.startsWith("kimi-k3"),
	)) {
		assert.equal(o.owned, withData(o), o.key);
		if (o.owned) assert.equal(o.lifetime, tierLifetime(o), o.key);
	}
	// GPT-5.6 and later on OpenAI's own API: with data, the tier's lifetime as the sweep publishes it, under the option
	// the request states (5 minutes under its 30m, the hour under its 12h: stated-lifetime.ts). System-first requests
	// among them carry no second lifetime: this extension adds no breakpoint of its own. Without data, Pi: no lifetime is
	// assumed for OpenAI.
	for (const o of where(
		(x) => x.provider === "openai" && x.api === "openai-responses" && /^gpt-(5\.([6-9])|[6-9]|daybreak)/.test(x.id),
	)) {
		if (!withData(o)) assert.equal(o.reason, "the cache lifetime is unknown", o.key);
		else assert.ok(o.owned && o.lifetime === tierLifetime(o), o.key);
	}
	// Azure OpenAI Responses, Mistral and Google's formats: with data, its lifetime (the sweep's 5 minutes), else Pi.
	const added = [
		"azure-openai-responses",
		"mistral-conversations",
		"google-generative-ai",
		"google-vertex",
		"google-interactions",
	];
	for (const o of where((x) => added.includes(x.api))) {
		assert.ok(!o.owned || withData(o), o.key);
		if (o.owned) assert.equal(o.lifetime, 300, o.key);
	}
	assert.ok(main.some((x) => added.includes(x.api) && x.owned));
	// Amazon Bedrock, pi-messages and every other API without a proven cap: Pi.
	for (const o of where((x) => !Object.hasOwn(API_CAPS, x.api))) assert.ok(!o.owned, o.key);
	// Direct Codex after a verified turn on Pi's default WebSocket: kept warm with data, else Pi. Its requests state no
	// longer cache, so the default lifetime counts under both settings.
	for (const o of where((x) => x.api === "openai-codex-responses")) {
		assert.equal(o.owned, withData(o), o.key);
		if (o.owned) assert.equal(o.lifetime, 300, o.key);
	}
	// Every API re-sent has a positive witness in the matrix; Bedrock and pi-messages have zero owned rows.
	for (const api of Object.keys(API_CAPS)) {
		assert.ok(
			main.some((x) => x.api === api && x.owned) || api === "google-interactions",
			`expected positive witness on ${api}`,
		);
	}
	assert.deepEqual(
		main.filter((x) => (x.api === "bedrock-converse-stream" || x.api === "pi-messages") && x.owned).map((x) => x.key),
		[],
	);
	// Without providers.dev data nothing is kept warm: a refresh is paid, and neither its price nor the miss it avoids is
	// published (not even where the request states the hour and the answer reports writing it).
	assert.deepEqual(
		main.filter((x) => !withData(x) && x.owned).map((x) => x.key),
		[],
	);
	for (const o of where((x) => !withData(x) && !x.owned)) assert.ok(o.reason, o.key);
});
