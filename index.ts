/**
 * `pi-cache-keeper` extension entry point for Pi `>=1.8.0` (tested on `1.11.0`).
 * Exports `createCacheKeeperExtension({ agentDir, instanceScope })` alongside the default CLI export.
 * Pure wiring only — zero business logic and zero module-level mutable state.
 */
import { type ExtensionAPI, type ExtensionFactory, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient } from "./src/bridge-client.ts";
import { CatalogSync } from "./src/catalog-sync.ts";
import { ClockView } from "./src/clock-view.ts";
import { registerCommands } from "./src/commands.ts";
import { Compactor } from "./src/compact.ts";
import { KeeperPinController } from "./src/keeper-pin.ts";
import { adoptLegacyRecord } from "./src/legacy-record.ts";
import { loadWrittenOverrides } from "./src/models-overrides.ts";
import { PaidGate } from "./src/paid-gate.ts";
import { KeeperState } from "./src/profile-state.ts";
import { RouteReader } from "./src/route-reader.ts";
import { getProfileRuntime, resolveCanonicalAgentDir } from "./src/runtime.ts";
import { registerSessionLifecycle } from "./src/session-lifecycle.ts";
import { rememberLoad } from "./src/stop-record.ts";
import { createTimerStarter } from "./src/timer.ts";
import { WarmRunner } from "./src/warm-runner.ts";

export type {
	BridgeMismatch,
	ConfirmedTurnOutcomeEvent,
	GatewayAccountView,
	GatewayCapabilities,
	KeeperFetchMode,
	ModelRouteView,
	ProvimuxBridgeMessage,
	ProvimuxBridgeV5,
} from "./src/bridge-client.ts";
export { PROVIMUX_BRIDGE_CHANNEL, PROVIMUX_BRIDGE_VERSION, ProvimuxBridgeClient } from "./src/bridge-client.ts";
export {
	KEEPER_MARKER_RE,
	KEEPER_PIN_HEADER,
	KEEPER_PIN_PATHS,
	KEEPER_PIN_REFUSAL_TYPE,
	KEEPER_RECEIPT_FIELD,
	KeeperPinController,
	KeeperPinError,
} from "./src/keeper-pin.ts";
export { resetProfileRuntime, resolveCanonicalAgentDir, RUNTIME_KEY } from "./src/runtime.ts";

export interface CacheKeeperExtensionOptions {
	/** Explicit per-instance agent directory for same-process multi-folder SDK hosts. */
	readonly agentDir?: string;
	/** Optional opaque scope token when multiple instances share an `EventBus`. */
	readonly instanceScope?: string;
}

/** Create an isolated `pi-cache-keeper` extension factory pinned to one canonical `(agentDir, instanceScope)`. */
export function createCacheKeeperExtension(options?: CacheKeeperExtensionOptions): ExtensionFactory {
	return function cacheKeeperExtension(pi: ExtensionAPI): void {
		const agentDir = resolveCanonicalAgentDir(options?.agentDir, (pi as { agentDir?: string }).agentDir, getAgentDir);
		const instanceScope = options?.instanceScope;
		const profile = getProfileRuntime(agentDir, instanceScope);
		adoptLegacyRecord(agentDir);
		profile.start.writtenAtLoad ??= loadWrittenOverrides(agentDir);
		rememberLoad(agentDir, instanceScope);

		const state = new KeeperState(pi, profile);
		const bridge = new ProvimuxBridgeClient({ pi, profile });
		bridge.register();

		const routes = new RouteReader(state, bridge);
		const keeperPin = new KeeperPinController(bridge, routes.answers.provenAnswerOf, profile.summaryAttempts);
		const gate = new PaidGate(state, routes, keeperPin);
		const clock = new ClockView(state, routes);
		const catalogSync = new CatalogSync(state, bridge, routes, clock.showData);
		const warmRunner = new WarmRunner(state, routes, gate, clock, undefined, keeperPin);
		const compactor = new Compactor(state, routes, gate, clock, keeperPin);
		const startTimer = createTimerStarter(state, clock, warmRunner, compactor);
		state.restartTimer = startTimer;

		registerSessionLifecycle({
			pi,
			state,
			bridge,
			routes,
			catalogSync,
			clock,
			warmRunner,
			compactor,
			keeperPin,
			startTimer,
		});
		registerCommands({
			pi,
			state,
			bridge,
			routes,
			catalogSync,
			clock,
			gate,
			startTimer,
		});
	};
}

export default createCacheKeeperExtension();
