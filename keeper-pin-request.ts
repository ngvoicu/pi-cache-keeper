/**
 * The guarded request as it leaves (`POST /v1/provimux/keeper/messages` for Claude Messages,
 * `POST /v1/provimux/keeper/responses` for OpenAI Responses): the `X-Provimux-Keeper-Pin` header's format and parse,
 * the target URL, the guarded headers and the body check.
 */
import type { KeeperPinFormat } from "./bridge-contract.ts";
import { isPlainObject, type Payload } from "./cached-request.ts";

export const KEEPER_PIN_HEADER = "X-Provimux-Keeper-Pin" as const;
/** The guarded endpoint of each format, and the ordinary ones a guarded send is rewritten from. */
export const KEEPER_PIN_PATHS = {
	messages: "/v1/provimux/keeper/messages",
	responses: "/v1/provimux/keeper/responses",
} as const satisfies Record<KeeperPinFormat, string>;
/** Responses: Pi's OpenAI adapter's route, and the Codex route pi-provimux's own stream posts to over HTTP. */
const ORDINARY_PATHS: Readonly<Record<KeeperPinFormat, readonly string[]>> = {
	messages: ["/v1/messages"],
	responses: ["/v1/responses", "/backend-api/codex/responses"],
};
export const KEEPER_MARKER_RE = /^[as]\.[a-z2-7]{20}$/;
export const KEEPER_PIN_TARGET_RE = /\/v1\/provimux\/keeper\/(?:messages|responses)\/?(?:[?#]|$)/;

const MAX_PIN_HEADER_LENGTH = 4096;
/** The session identities the gateway reads; a Pi Responses turn carries its session as `x-client-request-id`. */
const SESSION_HEADERS: Readonly<Record<KeeperPinFormat, readonly string[]>> = {
	messages: ["x-claude-code-session-id", "x-session-affinity", "x-session-id"],
	responses: ["x-claude-code-session-id", "x-session-affinity", "x-session-id", "x-client-request-id"],
};
const TEXT_DECODER = new TextDecoder();

/** The pin's terms: `cache` is the lifetime the request carries, as the gateway reads it from the final request. */
export interface KeeperPinQuote {
	readonly marker: string;
	readonly entry: string;
	readonly cache: string | null;
}

/** True when `value` matches Provimux's strict `[as]\.[a-z2-7]{20}` installation marker format. */
export const isValidKeeperMarker = (value: unknown): value is string =>
	typeof value === "string" && KEEPER_MARKER_RE.test(value);

const isPrintableAscii = (value: string): boolean => {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
};

/** True when `value` can be a quoted pin parameter: non-empty printable ASCII, as `keeperpin.Parse` accepts. */
export const isPinToken = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && isPrintableAscii(value);

/** True when `value` is a non-empty bounded identity string with no control chars or outer whitespace. */
export const isValidIdentityValue = (value: string): boolean => {
	if (!value || value.trim() !== value || value.length > 512) return false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return false;
	}
	return true;
};

const escapeStructuredFieldString = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

/** Format one structured-field `X-Provimux-Keeper-Pin` header matching `keeperpin.Parse`. */
export function formatKeeperPinHeader(quote: KeeperPinQuote): string | null {
	if (!isValidKeeperMarker(quote.marker) || !isPinToken(quote.entry)) return null;
	if (quote.cache !== null && !isPinToken(quote.cache)) return null;
	const cachePart = quote.cache === null ? "" : `; cache="${escapeStructuredFieldString(quote.cache)}"`;
	const header = `${quote.marker}; entry="${escapeStructuredFieldString(quote.entry)}"${cachePart}`;
	return header.length <= MAX_PIN_HEADER_LENGTH ? header : null;
}

/** Parse one `X-Provimux-Keeper-Pin` header list using the exact rules of `internal/provimux/keeperpin/pin.go`. */
export function parseKeeperPinHeader(values: readonly string[]): KeeperPinQuote | null {
	if (values.length !== 1 || values[0]!.length > MAX_PIN_HEADER_LENGTH) return null;
	const trimmed = values[0]!.replace(/^[ \t]+|[ \t]+$/g, "");
	const semicolon = trimmed.indexOf(";");
	if (semicolon < 0) return null;
	const marker = trimmed.slice(0, semicolon);
	if (!isValidKeeperMarker(marker)) return null;
	let rest = trimmed.slice(semicolon + 1);
	let entry = "";
	let cache: string | null = null;
	for (;;) {
		rest = rest.replace(/^ +/, "");
		const equals = rest.indexOf("=");
		if (equals <= 0 || rest[equals + 1] !== '"') return null;
		const name = rest.slice(0, equals);
		const input = rest.slice(equals + 1);
		let decoded = "";
		let index = 1;
		while (index < input.length && input[index] !== '"') {
			let character = input[index]!;
			if (character === "\\") {
				index++;
				if (index >= input.length || (input[index] !== '"' && input[index] !== "\\")) return null;
				character = input[index]!;
			}
			const code = character.charCodeAt(0);
			if (code < 0x20 || code > 0x7e) return null;
			decoded += character;
			index++;
		}
		if (index >= input.length || decoded.length === 0) return null;
		if (name === "entry" && !entry) {
			entry = decoded;
		} else if (name === "cache" && cache === null) {
			cache = decoded;
		} else {
			return null;
		}
		rest = input.slice(index + 1);
		if (rest === "") return entry ? { marker, entry, cache } : null;
		if (rest[0] !== ";") return null;
		rest = rest.slice(1);
	}
}

/**
 * Validate a same-origin URL of an ordinary endpoint of `keeperUrl`'s format (`/v1/messages`; `/v1/responses` or
 * `/backend-api/codex/responses`) and rewrite it to `keeperUrl`, preserving `?query`.
 */
export function rewriteGuardedUrl(inputUrl: string, keeperUrl: string): string | null {
	try {
		const requested = new URL(inputUrl);
		const keeper = new URL(keeperUrl);
		const format = (Object.keys(KEEPER_PIN_PATHS) as KeeperPinFormat[]).find((name) =>
			keeper.pathname.endsWith(KEEPER_PIN_PATHS[name]),
		);
		if (!format) return null;
		const prefix = keeper.pathname.slice(0, -KEEPER_PIN_PATHS[format].length);
		if (requested.origin !== keeper.origin) return null;
		const ordinary = ORDINARY_PATHS[format].some((path) => requested.pathname === `${prefix}${path}`);
		if (!ordinary && requested.pathname !== keeper.pathname) return null;
		return `${keeper.origin}${keeper.pathname}${requested.search}`;
	} catch {
		return null;
	}
}

/** The URL a `fetch` call names, whichever form it is given in. */
export function requestUrlOf(input: Parameters<typeof fetch>[0]): string {
	if (input instanceof Request) return input.url;
	if (input instanceof URL) return input.href;
	return String(input);
}

/** True when a `fetch` call targets a guarded keeper endpoint or carries `X-Provimux-Keeper-Pin`. */
export function isGuardedRequestLike(input: Parameters<typeof fetch>[0], init?: RequestInit): boolean {
	if (KEEPER_PIN_TARGET_RE.test(requestUrlOf(input))) return true;
	if (input instanceof Request && input.headers.has(KEEPER_PIN_HEADER)) return true;
	return Boolean(init?.headers && new Headers(init.headers).has(KEEPER_PIN_HEADER));
}

/** The text of a body given whole (a string or bytes); `undefined` for a stream, a form or anything else. */
function syncBodyText(raw: BodyInit | null | undefined): string | undefined {
	if (typeof raw === "string") return raw;
	if (ArrayBuffer.isView(raw)) return TEXT_DECODER.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
	if (raw instanceof ArrayBuffer) return TEXT_DECODER.decode(new Uint8Array(raw));
	return undefined;
}

/** The body as sent and as a parsed JSON object, or `null` unless it is a whole, non-empty JSON object. */
export function decodeSyncBody(raw: BodyInit | null | undefined): { rawBody: BodyInit; parsed: Payload } | null {
	const text = syncBodyText(raw);
	if (!text?.trim()) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		return isPlainObject(parsed) ? { rawBody: raw as BodyInit, parsed } : null;
	} catch {
		return null;
	}
}

