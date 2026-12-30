/**
 * Pure structural validation and mismatch descriptors for `provimux:bridge:v5`.
 * Acyclic leaf module importing only `./bridge-contract.ts` and `../readings/index.ts`.
 */
import {
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type GatewayAccountView,
	type GatewayCapabilities,
	type GatewayEndpointsView,
	type GatewayProtocolStatus,
	type KeeperPinFormat,
	type ModelRouteView,
	type ProvimuxBridgeV5,
} from "./bridge-contract.ts";
import {
	cleanEntryId,
	cleanReportedId,
	type AccountRow,
	type GatewayRouteSnapshot,
	type Upstream,
} from "./models-overrides.ts";
import * as R from "../readings/index.ts";

export const PROVIMUX_PROVIDER_ID = "provimux" as const;

/** Retired channels probed strictly read-only to report a clear upgrade notice (NEVER attached). */
export const RETIRED_BRIDGE_CHANNELS = [
	{ channel: "provimux:bridge:v4", version: 4 },
	{ channel: "provimux:bridge:v3", version: 3 },
] as const;

export const BRIDGE_UPGRADE_COMMAND =
	"pi update --extension npm:pi-provimux --extension npm:pi-cache-keeper, then restart Pi";

export type BridgeMismatch =
	| {
			readonly kind: "version";
			readonly detectedVersion: number;
			readonly expectedVersion: typeof PROVIMUX_BRIDGE_VERSION;
			readonly channel: string;
			readonly providerId: string;
	  }
	| {
			readonly kind: "malformed";
			readonly detectedVersion?: number;
			readonly expectedVersion: typeof PROVIMUX_BRIDGE_VERSION;
			readonly channel: string;
			readonly providerId: string;
	  };

const PROTOCOL_REASONS: ReadonlySet<string> = new Set([
	"http_406",
	"not_protocol_3",
	"offline_no_protocol_3",
	"offline_key_changed",
	"rebind_pending",
	"unreachable",
	"not_configured",
]);

const isPinFormat = (v: unknown): v is KeeperPinFormat => v === "messages" || v === "responses";

export function isProvimuxApi(api: string | undefined): boolean {
	return typeof api === "string" && api.startsWith("provimux-");
}

/** Read a plain property defensively so throwing getters on an incompatible bridge never crash Keeper. */
export function safeProp(obj: unknown, key: string): unknown {
	if (!R.isObj(obj)) return undefined;
	try {
		return obj[key];
	} catch {
		return undefined;
	}
}

