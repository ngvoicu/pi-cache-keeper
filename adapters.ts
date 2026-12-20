/**
 * What each Pi format lets this extension send, in one table: a format with a row has its cached prefix repeated by a
 * summary and its cache refreshed, both through `options.fetch`, where the gate checks them at the moment they are sent.
 * Rows name formats, never models or providers. Every row was checked against Pi's own adapter
 * (`@earendil-works/pi-ai/dist/api/<format>.js`): where it puts the message array and the output limit, and that it
 * sends through `options.fetch`. A format without a row is left to Pi, for the reason `UNSENT` gives.
 */
import type { KeeperPinFormat } from "./bridge-contract.ts";

/** A path into a request payload: `["max_tokens"]`, `["config", "maxOutputTokens"]`. */
export type PayloadPath = readonly string[];

export interface AdapterCapability {
	/** Top-level key of the message array in the payload `before_provider_request` sees. */
	readonly prefixKey: "messages" | "input" | "contents";
	/** What an answer's usage proves: the lifetime it wrote ("tier"), or only that the cache was used ("use"). */
	readonly wire: "tier" | "use";
	/** `tool_choice: "none"` leaves this format's cached prefix intact. */
	readonly toolChoiceNone: boolean;
	/** The highest effort a summary sent before expiry asks for; undefined: the session's effort. */
	readonly effortCap: "low" | undefined;
	/**
	 * The keeper-pin format Provimux holds a summary of this format to the answer's account with, at the moment it is
	 * sent (Claude Messages as always; OpenAI Responses where the gateway lists it); null: Provimux has none for it.
	 */
	readonly pinFormat: KeeperPinFormat | null;
	/** Where the adapter puts the output limit `maxTokens` asks for: a refresh carries at least one, none above `refreshCap`. */
	readonly limitPaths: readonly PayloadPath[];
	/** The limit the adapter builds for a one-token refresh (`maxTokens: 1`; the Responses formats raise it to 16). */
	readonly refreshCap: number;
	/** Per-request values the adapter puts in the payload, part of no cache: a resend takes them from its own request. */
	readonly perRequestPaths: readonly PayloadPath[];
	/** Requires a proven direct explicit SSE ordinary turn (`codex-sse.ts`); excluded from unconditional `FETCH_APIS`. */
	readonly requiresProvenDirectSse?: true;
}

const OPENAI_RESPONSES = {
	prefixKey: "input",
	wire: "use",
	toolChoiceNone: true,
	effortCap: "low",
	limitPaths: [["max_output_tokens"]],
	refreshCap: 16,
	perRequestPaths: [],
} as const;
const GEMINI = {
	prefixKey: "contents",
	wire: "use",
	toolChoiceNone: false,
	effortCap: undefined,
	pinFormat: null,
	limitPaths: [["config", "maxOutputTokens"]],
	refreshCap: 1,
	// The SDK takes the request's abort signal inside its config.
	perRequestPaths: [["config", "abortSignal"]],
} as const;

export const ADAPTERS: Readonly<Record<string, AdapterCapability>> = Object.freeze({
	"anthropic-messages": {
		prefixKey: "messages",
		wire: "tier",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: "messages",
		limitPaths: [["max_tokens"]],
		refreshCap: 1,
		perRequestPaths: [],
	},
	"openai-responses": { ...OPENAI_RESPONSES, pinFormat: "responses" },
	// Direct Codex (Pi's ChatGPT OAuth adapter): uses WebSocket unless explicit `transport: "sse"`. Only an ordinary
	// turn proven to have used explicit SSE may be replayed, forced to SSE with exact prefix/account/fetch checks
	// (`codex-sse.ts`). Kept out of unconditional `FETCH_APIS` and inside `WEBSOCKET_APIS`.
	"openai-codex-responses": {
		prefixKey: "input",
		wire: "use",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: null,
		limitPaths: [["max_output_tokens"]],
		refreshCap: 16,
		perRequestPaths: [],
		requiresProvenDirectSse: true,
	},
	// pi-provimux's copy of Pi's Codex adapter (`openai-codex-responses.js`): the Responses body, which pi-provimux sends
	// over HTTP through `options.fetch` once it took Keeper's pinned permit. It leaves pinned or not at all
	// (keeper-pin-eligibility.ts).
	"provimux-codex-responses": { ...OPENAI_RESPONSES, pinFormat: "responses" },
	"azure-openai-responses": { ...OPENAI_RESPONSES, pinFormat: null },
	"openai-completions": {
		prefixKey: "messages",
		wire: "use",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: null,
		// As the model's compat says.
		limitPaths: [["max_tokens"], ["max_completion_tokens"]],
		refreshCap: 1,
		perRequestPaths: [],
	},
	"mistral-conversations": {
		prefixKey: "messages",
		wire: "use",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: null,
		// Named `max_tokens` on the wire; the payload Pi's hook sees says `maxTokens`.
		limitPaths: [["maxTokens"]],
		refreshCap: 1,
		perRequestPaths: [],
	},
	"google-interactions": {
		prefixKey: "input",
		wire: "use",
		toolChoiceNone: false,
		effortCap: undefined,
		pinFormat: null,
		limitPaths: [["generation_config", "max_output_tokens"]],
		refreshCap: 1,
		perRequestPaths: [],
	},
	"google-generative-ai": GEMINI,
	"google-vertex": GEMINI,
});

/** The capability row of a Pi format, or undefined where it has none. */
export const adapterOf = (api: string): AdapterCapability | undefined =>
	Object.hasOwn(ADAPTERS, api) ? ADAPTERS[api] : undefined;

/** Unconditional HTTP formats checked at send (excludes conditional `requiresProvenDirectSse` rows). */
export const FETCH_APIS: ReadonlySet<string> = new Set(
	Object.entries(ADAPTERS).flatMap(([api, row]) => (row.requiresProvenDirectSse ? [] : [api])),
);

/** True when `api` is the conditional direct Codex SSE format (`openai-codex-responses`). */
export const isDirectCodexSseApi = (api: string | undefined): boolean =>
	api !== undefined && adapterOf(api)?.requiresProvenDirectSse === true;

/** Why a format without a capability row gets no summary or refresh of this extension's: what its requests do instead. */
const UNSENT: Readonly<Record<string, string>> = Object.freeze({
	"openai-codex-responses":
		"go over a WebSocket, which the gate can't check at the moment they are sent, and whether a summary sent over HTTP reads the cache a WebSocket turn wrote is unmeasured",
	"pi-messages": "carry no message array a summary could repeat exactly as it was sent",
	"bedrock-converse-stream":
		"leave through the AWS SDK, which takes no custom fetch: the gate can't check them at the moment they are sent",
});

export const unsentApi = (api: string): string =>
	api === "claude-bridge"
		? "a summary through pi-claude-bridge can't be checked by the gate at the moment it is sent, so this extension doesn't send one"
		: `its requests (${api}) ${Object.hasOwn(UNSENT, api) ? UNSENT[api] : "can't be checked by the gate at the moment they are sent"}, so this extension sends none`;
