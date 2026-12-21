/**
 * Shared state interfaces, text constants, and pure helper utilities for `pi-cache-keeper`.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { PeriodBilling } from "./billing-watch.ts";
import type { CacheView, PeriodClock } from "./cache-clock.ts";
import { isPlainObject, type CachedPrefix, type Payload } from "./cached-request.ts";
import { REFUSED, type DispatchInput, type Quote } from "./dispatch.ts";
import { warmLeadMs, type requestCache, type WarmBudget, type WarmSpending } from "./keep-warm.ts";
import type { Upstream } from "./models-overrides.ts";
import type * as R from "./readings/index.ts";
import type { WithoutHit } from "./runtime.ts";
import type { DataSource, TimerContext, TraceUsage, WarmStop } from "./trace.ts";
import type { WarmPhase } from "./warm-period.ts";

export interface CapturedRequest {
	transcript: AgentMessage[];
	payload?: Payload;
	model: Model<Api>;
	at: number;
	answeredAt?: number;
	tier: "short" | "long";
	cache?: ReturnType<typeof requestCache>;
	sentSeq?: number;
	answeredSeq?: number;
	resent?: boolean;
	/** The lifetime providers.dev published when its answer settled (expiry-facts.ts's `publishedLifetime`). */
	settledLifetime?: number | null;
}

export interface RouteReport {
	at: number;
	seq: number;
	key: string;
	identity: string;
	upstreams: Upstream[];
}

export interface NamedAnswer {
	entry: string | null;
	upstreams: Upstream[];
	billingMode?: string | null;
	receipt?: R.AnsweredAttempt;
}

/** Proven protocol-3 ordinary answer state exposed for guarded Provimux sends (`keeper-pin.ts`) as well as gating. */
export interface ProvenAnswer {
	readonly modelKey: string;
	readonly account: string;
	readonly entry: R.Ref | null;
	readonly billingMode: string | null;
	readonly receipt: R.AnsweredAttempt;
	readonly completedAt: string;
	readonly upstreams: Upstream[];
}

export interface WarmPeriod {
	answeredAt?: number;
	idleSince: number;
	notOwned?: string;
	notOwnedLabel?: string;
	model?: string;
	taken: boolean;
	/** Declined at start due to unknown/unconfirmed/contradicted lifetime or `adds: null`: keep Pi's warmer stopped. */
	safetyDeclined?: boolean;
	clock?: PeriodClock;
	since: number;
	logged?: TimerContext;
	handedOver?: "evidence" | "let go";
	request?: CapturedRequest;
	budget?: WarmBudget;
	quote?: Quote;
	spending: WarmSpending;
	warm: WarmPhase;
	readonly ended?: { stop: WarmStop; reason: string };
	onAtStart: boolean;
	doneFor?: number;
	busyFor?: number;
	seen: string | null;
	stopped?: { id: string; at: number };
	fixed?: { model: string; tier: "short" | "long"; requested: "short" | "long"; adds: Record<string, string> };
	/** The billing the period's timed sends check (billing-watch.ts). */
	billing?: PeriodBilling;
}

export interface CachedPath {
	request: CapturedRequest;
	prefix?: CachedPrefix;
	trailing: AgentMessage[];
	cache: CacheView;
}

export type Handed = { stop?: WarmStop; reason: string; handedOver?: "evidence" | "let go" };

export interface Asked {
	tokens?: number;
	request?: { payload?: Payload; tier: "short" | "long" };
	lifetime?: string;
	billingMode?: string | null;
}

export interface DataSummary {
	source: DataSource;
	models: number;
	dataset: string | undefined;
	downloaded: boolean;
	providers: string[];
	matchChanged: boolean;
	current?: string;
}

export interface QuoteAsk {
	model: Model<Api>;
	request?: { payload?: Payload; model?: Model<Api> };
	size: number;
	served?: Upstream[];
	expected?: DispatchInput["expected"];
	budget?: DispatchInput["budget"];
	evidence?: DispatchInput["evidence"];
	receipt?: R.AnsweredAttempt;
	/** A send this extension's timer makes (a refresh, a compaction before expiry): checked for a change of billing. */
	timed?: true;
}

export const STATUS_KEY = "cache-keeper";
export const CARD_TYPE = "cache-keeper";
export const REFRESH_LINE_TYPE = "cache-keeper-refresh";
export const ANSWER_ROUTE_TYPE = "cache-keeper-answered";
export const BRIDGE_API = "claude-bridge";
export const EXPIRY_LEAD_MS = 20_000;
export const MIN_OWNED_LIFETIME_MS = 60_000;
export const MISSES_IN_A_ROW = 2;
export const REFRESH_HOLD_MAX_MS = 10 * 60_000;
export const RESENT_DIAGNOSTICS = new Set(["anthropic_strict_tools_fallback"]);
export const MARKERS_READ: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);
export const REQUEST_LET_GO =
	"you switched the model or the branch, or the conversation was compacted, so the extension no longer has the request to re-send";
export const REQUEST_LET_GO_LABEL = "you switched model or branch, or compacted";
export const NO_USAGE = "the refresh reported no usage, so what it cost is unknown";
export const NO_USAGE_CANCELLED = "the refresh was cancelled before it reported usage, so what it cost is unknown";
export const OUT_REASON =
	"an earlier refresh of this idle period has not settled, and only a hit it reports lets the next one go out";
export const SETTLING_REASON =
	"an earlier refresh of this model has not settled yet, and it may have missed the cache; tried again until the last safe moment";
export const PREFIX_MISMATCH = "pi-cache-keeper: request prefix differs from the cached request";
export const COMPACTION_ABORTED = "the compaction was aborted";
export const BYPASSED_SEND =
	"a paid request (a refresh or a summary) left without the gate's check at its send (its adapter did not use the transport this extension passed), so paid actions stop until your next message";
