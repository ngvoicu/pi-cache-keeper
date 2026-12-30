/**
 * Instance-scoped guarded keeper controller: Claude Messages (`POST /v1/provimux/keeper/messages`) and, where the
 * gateway pins them, OpenAI Responses (`POST /v1/provimux/keeper/responses`).
 *
 * Enforces fail-closed one-shot fetch permits via `bridge.registerKeeperFetch`, blocks unregistered
 * and duplicate/replayed sends locally with zero network I/O, disables redirects, classifies HTTP
 * `412`/`400` refusals without falling back to an unpinned send, verifies the answer's receipt and reads the billing mode
 * stamped beside it (`keeper-pin-receipt.ts`),
 * deduplicates guarded compaction summaries across hooks, and registers other Provimux HTTP Responses sends as
 * `"unpinned_responses"`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { KeeperTurnOutcome, ProvimuxBridgeClient } from "./bridge-client.ts";
import type { Quote } from "./dispatch.ts";
import {
	checkGuardedEligibility,
	GUARDED_MODES,
	isGuarded,
	keeperPinUrl,
	onlyPinned,
	pinFormatOf,
	sendsKeeperFetch,
	type KeeperEligibility,
} from "./keeper-pin-eligibility.ts";
import { messageStopReceipt, verifyKeeperOutcome, type SentPin } from "./keeper-pin-receipt.ts";
import {
	buildGuardedHeaders,
	decodeSyncBody,
	formatKeeperPinHeader,
	isGuardedRequestLike,
	KEEPER_PIN_HEADER,
	requestUrlOf,
	rewriteGuardedUrl,
} from "./keeper-pin-request.ts";
import {
	classifyKeeperHttpError,
	deriveKeeperPinCache,
	deriveResponsesPinCache,
	isRedirectRejection,
	KeeperPinError,
	type GuardedDispatchHandle,
	type GuardedDispatchOptions,
	type KeeperHttpRefusal,
	type KeeperPinErrorCode,
	type SummaryReservation,
	SummaryReservations,
} from "./keeper-pin-wire.ts";
import type { ProvenAnswer } from "./state-types.ts";

export * from "./keeper-pin-eligibility.ts";
export * from "./keeper-pin-request.ts";
export * from "./keeper-pin-wire.ts";

interface GuardedPermit {
	registered: boolean;
	consumed: boolean;
	released: boolean;
}

/** Instance-scoped guarded fetch permit, receipt verification, and summary deduplication controller. */
export class KeeperPinController {
	private readonly bridge: ProvimuxBridgeClient;
	private readonly getProven: (model: { provider: string; id: string }) => ProvenAnswer | undefined;
	private readonly summaries: SummaryReservations;
	private readonly activeReleases = new Set<() => void>();
	private readonly activePermits = new WeakMap<typeof fetch, GuardedPermit>();
	private disposed = false;

	constructor(
		bridge: ProvimuxBridgeClient,
		getProven: (model: { provider: string; id: string }) => ProvenAnswer | undefined,
		summaryAttempts: Map<string, "in_flight" | "sent"> = new Map(),
	) {
		this.bridge = bridge;
		this.getProven = getProven;
		this.summaries = new SummaryReservations(summaryAttempts);
	}

	eligibility(model: Pick<Model<Api>, "provider" | "id" | "api">): KeeperEligibility {
		return this.disposed ? { mode: "none" } : checkGuardedEligibility(model, this.bridge, this.getProven(model));
	}

	/** True when the gateway pins a Keeper send of `model`'s format at the moment it leaves (keeper-pin). */
	pinsAtSend(model: Pick<Model<Api>, "provider" | "api">): boolean {
		if (this.disposed || this.bridge.providerId() !== model.provider) return false;
		const format = pinFormatOf(model.api);
		return format !== undefined && keeperPinUrl(this.bridge.getCapabilities(), format) !== null;
	}

	/** True when pi-provimux's stream handler for `model`'s API sends a Keeper request through the `fetch` passed. */
	sendsKeeperFetch(model: Pick<Model<Api>, "provider" | "api">): boolean {
		return !this.disposed && sendsKeeperFetch(model, this.bridge);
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
		return this.summaries.has(key);
	}

	acquireSummary(key: string): { ok: true; reservation: SummaryReservation } | { ok: false } {
		return this.summaries.acquire(key);
	}

