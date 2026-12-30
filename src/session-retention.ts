/** Select request retention and remember the last confirmed settings for this session during a gateway rebind. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { RetentionWire } from "./cached-request.ts";
import type { KeeperState } from "./profile-state.ts";
import type { ReadingsCatalog } from "../readings/index.ts";
import type { RetentionTier } from "./retention.ts";
import { endpointOf, longGains, longOption, reached, retentionWire, tierLifetimes, type Route } from "./shown.ts";

interface Routes {
	catalog(provider: string, api?: string): ReadingsCatalog;
	routeOf(model: Model<Api>): Route;
	gatewayUnconfirmed(provider: string, api?: string): boolean;
}

export class SessionRetention {
	private readonly state: KeeperState;
	private readonly routes: Routes;
	private readonly lastWires = new Map<string, RetentionWire | null>();
	private readonly lastTiers = new Map<string, RetentionTier>();

	constructor(state: KeeperState, routes: Routes) {
		this.state = state;
		this.routes = routes;
	}
	longFor = (model: Model<Api>) =>
		longOption(
			this.routes.catalog(model.provider, model.api),
			this.routes.routeOf(model),
			endpointOf(model) ?? model.api,
		);

	/**
	 * The tier a request of `model` is sent in: the effective retention, lowered to `short` where `long` gains nothing;
	 * while the gateway is not confirmed (it lists no route), the tier last resolved for the model, so it keeps its option.
	 */
	tierFor = (model: Model<Api> | undefined): RetentionTier => {
		const retention = this.state.effectiveRetention(this.state.interactive);
		if (retention !== "long" || !model) return retention;
		const key = `${model.provider}/${model.id}`;
		if (this.routes.gatewayUnconfirmed(model.provider, model.api)) return this.lastTiers.get(key) ?? retention;
		const tier = this.allowsLong(model) ? "long" : "short";
		this.lastTiers.set(key, tier);
		return tier;
	};

	/**
	 * The retention option a request of `model` in `tier` states, as providers.dev publishes it for the route; while the
	 * gateway is not confirmed (it lists no route), the one last read for the model and tier, so its requests keep it.
	 */
	wireFor = (model: Model<Api>, tier: RetentionTier): RetentionWire | null => {
		const key = `${model.provider}/${model.id} ${tier}`;
		if (this.routes.gatewayUnconfirmed(model.provider, model.api)) return this.lastWires.get(key) ?? null;
		const wire = retentionWire(
			this.routes.catalog(model.provider, model.api),
			this.routes.routeOf(model),
			endpointOf(model) ?? model.api,
			tier,
		);
		this.lastWires.set(key, wire);
		return wire;
	};

	/** Whether `long` retention gains strictly over `short` for `model` when catalog data is active. */
	allowsLong = (model: Model<Api>): boolean => {
		if (!this.state.config.modelData) return true;
		const heldCatalog = this.routes.catalog(model.provider, model.api);
		if (heldCatalog.snapshot === null) return true;
		const route = this.routes.routeOf(model);
		if (reached(heldCatalog, route).length === 0) return true;
		const lifetimes = tierLifetimes(heldCatalog, route, this.state.profile.start.at, undefined, { api: model.api });
		return longGains(lifetimes);
	};
}
