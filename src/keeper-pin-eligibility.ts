/**
 * Whether a Keeper send of a model goes pinned through Provimux (keeper-pin): the formats the gateway pins (Claude
 * Messages, OpenAI Responses) and the accounts it pins them on; for one send the proven ordinary answer and a
 * single-model route. Pure: the bridge is read, never called to send.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	GatewayAccountView,
	GatewayCapabilities,
	KeeperPinFormat,
	ModelRouteView,
	ProvimuxBridgeClient,
} from "./bridge-client.ts";
import { adapterOf } from "./adapters.ts";
import { chatPinOf, OPENROUTER_PIN } from "./chat-pin.ts";
import { REFUSED } from "./dispatch.ts";
import { isValidKeeperMarker } from "./keeper-pin-request.ts";
import * as R from "../readings/index.ts";
import type { TranslatedOperation } from "./shown-routes.ts";
import type { ProvenAnswer } from "./state-types.ts";

/** The bridge mode a pinned send of each format registers its fetch under. */
export const GUARDED_MODES = {
	messages: "guarded_messages",
	responses: "guarded_responses",
} as const satisfies Record<KeeperPinFormat, string>;
export type GuardedMode = (typeof GUARDED_MODES)[KeeperPinFormat];

export type KeeperEligibility =
	| { readonly mode: "none" }
	| { readonly mode: "unpinned_responses" }
	| {
			readonly mode: GuardedMode;
			readonly ok: true;
			readonly keeperUrl: string;
			/** Upstream readings operation when it differs from the pinned Pi transport. */
			readonly operation?: TranslatedOperation;
			readonly proven: ProvenAnswer & { readonly entry: R.Ref };
	  }
	| {
			readonly mode: GuardedMode;
			readonly ok: false;
			readonly reason: string;
			/** A single listed route can inform controls before a receipt authorizes a send. */
			readonly preview?: { readonly entry: R.Ref; readonly operation: TranslatedOperation };
	  };

/** True when a send of this model goes pinned, eligible now or refused for why it is not. */
export const isGuarded = (
	eligibility: KeeperEligibility | undefined,
): eligibility is Extract<KeeperEligibility, { mode: GuardedMode }> =>
	eligibility?.mode === "guarded_messages" || eligibility?.mode === "guarded_responses";

/** The keeper-pin format of a Pi API, where Provimux has one for it. */
export const pinFormatOf = (api: string): KeeperPinFormat | undefined => adapterOf(api)?.pinFormat ?? undefined;

/**
 * The Pi API of pi-provimux's own stream handler (its copy of Pi's Codex adapter). A Keeper request on it leaves pinned
 * or not at all: never unpinned, never through a handler pi-provimux does not vouch for (`keeperFetchSupportedApis`),
 * never on an account the gateway does not list as pinned.
 */
export const PROVIMUX_STREAM_API = "provimux-codex-responses";
export const onlyPinned = (api: string): boolean => api === PROVIMUX_STREAM_API;

/** Why a pinned-only send did not go out: pi-provimux took no pinned permit for it. */
export const PERMIT_NOT_TAKEN =
	"pi-provimux did not take the pinned send's fetch, and a refresh or summary through its own stream leaves only pinned";

/**
 * True when the bridge serving `model` (connected, settled) says pi-provimux's stream handler for `model.api` sends a
 * Keeper request through the `fetch` Keeper passes (`keeperFetchSupportedApis`).
 */
export function sendsKeeperFetch(
	model: Pick<Model<Api>, "provider" | "api">,
	bridge: Pick<ProvimuxBridgeClient, "providerId" | "getCapabilities">,
): boolean {
	if (bridge.providerId() !== model.provider) return false;
	const capabilities = bridge.getCapabilities();
	return (
		capabilities !== undefined &&
		!capabilities.rebindPending &&
		capabilities.keeperFetchSupportedApis.includes(model.api)
	);
}

/** Why no Keeper request is sent on `accounts`, the ones the gateway does not pin the format on, each named. */
function unpinnedAccounts(accounts: readonly GatewayAccountView[]): string {
	const named = accounts.map((account) => {
		const kind = account.kind === "unknown" ? "" : ` ${account.kind}`;
		const listed = account.keeperPin.length > 0 ? account.keeperPin.join(", ") : "no format";
		return `${account.forecast?.account ?? "an unnamed account"}, ${account.provider}${kind}: its keeper-pin lists ${listed}`;
	});
	return `${REFUSED.accountUnpinned} (${named.join("; ")})`;
}

