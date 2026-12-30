/**
 * Direct Codex (`openai-codex-responses`): which ordinary turn Keeper may repeat, and the one checked SSE request it
 * repeats it with. The turn itself goes out as Pi sends it, over a WebSocket by default (`codex-turn.ts` watches it);
 * every request of Keeper's asks Pi for SSE, the one transport that leaves through a `fetch` it can check. In live runs
 * on GPT-6.2 Sol (~19–20k tokens, no control without the refresh), an SSE refresh at 27m30s read 99.99% and a new WS
 * turn at 55m00s read 99.89%; real Pi 1.11.0 live runs confirmed keep-warm (99.98%), `/compact` (97.86%) and
 * compaction before expiry (97.86%) on default WebSocket. The wire, header, body and receipt checks are `codex-wire.ts`'s.
 */
import { randomBytes } from "node:crypto";
import type { Api, AssistantMessage, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalStrict, isPlainObject, type Payload } from "./cached-request.ts";
import { CodexTurnProbe, type CodexTurnProof, type WatchedOptions } from "./codex-turn.ts";
import {
	clampCodexSessionKey,
	CODEX_REFUSED,
	CODEX_SSE_URL,
	decodeCodexBody,
	extractTerminalProof,
	hasCodexOutputLimit,
	isDirectCodexModel,
	isTerminalEvent,
	isUnoverriddenCodexSubscription,
	requestParts,
	sameRoutingHeaders,
	sameTag,
	tagOf,
	usageMatches,
	verifyCodexHeaders,
	type TerminalProof,
} from "./codex-wire.ts";
import { isRedirectRejection } from "./keeper-pin-wire.ts";
import type { CapturedRequest } from "./state-types.ts";

export {
	CODEX_REFUSED,
	CODEX_SSE_URL,
	decodeCodexBody,
	isCanonicalCodexEndpoint,
	isDirectCodexModel,
} from "./codex-wire.ts";

type IsGateway = (provider: string, api?: string) => boolean;

interface ProvenCodexTurn {
	readonly sessionId: string;
	readonly provider: string;
	readonly modelId: string;
	readonly sentSeq: number;
	readonly answeredAt: number;
	readonly proof: CodexTurnProof;
}

export interface KeeperCodexHandle {
	/** What a Keeper stream asks of Pi's adapter: SSE for this call alone, once, watched up to its receipt. */
	readonly options: {
		readonly transport: "sse";
		readonly maxRetries: 0;
		readonly transformHeaders: (headers: ProviderHeaders) => ProviderHeaders;
		readonly onProviderStreamEvent: (event: unknown) => void;
	};
	readonly fetch: typeof fetch;
	/**
	 * Why nothing more may be sent until the user's next message: the send was redirected, or its finished answer lacks
	 * its receipt. Asked however the send ended, as Pi's adapter turns an error thrown at `fetch` into an answer.
	 */
	readonly haltReason: (answer?: AssistantMessage) => string | undefined;
}

/** Per-instance tracker of the direct Codex turn Keeper may repeat. */
export class CodexSseTracker {
	private readonly hmacKey = randomBytes(32);
	private readonly keeperFetches = new WeakSet<typeof fetch>();
	private pending?: CodexTurnProbe;
	private proven?: ProvenCodexTurn;
	private seenTurn = false;

	clear(): void {
		this.pending = undefined;
		this.proven = undefined;
		this.seenTurn = false;
	}

	/** Watch an ordinary `streamSimple` call on any transport: the options to send it with, where it is watched. */
	observeOrdinaryCall(
		ctx: ExtensionContext | undefined,
		model: unknown,
		opts: Record<string, unknown>,
		sessionId: string | undefined,
		isGateway: IsGateway,
	): Required<WatchedOptions> | undefined {
		if (!isPlainObject(model) || this.keeperFetches.has(opts.fetch as typeof fetch)) return undefined;
		const m = model as unknown as Model<Api>;
		if (m.api !== "openai-codex-responses" || isGateway(m.provider, m.api)) return undefined;
		if (
			!ctx ||
			!sessionId ||
			opts.sessionId !== sessionId ||
			!isDirectCodexModel(m) ||
			!isUnoverriddenCodexSubscription(ctx, m) ||
			opts.cacheRetention === "none" ||
			typeof opts.fetch === "function"
		) {
			this.clear();
			return undefined;
		}
		// Only the latest call is watched: an answer to one it overlaps settles nothing.
		this.proven = undefined;
		this.seenTurn = true;
		this.pending = new CodexTurnProbe(this.hmacKey, m, sessionId, opts.transport === "sse");
		return this.pending.watch(opts, async () =>
			typeof opts.apiKey === "string" ? opts.apiKey : ctx.modelRegistry.getApiKeyForProvider(m.provider),
		);
	}

	/** Bind the watched call to the finished assistant message when every proof check holds. */
	finishOrdinary(
		message: AssistantMessage,
		captured: CapturedRequest | undefined,
		sessionId: string | undefined,
	): void {
		const probe = this.pending;
		this.pending = undefined;
		if (!probe || captured?.sentSeq === undefined || probe.sessionId !== sessionId) return;
		const proof = probe.settle(message, captured);
		this.proven = proof && {
			sessionId,
			provider: message.provider,
			modelId: message.model,
			sentSeq: captured.sentSeq,
			answeredAt: message.timestamp,
			proof,
		};
	}