export const WINDOW_UNKNOWN = "the model's context window is unknown (providers.dev publishes none for it)";
export const MODEL_DATA_OFF_WARM =
	"model data from providers.dev is off, so this extension sends no refresh; keeping the cache warm is left to Pi";
export const CUSTOM_INSTRUCTIONS =
	"/compact was given instructions of your own, so Pi's own compaction writes the summary (this extension sends no summary request for it)";
export const OUTPUT_UNKNOWN = "the model's output limit is unknown (providers.dev publishes none for it)";
export const GATEWAY_RULE_LABEL = "the gateway may change the cache";
export const PRICE_UNKNOWN_WARM =
	"providers.dev publishes no complete price for this request (input, output, cache read and cache write), so what a refresh costs and the miss it avoids are unknown; keeping the cache warm is left to Pi";
export const EXPIRY_UNKNOWN = "the prompt cache's expiry is unknown";

export class RefreshAborted extends Error {
	constructor() {
		super("model data from providers.dev was turned off");
	}
}

export type DataStage = "not saved" | "models.json unchanged";
export class DataNotApplied extends Error {
	readonly stage: DataStage;
	constructor(stage: DataStage, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.stage = stage;
	}
}

export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isPlainObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

export const hhmm = (at: number) => new Date(at).toTimeString().slice(0, 5);

export function ifSessionAlive(action: () => void): void {
	try {
		action();
	} catch {}
}

export function traceUsage(usage: Usage, cost: number | null): TraceUsage {
	return {
		input: usage.input,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		output: usage.output,
		cost: cost ?? 0,
		...(cost === null ? { costUnknown: true as const } : {}),
	};
}

export const refreshInterval = (lifetimeMs: number) =>
	lifetimeMs > 0 ? lifetimeMs - warmLeadMs(lifetimeMs, EXPIRY_LEAD_MS) : 0;

export const lastSafeMoment = (from: number, lifetimeMs: number) =>
	from + lifetimeMs - Math.floor(warmLeadMs(lifetimeMs, EXPIRY_LEAD_MS) / 2);

export const withoutHit = (kinds: readonly WithoutHit[] | undefined): string =>
	kinds?.every((k) => k === "miss")
		? "both missed the cache"
		: kinds?.every((k) => k === "unreported")
			? "neither reported what it cost"
			: "one missed the cache, one did not report what it cost";

export function inputTokensOf(entries: SessionEntry[], model: { provider: string; id: string }): number | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "compaction") return undefined;
		if (
			entry?.type !== "message" ||
			entry.message.role !== "assistant" ||
			entry.message.provider !== model.provider ||
			entry.message.model !== model.id
		) {
			continue;
		}
		const { input, cacheRead, cacheWrite } = entry.message.usage;
		if (input + cacheRead + cacheWrite > 0) return input + cacheRead + cacheWrite;
	}
	return undefined;
}

export function lastAnswerOf(
	entries: SessionEntry[],
	model: { provider: string; id: string },
): { index: number; at: number } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
		const { provider, model: id, stopReason, timestamp } = entry.message;
		if (provider !== model.provider || id !== model.id || stopReason === "error" || stopReason === "aborted")
			continue;
		return { index: i, at: timestamp };
	}
	return undefined;
}

export function latestAnswerIsOthers(entries: SessionEntry[], key: string): boolean {
	let latest: string | undefined;
	for (const entry of entries) {
		if (entry.type === "compaction") latest = undefined;
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const { stopReason, usage, provider, model } = entry.message;
			if (stopReason === "error" || stopReason === "aborted") continue;
			latest = usage.cacheRead + usage.cacheWrite > 0 ? `${provider}/${model}` : undefined;
		}
	}
	return latest !== undefined && latest !== key;
}

export const refusalLabel = (reason: string): string =>
	reason === REFUSED.modelDataOff
		? "model data off"
		: reason.includes("explicit Codex SSE")
			? "codex SSE only"
			: reason.includes("Codex HTTP request") || reason.includes("built-in Codex provider")
				? "codex unverified"
				: reason.includes("requires provimux:bridge:")
					? "bridge mismatch"
					: reason.includes("not connected on provimux:bridge:")
						? "bridge not connected"
						: reason === REFUSED.gatewayUnconfirmed
							? "gateway unconfirmed"
							: reason.startsWith(REFUSED.accountUnpinned) || reason === REFUSED.streamUnpinned
								? "not pinned"
								: reason === REFUSED.severalAccounts ||
										reason === REFUSED.severalEntries ||
										reason === REFUSED.pool ||
										reason.includes("multi-model alias")
									? "several accounts"
									: reason.startsWith(REFUSED.routeChanged)
										? "route changed"
										: reason === REFUSED.budget
											? "budget"
											: reason.endsWith(REFUSED.fallback)
												? "fallback account"
												: reason === REFUSED.noMarker ||
														reason === REFUSED.unlisted ||
														reason === REFUSED.noRows ||
														reason === REFUSED.priority ||
														reason.includes("keeper pin") ||
														reason.includes("keeper-pin")
													? "account unknown"
													: reason === REFUSED.noEntry
														? "no entry"
														: "price unknown";

export function subscriptionReader(ctx: ExtensionContext): (model: Model<Api>) => boolean {
	const registry = ctx.modelRegistry;
	const subscriptions = new Map<string, boolean>();
	return (model: Model<Api>): boolean => {
		let subscription = subscriptions.get(model.provider);
		if (subscription === undefined) {
			subscription =
				registry.isUsingOAuth(model) && registry.getProvider(model.provider)?.auth.oauth?.isSubscription === true;
			subscriptions.set(model.provider, subscription);
		}
		return subscription;
	};
}
