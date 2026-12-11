/**
 * The guarded Claude Messages request as it leaves (`POST /v1/provimux/keeper/messages`): the
 * `X-Provimux-Keeper-Pin` header's format and parse, the target URL, the guarded headers and the body check.
 */
import { isPlainObject, type Payload } from "./cached-request.ts";
import * as R from "./readings/index.ts";

export const KEEPER_PIN_HEADER = "X-Provimux-Keeper-Pin" as const;
export const KEEPER_PIN_PATH = "/v1/provimux/keeper/messages" as const;
export const KEEPER_MARKER_RE = /^[as]\.[a-z2-7]{20}$/;
export const KEEPER_PIN_TARGET_RE = /\/v1\/provimux\/keeper\/messages\/?(?:[?#]|$)/;

const MAX_PIN_HEADER_LEN = 4096;
const SESSION_HEADERS = ["x-claude-code-session-id", "x-session-affinity", "x-session-id"] as const;
const TEXT_DECODER = new TextDecoder();

export interface KeeperPinQuote {
	readonly marker: string;
	readonly entry: string;
	readonly cache: R.ClaudeTtl | null;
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

export function decodeSyncBody(raw: BodyInit | null | undefined): { rawBody: BodyInit; parsed: Payload } | null {
	const text =
		typeof raw === "string"
			? raw
			: ArrayBuffer.isView(raw)
				? TEXT_DECODER.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
				: raw instanceof ArrayBuffer
					? TEXT_DECODER.decode(new Uint8Array(raw))
					: undefined;
	if (!text?.trim()) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		return isPlainObject(parsed) ? { rawBody: raw as BodyInit, parsed } : null;
	} catch {
		return null;
	}
}

export function buildGuardedHeaders(
	input: Parameters<typeof fetch>[0],
	init: RequestInit | undefined,
	auth: { readonly Authorization: string } | null,
	sessionId: string | undefined,
): { headers: Headers } | { error: string } {
	if (Array.isArray(init?.headers)) {
		const seen = new Set<string>();
		for (const pair of init.headers) {
			const lower = String(pair[0]).toLowerCase();
			if ((SESSION_HEADERS as readonly string[]).includes(lower)) {
				if (seen.has(lower)) return { error: "duplicate session identity header on guarded keeper request" };
				seen.add(lower);
			}
		}
	}
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
	if ((headers.get("anthropic-service-tier") ?? "").length > 0) {
		return { error: "Anthropic-Service-Tier header is unsupported on guarded keeper requests" };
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
	const sessionVals = new Set<string>();
	for (const name of SESSION_HEADERS) {
		const v = headers.get(name);
		if (v === null) continue;
		if (!isValidIdentityValue(v)) return { error: `invalid ${name} header on guarded keeper request` };
		sessionVals.add(v);
	}
	if (sessionVals.size > 1) return { error: "conflicting session identity headers on guarded keeper request" };
	if (sessionVals.size === 0) {
		const sid = sessionId?.trim() ?? "";
		if (!isValidIdentityValue(sid)) return { error: "missing session identity header for guarded keeper request" };
		headers.set("x-session-affinity", sid);
	}
	return { headers };
}