export function safeStringProp(obj: unknown, key: string): string | undefined {
	const value = safeProp(obj, key);
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function safeNumberProp(obj: unknown, key: string): number | undefined {
	const value = safeProp(obj, key);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function describeBridgeBlock(mismatch: BridgeMismatch | undefined): {
	readonly refusal: string;
	readonly refreshError: string;
	readonly label: "bridge mismatch" | "bridge not connected";
} {
	if (mismatch) {
		const found = mismatch.kind === "version" ? mismatch.channel : `an incompatible ${mismatch.channel} payload`;
		return {
			label: "bridge mismatch",
			refusal: `pi-provimux is on ${found} and this pi-cache-keeper requires ${PROVIMUX_BRIDGE_CHANNEL}, so nothing paid is sent through it until both extensions are updated and Pi is restarted`,
			refreshError: `pi-provimux is on ${found} and this pi-cache-keeper requires ${PROVIMUX_BRIDGE_CHANNEL} (update both extensions and restart Pi)`,
		};
	}
	return {
		label: "bridge not connected",
		refusal: `pi-provimux is not connected on ${PROVIMUX_BRIDGE_CHANNEL}, so nothing paid is sent through the Provimux gateway until pi-provimux is loaded or updated and Pi is restarted`,
		refreshError: `pi-provimux is not connected on ${PROVIMUX_BRIDGE_CHANNEL} (load or update pi-provimux and restart Pi)`,
	};
}

export function describeMismatchNotice(mismatch: BridgeMismatch): string {
	const found = mismatch.kind === "version" ? `${mismatch.channel}` : `an incompatible ${mismatch.channel} payload`;
	return `pi-cache-keeper · Provimux bridge mismatch: pi-provimux is on ${found} and this pi-cache-keeper requires ${PROVIMUX_BRIDGE_CHANNEL}. Provimux gateway integration is disabled until both extensions are updated (direct Pi providers still work normally). Run: ${BRIDGE_UPGRADE_COMMAND}.`;
}

export function isProtocolStatusLike(value: unknown): value is GatewayProtocolStatus {
	if (!R.isObj(value) || typeof value.supported !== "boolean") return false;
	if (value.supported) return value.version === 3;
	return typeof value.reason === "string" && PROTOCOL_REASONS.has(value.reason);
}

export function isEndpointsLike(value: unknown): value is GatewayEndpointsView {
	return (
		R.isObj(value) &&
		typeof value.rootOrigin === "string" &&
		typeof value.messagesBaseUrl === "string" &&
		typeof value.responsesBaseUrl === "string" &&
		typeof value.inferenceBaseUrl === "string" &&
		typeof value.keeperMessagesUrl === "string" &&
		typeof value.keeperResponsesUrl === "string"
	);
}

export function isCapabilitiesLike(value: unknown): value is GatewayCapabilities {
	return (
		R.isObj(value) &&
		isProtocolStatusLike(value.protocol) &&
		typeof value.rebindPending === "boolean" &&
		Array.isArray(value.keeperPinFormats) &&
		value.keeperPinFormats.every(isPinFormat) &&
		typeof value.keeperOutcomesSupported === "boolean" &&
		typeof value.sessionRouteSupported === "boolean" &&
		(value.keeperMessagesUrl === null || typeof value.keeperMessagesUrl === "string") &&
		(value.keeperResponsesUrl === null || typeof value.keeperResponsesUrl === "string") &&
		Array.isArray(value.keeperFetchSupportedApis) &&
		value.keeperFetchSupportedApis.every((api) => typeof api === "string") &&
		(value.endpoints === null || isEndpointsLike(value.endpoints)) &&
		typeof value.getAuthHeaders === "function"
	);
}

/**
 * Full structural & capability validation at the bridge boundary.
 * Calls `value.getCapabilities()` inside `try/catch` so a partial or throwing v4-shaped host
 * (missing `keeperPinFormats` or `keeperFetchSupportedApis`) is rejected before attach and NEVER throws `TypeError`.
 */
export function isBridgeLike(value: unknown): value is ProvimuxBridgeV5 {
	if (
		!R.isObj(value) ||
		value.version !== PROVIMUX_BRIDGE_VERSION ||
		typeof value.providerId !== "string" ||
		value.providerId.trim().length === 0 ||
		typeof value.agentDir !== "string" ||
		value.agentDir.trim().length === 0 ||
		(value.instanceScope !== undefined && typeof value.instanceScope !== "string") ||
		typeof value.getReadingsCatalog !== "function" ||
		typeof value.ensureReadingsProviders !== "function" ||
		typeof value.getCapabilities !== "function" ||
		typeof value.getModelRoute !== "function" ||
		typeof value.getAllModelRoutes !== "function" ||
		typeof value.registerKeeperFetch !== "function" ||
		typeof value.onStartupUpdate !== "function" ||
		typeof value.onConfirmedTurnOutcome !== "function" ||
		!R.isObj(value.warmGuard) ||
		typeof value.warmGuard.isAccountMarkedAgainst !== "function" ||
		typeof value.warmGuard.getDeclaredLifetimes !== "function"
	) {
		return false;
	}
	try {
		return isCapabilitiesLike(value.getCapabilities());
	} catch {
		return false;
	}
}

/** Validate a `ModelRouteView` so `account.keeperPin` is guaranteed to be a valid array. */
export function sanitizeModelRouteView(value: unknown): ModelRouteView | undefined {
	if (
		!R.isObj(value) ||
		typeof value.modelId !== "string" ||
		(value.ownedBy !== null && typeof value.ownedBy !== "string") ||
		typeof value.registeredApi !== "string" ||
		!Array.isArray(value.accounts)
	) {
		return undefined;
	}
	const accounts: GatewayAccountView[] = [];
	for (const raw of value.accounts) {
		if (!R.isObj(raw) || typeof raw.provider !== "string" || !Array.isArray(raw.keeperPin)) return undefined;
		if (!raw.keeperPin.every(isPinFormat)) return undefined;
		accounts.push(raw as unknown as GatewayAccountView);
	}
	return value as unknown as ModelRouteView;
}

/** A subscription login (`true`), an API key (`false`), or `undefined` when the gateway does not say. */
function subscriptionOf(kind: GatewayAccountView["kind"] | undefined): boolean | undefined {
	if (kind === "oauth") return true;
	if (kind === "apikey") return false;
	return undefined;
}

/** Convert a protocol-3 `ModelRouteView` into Keeper's sanitized `GatewayRouteSnapshot`. */
export function toGatewayRouteSnapshot(view: ModelRouteView): GatewayRouteSnapshot {
	const accounts: AccountRow[] = [];
	const prioritized: Array<{ priority: number; upstream: Upstream }> = [];
	for (const listed of view.accounts) {
		const forecast = listed.forecast;
		const subscription = subscriptionOf(listed.kind);
		const provider = cleanReportedId(listed.provider) ?? PROVIMUX_PROVIDER_ID;
		const account = forecast ? cleanReportedId(forecast.account) : undefined;
		const priority =
			typeof listed.priority === "number" && Number.isFinite(listed.priority) ? listed.priority : undefined;
		const answered = forecast
			? forecast.answered.map(cleanEntryId).filter((entry): entry is string => entry !== undefined)
			: [];
		const expected = forecast?.expected ? (cleanEntryId(forecast.expected) ?? null) : null;
		const adds: Record<string, string> | null = !forecast || forecast.adds === null ? null : { ...forecast.adds };
		const billingMode = forecast?.billing_mode ?? null;
		accounts.push({
			...(account ? { account } : {}),
			...(priority !== undefined ? { priority } : {}),
			...(subscription !== undefined ? { subscription } : {}),
			answered,
			expected,
			adds,
			billingMode,
		});
		prioritized.push({
			priority: priority ?? Number.NEGATIVE_INFINITY,
			upstream: {
				provider,
				...(subscription !== undefined ? { subscription } : {}),
				entry: answered[0] ?? expected ?? null,
				...(account ? { account } : {}),
				billingMode,
			},
		});
	}
	const topPriority = prioritized.reduce(
		(highest, item) => Math.max(highest, item.priority),
		Number.NEGATIVE_INFINITY,
	);
	const upstreams = prioritized.filter((item) => item.priority === topPriority).map((item) => item.upstream);
	const fallbacks = prioritized.filter((item) => item.priority < topPriority).map((item) => item.upstream);
	return {
		upstreams,
		...(fallbacks.length > 0 ? { fallbacks } : {}),
		...(accounts.length > 0 ? { accounts } : {}),
		registeredApi: view.registeredApi,
	};
}

/** Build the sanitized `Upstream` tuple representing an attributed protocol-3 receipt. */
export function upstreamFromReceipt(receipt: R.AnsweredAttempt, route: ModelRouteView | undefined): Upstream[] {
	const account = cleanReportedId(receipt.account);
	const entry = receipt.entry === null ? null : (cleanEntryId(receipt.entry) ?? null);
	const matched = route?.accounts.find((listed) => listed.forecast?.account === receipt.account);
	const entryProvider = entry ? R.splitRef(entry)?.provider : undefined;
	const provider = cleanReportedId(matched?.provider) ?? entryProvider ?? PROVIMUX_PROVIDER_ID;
	const subscription = subscriptionOf(matched?.kind);
	return [
		{
			provider,
			...(subscription !== undefined ? { subscription } : {}),
			entry,
			...(account ? { account } : {}),
			billingMode: receipt.billing_mode,
		},
	];
}

/** Classify an incompatible bridge announcement or reply into a typed `BridgeMismatch`. */
export function classifyMismatch(incoming: unknown, channel: string, versionHint?: number): BridgeMismatch {
	const version = versionHint ?? safeNumberProp(incoming, "version");
	const providerId = safeStringProp(incoming, "providerId") ?? PROVIMUX_PROVIDER_ID;
	if (version !== undefined && version !== PROVIMUX_BRIDGE_VERSION) {
		return {
			kind: "version",
			detectedVersion: version,
			expectedVersion: PROVIMUX_BRIDGE_VERSION,
			channel,
			providerId,
		};
	}
	return {
		kind: "malformed",
		...(version !== undefined ? { detectedVersion: version } : {}),
		expectedVersion: PROVIMUX_BRIDGE_VERSION,
		channel,
		providerId,
	};
}
