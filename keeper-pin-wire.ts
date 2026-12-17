/**
 * The guarded dispatch's types and outcome, and pure eligibility, cache-term, HTTP refusal, receipt, and
 * summary-digest helpers for Provimux guarded Claude Messages (`POST /v1/provimux/keeper/messages`,
 * `v8.1.15-pmx.2`). The request itself (pin header, target, headers, body) is in `keeper-pin-request.ts`.
 */
import { createHash } from "node:crypto";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { GatewayCapabilities, ModelRouteView, ProvimuxBridgeClient } from "./bridge-client.ts";
import { cacheSites } from "./cache-sites.ts";
import { isPlainObject, type Payload } from "./cached-request.ts";
import type { Quote } from "./dispatch.ts";
import { isValidKeeperMarker, KEEPER_PIN_HEADER } from "./keeper-pin-request.ts";
import * as R from "./readings/index.ts";
import { canonical, type ProvenAnswer } from "./state-types.ts";

export const KEEPER_PIN_REFUSAL_TYPE = "provimux_keeper_pin_refused" as const;
export const KEEPER_RECEIPT_FIELD = "provimux_account" as const;
/** The billing mode the gateway stamps beside the account ("included", "usage_credits", or null: not known). */
export const KEEPER_BILLING_FIELD = "provimux_billing_mode" as const;

const VALID_SERVICE_TIERS = new Set(["auto", "standard_only", "fast"]);

export type KeeperPinErrorCode =
	| "unregistered"
	| "permit_reused"
	| "invalid_target"
	| "invalid_body"
	| "invalid_headers"
	| "ineligible"
	| "redirect_blocked"
	| "duplicate_summary";

export class KeeperPinError extends Error {
	readonly code: KeeperPinErrorCode;
	constructor(code: KeeperPinErrorCode, message: string) {
		super(message);
		this.name = "KeeperPinError";
		this.code = code;
	}
}

export type KeeperEligibility =
	| { readonly mode: "none" }
	| { readonly mode: "unpinned_responses" }
	| {
			readonly mode: "guarded_messages";
			readonly ok: true;
			readonly keeperMessagesUrl: string;
			readonly proven: ProvenAnswer & { readonly entry: R.Ref };
	  }
	| { readonly mode: "guarded_messages"; readonly ok: false; readonly reason: string };

export interface KeeperHttpRefusal {
	readonly status: 412 | 400;
	readonly zeroCost: boolean;
	readonly kind: "pin_refused_412" | "pin_rejected_400";
	readonly message: string;
}

export interface SummaryAttemptInput {
	readonly sessionId: string;
	readonly branchEntries: readonly SessionEntry[];
	readonly preparation: {
		readonly firstKeptEntryId: string;
		readonly isSplitTurn: boolean;
		readonly previousSummary?: string;
		readonly messagesToSummarize: readonly unknown[];
		readonly turnPrefixMessages: readonly unknown[];
	};
	readonly instruction: string;
	readonly customInstructions?: string;
}
export interface KeeperReceiptSnapshot {
	readonly marker: string | null;
	/** `provimux_billing_mode` on `message_stop`; null where none was stamped (an older gateway, or not known). */
	readonly billingMode: string | null;
	readonly stopCount: number;
	readonly invalidated: boolean;
	readonly errorEvent?: string;
}
export interface GuardedOutcome {
	readonly mode: "guarded_messages";
	readonly registered: boolean;
	readonly sent: boolean;
	readonly blockedCode?: KeeperPinErrorCode;
	readonly blockedReason?: string;
	readonly httpRefusal?: KeeperHttpRefusal;
	readonly redirectBlocked: boolean;
	readonly pinHeader?: string;
	readonly marker?: string;
	readonly quote?: Quote;
	readonly receipt: KeeperReceiptSnapshot;
	readonly duplicateBlockedCount: number;
}
export interface SummaryReservation {
	readonly key: string;
	markSent(): void;
	releaseUnsent(): void;
}
export interface GuardedDispatchOptions {
	readonly model: Model<Api>;
	readonly sessionId?: string;
	readonly baseFetch?: typeof fetch;
	readonly beforeSend: (body: Payload) => { ok: true; quote: Quote } | { ok: false; reason: string };
	readonly reservation?: SummaryReservation;
	readonly existingOnProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>;
}
export interface GuardedDispatchHandle {
	readonly fetch: typeof fetch;
	readonly onProviderStreamEvent: (data: unknown, model: Model<Api>) => void | Promise<void>;
	register(): boolean;
	release(): void;
	outcome(): GuardedOutcome;
	verifyReceipt(
		response: Pick<AssistantMessage, "stopReason" | "errorMessage"> | undefined,
		aborted: boolean,
	): { ok: true; marker: string } | { ok: false; reason: string };
}

