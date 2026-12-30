/**
 * Pure wire/header/body/receipt verification helpers for direct Codex (`openai-codex-responses`).
 * Acyclic leaf module: zero network, zero disk I/O, zero secret retention.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainObject, type Payload, valueAt } from "./cached-request.ts";
import * as R from "../readings/index.ts";

export const CODEX_SSE_URL = "https://chatgpt.com/backend-api/codex/responses" as const;
const MAX_CODEX_BODY_BYTES = 64 * 1024 * 1024;
const EPHEMERAL_HEADERS = new Set(["authorization", "chatgpt-account-id", "content-encoding", "content-length"]);
const FORBIDDEN_HEADER_PREFIXES = ["x-forwarded-", "x-provimux-"];
const FORBIDDEN_HEADERS = new Set(["cookie", "host", "proxy-authorization"]);

/** The least output Codex accepts: Pi's adapter raises a smaller limit to it. */
const MIN_CODEX_OUTPUT_TOKENS = 16;

export const CODEX_REFUSED = {
	noTurn: "Keeper needs one complete direct Codex turn before it can refresh or summarize from the cache",
	unverified: "Keeper could not verify the last Codex request and account",
	invalidEndpoint:
		"Keeper only sends direct Codex requests to https://chatgpt.com/backend-api/codex/responses without custom origin, query, or redirect",
	changedOrInvalid: "The Codex request or account changed or could not be verified safely",
	redirected: "The Codex SSE response redirected, so paid requests stop until your next message",
	unverifiedHandler: "Keeper could not verify that the built-in Codex provider is free of custom or native overrides",
} as const;

/** Validate the exact canonical direct Codex endpoint (no query/hash/userinfo/custom origin). */
export function isCanonicalCodexEndpoint(baseUrl: string | undefined): boolean {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl.trim() : "https://chatgpt.com/backend-api";
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.origin !== "https://chatgpt.com" || url.search !== "" || url.hash !== "") return false;
	if (url.username !== "" || url.password !== "") return false;
	const normalized = url.pathname.replace(/\/+$/, "");
	return (
		normalized === "/backend-api" ||
		normalized === "/backend-api/codex" ||
		normalized === "/backend-api/codex/responses"
	);
}

export function isDirectCodexModel(model: Pick<Model<Api>, "provider" | "api" | "baseUrl"> | undefined): boolean {
	return (
		model !== undefined &&
		model.provider === "openai-codex" &&
		model.api === "openai-codex-responses" &&
		isCanonicalCodexEndpoint(model.baseUrl)
	);
}

/** Match Pi's `clampOpenAIPromptCacheKey`: at most 64 Unicode code points. */
export function clampCodexSessionKey(sessionId: string | undefined): string | undefined {
	if (!sessionId || sessionId.length === 0) return undefined;
	const points = Array.from(sessionId);
	return points.length <= 64 ? sessionId : points.slice(0, 64).join("");
}

/** The effort a Codex request asks for: its last `configuration_update`'s, else its own. */
export function codexReasoningEffort(payload: Payload): string | undefined {
	const input: unknown[] = Array.isArray(payload.input) ? payload.input : [];
	const efforts = [
		payload,
		...input.filter((item) => isPlainObject(item) && item.type === "configuration_update"),
	].map((source) => valueAt(source, ["reasoning", "effort"]));
	return efforts.findLast((effort) => typeof effort === "string") as string | undefined;
}

export function hasContinuationId(payload: Payload): boolean {
	return Object.hasOwn(payload, "previous_response_id") && payload.previous_response_id !== undefined;
}

export interface HeaderProof {
	readonly accountTag: Buffer;
	readonly routingHeaders: ReadonlyMap<string, string>;
}

/** Ephemeral HMAC equality tag, so an account ID or a header value is never retained in memory or logs. */
export const tagOf = (hmacKey: Buffer, value: string): Buffer => createHmac("sha256", hmacKey).update(value).digest();
export const sameTag = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

export function sameRoutingHeaders(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
	if (a.size !== b.size) return false;
	for (const [k, v] of a) if (b.get(k) !== v) return false;
	return true;
}

export function verifyCodexHeaders(
	rawHeaders: HeadersInit | undefined,
	sessionId: string | undefined,
	hmacKey: Buffer,
): HeaderProof | undefined {
	const expectedKey = clampCodexSessionKey(sessionId);
	if (!expectedKey || !rawHeaders) return undefined;
	let headers: Headers;
	try {
		headers = new Headers(rawHeaders);
	} catch {
		return undefined;
	}
	const auth = headers.get("authorization");
	const accountId = headers.get("chatgpt-account-id")?.trim();
	const accept = headers.get("accept")?.toLowerCase();
	const contentType = headers.get("content-type")?.toLowerCase();
	const beta = headers.get("openai-beta")?.toLowerCase();
	if (!auth || !/^Bearer \S+$/i.test(auth) || !accountId) return undefined;
	if (accept !== "text/event-stream" || !contentType?.startsWith("application/json")) return undefined;
	if (beta !== "responses=experimental") return undefined;
	if (headers.get("session-id") !== expectedKey || headers.get("x-client-request-id") !== expectedKey) {
		return undefined;
	}
	const routingHeaders = new Map<string, string>();
	for (const [rawName, value] of headers.entries()) {
		const name = rawName.toLowerCase();
		if (FORBIDDEN_HEADERS.has(name) || FORBIDDEN_HEADER_PREFIXES.some((p) => name.startsWith(p))) {
			return undefined;
		}
		if (!EPHEMERAL_HEADERS.has(name)) routingHeaders.set(name, value);
	}
	return {
		accountTag: tagOf(hmacKey, accountId),
		routingHeaders,
	};
}

