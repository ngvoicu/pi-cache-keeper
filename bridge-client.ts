/**
 * Consumer side of `provimux:bridge:v4` over `pi.events` (matching `pi-provimux` `extensions/bridge.ts`).
 *
 * Strictly filters by `(canonicalAgentDir, instanceScope)`, supports order-independent handshake
 * (`provimux-first` via `discover` and `keeper-first` via `ready`), coalesces readings shards
 * through `pi-provimux` while paired (zero `cache-keeper-readings.json` written), gates routes /
 * capabilities / auth headers / outcomes while `rebindPending` is true, and exposes
 * `registerKeeperFetch` passthrough for guarded keeper sends (`keeper-pin.ts`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ConfirmedTurnOutcomeEvent,
	type GatewayAccountView,
	type GatewayCapabilities,
	type KeeperFetchMode,
	type KeeperTurnOutcome,
	type ModelRouteView,
	type ProvimuxBridgeMessage,
	type ProvimuxBridgeV4,
} from "./bridge-contract.ts";
import {
	cleanEntryId,
	cleanReportedId,
	type AccountRow,
	type GatewayRouteSnapshot,
	type Upstream,
} from "./models-overrides.ts";
import * as R from "./readings/index.ts";
import { getStandaloneClient, type ProfileRuntime } from "./runtime.ts";

export { PROVIMUX_BRIDGE_CHANNEL, PROVIMUX_BRIDGE_VERSION } from "./bridge-contract.ts";
export type {
	ConfirmedTurnBase,
	ConfirmedTurnOutcomeEvent,
	DeclaredLifetimes,
	GatewayAccountView,
	GatewayCapabilities,
	GatewayEndpointsView,
	GatewayProtocolStatus,
	KeeperFetchMode,
	KeeperPinFormat,
	KeeperTurnBase,
	KeeperTurnOutcome,
	ModelRouteView,
	ProvimuxBridgeMessage,
	ProvimuxBridgeV4,
	TurnOperationKind,
	UnattributedReason,
	WarmGuardView,
} from "./bridge-contract.ts";

const EMPTY_ROUTES: ReadonlyMap<string, ModelRouteView> = new Map();
const safeCall = (callback: () => void): void => {
	try {
		callback();
	} catch {}
};

function isBridgeLike(value: unknown): value is ProvimuxBridgeV4 {
	return (
		R.isObj(value) &&
		value.version === PROVIMUX_BRIDGE_VERSION &&
		typeof value.providerId === "string" &&
		value.providerId.length > 0 &&
		typeof value.agentDir === "string" &&
		typeof value.getReadingsCatalog === "function" &&
		typeof value.ensureReadingsProviders === "function" &&
		typeof value.getCapabilities === "function" &&
		typeof value.getModelRoute === "function" &&
		typeof value.getAllModelRoutes === "function" &&
		typeof value.registerKeeperFetch === "function" &&
		typeof value.onStartupUpdate === "function" &&
		typeof value.onConfirmedTurnOutcome === "function" &&
		R.isObj(value.warmGuard)
	);
}

/** True while the host is still settling the start-up `--api-key` (by its flag or by its protocol status). */
const rebindPendingIn = (capabilities: GatewayCapabilities): boolean =>
	capabilities.rebindPending ||
	(!capabilities.protocol.supported && capabilities.protocol.reason === "rebind_pending");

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
		const provider = cleanReportedId(listed.provider) ?? "provimux";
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
	const provider = cleanReportedId(matched?.provider) ?? entryProvider ?? "provimux";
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

export interface BridgeClientOptions {
	readonly pi: ExtensionAPI;
	readonly profile: ProfileRuntime;
	readonly standaloneFetch?: typeof fetch;
}

/** Instance-scoped `provimux:bridge:v4` consumer with lazy standalone `ReadingsClient` fallback. */
export class ProvimuxBridgeClient {
	private readonly agentDir: string;
	private readonly instanceScope?: string;
	private bridge?: ProvimuxBridgeV4;
	private unsubscribeEvents?: () => void;
	private unsubscribeStartup?: () => void;
	private unsubscribeOutcome?: () => void;
	private readonly updateListeners = new Set<() => void>();
	private readonly outcomeListeners = new Set<(event: ConfirmedTurnOutcomeEvent) => void>();
	private readonly connectListeners = new Set<(bridge: ProvimuxBridgeV4) => void>();
	private disposed = false;
	private keeperActiveSent = false;

	private readonly clientOptions: BridgeClientOptions;
	constructor(options: BridgeClientOptions) {
		this.clientOptions = options;
		this.agentDir = R.canonicalDir(options.profile.agentDir);
		this.instanceScope = options.profile.instanceScope;
	}

	private emitDiscover(): void {
		const discover: ProvimuxBridgeMessage = {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...(this.instanceScope !== undefined ? { instanceScope: this.instanceScope } : {}),
			reply: (bridge: ProvimuxBridgeV4) => {
				if (!this.disposed && isBridgeLike(bridge)) this.attach(bridge);
			},
		};
		safeCall(() => this.clientOptions.pi.events?.emit(PROVIMUX_BRIDGE_CHANNEL, discover));
	}

