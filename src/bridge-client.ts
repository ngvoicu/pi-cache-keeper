/**
 * Consumer side of `provimux:bridge:v5` over `pi.events` (matching `pi-provimux` `extensions/bridge.ts`).
 *
 * Strictly filters by `(canonicalAgentDir, instanceScope)`, supports order-independent handshake
 * (`provimux-first` via `discover` and `keeper-first` via `ready`), validates bridge & capability shapes
 * via `bridge-guard.ts`, detects retired `v4`/`v3` or malformed `v5` bridges read-only without attaching,
 * reads the gateway's readings through `pi-provimux`, gates while `rebindPending`, and exposes
 * `registerKeeperFetch` passthrough for guarded keeper sends (`keeper-pin.ts`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ConfirmedTurnOutcomeEvent,
	type GatewayCapabilities,
	type KeeperFetchMode,
	type KeeperTurnOutcome,
	type ModelRouteView,
	type ProvimuxBridgeMessage,
	type ProvimuxBridgeV5,
} from "./bridge-contract.ts";
import {
	classifyMismatch,
	isBridgeLike,
	isCapabilitiesLike,
	PROVIMUX_PROVIDER_ID,
	RETIRED_BRIDGE_CHANNELS,
	safeNumberProp,
	safeProp,
	safeStringProp,
	sanitizeModelRouteView,
	type BridgeMismatch,
} from "./bridge-guard.ts";
import * as R from "../readings/index.ts";
import type { ProfileRuntime } from "./runtime.ts";
import { EMPTY_CATALOG } from "./shown-routes.ts";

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
	ProvimuxBridgeV5,
	TurnOperationKind,
	UnattributedReason,
	WarmGuardView,
} from "./bridge-contract.ts";
export { toGatewayRouteSnapshot, upstreamFromReceipt, type BridgeMismatch } from "./bridge-guard.ts";

const EMPTY_ROUTES: ReadonlyMap<string, ModelRouteView> = new Map();
const safeCall = (callback: () => void): void => {
	try {
		callback();
	} catch {}
};

/** True while the host is still settling the start-up `--api-key` (by its flag or by its protocol status). */
const rebindPendingIn = (capabilities: GatewayCapabilities): boolean =>
	capabilities.rebindPending ||
	(!capabilities.protocol.supported && capabilities.protocol.reason === "rebind_pending");

export interface BridgeClientOptions {
	readonly pi: ExtensionAPI;
	readonly profile: ProfileRuntime;
}

/** Instance-scoped `provimux:bridge:v5` consumer. */
export class ProvimuxBridgeClient {
	private readonly agentDir: string;
	private readonly instanceScope?: string;
	private bridge?: ProvimuxBridgeV5;
	private detectedMismatch?: BridgeMismatch;
	private unsubscribeEvents?: () => void;
	private unsubscribeRetired: Array<() => void> = [];
	private unsubscribeStartup?: () => void;
	private unsubscribeOutcome?: () => void;
	private readonly updateListeners = new Set<() => void>();
	private readonly outcomeListeners = new Set<(event: ConfirmedTurnOutcomeEvent) => void>();
	private disposed = false;

	private readonly clientOptions: BridgeClientOptions;
	constructor(options: BridgeClientOptions) {
		this.clientOptions = options;
		this.agentDir = R.canonicalDir(options.profile.agentDir);
		this.instanceScope = options.profile.instanceScope;
	}

	private notifyUpdates(): void {
		for (const listener of [...this.updateListeners]) safeCall(listener);
	}

	private recordMismatch(next: BridgeMismatch): void {
		if (this.disposed || this.bridge) return;
		const prev = this.detectedMismatch;
		if (
			prev &&
			prev.kind === next.kind &&
			prev.detectedVersion === next.detectedVersion &&
			prev.channel === next.channel &&
			prev.providerId === next.providerId
		) {
			return;
		}
		this.detectedMismatch = next;
		this.notifyUpdates();
	}

	private unsubscribeRetiredListeners(): void {
		for (const unsub of this.unsubscribeRetired) safeCall(unsub);
		this.unsubscribeRetired = [];
	}

