/**
 * One ordinary direct Codex turn (`openai-codex-responses`), watched without changing what Pi sends. Pi builds the full
 * body and calls its payload hook before it chooses WebSocket or SSE, and reports the answer's events alike on both, so
 * the body and the receipt are read the same way. The account is not: an SSE request shows it in its headers, and a
 * WebSocket turn never reaches `fetch`, so there it is the account of the login Pi resolves for the call.
 */
import type { Api, AssistantMessage, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { canonicalStrict, isPlainObject } from "./cached-request.ts";
import {
	clampCodexSessionKey,
	CODEX_SSE_URL,
	codexAccountId,
	decodeCodexBody,
	extractTerminalProof,
	hasContinuationId,
	isDirectCodexModel,
	isTerminalEvent,
	requestParts,
	sameTag,
	tagOf,
	usageMatches,
	verifyCodexHeaders,
	type HeaderProof,
	type TerminalProof,
} from "./codex-wire.ts";
import type { CapturedRequest } from "./state-types.ts";

/** What a verified turn holds Keeper's next send to: its account, and the headers it was sent with. */
export type CodexTurnProof =
	/** Over SSE: the headers that left. */
	| HeaderProof
	/** Over a WebSocket: a tag of the headers Pi's runtime gave its adapter, which builds the rest alike each time. */
	| { readonly accountTag: Buffer; readonly givenHeadersTag: Buffer };

/** The stream options of Pi's runtime the probe watches. */
export interface WatchedOptions {
	transformHeaders?: (headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>;
	onPayload?: (payload: unknown, model: unknown) => unknown;
	fetch?: typeof fetch;
	onProviderStreamEvent?: (event: unknown, model: unknown) => unknown;
}

export class CodexTurnProbe {
	readonly sessionId: string;
	private readonly model: Model<Api>;
	private readonly hmacKey: Buffer;
	private readonly explicitSse: boolean;
	private invalid = false;
	private body?: string;
	private fetches = 0;
	private sentOverSse?: HeaderProof;
	private accountTag?: Buffer;
	private givenHeadersTag?: Buffer;
	private terminal?: TerminalProof;

	constructor(hmacKey: Buffer, model: Model<Api>, sessionId: string, explicitSse: boolean) {
		this.hmacKey = hmacKey;
		this.model = model;
		this.sessionId = sessionId;
		this.explicitSse = explicitSse;
	}

	/** The caller's options with this probe watching each: every value the caller passes or returns goes on unchanged. */
	watch(caller: WatchedOptions, accessToken: () => Promise<string | undefined>): Required<WatchedOptions> {
		const baseFetch = globalThis.fetch;
		const account = async () => {
			const token = await accessToken().catch(() => undefined);
			const id = token && codexAccountId(token);
			return id ? tagOf(this.hmacKey, id) : undefined;
		};
		// Read before and after Pi's runtime resolves the login itself: the same account both times is the turn's. A turn
		// asked over SSE names it in its own headers.
		const before = this.explicitSse ? undefined : account();
		return {
			transformHeaders: async (headers) => {
				const given = caller.transformHeaders ? await caller.transformHeaders(headers) : headers;
				this.check(() => {
					this.givenHeadersTag = tagOf(this.hmacKey, canonicalStrict(given));
					return true;
				});
				return given;
			},
			onPayload: async (payload, model) => {
				const next = await caller.onPayload?.(payload, model);
				this.check(() => this.readBody(next ?? payload, model));
				if (before) void Promise.all([before, account()]).then(([was, now]) => this.bindAccount(was, now));
				return next;
			},
			fetch: async (input, init) => {
				let sent: HeaderProof | undefined;
				this.check(() => {
					sent = ++this.fetches === 1 ? this.readRequest(input, init) : undefined;
					return sent !== undefined;
				});
				const response = await baseFetch(input, init);
				this.check(() => {
					if (response.status === 200) this.sentOverSse = sent;
					return !response.redirected && (response.url === "" || response.url === CODEX_SSE_URL);
				});
				return response;
			},
			onProviderStreamEvent: async (event, model) => {
				this.check(() => !isTerminalEvent(event) || this.readTerminal(event));
				await caller.onProviderStreamEvent?.(event, model);
			},
		};
	}

	/** The turn's proof, where its answer and the request Keeper captured are the ones this probe watched. */
	settle(message: AssistantMessage, captured: CapturedRequest): CodexTurnProof | undefined {
		const { provider, id } = this.model;
		if (
			this.invalid ||
			this.body === undefined ||
			this.body !== canonicalStrict(captured.payload) ||
			message.provider !== provider ||
			message.model !== id ||
			captured.model.provider !== provider ||
			captured.model.id !== id ||
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			!this.terminal ||
			this.terminal.responseId !== message.responseId ||
			!usageMatches(this.terminal, message.usage)
		) {
			return undefined;
		}
		// Pi also falls back to SSE where no WebSocket opens: a request that left through `fetch` is the turn.
		if (this.fetches > 0) return this.sentOverSse;
		return this.accountTag && this.givenHeadersTag
			? { accountTag: this.accountTag, givenHeadersTag: this.givenHeadersTag }
			: undefined;
	}

	/** Runs one check; one that fails or throws leaves the turn unproven and never disturbs it. */
	private check(holds: () => boolean): void {
		try {
			if (!holds()) this.invalid = true;
		} catch {
			this.invalid = true;
		}
	}

	private readBody(body: unknown, model: unknown): boolean {
		if (
			!isPlainObject(body) ||
			hasContinuationId(body) ||
			body.prompt_cache_key !== clampCodexSessionKey(this.sessionId) ||
			!isDirectCodexModel(model as Model<Api>)
		) {
			return false;
		}
		this.body = canonicalStrict(body);
		return true;
	}

	private bindAccount(before: Buffer | undefined, after: Buffer | undefined): void {
		if (before && after && sameTag(before, after)) this.accountTag = after;
	}

	private readRequest(...args: Parameters<typeof fetch>): HeaderProof | undefined {
		const request = requestParts(...args);
		if (request?.url !== CODEX_SSE_URL || request.method !== "POST") return undefined;
		const body = decodeCodexBody(request.body, new Headers(request.headers).get("content-encoding"));
		if (!body || canonicalStrict(body) !== this.body) return undefined;
		return verifyCodexHeaders(request.headers, this.sessionId, this.hmacKey);
	}

	private readTerminal(event: unknown): boolean {
		if (this.terminal) return false;
		this.terminal = extractTerminalProof(event);
		return this.terminal !== undefined;
	}
}