	/**
	 * Create an initially UNREGISTERED guarded handle for `options.model`'s format (invoking `fetch` before `register()`
	 * fails closed). A pinned Responses send is tracked by pi-provimux, which reports its receipt as a `keeper_paid`
	 * outcome; a Claude Messages one is read from its own `message_stop`.
	 */
	createUnregisteredGuardedFetch(options: GuardedDispatchOptions): GuardedDispatchHandle {
		const permit: GuardedPermit = { registered: false, consumed: false, released: false };
		const baseFetch = options.baseFetch ?? globalThis.fetch;
		const pinned = pinFormatOf(options.model.api);
		const format = pinned ?? "messages";
		const mode = GUARDED_MODES[format];
		const stopReceipt = messageStopReceipt();
		let unregisterBridge: (() => void) | undefined;
		let sent = false;
		let blockedCode: KeeperPinErrorCode | undefined;
		let blockedReason: string | undefined;
		let httpRefusal: KeeperHttpRefusal | undefined;
		let redirectBlocked = false;
		let pinHeader: string | undefined;
		let sentPin: SentPin | undefined;
		let sentQuote: Quote | undefined;
		let keeperOutcome: KeeperTurnOutcome | undefined;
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
			if (!isGuarded(eligibility) || eligibility.mode !== mode || !eligibility.ok) {
				return failLocal(
					"ineligible",
					isGuarded(eligibility) && !eligibility.ok
						? eligibility.reason
						: "keeper-pin is not active for this model",
				);
			}
			const targetUrl = rewriteGuardedUrl(requestUrlOf(input), eligibility.keeperUrl);
			if (!targetUrl)
				return failLocal("invalid_target", `guarded keeper request URL is not a same-origin ${format} endpoint`);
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
			const guardedHeaders = buildGuardedHeaders(
				input,
				init,
				this.bridge.getAuthHeaders(),
				options.sessionId,
				format,
			);
			if ("error" in guardedHeaders) return failLocal("invalid_headers", guardedHeaders.error);
			let verdict: ReturnType<GuardedDispatchOptions["beforeSend"]>;
			try {
				verdict = options.beforeSend(decoded.parsed);
			} catch (error) {
				return failLocal("ineligible", error instanceof Error ? error.message : String(error));
			}
			if (!verdict.ok) return failLocal("ineligible", verdict.reason);
			if (
				verdict.quote.marker !== eligibility.proven.account ||
				verdict.quote.entry !== eligibility.proven.entry ||
				verdict.quote.operation !== eligibility.operation
			)
				return failLocal("ineligible", "the approved quote no longer matches the proven ordinary answer");
			const pinCache =
				format === "messages"
					? deriveKeeperPinCache(eligibility.proven, decoded.parsed, verdict.quote)
					: deriveResponsesPinCache(decoded.parsed, verdict.quote, onlyPinned(options.model.api));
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
			const { account, entry, billingMode } = eligibility.proven;
			sentPin = { marker: account, entry, billingMode, operation: eligibility.operation };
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

		const onKeeperOutcome = (outcome: KeeperTurnOutcome): void => {
			if (keeperOutcome !== undefined) return;
			keeperOutcome = outcome;
			try {
				options.onKeeperOutcome?.(outcome);
			} catch {}
		};

		// A pi-provimux that does not pin the format would track an unknown mode as an ordinary turn, and one that does not
		// vouch for its own stream might send it past this fetch: never register.
		const register = (): boolean => {
			if (
				this.disposed ||
				permit.released ||
				permit.registered ||
				!this.bridge.isConnected() ||
				this.bridge.isRebindPending() ||
				pinned === undefined ||
				keeperPinUrl(this.bridge.getCapabilities(), pinned) === null ||
				(onlyPinned(options.model.api) && !sendsKeeperFetch(options.model, this.bridge))
			)
				return false;
			try {
				unregisterBridge =
					format === "responses"
						? this.bridge.registerKeeperFetch(guardedFetch, mode, onKeeperOutcome)
						: this.bridge.registerKeeperFetch(guardedFetch, mode);
			} catch {
				return false;
			}
			permit.registered = true;
			this.activePermits.set(guardedFetch, permit);
			this.activeReleases.add(release);
			return true;
		};

		const onProviderStreamEvent = (data: unknown, model: Model<Api>): void | Promise<void> => {
			if (format === "messages") stopReceipt.onEvent(data);
			return options.existingOnProviderStreamEvent?.(data, model);
		};

		const verifyReceipt: GuardedDispatchHandle["verifyReceipt"] = (response, aborted) =>
			format === "messages"
				? stopReceipt.verify(response, aborted, sentPin?.marker)
				: verifyKeeperOutcome(response, aborted, keeperOutcome, sentPin);

		const outcomesSupported = this.bridge.supportsKeeperOutcomes();
		return {
			fetch: guardedFetch,
			onProviderStreamEvent,
			...(format === "responses"
				? { tracked: { outcome: () => keeperOutcome, outcomesSupported, pinned: true } }
				: {}),
			register,
			release,
			verifyReceipt,
			outcome: () => ({
				mode,
				registered: permit.registered,
				sent,
				redirectBlocked,
				receipt: stopReceipt.snapshot(),
				duplicateBlockedCount,
				...(keeperOutcome ? { keeperOutcome } : {}),
				...(blockedCode ? { blockedCode } : {}),
				...(blockedReason ? { blockedReason } : {}),
				...(httpRefusal ? { httpRefusal } : {}),
				...(pinHeader ? { pinHeader } : {}),
				...(sentPin ? { marker: sentPin.marker } : {}),
				...(sentQuote ? { quote: sentQuote } : {}),
			}),
		};
	}

	/** Create and register a one-shot guarded dispatch handle via `bridge.registerKeeperFetch` in its format's mode. */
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
		this.summaries.releaseUnsent();
	}
}