/** Summarize a non-success `GuardedOutcome` for `warm-settle.ts` and `compact.ts` settlement. */
export function describeGuardedFailure(
	outcome: GuardedOutcome | undefined,
	kind: "refresh" | "summary",
): { kind: "zero_cost" | "refusal" | "redirect"; reason: string } | undefined {
	if (!outcome) return undefined;
	if (outcome.blockedReason && !outcome.sent) return { kind: "zero_cost", reason: outcome.blockedReason };
	if (outcome.httpRefusal?.zeroCost) return { kind: "zero_cost", reason: outcome.httpRefusal.message };
	if (outcome.httpRefusal) return { kind: "refusal", reason: outcome.httpRefusal.message };
	if (outcome.redirectBlocked) {
		return { kind: "redirect", reason: `guarded keeper ${kind} was redirected (blocked)` };
	}
	return undefined;
}

/** True when a send failed because it was redirected (the guarded fetch refuses every redirect). */
export function isRedirectRejection(error: unknown): boolean {
	if (error instanceof KeeperPinError) return error.code === "redirect_blocked";
	if (!(error instanceof Error)) return false;
	const cause = (error as { cause?: unknown }).cause;
	return /redirect/i.test(error.message) || (cause instanceof Error && /redirect/i.test(cause.message));
}

const modelBaseOf = (ref: string): string => ref.slice(ref.lastIndexOf("/") + 1);

/**
 * Verify `route` is a single-model route matching `proven` (never a pooled or multi-model alias).
 * Mirrors `provimux_expected.go:40` (pooled/multi-model aliases emit `expected: null`) and rejects
 * multi-entry `answered` lists or divergent physical model names across rows.
 */
export function isSingleModelRoute(
	route: ModelRouteView | undefined,
	proven: Pick<ProvenAnswer, "account" | "entry">,
): { ok: true } | { ok: false; reason: string } {
	if (!isValidKeeperMarker(proven.account)) {
		return { ok: false, reason: "the latest answer's account marker is not a valid keeper-pin marker" };
	}
	if (!proven.entry || !R.isRef(proven.entry)) {
		return {
			ok: false,
			reason: "the latest answer named its account but no providers.dev entry, so its price is not known",
		};
	}
	if (!route || route.accounts.length === 0) {
		return { ok: false, reason: "the gateway lists no accounts for the model, so keeper-pin cannot verify it" };
	}
	const own = route.accounts.filter((listed) => listed.forecast?.account === proven.account);
	if (own.length !== 1 || !own[0]!.forecast) {
		return { ok: false, reason: "the account that answered is not uniquely listed for this model" };
	}
	const forecast = own[0]!.forecast;
	if (forecast.expected === null) {
		return {
			ok: false,
			reason:
				"this Provimux model is a pooled or multi-model alias (no single expected entry), so keeper-pin refuses it",
		};
	}
	if (forecast.expected !== proven.entry) {
		return {
			ok: false,
			reason: "the answering entry differs from the route's single expected entry (remapped or multi-model alias)",
		};
	}
	if (forecast.answered.some((ref) => ref !== proven.entry)) {
		return {
			ok: false,
			reason: "the answering account served multiple entries under this model (pooled or multi-model alias)",
		};
	}
	const models = new Set<string>([modelBaseOf(proven.entry)]);
	for (const listed of route.accounts) {
		const rowForecast = listed.forecast;
		if (!rowForecast) continue;
		if (rowForecast.expected) models.add(modelBaseOf(rowForecast.expected));
		for (const ref of rowForecast.answered) models.add(modelBaseOf(ref));
	}
	if (models.size > 1) {
		return {
			ok: false,
			reason: "this Provimux route spans multiple models (multi-model alias), so keeper-pin refuses it",
		};
	}
	return { ok: true };
}

/** Determine keeper fetch mode and fail-closed guarded eligibility for a model. */
export function checkGuardedEligibility(
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	bridge: Pick<ProvimuxBridgeClient, "providerId" | "isRebindPending" | "getCapabilities" | "getModelRoute">,
	proven: ProvenAnswer | undefined,
): KeeperEligibility {
	if (bridge.providerId() !== model.provider) return { mode: "none" };
	if (model.api === "openai-responses") return { mode: "unpinned_responses" };
	if (model.api !== "anthropic-messages") return { mode: "none" };
	if (bridge.isRebindPending()) {
		return {
			mode: "guarded_messages",
			ok: false,
			reason: "the Provimux bridge is still settling startup authentication (rebind pending)",
		};
	}
	const capabilities: GatewayCapabilities | undefined = bridge.getCapabilities();
	if (!capabilities || !capabilities.keeperPinSupported || !capabilities.keeperMessagesUrl) return { mode: "none" };
	if (!proven) {
		return {
			mode: "guarded_messages",
			ok: false,
			reason: "no confirmed ordinary Provimux answer establishes a keeper pin for this model",
		};
	}
	const single = isSingleModelRoute(bridge.getModelRoute(model.id), proven);
	if (!single.ok) return { mode: "guarded_messages", ok: false, reason: single.reason };
	return {
		mode: "guarded_messages",
		ok: true,
		keeperMessagesUrl: capabilities.keeperMessagesUrl,
		proven: proven as ProvenAnswer & { readonly entry: R.Ref },
	};
}