	private inspectIncompatible(incoming: unknown, channel: string, fallbackVersion?: number): void {
		if (this.disposed || this.bridge || !R.isObj(incoming)) return;
		if (!this.matchesScope(safeProp(incoming, "agentDir"), safeProp(incoming, "instanceScope"))) return;
		const version = safeNumberProp(incoming, "version") ?? fallbackVersion;
		this.recordMismatch(classifyMismatch(incoming, channel, version));
	}

	private emitDiscover(): void {
		const discover: ProvimuxBridgeMessage = {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...(this.instanceScope !== undefined ? { instanceScope: this.instanceScope } : {}),
			reply: (bridge: ProvimuxBridgeV5) => {
				if (this.disposed) return;
				if (isBridgeLike(bridge)) this.attach(bridge);
				else this.inspectIncompatible(bridge, PROVIMUX_BRIDGE_CHANNEL);
			},
		};
		safeCall(() => this.clientOptions.pi.events?.emit(PROVIMUX_BRIDGE_CHANNEL, discover));
	}

	private probeRetired(): void {
		if (this.disposed || this.bridge) return;
		if (this.unsubscribeRetired.length === 0) {
			for (const retired of RETIRED_BRIDGE_CHANNELS) {
				const unsub = this.clientOptions.pi.events?.on(retired.channel, (raw: unknown) => {
					if (this.disposed || this.bridge || !R.isObj(raw) || safeProp(raw, "kind") !== "ready") return;
					if (!this.matchesScope(safeProp(raw, "agentDir"), safeProp(raw, "instanceScope"))) return;
					const bridge = safeProp(raw, "bridge");
					const version = safeNumberProp(raw, "version") ?? safeNumberProp(bridge, "version") ?? retired.version;
					this.recordMismatch(classifyMismatch(bridge, retired.channel, version));
				});
				if (unsub) this.unsubscribeRetired.push(unsub);
			}
		}
		for (const retired of RETIRED_BRIDGE_CHANNELS) {
			const probe = {
				kind: "discover" as const,
				version: retired.version,
				agentDir: this.agentDir,
				...(this.instanceScope !== undefined ? { instanceScope: this.instanceScope } : {}),
				reply: (incoming: unknown) => this.inspectIncompatible(incoming, retired.channel, retired.version),
			};
			safeCall(() => this.clientOptions.pi.events?.emit(retired.channel, probe));
		}
	}

