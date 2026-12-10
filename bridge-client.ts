/**
 * Consumer side of `provimux:bridge:v3` over `pi.events` (matching `pi-provimux` `extensions/bridge.ts`).
 *
 * Strictly filters by `(canonicalAgentDir, instanceScope)`, supports order-independent handshake
 * (`provimux-first` via `discover` and `keeper-first` via `ready`), coalesces v2 readings shards
 * through `pi-provimux` while paired (zero `cache-keeper-readings-v2.json` written), gates routes /
 * capabilities / auth headers / outcomes while `rebindPending` is true, and exposes
 * `registerKeeperFetch` passthrough for guarded Claude Messages (`keeper-pin.ts`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	cleanEntryId,
	cleanReportedId,
	type AccountRow,
	type GatewayRouteSnapshot,
	type Upstream,
} from "./models-overrides.ts";
import * as R from "./readings/index.ts";
import { getStandaloneClient, type ProfileRuntime } from "./runtime.ts";

export const PROVIMUX_BRIDGE_CHANNEL = "provimux:bridge:v3" as const;
export const PROVIMUX_BRIDGE_VERSION = 3 as const;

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

export type KeeperFetchMode = "guarded_messages" | "unpinned_responses";
export type TurnOperationKind = "ordinary" | "builtin_warm";
export type UnattributedReason = "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated";

export interface GatewayAccountView {
	readonly provider: string;
	readonly kind: "oauth" | "apikey" | "unknown";
	readonly priority: number;
	readonly host: string | null;
	readonly forecast: R.AccountForecast | null;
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
}

export interface GatewayCapabilities {
	readonly protocol: GatewayProtocolStatus;
	readonly rebindPending: boolean;
	readonly keeperPinSupported: boolean;
	readonly keeperOutcomesSupported?: boolean;
	readonly sessionRouteSupported: boolean;
	readonly keeperMessagesUrl: string | null;
	readonly endpoints: GatewayEndpointsView | null;
	getAuthHeaders(): { readonly Authorization: string } | null;
}

export interface ConfirmedTurnBase {
	readonly version: 3;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: string;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: TurnOperationKind;
	readonly dispatchAt: R.Instant;
	readonly completedAt: R.Instant;
	readonly sentFacts: Readonly<Partial<R.RequestFacts>>;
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

export interface ProvimuxBridgeV3 {
	readonly version: 3;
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
			readonly version: 3;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly reply: (bridge: ProvimuxBridgeV3) => void;
	  }
	| {
			readonly kind: "ready";
			readonly version: 3;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly bridge: ProvimuxBridgeV3;
	  };

const EMPTY_ROUTES: ReadonlyMap<string, ModelRouteView> = new Map();
const safeCall = (fn: () => void): void => {
	try {
		fn();
	} catch {}
};

function isBridgeLike(v: unknown): v is ProvimuxBridgeV3 {
	return (
		R.isObj(v) &&
		v.version === PROVIMUX_BRIDGE_VERSION &&
		typeof v.providerId === "string" &&
		v.providerId.length > 0 &&
		typeof v.agentDir === "string" &&
		typeof v.getReadingsCatalog === "function" &&
		typeof v.ensureReadingsProviders === "function" &&
		typeof v.getCapabilities === "function" &&
		typeof v.getModelRoute === "function" &&
		typeof v.getAllModelRoutes === "function" &&
		typeof v.registerKeeperFetch === "function" &&
		typeof v.onStartupUpdate === "function" &&
		typeof v.onConfirmedTurnOutcome === "function" &&
		R.isObj(v.warmGuard)
	);
}

/** Convert a protocol-3 `ModelRouteView` into Keeper's sanitized `GatewayRouteSnapshot`. */
export function toGatewayRouteSnapshot(view: ModelRouteView): GatewayRouteSnapshot {
	const accounts: AccountRow[] = [];
	const prioritized: Array<{ priority: number; upstream: Upstream }> = [];
	for (const acct of view.accounts) {
		const fc = acct.forecast;
		const subscription = acct.kind === "oauth" ? true : acct.kind === "apikey" ? false : undefined;
		const provider = cleanReportedId(acct.provider) ?? "provimux";
		const account = fc ? cleanReportedId(fc.account) : undefined;
		const priority = typeof acct.priority === "number" && Number.isFinite(acct.priority) ? acct.priority : undefined;
		const answered = fc ? fc.answered.map(cleanEntryId).filter((x): x is string => x !== undefined) : [];
		const expected = fc?.expected ? (cleanEntryId(fc.expected) ?? null) : null;
		const adds: Record<string, string> | null = !fc || fc.adds === null ? null : { ...fc.adds };
		const billingMode = fc?.billing_mode ?? null;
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
	const topPriority = prioritized.reduce((max, item) => Math.max(max, item.priority), Number.NEGATIVE_INFINITY);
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
	const matched = route?.accounts.find((a) => a.forecast?.account === receipt.account);
	const entryProvider = entry ? R.splitRef(entry)?.provider : undefined;
	const provider = cleanReportedId(matched?.provider) ?? entryProvider ?? "provimux";
	const subscription = matched?.kind === "oauth" ? true : matched?.kind === "apikey" ? false : undefined;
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

export interface BridgeClientOptions {
	readonly pi: ExtensionAPI;
	readonly profile: ProfileRuntime;
	readonly standaloneFetch?: typeof fetch;
}

/** Instance-scoped `provimux:bridge:v3` consumer with lazy standalone `ReadingsClient` fallback. */
export class ProvimuxBridgeClient {
	private readonly agentDir: string;
	private readonly instanceScope?: string;
	private bridge?: ProvimuxBridgeV3;
	private unsubEvents?: () => void;
	private unsubStartup?: () => void;
	private unsubOutcome?: () => void;
	private readonly updateListeners = new Set<() => void>();
	private readonly outcomeListeners = new Set<(event: ConfirmedTurnOutcomeEvent) => void>();
	private readonly connectListeners = new Set<(bridge: ProvimuxBridgeV3) => void>();
	private disposed = false;
	private keeperActiveSent = false;

	private readonly opts: BridgeClientOptions;
	constructor(opts: BridgeClientOptions) {
		this.opts = opts;
		this.agentDir = R.canonicalDir(opts.profile.agentDir);
		this.instanceScope = opts.profile.instanceScope;
	}

	private emitDiscover(): void {
		const discover: ProvimuxBridgeMessage = {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...(this.instanceScope !== undefined ? { instanceScope: this.instanceScope } : {}),
			reply: (bridge: ProvimuxBridgeV3) => {
				if (!this.disposed && isBridgeLike(bridge)) this.attach(bridge);
			},
		};
		safeCall(() => this.opts.pi.events?.emit(PROVIMUX_BRIDGE_CHANNEL, discover));
	}

	/** Subscribe for late `ready` announcements and immediately emit `discover`. */
	register(): void {
		if (this.disposed) return;
		this.unsubEvents = this.opts.pi.events?.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
			if (this.disposed || !R.isObj(raw) || raw.kind !== "ready" || raw.version !== PROVIMUX_BRIDGE_VERSION) return;
			if (!this.matchesScope(raw.agentDir, raw.instanceScope) || !isBridgeLike(raw.bridge)) return;
			this.attach(raw.bridge);
		});
		this.emitDiscover();
	}

	/** Re-emit `discover` if not yet attached (safe no-op once connected or disposed). */
	rediscover(): void {
		if (!this.disposed && !this.bridge) this.emitDiscover();
	}

	isConnected(): boolean {
		return !this.disposed && this.bridge !== undefined;
	}

	providerId(): string | undefined {
		return this.disposed ? undefined : this.bridge?.providerId;
	}

	getBridge(): ProvimuxBridgeV3 | undefined {
		return this.disposed ? undefined : this.bridge;
	}

	/** True when paired and the bridge is awaiting initial `session_start` `--api-key` settlement. */
	isRebindPending(): boolean {
		if (this.disposed || !this.bridge) return false;
		const caps = this.bridge.getCapabilities();
		return caps.rebindPending || (!caps.protocol.supported && caps.protocol.reason === "rebind_pending");
	}

	/** Current gateway capabilities (fail-closed with `getAuthHeaders: () => null` while `rebindPending`). */
	getCapabilities(): GatewayCapabilities | undefined {
		if (this.disposed || !this.bridge) return undefined;
		const caps = this.bridge.getCapabilities();
		if (caps.rebindPending || (!caps.protocol.supported && caps.protocol.reason === "rebind_pending")) {
			return Object.freeze({
				...caps,
				rebindPending: true,
				keeperPinSupported: false,
				keeperOutcomesSupported: false,
				sessionRouteSupported: false,
				getAuthHeaders: () => null,
			});
		}
		return caps;
	}

	getAuthHeaders(): { readonly Authorization: string } | null {
		const caps = this.getCapabilities();
		return !caps || caps.rebindPending ? null : caps.getAuthHeaders();
	}

	getModelRoute(modelId: string): ModelRouteView | undefined {
		return this.disposed || !this.bridge || this.isRebindPending() ? undefined : this.bridge.getModelRoute(modelId);
	}

	getAllModelRoutes(): ReadonlyMap<string, ModelRouteView> {
		return this.disposed || !this.bridge || this.isRebindPending() ? EMPTY_ROUTES : this.bridge.getAllModelRoutes();
	}

	/** Shared-first v2 `ReadingsCatalog`: paired host first, else lazy standalone `ReadingsClient`. */
	getReadingsCatalog(): R.ReadingsCatalog {
		return this.bridge
			? this.bridge.getReadingsCatalog()
			: getStandaloneClient(this.opts.profile, this.opts.standaloneFetch).getCatalog();
	}

	/** Shared-first shard coalescing: reuses `pi-provimux`'s live `ReadingsClient` when paired. */
	getCheckedAtMs(): number | undefined {
		if (this.bridge) return undefined;
		return getStandaloneClient(this.opts.profile, this.opts.standaloneFetch).getCheckedAtMs();
	}

	async ensureReadingsProviders(
		providers: readonly string[],
		options?: Readonly<R.EnsureProvidersOptions>,
	): Promise<R.ReadingsCatalog> {
		if (this.bridge) {
			const forwarded: R.EnsureProvidersOptions = {
				...(options?.force !== undefined ? { force: options.force } : {}),
				...(options?.signal !== undefined ? { signal: options.signal } : {}),
				...(options?.shouldCommit !== undefined ? { shouldCommit: options.shouldCommit } : {}),
			};
			return this.bridge.ensureReadingsProviders(
				providers,
				Object.keys(forwarded).length > 0 ? forwarded : undefined,
			);
		}
		this.opts.profile.start.lastWarning = undefined;
		return getStandaloneClient(this.opts.profile, this.opts.standaloneFetch).ensureProviders(providers, options);
	}

	supportsKeeperOutcomes(): boolean {
		return this.getCapabilities()?.keeperOutcomesSupported === true;
	}

	/** Passthrough for guarded/unpinned Keeper fetch registration (`keeper-pin.ts`), with optional per-fetch outcome callback. */
	registerKeeperFetch(
		fetchFn: typeof fetch,
		mode: KeeperFetchMode,
		onOutcome?: (outcome: KeeperTurnOutcome) => void,
	): () => void {
		if (this.disposed || !this.bridge) return () => {};
		if (!onOutcome) return this.bridge.registerKeeperFetch(fetchFn, mode);
		const bound = this.bridge;
		return bound.registerKeeperFetch(fetchFn, mode, (outcome) => {
			if (
				this.disposed ||
				this.bridge !== bound ||
				!this.matchesScope(outcome.agentDir, outcome.instanceScope) ||
				this.isRebindPending()
			)
				return;
			safeCall(() => onOutcome(outcome));
		});
	}

	setKeeperActive(active: boolean): void {
		const next = Boolean(active);
		if (this.disposed || !this.bridge || this.keeperActiveSent === next) return;
		this.keeperActiveSent = next;
		safeCall(() => this.bridge?.warmGuard.setKeeperActive(next));
	}

	onConnect(listener: (bridge: ProvimuxBridgeV3) => void): () => void {
		this.connectListeners.add(listener);
		return () => this.connectListeners.delete(listener);
	}

	onStartupUpdate(listener: () => void): () => void {
		this.updateListeners.add(listener);
		return () => this.updateListeners.delete(listener);
	}

	onConfirmedTurnOutcome(listener: (event: ConfirmedTurnOutcomeEvent) => void): () => void {
		this.outcomeListeners.add(listener);
		return () => this.outcomeListeners.delete(listener);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubEvents?.();
		this.unsubEvents = undefined;
		this.detachBridge();
		this.updateListeners.clear();
		this.outcomeListeners.clear();
		this.connectListeners.clear();
	}

	private detachBridge(): void {
		this.unsubStartup?.();
		this.unsubOutcome?.();
		this.unsubStartup = this.unsubOutcome = undefined;
		if (this.bridge) {
			const prev = this.bridge;
			const wasActive = this.keeperActiveSent;
			this.bridge = undefined;
			this.keeperActiveSent = false;
			if (wasActive) safeCall(() => prev.warmGuard.setKeeperActive(false));
		}
	}

	private attach(incoming: ProvimuxBridgeV3): void {
		if (this.disposed || this.bridge === incoming || !this.matchesScope(incoming.agentDir, incoming.instanceScope))
			return;
		this.detachBridge();
		this.bridge = incoming;
		this.unsubStartup = incoming.onStartupUpdate(() => {
			if (!this.disposed && this.bridge === incoming) for (const fn of [...this.updateListeners]) safeCall(fn);
		});
		this.unsubOutcome = incoming.onConfirmedTurnOutcome((event) => {
			if (
				this.disposed ||
				this.bridge !== incoming ||
				!this.matchesScope(event.agentDir, event.instanceScope) ||
				this.isRebindPending()
			)
				return;
			for (const fn of [...this.outcomeListeners]) safeCall(() => fn(event));
		});
		for (const fn of [...this.connectListeners]) safeCall(() => fn(incoming));
		for (const fn of [...this.updateListeners]) safeCall(fn);
	}

	private matchesScope(agentDir: unknown, instanceScope: unknown): boolean {
		if (typeof agentDir !== "string" || !agentDir.trim()) return false;
		if (instanceScope !== undefined && typeof instanceScope !== "string") return false;
		return (
			(instanceScope ?? undefined) === (this.instanceScope ?? undefined) &&
			R.canonicalDir(agentDir) === this.agentDir
		);
	}
}