/** The guarded endpoint of `format` where the gateway lists it in `keeperPinFormats`, else null. */
export function keeperPinUrl(capabilities: GatewayCapabilities | undefined, format: KeeperPinFormat): string | null {
	if (!capabilities || capabilities.rebindPending) return null;
	if (!capabilities.keeperPinFormats.includes(format)) return null;
	return (format === "messages" ? capabilities.keeperMessagesUrl : capabilities.keeperResponsesUrl) || null;
}

const modelBaseOf = (ref: string): string => ref.slice(ref.lastIndexOf("/") + 1);

/**
 * Verify `route` is a single-model route matching `proven` (never a pooled or multi-model alias).
 * Mirrors `provimux_expected.go:40` (pooled/multi-model aliases emit `expected: null`) and rejects
 * multi-entry `answered` lists or divergent physical model names across rows.
 */
export function isSingleModelRoute(
	route: ModelRouteView | undefined,
	proven: Pick<ProvenAnswer, "account" | "entry">,
): { ok: true; account: GatewayAccountView; route: ModelRouteView; entry: R.Ref } | { ok: false; reason: string } {
	if (!isValidKeeperMarker(proven.account)) {
		return { ok: false, reason: "the latest answer's account marker is not a valid keeper-pin marker" };
	}
	if (!proven.entry || !R.isRef(proven.entry)) {
		return {
			ok: false,
			reason: "the latest answer named its account but no providers.dev entry, so its price is not known",
		};
	}
	if (!route || route.accounts.length === 0) {
		return { ok: false, reason: "the gateway lists no accounts for the model, so keeper-pin cannot verify it" };
	}
	const own = route.accounts.filter((listed) => listed.forecast?.account === proven.account);
	if (own.length !== 1 || !own[0]!.forecast) {
		return { ok: false, reason: "the account that answered is not uniquely listed for this model" };
	}
	const forecast = own[0]!.forecast;
	if (forecast.expected === null) {
		return {
			ok: false,
			reason:
				"this Provimux model is a pooled or multi-model alias (no single expected entry), so keeper-pin refuses it",
		};
	}
	if (forecast.expected !== proven.entry) {
		return {
			ok: false,
			reason: "the answering entry differs from the route's single expected entry (remapped or multi-model alias)",
		};
	}
	if (forecast.answered.some((ref) => ref !== proven.entry)) {
		return {
			ok: false,
			reason: "the answering account served multiple entries under this model (pooled or multi-model alias)",
		};
	}
	const models = new Set<string>([modelBaseOf(proven.entry)]);
	for (const listed of route.accounts) {
		const rowForecast = listed.forecast;
		if (!rowForecast) continue;
		if (rowForecast.expected) models.add(modelBaseOf(rowForecast.expected));
		for (const ref of rowForecast.answered) models.add(modelBaseOf(ref));
	}
	if (models.size > 1) {
		return {
			ok: false,
			reason: "this Provimux route spans multiple models (multi-model alias), so keeper-pin refuses it",
		};
	}
	return { ok: true, account: own[0], route, entry: proven.entry };
}

/** Only a single, vouched Responses route can preview or confirm an upstream translation. */
function translatedOperation(
	model: Pick<Model<Api>, "id" | "api">,
	capabilities: GatewayCapabilities | undefined,
	{ route, account, entry }: Extract<ReturnType<typeof isSingleModelRoute>, { ok: true }>,
): TranslatedOperation | undefined {
	const forecast = account.forecast;
	if (
		!onlyPinned(model.api) ||
		!capabilities?.protocol.supported ||
		!capabilities.keeperOutcomesSupported ||
		route.registeredApi !== model.api ||
		route.modelId !== model.id ||
		route.accounts.length !== 1 ||
		forecast?.model !== model.id ||
		account.kind !== "apikey" ||
		!account.keeperPin.includes("responses")
	)
		return undefined;

	// Compatibility provider names are user-chosen. Only an upstream's exact host and its own entry identify this route.
	const chatPin = chatPinOf(entry);
	if (
		account.host === chatPin.host &&
		entry.startsWith(chatPin.entries) &&
		forecast.billing_mode === null &&
		forecast.adds &&
		Object.keys(forecast.adds).length === 0
	)
		return "chat-completions";
	if (
		account.provider === "gemini" &&
		(account.host === null || account.host === "generativelanguage.googleapis.com") &&
		entry.startsWith("google/")
	)
		return "generate-content";
	return undefined;
}

