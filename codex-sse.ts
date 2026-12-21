/**
 * Direct Codex (`openai-codex-responses`) explicit SSE ordinary-turn proof tracker and single-shot
 * Keeper SSE `fetch` wrapper. Delegates pure wire/header/body/receipt checks to `codex-wire.ts`.
 */
import { randomBytes } from "node:crypto";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalStrict, isPlainObject, type Payload } from "./cached-request.ts";
import {
	CODEX_REFUSED,
	CODEX_SSE_URL,
	decodeCodexBody,
	extractTerminalProof,
	isDirectCodexModel,
	isUnoverriddenCodexSubscription,
	notExplicitSseReason,
	requestParts,
	sameRoutingHeaders,
	sameTag,
	usageMatches,
	verifyCodexHeaders,
	type HeaderProof,
	type TerminalProof,
} from "./codex-wire.ts";
import * as R from "./readings/index.ts";
import type { CapturedRequest } from "./state-types.ts";

export {
	CODEX_REFUSED,
	CODEX_SSE_URL,
	decodeCodexBody,
	isCanonicalCodexEndpoint,
	isDirectCodexModel,
} from "./codex-wire.ts";

const ALLOWED_CODEX_TRANSPORTS = new Set(["sse", "ws", "websocket", "websocket-cached", "auto"]);

interface PendingProbe {
	readonly sessionId: string;
	readonly modelId: string;
	readonly provider: string;
	invalidated: boolean;
	hookCanonical?: string;
	fetchCount: number;
	bodyMatched: boolean;
	responseOk: boolean;
	redirected: boolean;
	headerProof?: HeaderProof;
	terminalCount: number;
	terminal?: TerminalProof;
}

interface ProvenCodexTurn {
	readonly sessionId: string;
	readonly provider: string;
	readonly modelId: string;
	readonly sentSeq: number;
	readonly answeredAt: number;
	readonly headerProof: HeaderProof;
}

export interface KeeperCodexHandle {
	readonly fetch: typeof fetch;
	readonly onProviderStreamEvent: (event: unknown) => void;
	readonly verifyTerminal: (message: AssistantMessage) => string | undefined;
	readonly wasRedirected: () => boolean;
	readonly release: () => void;
}

/** Per-instance tracker of direct Codex explicit SSE ordinary-turn proofs. */
export class CodexSseTracker {
	private readonly hmacKey = randomBytes(32);
	private pending?: PendingProbe;
	private proven?: ProvenCodexTurn;
	private lastTransport?: string;
	private keeperDepth = 0;

	clear(): void {
		this.pending = undefined;
		this.proven = undefined;
		this.lastTransport = undefined;
	}

