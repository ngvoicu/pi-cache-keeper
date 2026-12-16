import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { isPlainObject, type Payload } from "./cached-request.ts";
import { cacheInstructions } from "./cache-sites.ts";

const OUTPUT_LIMIT_KEYS = ["max_tokens", "max_output_tokens", "max_completion_tokens"] as const;

/**
 * The APIs whose requests the extension re-sends: for each, pi 1.5.2's own adapter was checked (tests/replay-adapters
 * test drives it) to build the output limit of a refresh in one of OUTPUT_LIMIT_KEYS at the top level of the payload,
 * the key the captured request carries it in:
 * - anthropic-messages: `max_tokens`, always;
 * - openai-completions: `max_tokens` or `max_completion_tokens`, as the model's compat says;
 * - openai-responses: `max_output_tokens`, at least 16, when the model's compat supports it (else the captured request
 *   has no limit, and the period is left to Pi).
 * Every other API (Bedrock's `inferenceConfig.maxTokens`, Mistral's `maxTokens`, Gemini's `config.maxOutputTokens`,
 * Codex without a limit, …) is left to Pi's own warming: a refresh there could generate a full answer.
 */
/**
 * The refresh limit each re-sent API was proven to build for a one-token answer: the most a refresh payload may carry.
 * A payload with a higher limit, or none in a known key, never leaves (see `limitWithinCap`).
 */
export const REFRESH_LIMITS: Readonly<Record<string, number>> = {
	"anthropic-messages": 1,
	"openai-completions": 1,
	"openai-responses": 16,
};
export const REPLAYABLE_APIS: ReadonlySet<string> = new Set(Object.keys(REFRESH_LIMITS));

/** The key the captured request carries its output limit in, or undefined when it has none the extension knows. */
export function outputLimitKey(payload: Payload): string | undefined {
	return OUTPUT_LIMIT_KEYS.find((key) => typeof payload[key] === "number");
}

/**
 * Whether a refresh payload for `api` carries its output limit in a known key, every known key at most the API's proven
 * refresh limit; else why not.
 */
export function limitWithinCap(api: string, payload: Payload): { ok: true } | { reason: string } {
	const cap = REFRESH_LIMITS[api];
	if (cap === undefined) return { reason: `this API's requests are not re-sent by the extension (${api})` };
	const keys = OUTPUT_LIMIT_KEYS.filter((key) => key in payload);
	if (keys.length === 0)
		return { reason: "the refresh carries no output limit the extension knows, so it could generate a full answer" };
	for (const key of keys) {
		const value = payload[key];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > cap) {
			return {
				reason: `the refresh would ask for up to ${String(value)} output tokens (${key}), above the ${cap} a refresh of ${api} may`,
			};
		}
	}
	return { ok: true };
}

