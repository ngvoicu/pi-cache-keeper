/**
 * Compacting before the prompt cache expires (`compactBeforeExpiry`): what each Pi format lets this extension check,
 * and the one rule the status lines, the trigger and the send all decide by (`evaluateCompactBeforeExpiry`). Pure: no
 * model or provider decides anything here and nothing is read; expiry-facts.ts gathers the facts.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { KeeperPinFormat } from "./bridge-contract.ts";
import { isImportedSource, type ProfileSource } from "./readings/index.ts";

/** What a Pi format lets a cached summary rely on. */
export interface AdapterCapability {
	/** Top-level key of the message array in the payload `before_provider_request` sees. */
	readonly prefixKey: "messages" | "input";
	/** What an answer's usage proves: the lifetime it wrote ("tier"), or only that the cache was used ("use"). */
	readonly wire: "tier" | "use";
	/** `tool_choice: "none"` leaves this format's cached prefix intact. */
	readonly toolChoiceNone: boolean;
	/** The highest effort a summary sent before expiry asks for; undefined: the session's effort. */
	readonly effortCap: "low" | undefined;
	/**
	 * The keeper-pin format Provimux holds a summary of this format to the answer's account with, at the moment it is
	 * sent (Claude Messages as always; OpenAI Responses where the gateway lists it); null: Provimux has none for it.
	 */
	readonly pinFormat: KeeperPinFormat | null;
}

/**
 * The formats whose requests go through `options.fetch`, so the gate checks a summary at the moment it is sent, and
 * whose message array is the cached prefix a summary repeats. The others are left out on purpose, each for the reason
 * `UNSENT` gives, until it can be checked.
 */
export const ADAPTERS: Readonly<Record<string, AdapterCapability>> = Object.freeze({
	"anthropic-messages": {
		prefixKey: "messages",
		wire: "tier",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: "messages",
	},
	"openai-responses": {
		prefixKey: "input",
		wire: "use",
		toolChoiceNone: true,
		effortCap: "low",
		pinFormat: "responses",
	},
	"azure-openai-responses": {
		prefixKey: "input",
		wire: "use",
		toolChoiceNone: true,
		effortCap: "low",
		pinFormat: null,
	},
	"openai-completions": {
		prefixKey: "messages",
		wire: "use",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: null,
	},
});

/** The capability row of a Pi format, or undefined where it has none. */
export const adapterOf = (api: string): AdapterCapability | undefined =>
	Object.hasOwn(ADAPTERS, api) ? ADAPTERS[api] : undefined;

const NO_PREFIX = "carry no message array a summary could repeat exactly as it was sent";
/** Why a format without a capability row gets no summary of this extension's: what its requests do instead. */
const UNSENT: Readonly<Record<string, string>> = Object.freeze({
	"openai-codex-responses":
		"go over a WebSocket, which the gate can't check at the moment they are sent, and whether a summary sent over HTTP reads the cache a WebSocket turn wrote is unmeasured",
	"provimux-codex-responses":
		"go through pi-provimux's own stream handler, which the gate can't check at the moment they are sent, and the gateway has no keeper-pin to hold a Responses summary to the answer's account",
	"google-generative-ai": NO_PREFIX,
	"google-vertex": NO_PREFIX,
	"google-interactions": NO_PREFIX,
	"mistral-conversations": NO_PREFIX,
	"pi-messages": NO_PREFIX,
	"bedrock-converse-stream":
		"leave through the AWS SDK, which takes no custom fetch: the gate can't check them at the moment they are sent",
});

export const unsentApi = (api: string): string =>
	api === "claude-bridge"
		? "a summary through pi-claude-bridge can't be checked by the gate at the moment it is sent, so this extension doesn't send one"
		: `its requests (${api}) ${Object.hasOwn(UNSENT, api) ? UNSENT[api] : "can't be checked by the gate at the moment they are sent"}, so this extension sends none`;

export const NO_ANSWER = "no answer of this model since the last compaction";
export const OTHER_ANSWER = "the latest answer on this branch is another model's";
export const NO_REQUEST = "no request since the session started or compacted, or since the model or branch changed";
export const EXPIRED = "the prompt cache has expired";
export const NOT_CACHED = "the last request did not use the prompt cache";
export const NO_CACHED_ANSWER =
	"no answer of this model used the prompt cache since the session started or compacted, or since the model or branch changed, so which cache is alive is not known";
