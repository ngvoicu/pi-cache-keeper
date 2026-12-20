/**
 * Active route resolution, catalog reads, and the shown values and lifetimes of the route a model is served by.
 * What answered each model is kept by `answer-ledger.ts` (`RouteReader.answers`).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDirectCodexSseApi } from "./adapters.ts";
import { AnswerLedger } from "./answer-ledger.ts";
import { toGatewayRouteSnapshot, type ProvimuxBridgeClient } from "./bridge-client.ts";
import { describeBridgeBlock, isProvimuxApi, PROVIMUX_PROVIDER_ID, type BridgeMismatch } from "./bridge-guard.ts";
import type { Payload, RetentionWire } from "./cached-request.ts";
import { REFUSED } from "./dispatch.ts";
import { payloadTier } from "./keep-warm.ts";
import type { AccountRow, GatewayRouteSnapshot, Upstream } from "./models-overrides.ts";
import {
	canonical,
	subscriptionReader,
	type Asked,
	type CapturedRequest,
	type KeeperState,
	type QuoteAsk,
} from "./profile-state.ts";
import * as R from "./readings/index.ts";
import type { RetentionTier } from "./retention.ts";
import { diskStampOf, getDirectClient, readDirectLiveCatalog } from "./runtime.ts";
import {
	accountsRoute,
	carriedLifetime,
	claudeBlockFromPayload,
	defaultLifetimeMs,
	EMPTY_CATALOG,
	endpointOf,
	gatewayRoute,
	longGains,
	longOption,
	namesOf,
	piRoute,
	profileOf,
	reached,
	regionFromPayload,
	retentionWire,
	routeAdds,
	shownValues,
	tierLifetimes,
	valuedModel,
	withoutAdds,
	type Route,
	type ShownValues,
	type TierStates,
} from "./shown.ts";
import { tierStates } from "./tier-states.ts";

/** The billing mode of a single served account (`null` when it names none); `undefined` unless exactly one served. */
const servedBillingMode = (served: Upstream[] | undefined): string | null | undefined =>
	served?.length === 1 ? (served[0]?.billingMode ?? null) : undefined;

/** The listed account rows a served account stands for: its own account marker's row, else the rows naming its entry. */
function listedRowsOf(listed: AccountRow[], answeredRef: string | undefined, accountMarker: string | undefined) {
	const ownRows = accountMarker ? listed.filter((row) => row.account === accountMarker) : [];
	if (ownRows.length === 1) return ownRows;
	if (!answeredRef) return [];
	return listed.filter((row) => namesOf(row).includes(answeredRef));
}

/** Whether a served upstream is the listed one: the same entry, else the same provider, subscription and model. */
function servedAsListed(upstream: Upstream, listed: Upstream): boolean {
	if (listed.entry) return upstream.entry === listed.entry;
	return (
		upstream.provider === listed.provider &&
		(listed.subscription === undefined || upstream.subscription === listed.subscription) &&
		(listed.model === undefined || upstream.model === listed.model)
	);
}

