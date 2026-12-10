/**
 * Pure wire-format, eligibility, cache-term, HTTP refusal, receipt, and summary-digest helpers
 * for Provimux guarded Claude Messages (`POST /v1/provimux/keeper/messages`, `v8.1.15-pmx.2`).
 */
import { createHash } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { GatewayCapabilities, ModelRouteView, ProvimuxBridgeClient } from "./bridge-client.ts";
import { cacheSites } from "./cache-sites.ts";
import { isPlainObject, type Payload } from "./cached-request.ts";
import type { Quote } from "./dispatch.ts";
import * as R from "./readings/index.ts";
import { canonical, type ProvenAnswer } from "./state-types.ts";

export const KEEPER_PIN_HEADER = "X-Provimux-Keeper-Pin" as const;
export const KEEPER_PIN_PATH = "/v1/provimux/keeper/messages" as const;
export const KEEPER_PIN_REFUSAL_TYPE = "provimux_keeper_pin_refused" as const;
export const KEEPER_RECEIPT_FIELD = "provimux_account" as const;
export const KEEPER_MARKER_RE = /^[as]\.[a-z2-7]{20}$/;
export const KEEPER_PIN_TARGET_RE = /\/v1\/provimux\/keeper\/messages\/?(?:[?#]|$)/;

const MAX_PIN_HEADER_LEN = 4096;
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

export interface KeeperPinQuote {
	readonly marker: string;
	readonly entry: string;
	readonly cache: R.ClaudeTtl | null;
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

/** True when `value` matches Provimux's strict `[as]\.[a-z2-7]{20}` installation marker format. */
export const isValidKeeperMarker = (value: unknown): value is string =>
	typeof value === "string" && KEEPER_MARKER_RE.test(value);

const isPrintableAscii = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
};

/** True when `value` is a non-empty bounded identity string with no control chars or outer whitespace. */
export const isValidIdentityValue = (value: string): boolean => {
	if (!value || value.trim() !== value || value.length > 512) return false;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return false;
	}
	return true;
};

const escapeSfString = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

/** Format one structured-field `X-Provimux-Keeper-Pin` header matching `keeperpin.Parse`. */
export function formatKeeperPinHeader(quote: KeeperPinQuote): string | null {
	if (!isValidKeeperMarker(quote.marker) || !quote.entry || !isPrintableAscii(quote.entry)) return null;
	if (quote.cache !== null && !R.isClaudeTtl(quote.cache)) return null;
	const cachePart = quote.cache === null ? "" : `; cache="${quote.cache}"`;
	const header = `${quote.marker}; entry="${escapeSfString(quote.entry)}"${cachePart}`;
	return header.length <= MAX_PIN_HEADER_LEN ? header : null;
}

/** Parse one `X-Provimux-Keeper-Pin` header list using the exact rules of `internal/provimux/keeperpin/pin.go`. */
export function parseKeeperPinHeader(values: readonly string[]): KeeperPinQuote | null {
	if (values.length !== 1 || values[0]!.length > MAX_PIN_HEADER_LEN) return null;
	const trimmed = values[0]!.replace(/^[ \t]+|[ \t]+$/g, "");
	const semi = trimmed.indexOf(";");
	if (semi < 0) return null;
	const marker = trimmed.slice(0, semi);
	if (!isValidKeeperMarker(marker)) return null;
	let rest = trimmed.slice(semi + 1);
	let entry = "";
	let cache: R.ClaudeTtl | null = null;
	let sawCache = false;
	for (;;) {
		rest = rest.replace(/^ +/, "");
		const eq = rest.indexOf("=");
		if (eq <= 0 || rest[eq + 1] !== '"') return null;
		const name = rest.slice(0, eq);
		const input = rest.slice(eq + 1);
		let decoded = "";
		let i = 1;
		while (i < input.length && input[i] !== '"') {
			let ch = input[i]!;
			if (ch === "\\") {
				i++;
				if (i >= input.length || (input[i] !== '"' && input[i] !== "\\")) return null;
				ch = input[i]!;
			}
			const code = ch.charCodeAt(0);
			if (code < 0x20 || code > 0x7e) return null;
			decoded += ch;
			i++;
		}
		if (i >= input.length || decoded.length === 0) return null;
		if (name === "entry" && !entry) entry = decoded;
		else if (name === "cache" && !sawCache && R.isClaudeTtl(decoded)) {
			cache = decoded;
			sawCache = true;
		} else return null;
		rest = input.slice(i + 1);
		if (rest === "") return entry ? { marker, entry, cache } : null;
		if (rest[0] !== ";") return null;
		rest = rest.slice(1);
	}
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
	const own = route.accounts.filter((a) => a.forecast?.account === proven.account);
	if (own.length !== 1 || !own[0]!.forecast) {
		return { ok: false, reason: "the account that answered is not uniquely listed for this model" };
	}
	const fc = own[0]!.forecast;
	if (fc.expected === null) {
		return {
			ok: false,
			reason:
				"this Provimux model is a pooled or multi-model alias (no single expected entry), so keeper-pin refuses it",
		};
	}
	if (fc.expected !== proven.entry) {
		return {
			ok: false,
			reason: "the answering entry differs from the route's single expected entry (remapped or multi-model alias)",
		};
	}
	if (fc.answered.some((ref) => ref !== proven.entry)) {
		return {
			ok: false,
			reason: "the answering account served multiple entries under this model (pooled or multi-model alias)",
		};
	}
	const models = new Set<string>([modelBaseOf(proven.entry)]);
	for (const acct of route.accounts) {
		const rowFc = acct.forecast;
		if (!rowFc) continue;
		if (rowFc.expected) models.add(modelBaseOf(rowFc.expected));
		for (const ref of rowFc.answered) models.add(modelBaseOf(ref));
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
	const caps: GatewayCapabilities | undefined = bridge.getCapabilities();
	if (!caps || !caps.keeperPinSupported || !caps.keeperMessagesUrl) return { mode: "none" };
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
		keeperMessagesUrl: caps.keeperMessagesUrl,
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
		const cc = node.cache_control;
		if (!isPlainObject(cc) || cc.type !== "ephemeral") {
			return { ok: false, reason: "unreadable cache_control marker on guarded keeper request" };
		}
		if (cc.scope !== undefined && cc.scope !== "global") {
			return { ok: false, reason: "unsupported cache_control scope on guarded keeper request" };
		}
		if (cc.ttl === undefined) bodyTtls.add("5m");
		else if (R.isClaudeTtl(cc.ttl)) {
			bodyTtls.add(cc.ttl);
			bodyExplicit = true;
		} else return { ok: false, reason: "unsupported cache_control ttl on guarded keeper request" };
		bodyCount++;
	}
	if (bodyTtls.size > 1) return { ok: false, reason: "mixed cache lifetimes on guarded keeper request" };

	let receiptTtl: R.ClaudeTtl | null = null;
	const blockTtls = proven.receipt.block_ttls;
	if (blockTtls !== null) {
		if (blockTtls.length === 0)
			return { ok: false, reason: "the ordinary answer carried no cache breakpoint on the wire" };
		const seen = new Set<R.ClaudeTtl>();
		for (const item of blockTtls) {
			if (!R.isClaudeTtl(item))
				return { ok: false, reason: "the ordinary answer carried an unreadable cache breakpoint TTL" };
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

/** Validate a same-origin Claude Messages URL and rewrite it to `keeperMessagesUrl`, preserving `?query`. */
export function rewriteGuardedUrl(inputUrl: string, keeperMessagesUrl: string): string | null {
	try {
		const req = new URL(inputUrl);
		const keeper = new URL(keeperMessagesUrl);
		if (!keeper.pathname.endsWith(KEEPER_PIN_PATH)) return null;
		const prefix = keeper.pathname.slice(0, -KEEPER_PIN_PATH.length);
		if (req.origin !== keeper.origin) return null;
		if (req.pathname !== `${prefix}/v1/messages` && req.pathname !== keeper.pathname) return null;
		return `${keeper.origin}${keeper.pathname}${req.search}`;
	} catch {
		return null;
	}
}

/** True when a `fetch` call targets `/v1/provimux/keeper/messages` or carries `X-Provimux-Keeper-Pin`. */
export function isGuardedRequestLike(input: Parameters<typeof fetch>[0], init?: RequestInit): boolean {
	const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
	if (KEEPER_PIN_TARGET_RE.test(url)) return true;
	if (input instanceof Request && input.headers.has(KEEPER_PIN_HEADER)) return true;
	return Boolean(init?.headers && new Headers(init.headers).has(KEEPER_PIN_HEADER));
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
	const errObj =
		isPlainObject(parsed) && parsed.type === "error" && isPlainObject(parsed.error) ? parsed.error : undefined;
	const errType = typeof errObj?.type === "string" ? errObj.type : undefined;
	const errMsg = typeof errObj?.message === "string" && errObj.message ? errObj.message : undefined;
	if (status === 412) {
		if (errType === KEEPER_PIN_REFUSAL_TYPE) {
			return {
				refusal: true,
				zeroCost: true,
				kind: "pin_refused_412",
				message: errMsg ?? "The requested account cannot serve this conversation.",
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
		const isPinHeaderError = errType === "invalid_request_error" && Boolean(errMsg?.includes(KEEPER_PIN_HEADER));
		return {
			refusal: true,
			zeroCost: isPinHeaderError,
			kind: "pin_rejected_400",
			message: errMsg ?? "HTTP 400 rejected on guarded keeper route",
		};
	}
	return { refusal: false, zeroCost: false, kind: "other", message: errMsg ?? `HTTP ${status}` };
}

/** Read verified `provimux_account` receipt from a completed non-streaming Claude Message JSON object. */
export function extractMessageReceipt(message: unknown): string | null {
	if (!isPlainObject(message) || !Object.hasOwn(message, KEEPER_RECEIPT_FIELD)) return null;
	const value = message[KEEPER_RECEIPT_FIELD];
	return isValidKeeperMarker(value) ? value : null;
}

const normalizeContent = (value: unknown): unknown =>
	typeof value === "string"
		? value
		: !Array.isArray(value)
			? (value ?? null)
			: value.map((item) => {
					if (!isPlainObject(item)) return item ?? null;
					if (item.type === "text") return { type: "text", text: item.text ?? "" };
					if (item.type === "thinking") return { type: "thinking", thinking: item.thinking ?? "" };
					if (item.type === "toolCall" || item.type === "tool_use") {
						return { type: "toolCall", name: item.name ?? "", arguments: item.arguments ?? item.input ?? {} };
					}
					if (item.type === "image")
						return { type: "image", mimeType: item.mimeType ?? null, data: item.data ?? null };
					return { type: item.type ?? "unknown", text: item.text ?? null };
				});

const normalizeMessage = (msg: unknown): unknown =>
	!isPlainObject(msg)
		? (msg ?? null)
		: {
				role: msg.role ?? null,
				...(msg.role === "toolResult" ? { toolName: msg.toolName ?? null, isError: Boolean(msg.isError) } : {}),
				content: normalizeContent(msg.content),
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