/** The APIs whose requests are in OpenAI's formats (Responses, Chat Completions). */
const OPENAI_FORMAT_APIS: ReadonlySet<string> = new Set([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

/**
 * The cache tier a payload shows it was sent for, or undefined where it does not show one: Anthropic's `cache_control`
 * (`ttl: "1h"` long, none short), OpenAI-style `prompt_cache_retention: "24h"` and Kimi's `prompt_cache_options.ttl:
 * "1h"` (long).
 * A request in OpenAI's formats always shows one, as its cache markers read (`requestCache`): one that asks for no
 * longer cache asks for the provider's default, the short tier. Pi's retention setting is not what such a request asked
 * for: an adapter that sends no lifetime (Pi's ChatGPT sign-in, a proxy's own API on the Responses format, a Chat
 * Completions provider without a longer cache) asks for none. A provider's own API is read as OpenAI's format where its
 * payload is: an `input` list or a `prompt_cache_key`. Which tier another value names (`prompt_cache_options.ttl:
 * "12h"`) is the route's data, not this reading: the profile of the option with that value (shown.ts's `profileOf`),
 * which route-reader.ts asks first, else the route's long option (`longTtl`) as `requestCache` reads it.
 */
export function payloadTier(api: string, payload: Payload, longTtl?: string): "short" | "long" | undefined {
	if (api === "anthropic-messages") {
		let found: "short" | "long" | undefined;
		// The system blocks, the messages and their blocks, the tool definitions (cache-sites.ts), not the request itself.
		for (const { key, value: control, scope } of cacheInstructions(payload)) {
			if (key === "cache_control" && scope !== "request" && isPlainObject(control))
				found = control.ttl === "1h" ? "long" : (found ?? "short");
		}
		return found;
	}
	const options = payload.prompt_cache_options;
	if (OPENAI_FORMAT_APIS.has(api) || Array.isArray(payload.input) || typeof payload.prompt_cache_key === "string")
		return requestCache(payload, longTtl).tier;
	if (payload.prompt_cache_retention === "24h" || (isPlainObject(options) && options.ttl === "1h")) return "long";
	return undefined;
}

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
/** "30m", "1h", "12h", "300s" in milliseconds; null for a lifetime written otherwise. */
export function ttlMs(value: unknown): number | null {
	const match = typeof value === "string" ? /^(\d+)(s|m|h)$/.exec(value) : null;
	if (!match) return null;
	return Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"];
}

/** One cache marker found in a request: the tier it asks for, where it says, and the lifetime it states, if any. */
export interface CacheMarker {
	/** Where it sits, as a path: `cache_control`, `system[0].cache_control`, `prompt_cache_options.ttl` … */
	at: string;
	/** The tier it asks for; absent for a marker that states only a lifetime (an OpenAI breakpoint with its own `ttl`). */
	tier?: "short" | "long";
	/** The lifetime it states, in milliseconds. */
	ms?: number;
	/**
	 * True when the marker states no lifetime (Anthropic's `cache_control` without `ttl`): it carries none, so the route's
	 * default holds (providers.dev's row 16, read where the route is known). The footer shows the tier for it. The
	 * ownership rules take that default as the format's: where the route's lifetime differs from it, an answer's reported
	 * write tier has to confirm the route's (see whyNotOwned).
	 */
	implied?: true;
}

/**
 * What a request asks the provider's cache for, read from every cache marker in the payload as it was sent, where its
 * provider reads one (cache-sites.ts: the request, its messages and their blocks, the tool definitions' own fields;
 * never a tool's schema or a tool call's arguments); never from a setting:
 * - Anthropic's `cache_control` (top level, system blocks, tools, message content): without `ttl` it asks for the
 *   default cache (the route's default, providers.dev's); `ttl: "5m"` the short tier; `ttl: "1h"` the extended cache.
 * - OpenAI's `prompt_cache_retention`: `"24h"` is the extended cache (also Kimi's long option), `"in_memory"` the
 *   default; `prompt_cache_options.ttl` (OpenAI's explicit mode, Kimi's 1-hour option as `"1h"`): the route's long
 *   option (`longTtl`, `"12h"` on OpenAI's Responses; else `"1h"`) is the extended cache, any other duration the default
 *   cache with that lifetime; a `prompt_cache_breakpoint` with its own `ttl` states a lifetime for a part of the request.
 * A request with no marker at all asks for the provider's default (automatic) cache: tier `short`. A `cache_control`
 * whose `type` is not `"ephemeral"`, or an option or breakpoint with a `mode` other than `"implicit"` or `"explicit"`,
 * is a marker the extension does not read, with or without a `ttl`.
 * `unreadable` names a marker written in a way the extension does not read; `mixed` says the markers ask for different
 * tiers or state different lifetimes. Either way the request is not one the extension keeps warm.
 */
/** The cache modes OpenAI's explicit prompt cache and Kimi's option are known to take; absent is fine. */
const knownMode = (mode: unknown) => mode === undefined || mode === "implicit" || mode === "explicit";

type RequestCacheRead = { tier: "short" | "long"; markers: CacheMarker[]; unreadable?: string; mixed: boolean };
export function requestCache(payload: Payload, longTtl = "1h"): RequestCacheRead {
	const markers: CacheMarker[] = [];
	let unreadable: string | undefined;
	const bad = (at: string, value: unknown) => (unreadable ??= `${at}: ${JSON.stringify(value)}`);
	// Only where the provider reads one (cache-sites.ts): never inside a tool's schema or a tool call's arguments.
	for (const { key, value: field, at } of cacheInstructions(payload)) {
		if (key === "cache_control") {
			if (!isPlainObject(field) || field.type !== "ephemeral") bad(at, field);
			// No lifetime stated: the route's default (providers.dev's row 16), which this reading does not know.
			else if (field.ttl === undefined) markers.push({ at, tier: "short", implied: true });
			else if (field.ttl === "5m") markers.push({ at, tier: "short", ms: 300_000 });
			else if (field.ttl === "1h") markers.push({ at, tier: "long", ms: 3_600_000 });
			else bad(at, field);
		} else if (key === "prompt_cache_breakpoint") {
			if (!isPlainObject(field) || !knownMode(field.mode)) bad(at, field);
			else if (field.ttl !== undefined) {
				const ms = ttlMs(field.ttl);
				if (ms === null) bad(at, field);
				else markers.push({ at, ms });
			}
		} else if (key === "prompt_cache_retention") {
			if (field === "24h") markers.push({ at, tier: "long" });
			else if (field === "in_memory") markers.push({ at, tier: "short" });
			else if (field !== undefined && field !== null) bad(at, field);
		} else if (key === "prompt_cache_options") {
			if (!isPlainObject(field)) {
				if (field !== undefined && field !== null) bad(at, field);
			} else if (!knownMode(field.mode)) bad(at, field);
			else if (field.ttl !== undefined) {
				const ms = ttlMs(field.ttl);
				if (ms === null) bad(at, field);
				else markers.push({ at: `${at}.ttl`, tier: field.ttl === longTtl ? "long" : "short", ms });
			}
		}
	}
	const tiers = new Set(markers.flatMap((m) => (m.tier ? [m.tier] : [])));
	const lifetimes = new Set(markers.flatMap((m) => (m.ms === undefined ? [] : [m.ms])));
	const tier = tiers.has("long") && !tiers.has("short") ? "long" : "short";
	return { tier, markers, ...(unreadable ? { unreadable } : {}), mixed: tiers.size > 1 || lifetimes.size > 1 };
}

const THINKING_LEVELS: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const level = (value: unknown): ThinkingLevel =>
	typeof value === "string" && THINKING_LEVELS.has(value) ? (value as ThinkingLevel) : "off";

/**
 * The thinking level a refresh is built with, read from the captured payload as it was sent rather than from Pi's state
 * at some moment. Only the output limit is taken from what the adapter builds (the rest is the captured payload), and
 * the absolute cap stands behind it; where the payload shows no level, "off", which builds the smallest limit.
 * - anthropic-messages: `thinking.type` "adaptive" with `output_config.effort`; "disabled" or none is off (a budget,
 *   `thinking.type: "enabled"`, is never re-sent: see canReplay);
 * - openai-completions: `reasoning_effort`;
 * - openai-responses: `reasoning.effort`.
 */
export function payloadThinking(api: string, payload: Payload): ThinkingLevel {
	if (api === "anthropic-messages") {
		const thinking = payload.thinking;
		const config = payload.output_config;
		return isPlainObject(thinking) && thinking.type === "adaptive" && isPlainObject(config)
			? level(config.effort)
			: "off";
	}
	if (api === "openai-completions") return level(payload.reasoning_effort);
	if (api === "openai-responses") return isPlainObject(payload.reasoning) ? level(payload.reasoning.effort) : "off";
	return "off";
}

/** A warm-up that read less than this share of its prompt from the cache wrote it again instead, so warming stops. */
export const MIN_WARM_CACHED_SHARE = 0.9;

/**
 * How long before expiry the extension refreshes the cache. Pi's own warming refreshes at 90% of the lifetime (at least
 * 10 s before expiry), so the extension goes later and only acts once Pi has stopped, but still before compacting
 * before expiry (`compactLeadMs`), which is the fallback when a warm-up is not possible.
 */
export function warmLeadMs(lifetimeMs: number, compactLeadMs: number): number {
	return Math.max(compactLeadMs + 5_000, Math.floor(lifetimeMs * 0.05));
}

/**
 * Whether a cache expiring at `expiresAt` would cool before the keep-warm window ends: `keepWarmMinutes` after Pi
 * went idle at `idleSince`. Once a refresh carries the cache past the window, it is left to expire (or compacted).
 */
export function wantsWarm(expiresAt: number, idleSince: number, keepWarmMinutes: number): boolean {
	return keepWarmMinutes > 0 && expiresAt < idleSince + keepWarmMinutes * 60_000;
}

/**
 * Whether the captured request can be re-sent with a one-token output cap and still read its cache entry. Anthropic's
 * budget-based thinking (`thinking.type: "enabled"`) needs a budget below max_tokens, and Anthropic keys the message
 * cache on that budget; Pi's own warming skips these requests for the same reason. Adaptive thinking is fine.
 */
export function canReplay(captured: Payload): boolean {
	return whyNotReplayable(captured) === undefined;
}

/**
 * Why `canReplay` says no, by what the request carries, for any provider: `thinking: { type: "enabled" }` (Claude's
 * budget-based thinking; on Chat Completions DeepSeek, GLM, Kimi K2, MiMo and others with thinking on).
 */
export function whyNotReplayable(captured: Payload): string | undefined {
	const thinking = captured.thinking;
	if (!(isPlainObject(thinking) && thinking.type === "enabled")) return undefined;
	const budget =
		typeof thinking.budget_tokens === "number" ? ` with a budget of ${thinking.budget_tokens} tokens` : "";
	return `the request turns thinking on (thinking: { type: "enabled" }${budget}), which a refresh capped at one output token cannot re-send as it was`;
}

/**
 * The warm-up payload: the captured request exactly as it was sent, with only its output limit taken from `params`,
 * which the provider built for maxTokens 1 (some APIs raise that to their minimum). Whether that limit may leave is the
 * last gate's check (limitWithinCap), not this one's.
 */
export function warmPayload(params: unknown, captured: Payload): { payload: Payload } | { reason: string } {
	if (!isPlainObject(params)) return { reason: "the provider payload is not an object" };
	const payload: Payload = { ...captured };
	for (const key of OUTPUT_LIMIT_KEYS) {
		if (key in params) payload[key] = params[key];
		else delete payload[key];
	}
	return { payload };
}

/** The share of a response's prompt that was read from the cache. */
export function cachedShare(usage: { input: number; cacheRead: number; cacheWrite: number }): number {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return prompt > 0 ? usage.cacheRead / prompt : 0;
}

/** Without prices the budget cannot be counted in money: at most this many refreshes per idle period. */
export const MAX_UNPRICED_REFRESHES = 10;

/**
 * An idle period's limit, fixed at its start from the gate's quote for the period's request (dispatch.ts): as many
 * refreshes as one cache miss pays for (`refreshLimit`: the miss's cost ÷ a refresh's expected cost), and a tenth of the
 * context in cache writes reported by them (`writeLimit`, tokens). Neither depends on what the ledger books. `refreshCost`
 * and `missCost` are the quote's figures, said beside it. `priced` false (no quote: no prices) is a period the extension
 * does not take; `warmBudget` builds one from Pi's prices for the texts that describe a model before any period.
 */
export interface WarmBudget {
	priced: boolean;
	/** Counted in refreshes because a cache price of the model (read or write) is not published, though it has other prices. */
	readPriceUnknown?: true;
	refreshCost: number;
	missCost: number;
	refreshLimit: number;
	writeLimit: number;
}

function price(
	model: Model<Api>,
	tokens: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>,
): number {
	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...tokens,
	};
	return calculateCost(model, usage).total;
}

export function warmBudget(model: Model<Api>, promptTokens: number, readPriceUnknown = false): WarmBudget {
	if (!model.cost)
		return {
			priced: false,
			refreshCost: 0,
			missCost: 0,
			refreshLimit: MAX_UNPRICED_REFRESHES,
			writeLimit: promptTokens / 10,
		};
	// A cache price nobody publishes is not free: no dollar budget is built on it.
	if (readPriceUnknown && hasPrices(model))
		return {
			priced: false,
			readPriceUnknown: true,
			refreshCost: 0,
			missCost: 0,
			refreshLimit: MAX_UNPRICED_REFRESHES,
			writeLimit: promptTokens / 10,
		};
	const hit = price(model, { cacheRead: promptTokens });
	// At the rates for the request's size, as Pi prices it: a price tier above a number of input tokens replaces the base.
	const rates = ratesFor(model, promptTokens);
	const miss = price(model, rates.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens });
	const priced = promptTokens > 0 && hasPrices(model);
	const refreshCost = price(model, { cacheRead: promptTokens, output: 1 });
	const missCost = Math.max(0, miss - hit);
	return {
		priced,
		refreshCost,
		missCost,
		refreshLimit: priced
			? refreshCost > 0 && missCost > refreshCost
				? Math.floor(missCost / refreshCost)
				: 0
			: MAX_UNPRICED_REFRESHES,
		writeLimit: promptTokens / 10,
	};
}

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type TieredCost = Rates & { tiers?: (Rates & { inputTokensAbove: number })[] };