/** The ChatGPT account a Codex login's access token names, where Pi's adapter reads it from. */
export function codexAccountId(accessToken: string): string | undefined {
	try {
		const claims: unknown = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8"));
		const auth = isPlainObject(claims) ? claims["https://api.openai.com/auth"] : undefined;
		const id = isPlainObject(auth) ? auth.chatgpt_account_id : undefined;
		return (typeof id === "string" && id.trim()) || undefined;
	} catch {
		return undefined;
	}
}

/** Whether a body asks for a limited answer Codex accepts; the caller holds the limit to its own cap. */
export function hasCodexOutputLimit(body: Payload): boolean {
	return Number.isInteger(body.max_output_tokens) && Number(body.max_output_tokens) >= MIN_CODEX_OUTPUT_TOKENS;
}

/** Decode plain UTF-8 JSON or bounded zstd body without logging payload contents. */
export function decodeCodexBody(
	body: BodyInit | null | undefined,
	contentEncoding: string | null,
): Payload | undefined {
	if (body === null || body === undefined) return undefined;
	const encoding = contentEncoding?.trim().toLowerCase() ?? "";
	let text: string;
	try {
		let bytes: Uint8Array;
		if (typeof body === "string") bytes = Buffer.from(body, "utf8");
		else if (body instanceof Uint8Array) bytes = body;
		else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
		else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		else return undefined;

		if (encoding === "" || encoding === "identity") {
			if (bytes.byteLength > MAX_CODEX_BODY_BYTES) return undefined;
			text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
		} else if (encoding === "zstd") {
			const out = zstdDecompressSync(bytes, { maxOutputLength: MAX_CODEX_BODY_BYTES });
			text = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("utf8");
		} else {
			return undefined;
		}
		const parsed: unknown = JSON.parse(text);
		return isPlainObject(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function requestParts(
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
): { url: string; method: string; headers: HeadersInit | undefined; body: BodyInit | null | undefined } | undefined {
	if (typeof input === "string") {
		return { url: input, method: (init?.method ?? "GET").toUpperCase(), headers: init?.headers, body: init?.body };
	}
	if (input instanceof URL) {
		return {
			url: input.href,
			method: (init?.method ?? "GET").toUpperCase(),
			headers: init?.headers,
			body: init?.body,
		};
	}
	return undefined;
}

export interface TerminalProof {
	readonly responseId: string;
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly cacheWriteTokens: number;
	readonly outputTokens: number;
	readonly totalTokens?: number;
}

/** Whether an event ends an answer: the one that carries its receipt. */
export const isTerminalEvent = (event: unknown): event is Record<string, unknown> =>
	R.isObj(event) && (event.type === "response.completed" || event.type === "response.incomplete");

export function extractTerminalProof(event: unknown): TerminalProof | undefined {
	if (!isTerminalEvent(event) || !R.isObj(event.response)) return undefined;
	const { id, usage } = event.response;
	if (typeof id !== "string" || id.trim().length === 0 || !R.isObj(usage)) return undefined;
	const prompt = usage.input_tokens;
	const output = usage.output_tokens;
	const total = usage.total_tokens;
	const details = R.isObj(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
	const read = details?.cached_tokens;
	const write = details?.cache_write_tokens ?? 0;
	if (
		!R.isNonNegInt(prompt) ||
		!R.isNonNegInt(output) ||
		!R.isNonNegInt(read) ||
		!R.isNonNegInt(write) ||
		read + write > prompt ||
		(total !== undefined && (!R.isNonNegInt(total) || total !== prompt + output))
	) {
		return undefined;
	}
	return {
		responseId: id,
		inputTokens: prompt,
		cachedTokens: read,
		cacheWriteTokens: write,
		outputTokens: output,
		...(total !== undefined ? { totalTokens: total } : {}),
	};
}

export function usageMatches(proof: TerminalProof, usage: AssistantMessage["usage"]): boolean {
	return (
		usage.input === Math.max(0, proof.inputTokens - proof.cachedTokens - proof.cacheWriteTokens) &&
		usage.cacheRead === proof.cachedTokens &&
		usage.cacheWrite === proof.cacheWriteTokens &&
		usage.output === proof.outputTokens &&
		(proof.totalTokens === undefined || usage.totalTokens === proof.totalTokens)
	);
}

/** Strict check that `model` is the built-in `openai-codex` subscription provider with zero overrides. */
export function isUnoverriddenCodexSubscription(ctx: ExtensionContext | undefined, model: Model<Api>): boolean {
	if (!ctx) return false;
	const reg = ctx.modelRegistry as {
		getRegisteredProviderConfig?: (p: string) => unknown;
		getRegisteredNativeProvider?: (p: string) => unknown;
	};
	if (typeof reg.getRegisteredProviderConfig !== "function" || typeof reg.getRegisteredNativeProvider !== "function") {
		return false;
	}
	try {
		if (reg.getRegisteredProviderConfig(model.provider) || reg.getRegisteredNativeProvider(model.provider)) {
			return false;
		}
		return (
			ctx.modelRegistry.isUsingOAuth(model) &&
			ctx.modelRegistry.getProvider(model.provider)?.auth.oauth?.isSubscription === true
		);
	} catch {
		return false;
	}
}
