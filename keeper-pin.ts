/**
 * Instance-scoped guarded Claude Messages controller (`POST /v1/provimux/keeper/messages`).
 *
 * Enforces fail-closed one-shot fetch permits via `bridge.registerKeeperFetch`, blocks unregistered
 * and duplicate/replayed sends locally with zero network I/O, disables redirects, classifies HTTP
 * `412`/`400` refusals without falling back to unpinned `/v1/messages`, verifies terminal
 * `message_stop` `provimux_account` receipts (and reads the `provimux_billing_mode` beside them) via Pi 1.8's
 * `onProviderStreamEvent`, deduplicates guarded compaction summaries across hooks, and registers Provimux HTTP
 * Responses as `"unpinned_responses"`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { KeeperTurnOutcome, ProvimuxBridgeClient } from "./bridge-client.ts";
import { isPlainObject } from "./cached-request.ts";
import type { Quote } from "./dispatch.ts";
import {
	buildGuardedHeaders,
	decodeSyncBody,
	formatKeeperPinHeader,
	isGuardedRequestLike,
	isValidKeeperMarker,
	KEEPER_PIN_HEADER,
	requestUrlOf,
	rewriteGuardedUrl,
} from "./keeper-pin-request.ts";
import {
	checkGuardedEligibility,
	classifyKeeperHttpError,
	deriveKeeperPinCache,
	isRedirectRejection,
	KEEPER_BILLING_FIELD,
	KEEPER_RECEIPT_FIELD,
	KeeperPinError,
	type GuardedDispatchHandle,
	type GuardedDispatchOptions,
	type KeeperEligibility,
	type KeeperHttpRefusal,
	type KeeperPinErrorCode,
	type SummaryReservation,
} from "./keeper-pin-wire.ts";
import type { ProvenAnswer } from "./state-types.ts";

export * from "./keeper-pin-request.ts";
export * from "./keeper-pin-wire.ts";

const MAX_SUMMARY_RESERVATIONS = 512;

interface GuardedPermit {
	registered: boolean;
	consumed: boolean;
	released: boolean;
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

	isRegisteredFetch(transport: typeof fetch): boolean {
		const permit = this.activePermits.get(transport);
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
	createUnregisteredGuardedFetch(options: GuardedDispatchOptions): GuardedDispatchHandle {
		const permit: GuardedPermit = { registered: false, consumed: false, released: false };
		const baseFetch = options.baseFetch ?? globalThis.fetch;
		const receipt = {
			marker: null as string | null,
			billingMode: null as string | null,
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
			const eligibility = this.eligibility(options.model);
			if (eligibility.mode !== "guarded_messages" || !eligibility.ok) {
				return failLocal(
					"ineligible",
					eligibility.mode === "guarded_messages" ? eligibility.reason : "keeper-pin is not active for this model",
				);
			}
			const targetUrl = rewriteGuardedUrl(requestUrlOf(input), eligibility.keeperMessagesUrl);
			if (!targetUrl)
				return failLocal("invalid_target", "guarded keeper request URL is not a same-origin Messages endpoint");
			const decoded = decodeSyncBody(init?.body);
			if (!decoded)
				return failLocal(
					"invalid_body",
					"guarded keeper request requires a non-empty synchronous JSON object body",
				);
			if (decoded.parsed.model !== options.model.id)
				return failLocal(
					"invalid_body",
					`guarded keeper body model (${String(decoded.parsed.model)}) differs from ${options.model.id}`,
				);
			const guardedHeaders = buildGuardedHeaders(input, init, this.bridge.getAuthHeaders(), options.sessionId);
			if ("error" in guardedHeaders) return failLocal("invalid_headers", guardedHeaders.error);
			let verdict: ReturnType<GuardedDispatchOptions["beforeSend"]>;
			try {
				verdict = options.beforeSend(decoded.parsed);
			} catch (error) {
				return failLocal("ineligible", error instanceof Error ? error.message : String(error));
			}
			if (!verdict.ok) return failLocal("ineligible", verdict.reason);
			if (verdict.quote.marker !== eligibility.proven.account || verdict.quote.entry !== eligibility.proven.entry)
				return failLocal("ineligible", "the approved quote no longer matches the proven ordinary answer");
			const pinCache = deriveKeeperPinCache(eligibility.proven, decoded.parsed, verdict.quote);
			if (!pinCache.ok) return failLocal("ineligible", pinCache.reason);
			const formatted = formatKeeperPinHeader({
				marker: eligibility.proven.account,
				entry: eligibility.proven.entry,
				cache: pinCache.cache,
			});
			if (!formatted) return failLocal("invalid_headers", "failed to format valid X-Provimux-Keeper-Pin header");
			guardedHeaders.headers.set(KEEPER_PIN_HEADER, formatted);

			// Atomically consume summary reservation + one-shot permit synchronously with no intervening await.
			options.reservation?.markSent();
			permit.consumed = true;
			sent = true;
			pinHeader = formatted;
			sentMarker = eligibility.proven.account;
			sentQuote = verdict.quote;

			const nextInit: RequestInit = {
				...init,
				method: "POST",
				headers: guardedHeaders.headers,
				body: decoded.rawBody,
				redirect: "error",
			};
			return Promise.resolve()
				.then(() => baseFetch(targetUrl, nextInit))
				.then(
					async (response) => {
						if (response.redirected || (response.status >= 300 && response.status < 400)) {
							redirectBlocked = true;
							await response.body?.cancel().catch(() => {});
							throw new KeeperPinError(
								"redirect_blocked",
								`guarded keeper request rejected redirect (HTTP ${response.status})`,
							);
						}
						if (response.status !== 412 && response.status !== 400) return response;
						const text = await response.text();
						const classified = classifyKeeperHttpError(response.status, text);
						if (
							classified.refusal &&
							(classified.kind === "pin_refused_412" || classified.kind === "pin_rejected_400")
						) {
							httpRefusal = {
								status: response.status,
								zeroCost: classified.zeroCost,
								kind: classified.kind,
								message: classified.message,
							};
						}
						const responseHeaders = new Headers(response.headers);
						responseHeaders.delete("content-encoding");
						responseHeaders.delete("content-length");
						return new Response(text, {
							status: response.status,
							statusText: response.statusText,
							headers: responseHeaders,
						});
					},
					(error) => {
						if (!isRedirectRejection(error)) throw error;
						redirectBlocked = true;
						throw error instanceof KeeperPinError
							? error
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
			const unregister = unregisterBridge;
			unregisterBridge = undefined;
			try {
				unregister?.();
			} catch {}
			if (!sent) options.reservation?.releaseUnsent();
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
					const rawBilling = data[KEEPER_BILLING_FIELD];
					if (receipt.stopCount === 1) receipt.billingMode = typeof rawBilling === "string" ? rawBilling : null;
				} else if (receipt.stopCount > 0 && type !== "ping") {
					receipt.invalidated = true;
				}
			}
			return options.existingOnProviderStreamEvent?.(data, model);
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
	prepareGuarded(options: GuardedDispatchOptions): GuardedDispatchHandle {
		const handle = this.createUnregisteredGuardedFetch(options);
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
		const handleOutcome = (outcome: KeeperTurnOutcome) => {
			if (latest !== undefined) return;
			latest = outcome;
			try {
				onOutcome?.(outcome);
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