/** The rates Pi prices a request of this many input tokens at (calculateCost): the highest tier it passes, else the base. */
function ratesFor(model: Model<Api>, inputTokens: number): Rates {
	const cost = model.cost as TieredCost;
	let rates: Rates = cost;
	let matched = -1;
	for (const tier of cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
			rates = tier;
			matched = tier.inputTokensAbove;
		}
	}
	return rates;
}

/**
 * Whether the model has any price, in its base rates or in any price tier; without one, the budget counts refreshes
 * instead of money.
 */
export function hasPrices(model: Model<Api>): boolean {
	if (!model.cost) return false;
	const cost = model.cost as TieredCost;
	const paid = (r: Rates) => r.input > 0 || r.output > 0 || r.cacheRead > 0 || r.cacheWrite > 0;
	return paid(cost) || (cost.tiers ?? []).some(paid);
}

/**
 * What the extension's refreshes did in one idle period (from one real answer to the next): how many went out, the
 * cache-write tokens they reported (the token rule), and what they cost as the ledger estimates it at providers.dev's
 * published prices (display only; `unknown` once one refresh's cost could not be estimated).
 */
export interface WarmSpending {
	spent: number;
	unknown?: true;
	refreshes: number;
	written: number;
}

/** The gate: another refresh may go out while both the refresh count and the reported writes are under their limits. */
export function gateAllows(budget: WarmBudget, spending: WarmSpending): boolean {
	return spending.refreshes < budget.refreshLimit && spending.written < budget.writeLimit;
}