	/** Subscribe for late `ready` announcements, emit `discover`, and probe retired channels read-only if unpaired. */
	register(): void {
		if (this.disposed) return;
		this.unsubscribeEvents = this.clientOptions.pi.events?.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
			if (this.disposed || !R.isObj(raw) || safeProp(raw, "kind") !== "ready") return;
			if (!this.matchesScope(safeProp(raw, "agentDir"), safeProp(raw, "instanceScope"))) return;
			const incoming = safeProp(raw, "bridge");
			const version = safeNumberProp(raw, "version");
			if (version === PROVIMUX_BRIDGE_VERSION && isBridgeLike(incoming)) {
				this.attach(incoming);
				return;
			}
			if (!this.bridge) this.recordMismatch(classifyMismatch(incoming, PROVIMUX_BRIDGE_CHANNEL, version));
		});
		this.emitDiscover();
		if (!this.bridge) this.probeRetired();
	}

	/** Re-emit `discover` (and read-only retired probes) if not yet attached. */
	rediscover(): void {
		if (this.disposed || this.bridge) return;
		this.emitDiscover();
		if (!this.bridge) this.probeRetired();
	}

	isConnected(): boolean {
		return !this.disposed && this.bridge !== undefined;
	}

	mismatch(): BridgeMismatch | undefined {
		return this.disposed || this.bridge ? undefined : this.detectedMismatch;
	}

	providerId(): string | undefined {
		return this.disposed ? undefined : this.bridge?.providerId;
	}

	getBridge(): ProvimuxBridgeV5 | undefined {
		return this.disposed ? undefined : this.bridge;
	}

	private readRawCapabilities(): GatewayCapabilities | undefined {
		if (this.disposed || !this.bridge) return undefined;
		let capabilities: unknown;
		try {
			capabilities = this.bridge.getCapabilities();
		} catch {
			this.failMalformedBridge();
			return undefined;
		}
		if (!isCapabilitiesLike(capabilities)) {
			this.failMalformedBridge();
			return undefined;
		}
		return capabilities;
	}

	/** True when paired and the bridge is awaiting initial `session_start` `--api-key` settlement. */
	isRebindPending(): boolean {
		const capabilities = this.readRawCapabilities();
		return capabilities !== undefined && rebindPendingIn(capabilities);
	}

	/** True when paired and the gateway is not confirmed: rebinding, or without protocol 3. */
	isUnconfirmed(): boolean {
		const capabilities = this.readRawCapabilities();
		return capabilities !== undefined && (rebindPendingIn(capabilities) || !capabilities.protocol.supported);
	}

	/** Current gateway capabilities (fail-closed with `getAuthHeaders: () => null` while `rebindPending`). */
	getCapabilities(): GatewayCapabilities | undefined {
		const capabilities = this.readRawCapabilities();
		if (!capabilities) return undefined;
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
		if (this.disposed || !this.bridge || this.isRebindPending()) return undefined;
		try {
			return sanitizeModelRouteView(this.bridge.getModelRoute(modelId));
		} catch {
			return undefined;
		}
	}

	getAllModelRoutes(): ReadonlyMap<string, ModelRouteView> {
		if (this.disposed || !this.bridge || this.isRebindPending()) return EMPTY_ROUTES;
		try {
			const raw = this.bridge.getAllModelRoutes();
			const out = new Map<string, ModelRouteView>();
			for (const [id, view] of raw) {
				const clean = sanitizeModelRouteView(view);
				if (clean) out.set(id, clean);
			}
			return out;
		} catch {
			return EMPTY_ROUTES;
		}
	}

	/** The gateway's v3 readings as `pi-provimux` holds them; none while unpaired. */
	gatewayReadings(): R.ReadingsCatalog {
		return this.getBridge()?.getReadingsCatalog() ?? EMPTY_CATALOG;
	}

	/** Loads the gateway's shards through `pi-provimux`, which asks its gateway alone; none while unpaired. */
	async ensureGatewayReadings(
		providers: readonly string[],
		options?: Readonly<R.EnsureProvidersOptions>,
	): Promise<R.ReadingsCatalog> {
		const bridge = this.getBridge();
		if (!bridge) return EMPTY_CATALOG;
		const forwarded: R.EnsureProvidersOptions = {
			...(options?.force !== undefined ? { force: options.force } : {}),
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
			...(options?.shouldCommit !== undefined ? { shouldCommit: options.shouldCommit } : {}),
		};
		return bridge.ensureReadingsProviders(providers, Object.keys(forwarded).length > 0 ? forwarded : undefined);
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
		this.unsubscribeRetiredListeners();
		this.detachBridge();
		this.updateListeners.clear();
		this.outcomeListeners.clear();
	}

	private failMalformedBridge(): void {
		const providerId = safeStringProp(this.bridge, "providerId") ?? PROVIMUX_PROVIDER_ID;
		this.detachBridge();
		this.recordMismatch({
			kind: "malformed",
			expectedVersion: PROVIMUX_BRIDGE_VERSION,
			channel: PROVIMUX_BRIDGE_CHANNEL,
			providerId,
		});
	}

	private detachBridge(): void {
		this.unsubscribeStartup?.();
		this.unsubscribeOutcome?.();
		this.unsubscribeStartup = undefined;
		this.unsubscribeOutcome = undefined;
		this.bridge = undefined;
	}

	private attach(incoming: ProvimuxBridgeV5): void {
		if (this.disposed || this.bridge === incoming || !this.matchesScope(incoming.agentDir, incoming.instanceScope))
			return;
		this.detachBridge();
		this.detectedMismatch = undefined;
		this.unsubscribeRetiredListeners();
		this.bridge = incoming;
		this.unsubscribeStartup = incoming.onStartupUpdate(() => {
			if (!this.disposed && this.bridge === incoming) this.notifyUpdates();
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
		this.notifyUpdates();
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
