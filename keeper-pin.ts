/**
 * Instance-scoped guarded Claude Messages controller (`POST /v1/provimux/keeper/messages`).
 *
 * Enforces fail-closed one-shot fetch permits via `bridge.registerKeeperFetch`, blocks unregistered
 * and duplicate/replayed sends locally with zero network I/O, disables redirects, classifies HTTP
 * `412`/`400` refusals without falling back to unpinned `/v1/messages`, verifies terminal
 * `message_stop` `provimux_account` receipts via Pi 1.8's `onProviderStreamEvent`, deduplicates
 * guarded compaction summaries across hooks, and registers Provimux HTTP Responses as `"unpinned_responses"`.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { KeeperTurnOutcome, ProvimuxBridgeClient } from "./bridge-client.ts";
import { isPlainObject, type Payload } from "./cached-request.ts";
import type { Quote } from "./dispatch.ts";
import {
	checkGuardedEligibility,
	classifyKeeperHttpError,
	deriveKeeperPinCache,
	formatKeeperPinHeader,
	isGuardedRequestLike,
	isValidIdentityValue,
	isValidKeeperMarker,
	KEEPER_PIN_HEADER,
	KEEPER_RECEIPT_FIELD,
	KeeperPinError,
	rewriteGuardedUrl,
	type KeeperEligibility,
	type KeeperHttpRefusal,
	type KeeperPinErrorCode,
} from "./keeper-pin-wire.ts";
import type { ProvenAnswer } from "./state-types.ts";

export * from "./keeper-pin-wire.ts";

const MAX_SUMMARY_RESERVATIONS = 512;
const SESSION_HEADERS = ["x-claude-code-session-id", "x-session-affinity", "x-session-id"] as const;
const TEXT_DECODER = new TextDecoder();

export interface KeeperReceiptSnapshot {
	readonly marker: string | null;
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
		res: Pick<AssistantMessage, "stopReason" | "errorMessage"> | undefined,
		aborted: boolean,
	): { ok: true; marker: string } | { ok: false; reason: string };
}
interface GuardedPermit {
	registered: boolean;
	consumed: boolean;
	released: boolean;
}

/** Summarize a non-success `GuardedOutcome` for `warm-runner.ts` and `compact.ts` settlement. */
export function describeGuardedFailure(
	out: GuardedOutcome | undefined,
	kind: "refresh" | "summary",
): { kind: "zero_cost" | "refusal" | "redirect"; reason: string } | undefined {
	if (!out) return undefined;
	if (out.blockedReason && !out.sent) return { kind: "zero_cost", reason: out.blockedReason };
	if (out.httpRefusal?.zeroCost) return { kind: "zero_cost", reason: out.httpRefusal.message };
	if (out.httpRefusal) return { kind: "refusal", reason: out.httpRefusal.message };
	if (out.redirectBlocked) return { kind: "redirect", reason: `guarded keeper ${kind} was redirected (blocked)` };
	return undefined;
}

