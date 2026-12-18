/**
 * Whether a Keeper send of a model goes pinned through Provimux (keeper-pin): the formats the gateway pins (Claude
 * Messages, OpenAI Responses), and for one send the proven ordinary answer and a single-model route. Pure: the bridge
 * is read, never called to send.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { GatewayCapabilities, KeeperPinFormat, ModelRouteView, ProvimuxBridgeClient } from "./bridge-client.ts";
import { adapterOf } from "./adapters.ts";
import { isValidKeeperMarker } from "./keeper-pin-request.ts";
import * as R from "./readings/index.ts";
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
			readonly proven: ProvenAnswer & { readonly entry: R.Ref };
	  }
	| { readonly mode: GuardedMode; readonly ok: false; readonly reason: string };

/** True when a send of this model goes pinned, eligible now or refused for why it is not. */
export const isGuarded = (
	eligibility: KeeperEligibility | undefined,
): eligibility is Extract<KeeperEligibility, { mode: GuardedMode }> =>
	eligibility?.mode === "guarded_messages" || eligibility?.mode === "guarded_responses";

/** The keeper-pin format of a Pi API, where Provimux has one for it. */
export const pinFormatOf = (api: string): KeeperPinFormat | undefined => adapterOf(api)?.pinFormat ?? undefined;

/**
 * Whether the gateway keeps its record of a conversation as long as the lifetime its last request stated (its model
 * list's `keeper_record: "lifetime"`), so a keeper request at the end of a long lifetime is still admitted. A gateway
 * without it drops the record after its affinity TTL (an hour by default) and refuses that request.
 */
export const keeperRecordLasts = (capabilities: GatewayCapabilities | undefined): boolean =>
	capabilities?.keeperRecord === "lifetime";

/**
 * The guarded endpoint of `format` where the gateway pins it, else null. A pi-provimux without `keeperPinFormats`
 * predates per-format pins: it pins Claude Messages alone, by `keeperPinSupported`.
 */
export function keeperPinUrl(capabilities: GatewayCapabilities | undefined, format: KeeperPinFormat): string | null {
	if (!capabilities || capabilities.rebindPending) return null;
	const formats = capabilities.keeperPinFormats;
	if (format === "messages") {
		const pins = capabilities.keeperPinSupported && (formats === undefined || formats.includes("messages"));
		return pins ? capabilities.keeperMessagesUrl || null : null;
	}
	return formats?.includes("responses") ? capabilities.keeperResponsesUrl || null : null;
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
): { ok: true } | { ok: false; reason: string } {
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
	return { ok: true };
}

/**
 * How a Keeper send of `model` goes: pinned where the gateway pins its format (refused, never unpinned, while it is
 * not eligible), else unpinned on Provimux Responses and as any other request elsewhere.
 */
export function checkGuardedEligibility(
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	bridge: Pick<ProvimuxBridgeClient, "providerId" | "isRebindPending" | "getCapabilities" | "getModelRoute">,
	proven: ProvenAnswer | undefined,
): KeeperEligibility {
	if (bridge.providerId() !== model.provider) return { mode: "none" };
	const format = pinFormatOf(model.api);
	if (!format) return { mode: "none" };
	const mode = GUARDED_MODES[format];
	if (format === "messages" && bridge.isRebindPending()) {
		return {
			mode,
			ok: false,
			reason: "the Provimux bridge is still settling startup authentication (rebind pending)",
		};
	}
	const keeperUrl = keeperPinUrl(bridge.getCapabilities(), format);
	if (!keeperUrl) return format === "responses" ? { mode: "unpinned_responses" } : { mode: "none" };
	if (!proven) {
		return {
			mode,
			ok: false,
			reason: "no confirmed ordinary Provimux answer establishes a keeper pin for this model",
		};
	}
	const single = isSingleModelRoute(bridge.getModelRoute(model.id), proven);
	if (!single.ok) return { mode, ok: false, reason: single.reason };
	return { mode, ok: true, keeperUrl, proven: proven as ProvenAnswer & { readonly entry: R.Ref } };
}