export const LIFETIME_CHANGED =
	"the cache lifetime providers.dev publishes for this request changed after the last answer wrote the cache, so when that cache expires is not known";

/**
 * Why a format without a send-time pin is not compacted before expiry through Provimux: pi-provimux reads the gateway's
 * accounts when Pi starts, and only a pin makes the gateway refuse a summary whose account or rewrite moved (Claude
 * Messages; OpenAI Responses where the gateway lists its keeper-pin). Manual /compact is not affected.
 */
export const unpinnedGateway = (api: string): string =>
	`Provimux has no send-time pin for ${api} requests, so a change of account or cache rewrite in the gateway since Pi started would reach a summary unseen`;
const UNUSED = "the last answer neither read nor wrote the prompt cache, so no cache of this conversation is known";
const KEEP_WARM =
	"keep-warm is still keeping this cache warm; compacting before expiry waits until warming ends or is stopped";

/** A model's answer as the cache rules read it. */
export interface AnswerRead {
	readonly own: boolean;
	readonly at: number;
	readonly usage: { readonly cacheRead: number; readonly cacheWrite: number; readonly cacheWrite1h?: number };
}

/**
 * The latest answer on the branch since the last compaction, and the latest answer of `model` there that wrote to the
 * cache with no other model's answer after it (`wrote`). A failed request that used no cache may not have reached it,
 * so it is skipped.
 */
export function answersSince(
	entries: readonly SessionEntry[],
	model: Pick<Model<Api>, "provider" | "id">,
): { latest?: AnswerRead; wrote?: AnswerRead } {
	let latest: AnswerRead | undefined;
	let wrote: AnswerRead | undefined;
	for (const entry of entries) {
		if (entry.type === "compaction") latest = wrote = undefined;
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const { usage, stopReason } = entry.message;
			if ((stopReason === "error" || stopReason === "aborted") && usage.cacheRead + usage.cacheWrite === 0) continue;
			const own = entry.message.provider === model.provider && entry.message.model === model.id;
			latest = { own, at: entry.message.timestamp, usage };
			if (!own) wrote = undefined;
			else if (usage.cacheWrite > 0) wrote = latest;
		}
	}
	return { latest, wrote };
}

/** What the latest answer since the last compaction shows of the cache: on "use" formats, all an answer can show. */
export type CacheUse = "none" | "other model" | "unused" | "used";
export function cacheUse(entries: readonly SessionEntry[], model: Pick<Model<Api>, "provider" | "id">): CacheUse {
	const { latest } = answersSince(entries, model);
	if (!latest) return "none";
	if (!latest.own) return "other model";
	return latest.usage.cacheRead + latest.usage.cacheWrite > 0 ? "used" : "unused";
}
const USE_REASONS: Record<CacheUse, string | undefined> = {
	none: NO_ANSWER,
	"other model": OTHER_ANSWER,
	unused: UNUSED,
	used: undefined,
};

/** The lifetime providers.dev publishes for the request, with the evidence it rests on. */
export interface PublishedLifetime {
	readonly seconds: number | null;
	readonly source: ProfileSource | null;
	readonly hitRate: number | null;
}

/**
 * Everything the rule reads, each as the reason it fails where it does (undefined: it holds). Gathered alike for the
 * status, the trigger and the send (expiry-facts.ts).
 */
export interface ExpiryFacts {
	/** `compactBeforeExpiry` in effect. */
	readonly on: boolean;
	/** A setting keeps it off: Pi's automatic compaction, or model data. */
	readonly settingBlock?: string;
	/** The model in use, as `provider/id`, and its Pi format. */
	readonly model?: { readonly key: string; readonly api: string };
	/** The model is served through the Provimux gateway (pi-provimux's provider). */
	readonly viaGateway: boolean;
	/**
	 * Through the gateway: a summary of the model's format is held to the answer's account at send (keeper-pin), Claude
	 * Messages as always, OpenAI Responses while the gateway lists its pin.
	 */
	readonly gatewayPin: boolean;
	/** The route keeps it off for good: a registered stream handler, a gateway pool, an unknown gateway rewrite. */
	readonly routeBlock?: string;
	readonly lifetime: PublishedLifetime;
	/** The tier rule: why the latest answer does not confirm the lifetime (cache-state.ts's `expiryEvidence`). */
	readonly tierEvidence?: string;
	/** The use rule ("use" formats): what the latest answer shows of the cache. */
	readonly cacheUse: CacheUse;
	/**
	 * The use rule: why the cache is not known to last the lifetime it was written with: no answer that used it since the
	 * model or branch changed, or a lifetime published, or asked by a later request, that differs from it.
	 */
	readonly cacheUnknown?: string;
	/**
	 * The use rule: a summary this extension timed on this route earlier in the session read nothing from the cache, so the
	 * published lifetime did not hold here (expiry-miss.ts); none is timed there again in this session.
	 */
	readonly missed?: string;
	/** Any other refusal the gate gives a summary on this route now (one entry, its price, its limits). */
	readonly gateRefusal?: string;
	/** Why the cached request cannot be repeated now: none captured, not cached, expiry unknown or passed. */
	readonly request?: string;
	/** Why the context does not qualify: size unknown, or under `minContextTokens`. */
	readonly context?: string;
	/** A price tier boundary near the summary's size (the gate's `summaryTier`). */
	readonly tierSpan?: string;
	/** This extension keeps the cache warm now. */
	readonly keepWarm: boolean;
	/** The route's billing is included in a plan: for the wording only, never to allow or refuse. */
	readonly included: boolean;
}