function decodeSyncBody(raw: BodyInit | null | undefined): { rawBody: BodyInit; parsed: Payload } | null {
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

function isRedirectRejection(error: unknown): boolean {
	if (error instanceof KeeperPinError) return error.code === "redirect_blocked";
	if (!(error instanceof Error)) return false;
	const cause = (error as { cause?: unknown }).cause;
	return /redirect/i.test(error.message) || (cause instanceof Error && /redirect/i.test(cause.message));
}

function buildGuardedHeaders(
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

/** Instance-scoped guarded fetch permit, receipt verification, and summary deduplication controller. */
export class KeeperPinController {
	private readonly bridge: ProvimuxBridgeClient;
	private readonly getProven: (model: { provider: string; id: string }) => ProvenAnswer | undefined;
	private readonly summaryAttempts: Map<string, "in_flight" | "sent">;
	private readonly activeReleases = new Set<() => void>();
	private readonly activePermits = new WeakMap<typeof fetch, GuardedPermit>();
	private readonly localInFlight = new Set<string>();
	private disposed = false;

	constructor(
		bridge: ProvimuxBridgeClient,
		getProven: (model: { provider: string; id: string }) => ProvenAnswer | undefined,
		summaryAttempts: Map<string, "in_flight" | "sent"> = new Map(),
	) {
		this.bridge = bridge;
		this.getProven = getProven;
		this.summaryAttempts = summaryAttempts;
	}

	eligibility(model: Pick<Model<Api>, "provider" | "id" | "api">): KeeperEligibility {
		return this.disposed ? { mode: "none" } : checkGuardedEligibility(model, this.bridge, this.getProven(model));
	}

	isRegisteredFetch(fn: typeof fetch): boolean {
		const permit = this.activePermits.get(fn);
		return Boolean(!this.disposed && permit && permit.registered && !permit.released);
	}

	/** Wrap a raw transport to fail-closed if any unregistered guarded request is attempted through it. */
	guardUnregistered(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
		return ((input, init) =>
			isGuardedRequestLike(input, init)
				? Promise.reject(
						new KeeperPinError("unregistered", "guarded keeper send blocked: no active registered fetch permit"),
					)
				: baseFetch(input, init)) as typeof fetch;
	}

	isSummaryReserved(key: string): boolean {
		return this.summaryAttempts.has(key);
	}

	acquireSummary(key: string): { ok: true; reservation: SummaryReservation } | { ok: false } {
		if (this.summaryAttempts.has(key)) return { ok: false };
		if (this.summaryAttempts.size >= MAX_SUMMARY_RESERVATIONS) {
			for (const [oldKey, status] of this.summaryAttempts) {
				if (status === "sent") {
					this.summaryAttempts.delete(oldKey);
					break;
				}
			}
		}
		this.summaryAttempts.set(key, "in_flight");
		this.localInFlight.add(key);
		let settled = false;
		return {
			ok: true,
			reservation: {
				key,
				markSent: () => {
					settled = true;
					this.localInFlight.delete(key);
					this.summaryAttempts.set(key, "sent");
				},
				releaseUnsent: () => {
					if (settled) return;
					settled = true;
					this.localInFlight.delete(key);
					if (this.summaryAttempts.get(key) === "in_flight") this.summaryAttempts.delete(key);
				},
			},
		};
	}

	/** Create an initially UNREGISTERED guarded handle (invoking `fetch` before `register()` fails closed). */
	createUnregisteredGuardedFetch(opts: GuardedDispatchOptions): GuardedDispatchHandle {
		const permit: GuardedPermit = { registered: false, consumed: false, released: false };
		const baseFetch = opts.baseFetch ?? globalThis.fetch;
		const receipt = {
			marker: null as string | null,
			stopCount: 0,
			invalidated: false,
			errorEvent: undefined as string | undefined,
		};
		let unregisterBridge: (() => void) | undefined;
		let sent = false;
		let blockedCode: KeeperPinErrorCode | undefined;
		let blockedReason: string | undefined;
		let httpRefusal: KeeperHttpRefusal | undefined;
		let redirectBlocked = false;
		let pinHeader: string | undefined;
		let sentMarker: string | undefined;
		let sentQuote: Quote | undefined;
		let duplicateBlockedCount = 0;

		const failLocal = (code: KeeperPinErrorCode, reason: string): Promise<Response> => {
			if (!sent && blockedReason === undefined) {
				blockedCode = code;
				blockedReason = reason;
			}
			return Promise.reject(new KeeperPinError(code, reason));
		};

		const guardedFetch: typeof fetch = (input, init) => {
			const live = this.activePermits.get(guardedFetch);
			if (this.disposed || live !== permit || !permit.registered || permit.released) {
				return failLocal("unregistered", "guarded keeper send blocked: no active registered fetch permit");
			}
			if (permit.consumed) {
				duplicateBlockedCount++;
				return Promise.reject(
					new KeeperPinError(
						"permit_reused",
						"guarded keeper send blocked: one-shot fetch permit already consumed",
					),
				);
			}
			const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
			if (method !== "POST")
				return failLocal("invalid_target", `guarded keeper request must be POST (got ${method})`);
			const elig = this.eligibility(opts.model);
			if (elig.mode !== "guarded_messages" || !elig.ok) {
				return failLocal(
					"ineligible",
					elig.mode === "guarded_messages" ? elig.reason : "keeper-pin is not active for this model",
				);
			}
			const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
			const targetUrl = rewriteGuardedUrl(rawUrl, elig.keeperMessagesUrl);
			if (!targetUrl)
				return failLocal("invalid_target", "guarded keeper request URL is not a same-origin Messages endpoint");
			const decoded = decodeSyncBody(init?.body);
			if (!decoded)
				return failLocal(
					"invalid_body",
					"guarded keeper request requires a non-empty synchronous JSON object body",
				);
			if (decoded.parsed.model !== opts.model.id)
				return failLocal(
					"invalid_body",
					`guarded keeper body model (${String(decoded.parsed.model)}) differs from ${opts.model.id}`,
				);
			const hdrRes = buildGuardedHeaders(input, init, this.bridge.getAuthHeaders(), opts.sessionId);
			if ("error" in hdrRes) return failLocal("invalid_headers", hdrRes.error);
			let verdict: ReturnType<GuardedDispatchOptions["beforeSend"]>;
			try {
				verdict = opts.beforeSend(decoded.parsed);
			} catch (error) {
				return failLocal("ineligible", error instanceof Error ? error.message : String(error));
			}
			if (!verdict.ok) return failLocal("ineligible", verdict.reason);
			if (verdict.quote.marker !== elig.proven.account || verdict.quote.entry !== elig.proven.entry)
				return failLocal("ineligible", "the approved quote no longer matches the proven ordinary answer");
			const cacheRes = deriveKeeperPinCache(elig.proven, decoded.parsed, verdict.quote);
			if (!cacheRes.ok) return failLocal("ineligible", cacheRes.reason);
			const formatted = formatKeeperPinHeader({
				marker: elig.proven.account,
				entry: elig.proven.entry,
				cache: cacheRes.cache,
			});
			if (!formatted) return failLocal("invalid_headers", "failed to format valid X-Provimux-Keeper-Pin header");
			hdrRes.headers.set(KEEPER_PIN_HEADER, formatted);

			// Atomically consume summary reservation + one-shot permit synchronously with no intervening await.
			opts.reservation?.markSent();
			permit.consumed = true;
			sent = true;
			pinHeader = formatted;
			sentMarker = elig.proven.account;
			sentQuote = verdict.quote;

			const nextInit: RequestInit = {
				...init,
				method: "POST",
				headers: hdrRes.headers,
				body: decoded.rawBody,
				redirect: "error",
			};
			return Promise.resolve()
				.then(() => baseFetch(targetUrl, nextInit))
				.then(
					async (res) => {
						if (res.redirected || (res.status >= 300 && res.status < 400)) {
							redirectBlocked = true;
							await res.body?.cancel().catch(() => {});
							throw new KeeperPinError(
								"redirect_blocked",
								`guarded keeper request rejected redirect (HTTP ${res.status})`,
							);
						}
						if (res.status !== 412 && res.status !== 400) return res;
						const text = await res.text();
						const classified = classifyKeeperHttpError(res.status, text);
						if (
							classified.refusal &&
							(classified.kind === "pin_refused_412" || classified.kind === "pin_rejected_400")
						) {
							httpRefusal = {
								status: res.status,
								zeroCost: classified.zeroCost,
								kind: classified.kind,
								message: classified.message,
							};
						}
						const outHeaders = new Headers(res.headers);
						outHeaders.delete("content-encoding");
						outHeaders.delete("content-length");
						return new Response(text, { status: res.status, statusText: res.statusText, headers: outHeaders });
					},
					(err) => {
						if (!isRedirectRejection(err)) throw err;
						redirectBlocked = true;
						throw err instanceof KeeperPinError
							? err
							: new KeeperPinError("redirect_blocked", "guarded keeper request rejected redirect");
					},
				);
		};

		const release = (): void => {
			if (permit.released) return;
			permit.released = true;
			permit.registered = false;
			this.activePermits.delete(guardedFetch);
			this.activeReleases.delete(release);
			const unreg = unregisterBridge;
			unregisterBridge = undefined;
			try {
				unreg?.();
			} catch {}
			if (!sent) opts.reservation?.releaseUnsent();
		};

		const register = (): boolean => {
			if (
				this.disposed ||
				permit.released ||
				permit.registered ||
				!this.bridge.isConnected() ||
				this.bridge.isRebindPending()
			)
				return false;
			try {
				unregisterBridge = this.bridge.registerKeeperFetch(guardedFetch, "guarded_messages");
			} catch {
				return false;
			}
			permit.registered = true;
			this.activePermits.set(guardedFetch, permit);
			this.activeReleases.add(release);
			return true;
		};

		const onProviderStreamEvent = (data: unknown, model: Model<Api>): void | Promise<void> => {
			if (isPlainObject(data)) {
				const type = typeof data.type === "string" ? data.type : undefined;
				if (type === "error" || (Object.hasOwn(data, "error") && data.error !== undefined && data.error !== null)) {
					receipt.invalidated = true;
					receipt.errorEvent =
						isPlainObject(data.error) && typeof data.error.message === "string"
							? data.error.message
							: "stream error event";
				} else if (type === "message_stop") {
					receipt.stopCount++;
					const rawMarker = Object.hasOwn(data, KEEPER_RECEIPT_FIELD) ? data[KEEPER_RECEIPT_FIELD] : undefined;
					if (receipt.stopCount > 1 || (rawMarker !== undefined && !isValidKeeperMarker(rawMarker)))
						receipt.invalidated = true;
					else if (rawMarker !== undefined) receipt.marker = rawMarker;
				} else if (receipt.stopCount > 0 && type !== "ping") {
					receipt.invalidated = true;
				}
			}
			return opts.existingOnProviderStreamEvent?.(data, model);
		};

		const verifyReceipt: GuardedDispatchHandle["verifyReceipt"] = (response, aborted) => {
			if (aborted || !response || response.stopReason === "aborted")
				return { ok: false, reason: "guarded keeper stream was aborted before terminal confirmation" };
			if (response.stopReason === "error")
				return { ok: false, reason: response.errorMessage ?? "guarded keeper stream ended with an error" };
			if (receipt.invalidated) {
				return {
					ok: false,
					reason: receipt.errorEvent
						? `guarded keeper stream error: ${receipt.errorEvent}`
						: "guarded keeper stream received duplicate, malformed, or post-stop terminal data",
				};
			}
			if (receipt.stopCount !== 1 || !sentMarker || receipt.marker !== sentMarker) {
				return {
					ok: false,
					reason:
						receipt.marker === null
							? "guarded keeper response lacked a terminal provimux_account receipt on message_stop"
							: `guarded keeper receipt account (${receipt.marker}) did not match pinned account (${sentMarker ?? "none"})`,
				};
			}
			return { ok: true, marker: receipt.marker };
		};

		return {
			fetch: guardedFetch,
			onProviderStreamEvent,
			register,
			release,
			verifyReceipt,
			outcome: () => ({
				mode: "guarded_messages",
				registered: permit.registered,
				sent,
				redirectBlocked,
				receipt: { ...receipt },
				duplicateBlockedCount,
				...(blockedCode ? { blockedCode } : {}),
				...(blockedReason ? { blockedReason } : {}),
				...(httpRefusal ? { httpRefusal } : {}),
				...(pinHeader ? { pinHeader } : {}),
				...(sentMarker ? { marker: sentMarker } : {}),
				...(sentQuote ? { quote: sentQuote } : {}),
			}),
		};
	}

	/** Create and register a one-shot guarded dispatch handle via `bridge.registerKeeperFetch(..., "guarded_messages")`. */
	prepareGuarded(opts: GuardedDispatchOptions): GuardedDispatchHandle {
		const handle = this.createUnregisteredGuardedFetch(opts);
		handle.register();
		return handle;
	}

	/** Register an unpinned Provimux HTTP Responses fetch with an optional per-fetch `keeper_paid` outcome callback. */
	prepareResponses(
		baseFetch: typeof fetch,
		onOutcome?: (outcome: KeeperTurnOutcome) => void,
	): {
		readonly fetch: typeof fetch;
		readonly outcome: () => KeeperTurnOutcome | undefined;
		readonly outcomesSupported: boolean;
		release(): void;
	} {
		const responsesFetch: typeof fetch = (input, init) =>
			isGuardedRequestLike(input, init)
				? Promise.reject(
						new KeeperPinError(
							"unregistered",
							"guarded keeper pin/path is forbidden on unpinned Responses fetch",
						),
					)
				: baseFetch(input, init);
		let released = false;
		let latest: KeeperTurnOutcome | undefined;
		const outcomesSupported = !this.disposed && this.bridge.supportsKeeperOutcomes();
		const handleOutcome = (ev: KeeperTurnOutcome) => {
			if (latest !== undefined) return;
			latest = ev;
			try {
				onOutcome?.(ev);
			} catch {}
		};
		const unregister =
			!this.disposed && this.bridge.isConnected()
				? this.bridge.registerKeeperFetch(responsesFetch, "unpinned_responses", handleOutcome)
				: () => {};
		const release = (): void => {
			if (released) return;
			released = true;
			this.activeReleases.delete(release);
			try {
				unregister();
			} catch {}
		};
		this.activeReleases.add(release);
		return { fetch: responsesFetch, outcome: () => latest, outcomesSupported, release };
	}

	/** Unregister all active keeper fetches and release unsent in-flight summary reservations on `session_shutdown`. */
	disposeAll(): void {
		this.disposed = true;
		for (const release of [...this.activeReleases]) release();
		this.activeReleases.clear();
		for (const key of [...this.localInFlight])
			if (this.summaryAttempts.get(key) === "in_flight") this.summaryAttempts.delete(key);
		this.localInFlight.clear();
	}
}