/** Match the gateway's MoonshotPayload check, including cache markers on nested content parts. */
function hasCacheControl(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasCacheControl);
	if (!isPlainObject(value)) return false;
	return (
		Object.hasOwn(value, "prompt_cache_options") ||
		Object.hasOwn(value, "prompt_cache_retention") ||
		Object.hasOwn(value, "cache_control") ||
		Object.values(value).some(hasCacheControl)
	);
}

/** The unmodified, single-choice Responses body that the Moonshot executor can pin. */
export function implicitMoonshotPayload(body: Payload): boolean {
	return (
		body.previous_response_id === undefined &&
		body.service_tier === undefined &&
		(body.n === undefined || body.n === 1) &&
		!(
			Array.isArray(body.input) &&
			body.input.some(
				(item) => isPlainObject(item) && (item.type === "compaction" || item.type === "compaction_trigger"),
			)
		) &&
		!hasCacheControl(body)
	);
}

/**
 * The headers a guarded request of `format` leaves with (the caller's, minus any pin, plus the gateway's
 * `Authorization` when the caller sent no key, and exactly one valid session identity), or why they are refused.
 */
export function buildGuardedHeaders(
	input: Parameters<typeof fetch>[0],
	init: RequestInit | undefined,
	auth: { readonly Authorization: string } | null,
	sessionId: string | undefined,
	format: KeeperPinFormat,
): { headers: Headers } | { error: string } {
	const sessionHeaders = SESSION_HEADERS[format];
	if (Array.isArray(init?.headers)) {
		const seen = new Set<string>();
		for (const pair of init.headers) {
			const lowerName = String(pair[0]).toLowerCase();
			if (sessionHeaders.includes(lowerName)) {
				if (seen.has(lowerName)) return { error: "duplicate session identity header on guarded keeper request" };
				seen.add(lowerName);
			}
		}
	}
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
	if ((headers.get("anthropic-service-tier") ?? "").length > 0) {
		return { error: "Anthropic-Service-Tier header is unsupported on guarded keeper requests" };
	}
	// The gateway proves a guarded body as plain JSON: a compressed one (pi-ai's Codex zstd) would be refused there.
	if (headers.has("content-encoding")) {
		return { error: "guarded keeper request requires an uncompressed JSON body (no Content-Encoding)" };
	}
	headers.delete(KEEPER_PIN_HEADER);
	if (auth?.Authorization) {
		const existingAuth = headers.get("authorization");
		if (existingAuth !== null && existingAuth !== auth.Authorization) {
			return { error: "conflicting Authorization header on guarded keeper request" };
		}
		const token = auth.Authorization.startsWith("Bearer ") ? auth.Authorization.slice(7) : null;
		const existingKey = headers.get("x-api-key");
		if (token !== null && existingKey !== null && existingKey !== token) {
			return { error: "conflicting X-Api-Key header on guarded keeper request" };
		}
		if (existingAuth === null && existingKey === null) headers.set("Authorization", auth.Authorization);
	}
	const sessionValues = new Set<string>();
	for (const name of sessionHeaders) {
		const value = headers.get(name);
		if (value === null) continue;
		if (!isValidIdentityValue(value)) return { error: `invalid ${name} header on guarded keeper request` };
		sessionValues.add(value);
	}
	if (sessionValues.size > 1) return { error: "conflicting session identity headers on guarded keeper request" };
	if (sessionValues.size === 0) {
		const affinity = sessionId?.trim() ?? "";
		if (!isValidIdentityValue(affinity)) {
			return { error: "missing session identity header for guarded keeper request" };
		}
		headers.set("x-session-affinity", affinity);
	}
	return { headers };
}
