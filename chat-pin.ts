/**
 * The pinned Responses requests Provimux translates to an upstream's Chat Completions: which upstream an entry names,
 * and the requests the gateway can pin there. A request it would refuse is refused here, before it leaves.
 */
import { isPlainObject, type Payload } from "./cached-request.ts";
import type { TranslatedOperation } from "./shown-routes.ts";

export const CHAT_PIN_REFUSED = {
	moonshot: "Moonshot keeper pins require a per-use refresh with implicit 5m retention and no service tier",
	openRouter:
		"OpenRouter keeper pins require per-use billing and a request without cache, service tier or routing fields of its own",
} as const;

interface ChatPin {
	readonly name: string;
	/** The only host the gateway pins it on; a compatibility provider's own name is user-chosen. */
	readonly host: string;
	readonly entries: string;
	readonly refused: string;
	/** Whether the gateway can pin this Responses body. */
	readonly pinnable: (body: Payload) => boolean;
}

/** Whether `value` holds one of `names` at any depth: the gateway refuses cache fields on nested content parts too. */
function hasField(value: unknown, names: readonly string[]): boolean {
	if (Array.isArray(value)) return value.some((item) => hasField(item, names));
	if (!isPlainObject(value)) return false;
	return (
		names.some((name) => Object.hasOwn(value, name)) || Object.values(value).some((item) => hasField(item, names))
	);
}

/** A single-choice body with no cache fields, service tier, continuation or compaction item. */
const isPlainRequest = (body: Payload): boolean =>
	body.previous_response_id === undefined &&
	body.service_tier === undefined &&
	(body.n === undefined || body.n === 1) &&
	!(
		Array.isArray(body.input) &&
		body.input.some(
			(item) => isPlainObject(item) && (item.type === "compaction" || item.type === "compaction_trigger"),
		)
	) &&
	!hasField(body, ["prompt_cache_options", "prompt_cache_retention", "cache_control"]);

export const MOONSHOT_PIN: ChatPin = {
	name: "Moonshot",
	host: "api.moonshot.ai",
	entries: "moonshotai/",
	refused: CHAT_PIN_REFUSED.moonshot,
	pinnable: isPlainRequest,
};

/** Fields that leave the default route OpenRouter's entries are priced and timed on, or name another session. */
const OPENROUTER_ROUTING = ["provider", "models", "plugins", "preset", "route", "session_id"];

/** The gateway places OpenRouter's cache markers itself, always of the default lifetime. */
export const OPENROUTER_PIN: ChatPin = {
	name: "OpenRouter",
	host: "openrouter.ai",
	entries: "openrouter/",
	refused: CHAT_PIN_REFUSED.openRouter,
	pinnable: (body) =>
		isPlainRequest(body) &&
		!hasField(body, ["prompt_cache_breakpoint"]) &&
		!OPENROUTER_ROUTING.some((name) => Object.hasOwn(body, name)),
};

/** The rules a translated entry is held to: OpenRouter's for its own entries, else Moonshot's stricter ones. */
export const chatPinOf = (entry: string | null | undefined): ChatPin =>
	entry?.startsWith(OPENROUTER_PIN.entries) ? OPENROUTER_PIN : MOONSHOT_PIN;

/** Whether an approved quote's request reaches OpenRouter through Provimux. */
export const pinsOpenRouter = (quote: { operation?: TranslatedOperation; entry: string }): boolean =>
	quote.operation === "chat-completions" && chatPinOf(quote.entry) === OPENROUTER_PIN;