	/** Why Keeper may not repeat the last direct Codex turn, or `undefined` when every precondition holds. */
	refusal(
		ctx: ExtensionContext | undefined,
		model: Model<Api>,
		captured: CapturedRequest | undefined,
		sessionId: string | undefined,
		isGateway: IsGateway,
	): string | undefined {
		if (model.api !== "openai-codex-responses") return undefined;
		if (isGateway(model.provider, model.api) || !isDirectCodexModel(model)) return CODEX_REFUSED.invalidEndpoint;
		if (!isUnoverriddenCodexSubscription(ctx, model)) return CODEX_REFUSED.unverifiedHandler;
		if (!this.seenTurn) return CODEX_REFUSED.noTurn;
		const turn = this.provenTurn(model, sessionId);
		if (
			!turn ||
			(captured &&
				(captured.sentSeq !== turn.sentSeq ||
					(captured.answeredAt !== undefined && captured.answeredAt !== turn.answeredAt)))
		) {
			return CODEX_REFUSED.unverified;
		}
		return undefined;
	}

	/**
	 * One Keeper SSE request, held at its `fetch` to the proven turn: a single POST to Codex's own endpoint, on the turn's
	 * account and with its headers, carrying exactly the body Keeper built and checked, with no redirect followed.
	 */
	prepareKeeperSend(
		baseFetch: typeof fetch,
		beforeSend: (body: Payload) => string | undefined,
		model: Model<Api>,
		sessionId: string | undefined,
		getBuiltPayload: () => Payload | undefined,
	): KeeperCodexHandle | { reason: string } {
		const turn = this.provenTurn(model, sessionId);
		if (!turn) return { reason: CODEX_REFUSED.unverified };
		let calls = 0;
		let redirected = false;
		let givenHeadersTag: Buffer | undefined;
		let terminal: TerminalProof | undefined;
		let invalidTerminal = false;

		const checkedBody = (...args: Parameters<typeof fetch>): Payload | undefined => {
			const built = getBuiltPayload();
			const req = requestParts(...args);
			if (!built || req?.url !== CODEX_SSE_URL || req.method !== "POST") return undefined;
			const headers = verifyCodexHeaders(req.headers, sessionId, this.hmacKey);
			if (!headers || !sameTag(headers.accountTag, turn.proof.accountTag)) return undefined;
			const sameHeaders =
				"routingHeaders" in turn.proof
					? sameRoutingHeaders(headers.routingHeaders, turn.proof.routingHeaders)
					: givenHeadersTag !== undefined && sameTag(givenHeadersTag, turn.proof.givenHeadersTag);
			const body = decodeCodexBody(req.body, new Headers(req.headers).get("content-encoding"));
			return sameHeaders &&
				body &&
				body.prompt_cache_key === clampCodexSessionKey(sessionId) &&
				hasCodexOutputLimit(body) &&
				canonicalStrict(body) === canonicalStrict(built)
				? body
				: undefined;
		};
		const keeperFetch: typeof fetch = async (input, init) => {
			const body = ++calls === 1 ? checkedBody(input, init) : undefined;
			if (!body) throw new Error(CODEX_REFUSED.changedOrInvalid);
			const why = beforeSend(body);
			if (why) throw new Error(why);
			let res: Response;
			try {
				res = await baseFetch(input, { ...init, redirect: "error" });
			} catch (error) {
				redirected = isRedirectRejection(error);
				throw error;
			}
			if (res.redirected || (res.url !== "" && res.url !== CODEX_SSE_URL)) {
				redirected = true;
				throw new Error(CODEX_REFUSED.redirected);
			}
			return res;
		};
		this.keeperFetches.add(keeperFetch);

		return {
			options: {
				transport: "sse",
				maxRetries: 0,
				transformHeaders: (headers) => {
					givenHeadersTag = tagOf(this.hmacKey, canonicalStrict(headers));
					return headers;
				},
				onProviderStreamEvent: (event) => {
					if (!isTerminalEvent(event)) return;
					const receipt = extractTerminalProof(event);
					if (terminal || !receipt) invalidTerminal = true;
					terminal ??= receipt;
				},
			},
			fetch: keeperFetch,
			haltReason: (answer) => {
				if (redirected) return CODEX_REFUSED.redirected;
				if (!answer || answer.stopReason === "error" || answer.stopReason === "aborted") return undefined;
				return invalidTerminal ||
					!terminal ||
					terminal.responseId !== answer.responseId ||
					!usageMatches(terminal, answer.usage)
					? "the Codex SSE send completed without one matching terminal usage event"
					: undefined;
			},
		};
	}

	private provenTurn(model: Model<Api>, sessionId: string | undefined): ProvenCodexTurn | undefined {
		const turn = this.proven;
		if (!turn || turn.sessionId !== sessionId) return undefined;
		return turn.provider === model.provider && turn.modelId === model.id ? turn : undefined;
	}
}