export type ExpiryVerdict =
	| { readonly kind: "off" }
	| { readonly kind: "blocked"; readonly scope: "setting" | "route"; readonly reason: string; readonly model?: string }
	| {
			readonly kind: "waiting";
			readonly cause: "answer" | "request" | "context" | "keep-warm";
			readonly reason: string;
			readonly model: string;
	  }
	| {
			readonly kind: "available";
			readonly model: string;
			readonly rule: "tier" | "use";
			readonly caveats: readonly string[];
	  };

/** Why there is no published lifetime to time a summary by (none, or 0 seconds), or undefined where there is one. */
function noLifetime({ seconds }: PublishedLifetime): string | undefined {
	if (seconds === null) return "providers.dev publishes no cache lifetime for this request";
	if (!(seconds > 0)) return "providers.dev publishes a cache lifetime of 0 seconds for this request";
	return undefined;
}

/** Where a published lifetime comes from, as a caveat says it: informative only, never a reason to allow or refuse. */
function sourceWords(source: ProfileSource | null): string {
	if (source === "measured") return "measured by providers.dev";
	if (source === "provider-docs") return "from the provider's documentation";
	if (isImportedSource(source)) return `imported from ${source}, not checked`;
	return "stated by providers.dev";
}

const spanText = (seconds: number) =>
	seconds % 3600 === 0 ? `${seconds / 3600} h` : seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;

/**
 * The caveat of a lifetime a "use" format relies on: the published lifetime and where it comes from; neither it nor the
 * pooled reuse rate is a guarantee.
 */
export function lifetimeCaveat(seconds: number, source: ProfileSource | null, hitRate: number | null): string {
	const span = spanText(seconds);
	const rate =
		hitRate === null
			? "providers.dev publishes no reuse rate for this connection."
			: `In providers.dev checks up to that age the cache was reused ${Math.round(hitRate * 100)}% of the time. That figure covers all ages up to ${span}, not the last seconds.`;
	return `Compacting before expiry on this connection relies on the cache lifetime providers.dev publishes, ${span} (${sourceWords(source)}). ${rate} Neither a published lifetime nor a 100% rate guarantees that the cache is still there when the summary is sent; if it is gone, the summary is billed as uncached input, and no further summary is timed on this route in this session.`;
}

export const QUOTA_WARNING =
	"Billed on a plan as of the last answer, this spends plan quota rather than money, and saves no money: one summary request about the size of your context each time the session sits idle to the edge of the cache lifetime, including sessions you never come back to. That billing is not guaranteed for the summary: the provider can move the account to usage credits while Pi is idle, and only an answer shows how a request was billed.";

/** What to say beside a route's status: the published lifetime's caveat on "use" formats, the quota on a plan. */
export function caveatsOf(facts: Pick<ExpiryFacts, "model" | "lifetime" | "included">): string[] {
	const caveats: string[] = [];
	const { seconds, source, hitRate } = facts.lifetime;
	if (facts.model && adapterOf(facts.model.api)?.wire === "use" && !noLifetime(facts.lifetime))
		caveats.push(lifetimeCaveat(seconds as number, source, hitRate));
	if (facts.included) caveats.push(QUOTA_WARNING);
	return caveats;
}