/**
 * How a Keeper send of `model` goes: pinned where the gateway pins its format on the account that serves it (refused,
 * never unpinned, while it is not eligible), else unpinned on Provimux Responses and as any other request elsewhere.
 * On pi-provimux's own stream (`onlyPinned`) it is pinned or refused, never unpinned.
 */
export function checkGuardedEligibility(
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	bridge: Pick<ProvimuxBridgeClient, "providerId" | "getCapabilities" | "getModelRoute">,
	proven: ProvenAnswer | undefined,
): KeeperEligibility {
	if (bridge.providerId() !== model.provider) return { mode: "none" };
	const format = pinFormatOf(model.api);
	if (!format) return { mode: "none" };
	const mode = GUARDED_MODES[format];
	const refuse = (reason: string): KeeperEligibility => ({ mode, ok: false, reason });
	const pinnedOnly = onlyPinned(model.api);
	if (pinnedOnly && !sendsKeeperFetch(model, bridge)) return refuse(REFUSED.registeredHandler);
	const capabilities = bridge.getCapabilities();
	const keeperUrl = keeperPinUrl(capabilities, format);
	if (!keeperUrl) {
		if (pinnedOnly) return refuse(REFUSED.streamUnpinned);
		return format === "responses" ? { mode: "unpinned_responses" } : { mode: "none" };
	}
	const route = bridge.getModelRoute(model.id);
	if (!proven) {
		// Before any answer: a route none of whose accounts the gateway pins the format on never will be.
		const listed = route?.accounts ?? [];
		const unpinned = listed.filter((account) => !account.keeperPin.includes(format));
		if (listed.length > 0 && unpinned.length === listed.length) return refuse(unpinnedAccounts(unpinned));
		const reason = "no confirmed ordinary Provimux answer establishes a keeper pin for this model";
		const forecast = pinnedOnly && listed.length === 1 ? listed[0]?.forecast : undefined;
		if (forecast?.expected) {
			const single = isSingleModelRoute(route, { account: forecast.account, entry: forecast.expected });
			if (!single.ok) return refuse(reason);
			const operation = translatedOperation(model, capabilities, single);
			if (operation) return { mode, ok: false, reason, preview: { entry: single.entry, operation } };
		}
		return refuse(reason);
	}
	const single = isSingleModelRoute(route, proven);
	if (!single.ok) return refuse(single.reason);
	const own = single.account;
	if (!own.keeperPin.includes(format)) return refuse(unpinnedAccounts([own]));
	const eligible = { mode, ok: true, keeperUrl, proven: { ...proven, entry: single.entry } } as const;
	const operation = translatedOperation(model, capabilities, single);
	// A mismatched Moonshot or OpenRouter listing or receipt must never fall through to an ordinary Responses pin.
	const chatPin = own.host === OPENROUTER_PIN.host ? OPENROUTER_PIN : chatPinOf(single.entry);
	if (
		own.host === chatPin.host ||
		single.entry.startsWith(chatPin.entries) ||
		(pinnedOnly && proven.receipt.api === "chat-completions")
	) {
		if (
			operation !== "chat-completions" ||
			proven.receipt.account !== proven.account ||
			proven.receipt.entry !== single.entry ||
			proven.receipt.api !== operation ||
			proven.receipt.billing_mode !== null ||
			proven.billingMode !== null
		)
			return refuse(
				`the gateway has not confirmed a single native ${chatPin.name} Chat Completions API key with unstated billing`,
			);
		return { ...eligible, operation };
	}
	if (!pinnedOnly || (!single.entry.startsWith("google/") && own.provider !== "gemini")) return eligible;
	if (operation !== "generate-content" || proven.receipt.api !== operation)
		return refuse("the gateway has not confirmed a single native Gemini GenerateContent account for this route");
	return { ...eligible, operation };
}