const quoteExpectedTtl = (quote: Pick<Quote, "lifetime">): R.ClaudeTtl | null => {
	if (quote.lifetime.value === "1h") return "1h";
	if (quote.lifetime.value === "5m") return "5m";
	if (quote.lifetime.seconds !== null && quote.lifetime.seconds > 300) return "1h";
	if (quote.lifetime.seconds === 300) return "5m";
	return null;
};

/**
 * Derive `cache` for `X-Provimux-Keeper-Pin` from `block_ttls`, outgoing provider-recognized
 * `cache_control` breakpoints, and the approved quote (`provimux_keeper_pin.go:274-286`).
 */
export function deriveKeeperPinCache(
	proven: Pick<ProvenAnswer, "receipt">,
	body: Payload,
	quote: Pick<Quote, "lifetime">,
): { ok: true; cache: R.ClaudeTtl | null } | { ok: false; reason: string } {
	if (
		body.service_tier !== undefined &&
		(typeof body.service_tier !== "string" || !VALID_SERVICE_TIERS.has(body.service_tier))
	) {
		return { ok: false, reason: "unsupported service_tier on guarded keeper request" };
	}
	const bodyTtls = new Set<R.ClaudeTtl>();
	let bodyExplicit = false;
	let bodyCount = 0;
	for (const { node } of cacheSites(body)) {
		if (!Object.hasOwn(node, "cache_control")) continue;
		const cacheControl = node.cache_control;
		if (!isPlainObject(cacheControl) || cacheControl.type !== "ephemeral") {
			return { ok: false, reason: "unreadable cache_control marker on guarded keeper request" };
		}
		if (cacheControl.scope !== undefined && cacheControl.scope !== "global") {
			return { ok: false, reason: "unsupported cache_control scope on guarded keeper request" };
		}
		if (cacheControl.ttl === undefined) {
			bodyTtls.add("5m");
		} else if (R.isClaudeTtl(cacheControl.ttl)) {
			bodyTtls.add(cacheControl.ttl);
			bodyExplicit = true;
		} else {
			return { ok: false, reason: "unsupported cache_control ttl on guarded keeper request" };
		}
		bodyCount++;
	}
	if (bodyTtls.size > 1) return { ok: false, reason: "mixed cache lifetimes on guarded keeper request" };

	let receiptTtl: R.ClaudeTtl | null = null;
	const blockTtls = proven.receipt.block_ttls;
	if (blockTtls !== null) {
		if (blockTtls.length === 0) {
			return { ok: false, reason: "the ordinary answer carried no cache breakpoint on the wire" };
		}
		const seen = new Set<R.ClaudeTtl>();
		for (const item of blockTtls) {
			if (!R.isClaudeTtl(item)) {
				return { ok: false, reason: "the ordinary answer carried an unreadable cache breakpoint TTL" };
			}
			seen.add(item);
		}
		if (seen.size > 1) return { ok: false, reason: "the ordinary answer carried mixed cache lifetimes" };
		receiptTtl = [...seen][0]!;
	}

	const quoteTtl = quoteExpectedTtl(quote);
	if (bodyExplicit) {
		const bodyTtl = [...bodyTtls][0]!;
		if (receiptTtl !== null && receiptTtl !== bodyTtl) {
			return {
				ok: false,
				reason: `outgoing cache TTL (${bodyTtl}) differs from the ordinary answer's wire TTL (${receiptTtl})`,
			};
		}
		if (quoteTtl !== null && quoteTtl !== bodyTtl) {
			return {
				ok: false,
				reason: `quoted cache lifetime (${quoteTtl}) differs from outgoing cache TTL (${bodyTtl})`,
			};
		}
		return { ok: true, cache: bodyTtl };
	}
	if (receiptTtl !== null) {
		if (quoteTtl !== null && quoteTtl !== receiptTtl) {
			return {
				ok: false,
				reason: `quoted cache lifetime (${quoteTtl}) differs from the ordinary answer's wire TTL (${receiptTtl})`,
			};
		}
		return { ok: true, cache: receiptTtl };
	}
	if (bodyCount > 0) {
		if (quoteTtl === "1h") return { ok: true, cache: "1h" };
		if (quoteTtl === "5m") return { ok: true, cache: null };
		return { ok: false, reason: "unknown cache retention evidence for guarded keeper pin" };
	}
	return { ok: false, reason: "the request carries no cache_control breakpoint to pin" };
}