	/**
	 * Observe an ordinary `streamSimple` call without altering the user's transport or blocking it.
	 * Returns option wrappers only when explicit `transport: "sse"` is used on unoverridden direct Codex.
	 */
	observeOrdinaryCall(
		ctx: ExtensionContext | undefined,
		model: unknown,
		opts: Record<string, unknown>,
		sessionId: string | undefined,
		isGateway: (provider: string, api?: string) => boolean,
	): Partial<Record<"onPayload" | "fetch" | "onProviderStreamEvent", unknown>> | undefined {
		if (this.keeperDepth > 0 || !isPlainObject(model)) return undefined;
		const m = model as unknown as Model<Api>;
		if (m.api !== "openai-codex-responses" || isGateway(m.provider, m.api)) return undefined;
		if (
			!sessionId ||
			opts.sessionId !== sessionId ||
			!isDirectCodexModel(m) ||
			!isUnoverriddenCodexSubscription(ctx, m)
		) {
			this.clear();
			return undefined;
		}
		if (opts.cacheRetention === "none" || typeof opts.fetch === "function") {
			this.clear();
			return undefined;
		}
		const transport =
			typeof opts.transport === "string" && ALLOWED_CODEX_TRANSPORTS.has(opts.transport)
				? opts.transport
				: "omitted";
		this.lastTransport = transport;
		if (transport !== "sse") {
			this.pending = undefined;
			this.proven = undefined;
			return undefined;
		}
		// Any overlapping call invalidates the previous probe so parallel requests cannot steal proof.
		if (this.pending) this.pending.invalidated = true;
		this.proven = undefined;
		const probe: PendingProbe = {
			sessionId,
			modelId: m.id,
			provider: m.provider,
			invalidated: false,
			fetchCount: 0,
			bodyMatched: false,
			responseOk: false,
			redirected: false,
			terminalCount: 0,
		};
		this.pending = probe;
		const innerOnPayload = opts.onPayload;
		const innerStreamEvent = opts.onProviderStreamEvent;
		const origFetch = globalThis.fetch;

		return {
			onPayload: async (payload: unknown, hookModel: unknown) => {
				const next =
					typeof innerOnPayload === "function"
						? await (innerOnPayload as (p: unknown, m: unknown) => unknown)(payload, hookModel)
						: undefined;
				const finalBody = next ?? payload;
				try {
					if (isPlainObject(finalBody) && !probe.invalidated) probe.hookCanonical = canonicalStrict(finalBody);
					else probe.invalidated = true;
				} catch {
					probe.invalidated = true;
				}
				return next;
			},
			fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				try {
					probe.fetchCount++;
					const req = requestParts(input, init);
					if (probe.fetchCount !== 1 || !probe.hookCanonical || probe.invalidated || !req) {
						probe.invalidated = true;
					} else if (req.url === CODEX_SSE_URL && req.method === "POST") {
						const hp = verifyCodexHeaders(req.headers, sessionId, this.hmacKey);
						const decoded = decodeCodexBody(req.body, new Headers(req.headers).get("content-encoding"));
						if (hp && decoded && canonicalStrict(decoded) === probe.hookCanonical) {
							probe.headerProof = hp;
							probe.bodyMatched = true;
						} else probe.invalidated = true;
					} else probe.invalidated = true;
				} catch {
					probe.invalidated = true;
				}
				const response = await origFetch(input, init);
				try {
					if (response.redirected || (response.url !== "" && response.url !== CODEX_SSE_URL)) {
						probe.redirected = true;
						probe.invalidated = true;
					}
					probe.responseOk = response.status === 200;
				} catch {
					probe.invalidated = true;
				}
				return response;
			},
			onProviderStreamEvent: async (event: unknown, eventModel: unknown) => {
				try {
					const term = extractTerminalProof(event);
					if (term) {
						probe.terminalCount++;
						if (probe.terminalCount === 1) probe.terminal = term;
						else probe.invalidated = true;
					} else if (
						R.isObj(event) &&
						(event.type === "response.completed" || event.type === "response.incomplete")
					) {
						probe.invalidated = true;
					}
				} catch {
					probe.invalidated = true;
				}
				if (typeof innerStreamEvent === "function") {
					await (innerStreamEvent as (e: unknown, m: unknown) => unknown)(event, eventModel);
				}
			},
		};
	}

	/** Bind the pending SSE probe to the finished assistant message when every proof check holds. */
	finishOrdinary(
		message: AssistantMessage,
		captured: CapturedRequest | undefined,
		sessionId: string | undefined,
	): void {
		const probe = this.pending;
		this.pending = undefined;
		if (!probe || !captured || captured.sentSeq === undefined || !sessionId) return;
		if (
			probe.invalidated ||
			probe.sessionId !== sessionId ||
			probe.provider !== message.provider ||
			probe.modelId !== message.model ||
			captured.model.provider !== message.provider ||
			captured.model.id !== message.model ||
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			probe.fetchCount !== 1 ||
			!probe.bodyMatched ||
			!probe.responseOk ||
			probe.redirected ||
			!probe.headerProof ||
			probe.terminalCount !== 1 ||
			!probe.terminal ||
			probe.terminal.responseId !== message.responseId ||
			!usageMatches(probe.terminal, message.usage)
		) {
			this.proven = undefined;
			return;
		}
		this.proven = {
			sessionId,
			provider: message.provider,
			modelId: message.model,
			sentSeq: captured.sentSeq,
			answeredAt: message.timestamp,
			headerProof: probe.headerProof,
		};
	}

	/** Concrete refusal for direct Codex SSE replay, or `undefined` when every precondition holds. */
	refusal(
		ctx: ExtensionContext | undefined,
		model: Model<Api>,
		captured: CapturedRequest | undefined,
		sessionId: string | undefined,
		isGateway: (provider: string, api?: string) => boolean,
	): string | undefined {
		if (model.api !== "openai-codex-responses") return undefined;
		if (isGateway(model.provider, model.api) || !isDirectCodexModel(model)) return CODEX_REFUSED.invalidEndpoint;
		if (!isUnoverriddenCodexSubscription(ctx, model)) return CODEX_REFUSED.unverifiedHandler;
		if (this.lastTransport !== undefined && this.lastTransport !== "sse") {
			return notExplicitSseReason(this.lastTransport);
		}
		const proof = this.proven;
		if (!proof || proof.sessionId !== sessionId || proof.provider !== model.provider || proof.modelId !== model.id) {
			return this.lastTransport === "sse" ? CODEX_REFUSED.unverified : CODEX_REFUSED.notExplicitSse;
		}
		if (
			captured &&
			(captured.sentSeq !== proof.sentSeq ||
				(captured.answeredAt !== undefined && captured.answeredAt !== proof.answeredAt))
		) {
			return CODEX_REFUSED.unverified;
		}
		return undefined;
	}

	/** Wrap a single Keeper Codex SSE send with exact account, header, URL, body, single-POST, and no-redirect checks. */
	prepareKeeperSend(
		baseFetch: typeof fetch,
		beforeSend: (body: Payload) => string | undefined,
		model: Model<Api>,
		sessionId: string | undefined,
		getBuiltPayload: () => Payload | undefined,
	): KeeperCodexHandle | { reason: string } {
		const proof = this.proven;
		if (!proof || proof.sessionId !== sessionId || proof.provider !== model.provider || proof.modelId !== model.id) {
			return { reason: CODEX_REFUSED.unverified };
		}
		this.keeperDepth++;
		let released = false;
		let calls = 0;
		let redirected = false;
		let terminalCount = 0;
		let terminal: TerminalProof | undefined;
		let invalidTerminal = false;

		return {
			fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				if (++calls !== 1) throw new Error(CODEX_REFUSED.changedOrInvalid);
				const built = getBuiltPayload();
				const req = requestParts(input, init);
				if (!built || !req || req.url !== CODEX_SSE_URL || req.method !== "POST") {
					throw new Error(CODEX_REFUSED.changedOrInvalid);
				}
				const hp = verifyCodexHeaders(req.headers, sessionId, this.hmacKey);
				const decoded = decodeCodexBody(req.body, new Headers(req.headers).get("content-encoding"));
				if (
					!hp ||
					!sameTag(hp.accountTag, proof.headerProof.accountTag) ||
					hp.cacheKey !== proof.headerProof.cacheKey ||
					!sameRoutingHeaders(hp.routingHeaders, proof.headerProof.routingHeaders) ||
					!decoded ||
					canonicalStrict(decoded) !== canonicalStrict(built)
				) {
					throw new Error(CODEX_REFUSED.changedOrInvalid);
				}
				const why = beforeSend(decoded);
				if (why) throw new Error(why);
				const res = await baseFetch(input, { ...init, redirect: "error" });
				if (res.redirected || (res.url !== "" && res.url !== CODEX_SSE_URL)) {
					redirected = true;
					throw new Error(CODEX_REFUSED.redirected);
				}
				return res;
			},
			onProviderStreamEvent: (event: unknown) => {
				const term = extractTerminalProof(event);
				if (term) {
					terminalCount++;
					if (terminalCount === 1) terminal = term;
					else invalidTerminal = true;
				} else if (
					R.isObj(event) &&
					(event.type === "response.completed" || event.type === "response.incomplete")
				) {
					invalidTerminal = true;
				}
			},
			verifyTerminal: (message: AssistantMessage) => {
				if (
					invalidTerminal ||
					terminalCount !== 1 ||
					!terminal ||
					terminal.responseId !== message.responseId ||
					!usageMatches(terminal, message.usage)
				) {
					return "the Codex SSE send completed without one matching terminal usage event";
				}
				return undefined;
			},
			wasRedirected: () => redirected,
			release: () => {
				if (!released) {
					released = true;
					this.keeperDepth = Math.max(0, this.keeperDepth - 1);
				}
			},
		};
	}
}
