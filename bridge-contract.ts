/**
 * The `provimux:bridge:v4` contract as `pi-cache-keeper` sees it (matching `pi-provimux`
 * `extensions/bridge-contract.ts`): the channel, its version, and the types of the bridge a Provimux host
 * announces over `pi.events`.
 */
import type * as R from "./readings/index.ts";

export const PROVIMUX_BRIDGE_CHANNEL = "provimux:bridge:v4" as const;
export const PROVIMUX_BRIDGE_VERSION = 4 as const;

export type GatewayProtocolStatus =
	| { readonly supported: true; readonly version: 3 }
	| {
			readonly supported: false;
			readonly reason:
				| "http_406"
				| "not_protocol_3"
				| "offline_no_protocol_3"
				| "offline_key_changed"
				| "rebind_pending"
				| "unreachable"
				| "not_configured";
	  };

/** A request format a Provimux keeper pin can guard: Claude Messages or OpenAI Responses. */
export type KeeperPinFormat = "messages" | "responses";
/**
 * How a fetch Keeper registers is carried: `guarded_messages` untracked (Keeper reads its own receipt),
 * `guarded_responses` (a pinned Responses send) and `unpinned_responses` tracked as `keeper_paid`.
 */
export type KeeperFetchMode = "guarded_messages" | "guarded_responses" | "unpinned_responses";
export type TurnOperationKind = "ordinary" | "builtin_warm";
export type UnattributedReason = "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated";

export interface GatewayAccountView {
	readonly provider: string;
	readonly kind: "oauth" | "apikey" | "unknown";
	readonly priority: number;
	readonly host: string | null;
	readonly forecast: R.AccountForecast | null;
	/** The formats the gateway pins on this account (its row's `keeper_pin`); `[]` when the row names none. */
	readonly keeperPin: readonly KeeperPinFormat[];
}

export interface ModelRouteView {
	readonly modelId: string;
	readonly ownedBy: string | null;
	readonly accounts: readonly GatewayAccountView[];
	readonly registeredApi: string;
}

export interface GatewayEndpointsView {
	readonly rootOrigin: string;
	readonly messagesBaseUrl: string;
	readonly responsesBaseUrl: string;
	readonly inferenceBaseUrl: string;
	readonly keeperMessagesUrl: string;
	readonly keeperResponsesUrl: string;
}

export interface GatewayCapabilities {
	readonly protocol: GatewayProtocolStatus;
	readonly rebindPending: boolean;
	/**
	 * Every format the gateway pins (its model list's `keeper_pin`); empty when it pins none, without protocol 3, while
	 * rebinding, and once disposed.
	 */
	readonly keeperPinFormats: readonly KeeperPinFormat[];
	readonly keeperOutcomesSupported: boolean;
	readonly sessionRouteSupported: boolean;
	/** The guarded endpoint of each format, known whenever the gateway address is; whether it pins is `keeperPinFormats`. */
	readonly keeperMessagesUrl: string | null;
	readonly keeperResponsesUrl: string | null;
	/**
	 * The registered APIs whose sends go through a fetch Keeper registers as `guarded_responses`, once, over HTTP with
	 * a plain UTF-8 JSON body; empty without protocol 3, while rebinding, once disposed, and when the Codex stream could
	 * not be made to send uncompressed.
	 */
	readonly keeperFetchSupportedApis: readonly string[];
	readonly endpoints: GatewayEndpointsView | null;
	getAuthHeaders(): { readonly Authorization: string } | null;
}

export interface ConfirmedTurnBase {
	readonly version: typeof PROVIMUX_BRIDGE_VERSION;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: string;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: TurnOperationKind;
	readonly dispatchAt: R.Instant;
	readonly completedAt: R.Instant;
	readonly sentFacts: Readonly<Partial<R.Facts>>;
	readonly usage: Readonly<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
}

export type ConfirmedTurnOutcomeEvent =
	| (ConfirmedTurnBase & {
			readonly kind: "attributed";
			readonly receipt: R.AnsweredAttempt;
			readonly settlement: {
				readonly billing: R.Billing;
				readonly reference: R.Reference | null;
				readonly writeUsd: number | null;
				readonly totalUsd: number | null;
				readonly priceUnknown: boolean;
			};
	  })
	| (ConfirmedTurnBase & {
			readonly kind: "unattributed_ordinary";
			readonly operation: "ordinary";
			readonly reason: UnattributedReason;
	  });

export type KeeperTurnBase = Omit<ConfirmedTurnBase, "operation"> & {
	readonly operation: "keeper_paid";
	readonly stopReason?: string;
};
export type KeeperTurnOutcome =
	| (KeeperTurnBase & {
			readonly kind: "attributed";
			readonly receipt: R.AnsweredAttempt;
			readonly settlement: {
				readonly billing: R.Billing;
				readonly reference: R.Reference | null;
				readonly writeUsd: number | null;
				readonly totalUsd: number | null;
				readonly priceUnknown: boolean;
			};
	  })
	| (KeeperTurnBase & { readonly kind: "unattributed"; readonly reason: UnattributedReason });

export interface DeclaredLifetimes {
	short?: number;
	long?: number;
}

export interface WarmGuardView {
	isAccountMarkedAgainst(account: string): boolean;
	getDeclaredLifetimes(modelId: string): DeclaredLifetimes | undefined;
	setKeeperActive(active: boolean): void;
}

export interface ProvimuxBridgeV4 {
	readonly version: typeof PROVIMUX_BRIDGE_VERSION;
	readonly providerId: string;
	readonly agentDir: string;
	readonly instanceScope?: string;
	getReadingsCatalog(): R.ReadingsCatalog;
	ensureReadingsProviders(
		providers: readonly string[],
		options?: Readonly<R.EnsureProvidersOptions>,
	): Promise<R.ReadingsCatalog>;
	getCapabilities(): GatewayCapabilities;
	getModelRoute(modelId: string): ModelRouteView | undefined;
	getAllModelRoutes(): ReadonlyMap<string, ModelRouteView>;
	registerKeeperFetch(
		fetchFn: typeof fetch,
		mode: KeeperFetchMode,
		onOutcome?: (outcome: KeeperTurnOutcome) => void,
	): () => void;
	onStartupUpdate(listener: () => void): () => void;
	onConfirmedTurnOutcome(listener: (event: ConfirmedTurnOutcomeEvent) => void): () => void;
	readonly warmGuard: WarmGuardView;
}

export type ProvimuxBridgeMessage =
	| {
			readonly kind: "discover";
			readonly version: typeof PROVIMUX_BRIDGE_VERSION;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly reply: (bridge: ProvimuxBridgeV4) => void;
	  }
	| {
			readonly kind: "ready";
			readonly version: typeof PROVIMUX_BRIDGE_VERSION;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly bridge: ProvimuxBridgeV4;
	  };