/** Classify HTTP `412` / `400` responses; only the gateway's exact pre-attempt errors certify zero cost. */
export function classifyKeeperHttpError(
	status: number,
	bodyText: string,
): { refusal: boolean; zeroCost: boolean; kind: "pin_refused_412" | "pin_rejected_400" | "other"; message: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		parsed = undefined;
	}
	const errorObject =
		isPlainObject(parsed) && parsed.type === "error" && isPlainObject(parsed.error) ? parsed.error : undefined;
	const errorType = typeof errorObject?.type === "string" ? errorObject.type : undefined;
	const errorMessage =
		typeof errorObject?.message === "string" && errorObject.message ? errorObject.message : undefined;
	if (status === 412) {
		if (errorType === KEEPER_PIN_REFUSAL_TYPE) {
			return {
				refusal: true,
				zeroCost: true,
				kind: "pin_refused_412",
				message: errorMessage ?? "The requested account cannot serve this conversation.",
			};
		}
		return {
			refusal: false,
			zeroCost: false,
			kind: "other",
			message: "HTTP 412 without reserved provimux_keeper_pin_refused error type",
		};
	}
	if (status === 400) {
		const isPinHeaderError =
			errorType === "invalid_request_error" && Boolean(errorMessage?.includes(KEEPER_PIN_HEADER));
		return {
			refusal: true,
			zeroCost: isPinHeaderError,
			kind: "pin_rejected_400",
			message: errorMessage ?? "HTTP 400 rejected on guarded keeper route",
		};
	}
	return { refusal: false, zeroCost: false, kind: "other", message: errorMessage ?? `HTTP ${status}` };
}

/** Read verified `provimux_account` receipt from a completed non-streaming Claude Message JSON object. */
export function extractMessageReceipt(message: unknown): string | null {
	if (!isPlainObject(message) || !Object.hasOwn(message, KEEPER_RECEIPT_FIELD)) return null;
	const value = message[KEEPER_RECEIPT_FIELD];
	return isValidKeeperMarker(value) ? value : null;
}

const normalizePart = (item: unknown): unknown => {
	if (!isPlainObject(item)) return item ?? null;
	if (item.type === "text") return { type: "text", text: item.text ?? "" };
	if (item.type === "thinking") return { type: "thinking", thinking: item.thinking ?? "" };
	if (item.type === "toolCall" || item.type === "tool_use") {
		return { type: "toolCall", name: item.name ?? "", arguments: item.arguments ?? item.input ?? {} };
	}
	if (item.type === "image") return { type: "image", mimeType: item.mimeType ?? null, data: item.data ?? null };
	return { type: item.type ?? "unknown", text: item.text ?? null };
};

const normalizeContent = (value: unknown): unknown => {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return value ?? null;
	return value.map((item) => normalizePart(item));
};

const normalizeMessage = (message: unknown): unknown => {
	if (!isPlainObject(message)) return message ?? null;
	return {
		role: message.role ?? null,
		...(message.role === "toolResult"
			? { toolName: message.toolName ?? null, isError: Boolean(message.isError) }
			: {}),
		content: normalizeContent(message.content),
	};
};

/**
 * Compute a session-level deduplication digest across `session_before_compact` hooks (`keeper-pin.md`).
 * Excludes custom/trace entries, trigger identity, attempt/request IDs, timestamps, transport values,
 * and the account/model picked for an attempt.
 */
export function summaryAttemptKey(input: SummaryAttemptInput): string {
	const nonTraceIds = input.branchEntries.filter((entry) => entry.type !== "custom").map((entry) => entry.id);
	return createHash("sha256")
		.update(
			canonical({
				sessionId: input.sessionId,
				branchLeaf: nonTraceIds.at(-1) ?? null,
				branchIds: nonTraceIds,
				firstKeptEntryId: input.preparation.firstKeptEntryId,
				isSplitTurn: input.preparation.isSplitTurn,
				previousSummary: input.preparation.previousSummary ?? "",
				messages: input.preparation.messagesToSummarize.map(normalizeMessage),
				prefix: input.preparation.turnPrefixMessages.map(normalizeMessage),
				instruction: input.instruction,
				customInstructions: input.customInstructions?.trim() ?? "",
			}),
		)
		.digest("hex");
}