/**
 * Whether a refresh can pay for itself at all: one cache miss must pay for at least one refresh at the quote. Where it
 * does not, the extension does not take the period: Pi's own warming decides it.
 */
export function refreshCanPay(budget: WarmBudget): boolean {
	return budget.refreshLimit >= 1;
}

/** Whether the period's refreshes reached a limit: warming ends ("budget"), whatever the last refresh's outcome. */
export function budgetReached(budget: WarmBudget, spending: WarmSpending): boolean {
	return !gateAllows(budget, spending);
}

/** "$0.14", "$2.07", "$0.0031": enough digits to compare a refresh with a miss. */
export function formatUsd(amount: number): string {
	if (amount === 0) return "$0";
	return amount >= 0.1 ? `$${amount.toFixed(2)}` : `$${Number(amount.toPrecision(2))}`;
}

/** The ledger's estimate, as the texts say it: "$0.08 spent (estimated at providers.dev's published prices)". */
export function estimatedText(spending: Pick<WarmSpending, "spent" | "unknown">): string {
	return spending.unknown
		? "cost unknown (a refresh reported no usage, or a price it needs is not published)"
		: `${formatUsd(spending.spent)} spent (estimated at providers.dev's published prices)`;
}

/** The amounts as the footer, /cache-keeper and the log say them: "2 of 23 refreshes, $0.08 spent (estimated ...), a miss costs $0.96". */
export function spendingText(budget: WarmBudget, spending: WarmSpending): string {
	return `${spending.refreshes} of ${budget.refreshLimit} refreshes, ${estimatedText(spending)}, a miss costs ${formatUsd(budget.missCost)}`;
}