	/** Subscribe for late `ready` announcements and immediately emit `discover`. */
	register(): void {
		if (this.disposed) return;
		this.unsubscribeEvents = this.clientOptions.pi.events?.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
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

	getBridge(): ProvimuxBridgeV4 | undefined {
		return this.disposed ? undefined : this.bridge;
	}

	/** True when paired and the bridge is awaiting initial `session_start` `--api-key` settlement. */
	isRebindPending(): boolean {
		if (this.disposed || !this.bridge) return false;
		return rebindPendingIn(this.bridge.getCapabilities());
	}

	/** True when paired and the gateway is not confirmed: rebinding, or without protocol 3. */
	isUnconfirmed(): boolean {
		if (this.disposed || !this.bridge) return false;
		const capabilities = this.bridge.getCapabilities();
		return rebindPendingIn(capabilities) || !capabilities.protocol.supported;
	}

	/** Current gateway capabilities (fail-closed with `getAuthHeaders: () => null` while `rebindPending`). */
	getCapabilities(): GatewayCapabilities | undefined {
		if (this.disposed || !this.bridge) return undefined;
		const capabilities = this.bridge.getCapabilities();
		if (rebindPendingIn(capabilities)) {
			return Object.freeze({
				...capabilities,
				rebindPending: true,
				keeperPinFormats: [],
				keeperFetchSupportedApis: [],
				keeperOutcomesSupported: false,
				sessionRouteSupported: false,
				getAuthHeaders: () => null,
			});
		}
		return capabilities;
	}

	getAuthHeaders(): { readonly Authorization: string } | null {
		const capabilities = this.getCapabilities();
		return !capabilities || capabilities.rebindPending ? null : capabilities.getAuthHeaders();
	}

	getModelRoute(modelId: string): ModelRouteView | undefined {
		return this.disposed || !this.bridge || this.isRebindPending() ? undefined : this.bridge.getModelRoute(modelId);
	}

	getAllModelRoutes(): ReadonlyMap<string, ModelRouteView> {
		return this.disposed || !this.bridge || this.isRebindPending() ? EMPTY_ROUTES : this.bridge.getAllModelRoutes();
	}

	/** Shared-first v3 `ReadingsCatalog`: paired host first, else lazy standalone `ReadingsClient`. */
	getReadingsCatalog(): R.ReadingsCatalog {
		return this.bridge
			? this.bridge.getReadingsCatalog()
			: getStandaloneClient(this.clientOptions.profile, this.clientOptions.standaloneFetch).getCatalog();
	}

	/** Shared-first shard coalescing: reuses `pi-provimux`'s live `ReadingsClient` when paired. */
	getCheckedAtMs(): number | undefined {
		if (this.bridge) return undefined;
		return getStandaloneClient(this.clientOptions.profile, this.clientOptions.standaloneFetch).getCheckedAtMs();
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
		this.clientOptions.profile.start.lastWarning = undefined;
		return getStandaloneClient(this.clientOptions.profile, this.clientOptions.standaloneFetch).ensureProviders(
			providers,
			options,
		);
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

	onConnect(listener: (bridge: ProvimuxBridgeV4) => void): () => void {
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
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = undefined;
		this.detachBridge();
		this.updateListeners.clear();
		this.outcomeListeners.clear();
		this.connectListeners.clear();
	}

	private detachBridge(): void {
		this.unsubscribeStartup?.();
		this.unsubscribeOutcome?.();
		this.unsubscribeStartup = undefined;
		this.unsubscribeOutcome = undefined;
		if (this.bridge) {
			const previous = this.bridge;
			const wasActive = this.keeperActiveSent;
			this.bridge = undefined;
			this.keeperActiveSent = false;
			if (wasActive) safeCall(() => previous.warmGuard.setKeeperActive(false));
		}
	}

	private attach(incoming: ProvimuxBridgeV4): void {
		if (this.disposed || this.bridge === incoming || !this.matchesScope(incoming.agentDir, incoming.instanceScope))
			return;
		this.detachBridge();
		this.bridge = incoming;
		this.unsubscribeStartup = incoming.onStartupUpdate(() => {
			if (!this.disposed && this.bridge === incoming) {
				for (const listener of [...this.updateListeners]) safeCall(listener);
			}
		});
		this.unsubscribeOutcome = incoming.onConfirmedTurnOutcome((event) => {
			if (
				this.disposed ||
				this.bridge !== incoming ||
				!this.matchesScope(event.agentDir, event.instanceScope) ||
				this.isRebindPending()
			)
				return;
			for (const listener of [...this.outcomeListeners]) safeCall(() => listener(event));
		});
		for (const listener of [...this.connectListeners]) safeCall(() => listener(incoming));
		for (const listener of [...this.updateListeners]) safeCall(listener);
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
