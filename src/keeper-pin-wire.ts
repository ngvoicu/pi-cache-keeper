/**
 * The guarded dispatch's types and outcome, and pure cache-term, HTTP refusal, receipt, and summary-digest helpers
 * for Provimux guarded sends (`POST /v1/provimux/keeper/messages` and `/v1/provimux/keeper/responses`). Whether a
 * send goes guarded is in `keeper-pin-eligibility.ts`; the request itself (pin header, target, headers, body) is in
 * `keeper-pin-request.ts`.
 */
import { createHash } from "node:crypto";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { KeeperTurnOutcome } from "./bridge-client.ts";
import { cacheSites } from "./cache-sites.ts";
import { isPlainObject, type Payload } from "./cached-request.ts";
import { chatPinOf, MOONSHOT_PIN } from "./chat-pin.ts";
import type { Quote } from "./dispatch.ts";
import type { GuardedMode } from "./keeper-pin-eligibility.ts";
import { isPinToken, isValidKeeperMarker, KEEPER_PIN_HEADER } from "./keeper-pin-request.ts";
import * as R from "../readings/index.ts";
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
	/** `provimux_billing_mode` on `message_stop`; null where none was stamped (a gateway that stamps none, or not known). */
	readonly billingMode: string | null;
	readonly stopCount: number;
	readonly invalidated: boolean;
	readonly errorEvent?: string;
}
export interface GuardedOutcome {
	readonly mode: GuardedMode;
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
	/** A pinned Responses send: the outcome pi-provimux reported for it (its `provimux_answered_attempt` receipt). */
	readonly keeperOutcome?: KeeperTurnOutcome;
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
	/** A pinned Responses send: called once with the `keeper_paid` outcome pi-provimux reports for it. */
	readonly onKeeperOutcome?: (outcome: KeeperTurnOutcome) => void;
}

/** A send pi-provimux tracks, whose `keeper_paid` outcome settles it (`PaidGate.checkKeeperOutcome`). */
export interface TrackedKeeperSend {
	readonly outcome: () => KeeperTurnOutcome | undefined;
	readonly outcomesSupported: boolean;
	/** Pinned: settled by its receipt alone, never by the leniency an unpinned send gets. */
	readonly pinned?: boolean;
}
export interface GuardedDispatchHandle {
	readonly fetch: typeof fetch;
	readonly onProviderStreamEvent: (data: unknown, model: Model<Api>) => void | Promise<void>;
	/** A pinned Responses send, which pi-provimux tracks; undefined for Claude Messages. */
	readonly tracked?: TrackedKeeperSend;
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

/**
 * Derive `cache` for a pinned Responses request: the literal `prompt_cache_options.ttl` it carries, which the gateway
 * compares with the final request's (null where it carries no `prompt_cache_options`), held to the approved quote's
 * lifetime. The gateway names no terms for a request with `prompt_cache_retention`, a `previous_response_id`, or
 * `prompt_cache_options` other than a `ttl` alone, so each is refused here before it leaves. A Codex login
 * (`codexLogin`: pi-provimux's own stream) sends upstream no `prompt_cache_options` at all, so its pin never states a
 * lifetime, and a request that carries one is refused here rather than by the gateway.
 */
export function deriveResponsesPinCache(
	body: Payload,
	quote: Pick<Quote, "lifetime" | "operation"> & Partial<Pick<Quote, "entry">>,
	codexLogin = false,
): { ok: true; cache: string | null } | { ok: false; reason: string } {
	if (quote.operation === "chat-completions") {
		const pin = chatPinOf(quote.entry);
		const pinnable = pin.pinnable(body) && (pin !== MOONSHOT_PIN || quote.lifetime.value === "5m");
		return pinnable ? { ok: true, cache: null } : { ok: false, reason: pin.refused };
	}
	if (body.previous_response_id !== undefined)
		return { ok: false, reason: "a guarded keeper Responses request cannot continue a previous response" };
	if (body.prompt_cache_retention !== undefined)
		return { ok: false, reason: "the gateway pins no Responses request that carries prompt_cache_retention" };
	const options = body.prompt_cache_options;
	if (options === undefined) return { ok: true, cache: null };
	if (codexLogin)
		return { ok: false, reason: "a Codex login sends no prompt_cache_options upstream, so the gateway pins none" };
	const ttl = isPlainObject(options) && Object.keys(options).length === 1 ? options.ttl : undefined;
	if (!isPinToken(ttl) || ttl.trim() !== ttl)
		return { ok: false, reason: "the gateway pins a Responses request's prompt_cache_options only as a ttl alone" };
	if (quote.lifetime.value !== ttl) {
		return {
			ok: false,
			reason: `quoted cache lifetime (${quote.lifetime.value ?? "none"}) differs from the outgoing prompt_cache_options.ttl (${ttl})`,
		};
	}
	return { ok: true, cache: ttl };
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

const MAX_SUMMARY_RESERVATIONS = 512;

/**
 * The guarded summaries attempted by `summaryAttemptKey`: one in flight or sent per key, so no other hook sends the
 * same summary again. `attempts` is the profile's, so it outlives /reload; this instance's unsent reservations are
 * released when it shuts down.
 */
export class SummaryReservations {
	private readonly attempts: Map<string, "in_flight" | "sent">;
	private readonly localInFlight = new Set<string>();

	constructor(attempts: Map<string, "in_flight" | "sent">) {
		this.attempts = attempts;
	}

	has(key: string): boolean {
		return this.attempts.has(key);
	}

	acquire(key: string): { ok: true; reservation: SummaryReservation } | { ok: false } {
		if (this.attempts.has(key)) return { ok: false };
		if (this.attempts.size >= MAX_SUMMARY_RESERVATIONS) {
			for (const [oldKey, status] of this.attempts) {
				if (status === "sent") {
					this.attempts.delete(oldKey);
					break;
				}
			}
		}
		this.attempts.set(key, "in_flight");
		this.localInFlight.add(key);
		let settled = false;
		return {
			ok: true,
			reservation: {
				key,
				markSent: () => {
					settled = true;
					this.localInFlight.delete(key);
					this.attempts.set(key, "sent");
				},
				releaseUnsent: () => {
					if (settled) return;
					settled = true;
					this.localInFlight.delete(key);
					if (this.attempts.get(key) === "in_flight") this.attempts.delete(key);
				},
			},
		};
	}

	/** Release every reservation of this instance that is still in flight (`session_shutdown`). */
	releaseUnsent(): void {
		for (const key of this.localInFlight) if (this.attempts.get(key) === "in_flight") this.attempts.delete(key);
		this.localInFlight.clear();
	}
}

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