/** The idle period's limit, in words (the settings, /cache-keeper, the README). */
export const WARM_LIMIT_RULE =
	"at the idle period's start it counts how many refreshes one cache miss pays for (the miss's cost divided by a refresh's expected cost, at providers.dev's prices for the request) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier";

/** The rule as the settings and /cache-keeper say it. */
export function keepWarmRule(
	minutes: number,
	priced: boolean,
	readPriceUnknown = false,
	gatewayRule = false,
	stopped = false,
): string {
	if (minutes <= 0) return "off";
	const why = gatewayRule
		? "the gateway says a payload rule set up for its account can change a request's cache settings, so how long the cache lasts and what a refresh or a miss costs are not known"
		: readPriceUnknown
			? "providers.dev publishes no cache-read or cache-write price for this model, so what a refresh or a miss costs is unknown"
			: "providers.dev publishes no price for this model, so the cost of a miss is unknown";
	const action = gatewayRule ? " and stops idle warming" : stopped ? "" : " and leaves keeping it warm to Pi";
	const cap = priced ? WARM_LIMIT_RULE : `sends none for this model${action} (${why})`;
	return `re-sends your last request with a one-token answer shortly before the cache expires, for up to ${keepWarmLabel(minutes)} after Pi goes idle; ${cap}`;
}

/** "off", "30 min", "1 h", "1.5 h". */
export function keepWarmLabel(minutes: number): string {
	if (minutes <= 0) return "off";
	return minutes < 60 ? `${minutes} min` : `${Number((minutes / 60).toFixed(1))} h`;
}