export class RouteReader {
	readonly answers: AnswerLedger;

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;
	private readonly lastWires = new Map<string, RetentionWire | null>();
	private readonly lastTiers = new Map<string, RetentionTier>();

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient) {
		this.state = state;
		this.bridge = bridge;
		this.answers = new AnswerLedger(state, bridge, this.catalog);
	}

	/**
	 * Held `ReadingsCatalog` for decisions on `provider`'s models: the gateway's, read through the bridge, for the
	 * Provimux gateway's models (connected or not); providers.dev's, from this extension's own client, for every other
	 * (`EMPTY_CATALOG` when `modelData` is off).
	 */
	catalog = (provider: string, api?: string): R.ReadingsCatalog =>
		this.readings(this.isGatewayProvider(provider, api));

	private readings = (gateway: boolean): R.ReadingsCatalog => {
		if (!this.state.config.modelData) return EMPTY_CATALOG;
		return gateway ? this.bridge.gatewayReadings() : this.directCatalog();
	};

	/**
	 * Live `ReadingsCatalog` for period-validity, expiry, and dispatch lifetime safety: the gateway's as `pi-provimux` holds
	 * it now, else the direct one (re-reads disk only on stat change).
	 */
	liveCatalog = (provider: string, api?: string): R.ReadingsCatalog => {
		if (!this.state.config.modelData) return EMPTY_CATALOG;
		if (this.isGatewayProvider(provider, api)) return this.bridge.gatewayReadings();
		return readDirectLiveCatalog(
			this.state.profile,
			this.directCatalog(),
			getDirectClient(this.state.profile).getCatalog(),
		);
	};

	/** providers.dev's readings as this process holds them: fixed once first populated (what Pi read `models.json` from). */
	private directCatalog = (): R.ReadingsCatalog => {
		const start = this.state.profile.start;
		if (start.heldCatalog && start.heldCatalog.snapshot !== null) return start.heldCatalog;
		const client = getDirectClient(this.state.profile);
		const live = client.getCatalog();
		// A gateway repaint can land between the direct directory and its follow-up shards. Only applyDirect
		// can fix the starting catalog while a refresh is in flight.
		if (!this.state.dataRefresh && live.snapshot !== null) {
			start.heldCatalog = live;
			const stamp = diskStampOf(R.readingsCachePath(this.state.agentDir));
			if (stamp !== undefined) start.liveDisk = { stamp, catalog: live, source: live };
			start.checkedAt ??= client.getCheckedAtMs();
		}
		return live;
	};

	/** Snapshot of gateway routes keyed by provider -> modelId (empty while `rebindPending`). */
	gatewayRoutes = (): Record<string, Record<string, GatewayRouteSnapshot>> => {
		const providerId = this.bridge.providerId();
		if (!providerId) return {};
		const modelRoutes = this.bridge.getAllModelRoutes();
		if (modelRoutes.size === 0) return {};
		const models: Record<string, GatewayRouteSnapshot> = {};
		for (const [modelId, view] of modelRoutes) models[modelId] = toGatewayRouteSnapshot(view);
		return { [providerId]: models };
	};

	/** Whether `provider` (or `model` with `api`) is served by a Provimux gateway, attached or not. */
	isGatewayProvider = (provider: string, api?: string): boolean => {
		if (
			provider === PROVIMUX_PROVIDER_ID ||
			provider === this.bridge.providerId() ||
			provider === this.bridge.mismatch()?.providerId ||
			isProvimuxApi(api)
		) {
			return true;
		}
		const ctx = this.state.sessionCtx ?? this.state.lastCtx;
		const reg = (
			ctx?.modelRegistry as { getRegisteredProviderConfig?: (p: string) => { api?: string } | undefined } | undefined
		)?.getRegisteredProviderConfig?.(provider);
		return isProvimuxApi(reg?.api);
	};

	/** Bridge mismatch affecting `provider` (or `model` with `api`), when unpaired due to version/malformed host. */
	bridgeMismatch = (provider: string, api?: string): BridgeMismatch | undefined =>
		this.isGatewayProvider(provider, api) ? this.bridge.mismatch() : undefined;

	/**
	 * Why nothing paid may use `provider` right now, or `undefined` for a direct Pi route or a confirmed Protocol-3
	 * `provimux:bridge:v5` gateway.
	 */
	gatewayUnconfirmedReason = (provider: string, api?: string): string | undefined => {
		if (!this.isGatewayProvider(provider, api)) return undefined;
		if (!this.bridge.isConnected()) return describeBridgeBlock(this.bridge.mismatch()).refusal;
		if (this.bridge.isUnconfirmed()) return REFUSED.gatewayUnconfirmed;
		return undefined;
	};

	/** Whether `provider` is a gateway route that is mismatched, disconnected, rebinding, or without protocol 3. */
	gatewayUnconfirmed = (provider: string, api?: string): boolean =>
		this.gatewayUnconfirmedReason(provider, api) !== undefined;

	/** Pre-dispatch block for direct Codex SSE or unconfirmed Provimux gateway routes. */
	dispatchBlock = (ctx: ExtensionContext | undefined, ask: QuoteAsk): string | undefined => {
		if (isDirectCodexSseApi(ask.model.api)) {
			const why = this.state.codexSse.refusal(
				ctx,
				ask.model,
				ask.request as CapturedRequest | undefined,
				this.state.sessionId,
				this.isGatewayProvider,
			);
			if (why) return why;
		}
		return this.isGatewayProvider(ask.model.provider, ask.model.api)
			? this.gatewayUnconfirmedReason(ask.model.provider, ask.model.api)
			: undefined;
	};

	/** Snapshot for a single gateway model (returns `undefined` while `rebindPending` or not listed). */
	gatewayModelRoute = (provider: string, modelId: string, api?: string): GatewayRouteSnapshot | undefined => {
		if (!this.isGatewayProvider(provider, api)) return undefined;
		const view = this.bridge.getModelRoute(modelId);
		return view ? toGatewayRouteSnapshot(view) : undefined;
	};

	subscriptionNow = (model: Model<Api>): boolean => {
		const ctx = this.state.lastCtx ?? this.state.sessionCtx;
		try {
			return ctx ? subscriptionReader(ctx)(model) : false;
		} catch {
			return false;
		}
	};

	routeOf = (
		model: Model<Api>,
		served?: Upstream[],
		subscribed: (model: Model<Api>) => boolean = this.subscriptionNow,
	): Route => {
		const gateway = this.isGatewayProvider(model.provider, model.api);
		const modelRoute = gateway ? this.gatewayModelRoute(model.provider, model.id, model.api) : undefined;
		const listed = modelRoute?.accounts;
		if (served) {
			const route = gatewayRoute(model, served);
			if (!listed || route.kind !== "provimux") return route;
			const accounts = route.accounts.flatMap((account, index) => {
				const rows = listedRowsOf(listed, account.answered[0], served[index]?.account);
				if (rows.length === 0) return [account];
				return rows.map((row) => ({
					...account,
					adds: row.adds === null ? null : { ...row.adds },
					billing_mode: account.billing_mode ?? row.billingMode ?? null,
				}));
			});
			return { ...route, accounts };
		}
		if (gateway) {
			if (modelRoute?.accounts) return accountsRoute(model, modelRoute.accounts);
			return gatewayRoute(model, modelRoute ? [...modelRoute.upstreams, ...(modelRoute.fallbacks ?? [])] : []);
		}
		return piRoute(model, subscribed(model));
	};

	readFor = (
		model: Model<Api>,
		served?: Upstream[],
		asked: Asked = {},
		subscribed?: (model: Model<Api>) => boolean,
		catalogOverride?: R.ReadingsCatalog,
	): {
		route: Route;
		values: ShownValues;
		model: Model<Api>;
		catalog: R.ReadingsCatalog;
		readonly tiers: TierStates;
	} => {
		const heldCatalog = catalogOverride ?? this.catalog(model.provider, model.api);
		const route = this.routeOf(model, served, subscribed);
		const at = this.state.profile.start.at;
		const request = asked.request;
		const carried =
			asked.lifetime ??
			(request?.payload ? carriedLifetime(heldCatalog, route, request.payload, model.api) : undefined);
		const serviceTier = typeof request?.payload?.service_tier === "string" ? request.payload.service_tier : null;
		const claudeBlock = claudeBlockFromPayload(model.api, request?.payload);
		const payloadRegion = regionFromPayload(request?.payload);
		const billingMode = asked.billingMode !== undefined ? asked.billingMode : servedBillingMode(served);
		const routeOptions = {
			api: model.api,
			...(billingMode !== undefined ? { billing_mode: billingMode } : {}),
			...(payloadRegion !== undefined ? { payload_region: payloadRegion } : {}),
			...(claudeBlock ? { claude_block: claudeBlock } : {}),
		};
		const values = shownValues(heldCatalog, route, {
			input_tokens: asked.tokens ?? 0,
			lifetime: carried ?? null,
			service_tier: serviceTier,
			at,
			...routeOptions,
		});
		const carriedTier = request && carried !== undefined ? { tier: request.tier, value: carried } : undefined;
		const lifetimes = tierLifetimes(heldCatalog, route, at, carriedTier, routeOptions);
		return {
			route,
			values,
			model: valuedModel(model, values, lifetimes),
			catalog: heldCatalog,
			// Read when asked for: only the footer's view needs the tiers' states.
			get tiers() {
				return tierStates(heldCatalog, route, at, carriedTier, routeOptions);
			},
		};
	};

	shownTier = (
		request: { model: Model<Api>; payload?: Payload } | undefined,
		served?: Upstream[],
	): "short" | "long" | undefined => {
		if (!request?.payload) return undefined;
		const heldCatalog = this.liveCatalog(request.model.provider, request.model.api);
		const activeServed = served ?? this.servedNow(request.model);
		const route = this.routeOf(request.model, activeServed);
		const carried = carriedLifetime(heldCatalog, route, request.payload, request.model.api);
		const claudeBlock = claudeBlockFromPayload(request.model.api, request.payload);
		const billingMode = servedBillingMode(activeServed);
		if (carried !== undefined) {
			const profile = profileOf(heldCatalog, route, carried, {
				api: request.model.api,
				...(billingMode !== undefined ? { billing_mode: billingMode } : {}),
				...(claudeBlock ? { claude_block: claudeBlock } : {}),
			});
			if (profile !== undefined) return profile;
		}
		return payloadTier(request.model.api, request.payload, this.longFor(request.model)?.value);
	};

	longAskedUnread = (request: { model: Model<Api>; payload?: Payload }, served?: Upstream[]): boolean => {
		if (!request.payload) return false;
		const heldCatalog = this.liveCatalog(request.model.provider, request.model.api);
		const route = this.routeOf(request.model, served ?? this.servedNow(request.model));
		return (
			carriedLifetime(heldCatalog, route, request.payload, request.model.api) === null &&
			profileOf(heldCatalog, route, null, { api: request.model.api }) === "short"
		);
	};

	gatewayTier = (route: Route, api?: string): "short" | "long" | undefined => {
		if (route.kind !== "provimux") return undefined;
		const setsRetention = route.accounts.some(
			(account) => account.adds !== null && account.adds["cache.retention"] !== undefined,
		);
		if (!setsRetention || !route.accounts.every((account) => account.adds !== null)) return undefined;
		return profileOf(this.readings(true), route, null, { api });
	};

	requestOf = (model: Model<Api>) => {
		const captured = this.state.captured;
		if (!captured || captured.model.provider !== model.provider || captured.model.id !== model.id) return undefined;
		return captured;
	};

	defaultMsOf = (model: Model<Api>, served?: Upstream[]) =>
		defaultLifetimeMs(this.catalog(model.provider, model.api), this.routeOf(model, served), { api: model.api });

	servedOtherwise = (
		model: Model<Api> | undefined,
		upstreams = this.answers.answeredFor(model),
	): Upstream[] | undefined => {
		const route = model ? this.gatewayModelRoute(model.provider, model.id) : undefined;
		if (!model || !upstreams || !route || upstreams.length === 0) return undefined;
		const rows = route.accounts ?? [];
		const ranked =
			rows.length > 0 &&
			rows.every((row) => row.account !== undefined && row.priority !== undefined) &&
			upstreams.every((upstream) => upstream.account !== undefined);
		if (ranked) {
			const topPriority = Math.max(...rows.map((row) => row.priority as number));
			const firstChoice = new Set(rows.filter((row) => row.priority === topPriority).map((row) => row.account));
			return upstreams.every((upstream) => firstChoice.has(upstream.account)) ? undefined : upstreams;
		}
		const unlisted = (upstream: Upstream) =>
			upstream.account !== undefined &&
			rows.length > 0 &&
			rows.every((row) => row.account !== undefined && row.account !== upstream.account);
		const asListed = upstreams.every(
			(upstream) => !unlisted(upstream) && route.upstreams.some((listed) => servedAsListed(upstream, listed)),
		);
		return asListed ? undefined : upstreams;
	};

	servedNow = (model: Model<Api>): Upstream[] | undefined => {
		const ctx = this.state.sessionCtx ?? this.state.lastCtx;
		return ctx ? this.answers.lastServed(ctx, model) : this.answers.answeredFor(model);
	};

	servedModel = (
		model: Model<Api>,
		served?: Upstream[],
		asked: Asked = { request: this.requestOf(model) },
	): Model<Api> => this.readFor(model, served ?? this.servedNow(model), asked).model;

	configuredModel = (model: Model<Api>, asked: Asked = { request: this.requestOf(model) }): Model<Api> =>
		this.readFor(model, undefined, asked).model;

	livePeriodData = (
		model: Model<Api>,
		served: Upstream[] | undefined,
		asked: Asked = { request: this.requestOf(model) },
	) => {
		const catalog = this.liveCatalog(model.provider, model.api);
		const read = this.readFor(model, served, asked, undefined, catalog);
		return {
			route: read.route,
			model: read.model,
			adds: routeAdds(read.route),
			dataMs: read.values.lifetime_s === null ? undefined : read.values.lifetime_s * 1000,
			baseMs: defaultLifetimeMs(catalog, withoutAdds(read.route), { api: model.api }),
			longMs: read.model.promptCache?.long === undefined ? undefined : read.model.promptCache.long * 1000,
		};
	};

	longFor = (model: Model<Api>) =>
		longOption(this.catalog(model.provider, model.api), this.routeOf(model), endpointOf(model) ?? model.api);

	/**
	 * The tier a request of `model` is sent in: the effective retention, lowered to `short` where `long` gains nothing;
	 * while the gateway is not confirmed (it lists no route), the tier last resolved for the model, so it keeps its option.
	 */
	tierFor = (model: Model<Api> | undefined): RetentionTier => {
		const retention = this.state.effectiveRetention(this.state.interactive);
		if (retention !== "long" || !model) return retention;
		const key = `${model.provider}/${model.id}`;
		if (this.gatewayUnconfirmed(model.provider, model.api)) return this.lastTiers.get(key) ?? retention;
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
		if (this.gatewayUnconfirmed(model.provider, model.api)) return this.lastWires.get(key) ?? null;
		const wire = retentionWire(
			this.catalog(model.provider, model.api),
			this.routeOf(model),
			endpointOf(model) ?? model.api,
			tier,
		);
		this.lastWires.set(key, wire);
		return wire;
	};

	standIn = (model: { provider: string; id: string }): string => {
		const upstreams = this.gatewayModelRoute(model.provider, model.id)?.upstreams;
		return upstreams ? canonical({ provider: model.provider, model: model.id, upstreams }) : "none reported";
	};

	/** Whether `long` retention gains strictly over `short` for `model` when catalog data is active. */
	allowsLong = (model: Model<Api>): boolean => {
		if (!this.state.config.modelData) return true;
		const heldCatalog = this.catalog(model.provider, model.api);
		if (heldCatalog.snapshot === null) return true;
		const route = this.routeOf(model);
		if (reached(heldCatalog, route).length === 0) return true;
		const lifetimes = tierLifetimes(heldCatalog, route, this.state.profile.start.at, undefined, { api: model.api });
		return longGains(lifetimes);
	};
}