/**
 * The one rule: whether this extension compacts before the cache expires here, and else why not. Permanent blockers
 * (settings, then the route) come before what waits on the next answer, the request, the context or keep-warm:
 * 1. a send-time gate (a capability row, no registered handler; through Provimux, a send-time pin for the format) and
 *    the route's binding (no pool, known rewrites);
 * 2. a published lifetime above zero for the request, whatever its source (measured, documented or imported: the source
 *    is said, never a reason), then the evidence of reuse: the answer confirms the lifetime written (the "tier" rule);
 *    on "use" formats, whose answers show only the cache's use, an answer that used the cache with the lifetime it was
 *    written with, and no summary timed earlier in the session on this route that read nothing from the cache (the
 *    "use" rule). No reuse rate is a floor: a pooled rate is not the chance of reuse at the edge;
 * 3. the gate's other checks and the cached request (captured, cached, expiry known and ahead);
 * 4. the context's size and price tiers, then keep-warm, which holds the timing while it warms.
 * The billing mode is never read to allow or refuse.
 */
export function evaluateCompactBeforeExpiry(facts: ExpiryFacts): ExpiryVerdict {
	if (!facts.on) return { kind: "off" };
	if (facts.settingBlock) return { kind: "blocked", scope: "setting", reason: facts.settingBlock };
	if (!facts.model) return { kind: "blocked", scope: "route", reason: "no model is selected" };
	const { key: model, api } = facts.model;
	const blocked = (reason: string): ExpiryVerdict => ({ kind: "blocked", scope: "route", reason, model });
	const waiting = (cause: "answer" | "request" | "context", reason: string): ExpiryVerdict => ({
		kind: "waiting",
		cause,
		reason,
		model,
	});
	const adapter = adapterOf(api);
	if (!adapter) return blocked(unsentApi(api).replace(/, so this extension .*$/, ""));
	if (facts.viaGateway && !facts.gatewayPin) return blocked(unpinnedGateway(api));
	if (facts.routeBlock) return blocked(facts.routeBlock);
	// Missing or zero never times a summary, on either wire.
	const none = noLifetime(facts.lifetime);
	if (none) return blocked(none);
	const useRule = adapter.wire === "use";
	if (useRule) {
		if (facts.missed) return blocked(facts.missed);
		const unused = USE_REASONS[facts.cacheUse] ?? facts.cacheUnknown;
		if (unused) return waiting("answer", unused);
	} else if (facts.tierEvidence) return waiting("answer", facts.tierEvidence);
	if (facts.gateRefusal) return blocked(facts.gateRefusal);
	if (facts.request) return waiting("request", facts.request);
	if (facts.context) return waiting("context", facts.context);
	if (facts.tierSpan) return waiting("context", facts.tierSpan);
	if (facts.keepWarm) return { kind: "waiting", cause: "keep-warm", reason: KEEP_WARM, model };
	return { kind: "available", model, rule: useRule ? "use" : "tier", caveats: caveatsOf(facts) };
}

/** Why a verdict stops the trigger and the send, or undefined where they go on: keep-warm's wait is the timer's. */
export function whyNot(verdict: ExpiryVerdict): string | undefined {
	if (verdict.kind === "off") return "compactBeforeExpiry is off";
	if (verdict.kind === "available" || (verdict.kind === "waiting" && verdict.cause === "keep-warm")) return undefined;
	return verdict.reason;
}

const EFFORT_RANK: Readonly<Record<ThinkingLevel, number>> = {
	off: 0,
	minimal: 1,
	low: 2,
	medium: 3,
	high: 4,
	xhigh: 5,
	max: 6,
};

/**
 * The effort a summary asks for: the session's, capped at `cap` only where the capped effort travels after the cached
 * prefix (`afterPrefix`: the captured request carried its effort in a trailing `configuration_update` item, so a lower
 * effort leaves the prefix as it was). The caller passes `cap` only for a summary sent before expiry.
 */
export function summaryEffort(
	level: ThinkingLevel,
	cap: "low" | undefined,
	afterPrefix: boolean,
): Exclude<ThinkingLevel, "off"> | undefined {
	if (level === "off") return undefined;
	return cap && afterPrefix && EFFORT_RANK[level] > EFFORT_RANK[cap] ? cap : level;
}

/** Whether a captured request's message array ends with its effort in a `configuration_update` item. */
export function effortAfterPrefix(items: unknown): boolean {
	const last = Array.isArray(items) ? items[items.length - 1] : undefined;
	return typeof last === "object" && last !== null && (last as { type?: unknown }).type === "configuration_update";
}
