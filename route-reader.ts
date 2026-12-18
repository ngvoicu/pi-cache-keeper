/**
 * Active route resolution, catalog reads, and the shown values and lifetimes of the route a model is served by.
 * What answered each model is kept by `answer-ledger.ts` (`RouteReader.answers`).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { AnswerLedger } from "./answer-ledger.ts";
import { toGatewayRouteSnapshot, type ProvimuxBridgeClient } from "./bridge-client.ts";
import type { Payload, RetentionWire } from "./cached-request.ts";
import { payloadTier } from "./keep-warm.ts";
import type { AccountRow, GatewayRouteSnapshot, Upstream } from "./models-overrides.ts";
import { canonical, subscriptionReader, type Asked, type KeeperState } from "./profile-state.ts";
import * as R from "./readings/index.ts";
import type { RetentionTier } from "./retention.ts";
import { diskStampOf, readStandaloneLiveCatalog } from "./runtime.ts";
import {
	accountsRoute,
	addsUnknown,
	APPROX_BELOW,
	carriedLifetime,
	claudeBlockFromPayload,
	CLIENT_PATH,
	defaultLifetimeMs,
	EMPTY_CATALOG,
	endpointOf,
	gatewayRoute,
	longGains,
	longOption,
	namesOf,
	piRoute,
	profileOf,
	profileValue,
	reached,
	regionFromPayload,
	relyOnEvidence,
	retentionWire,
	routeAdds,
	shownValues,
	tierLifetimes,
	tierSituation,
	valuedModel,
	withoutAdds,
	type Evidence,
	type Route,
	type ShownValues,
	type TierOptions,
	type TierState,
	type TierStates,
} from "./shown.ts";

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

/**
 * A tier's state from the evidence of its lifetime: imported where the source it rests on is models.dev or pi.dev, and
 * then never best effort, as no measurement's rate is the rate of an imported lifetime.
 */
function stateOf(evidence: Evidence): TierState {
	if (evidence.seconds === null) return { kind: "unknown" };
	if (evidence.seconds === 0) {
		const counted = evidence.checks;
		return counted ? { kind: "unsafe", hits: counted.hits, checks: counted.checks } : { kind: "unsafe" };
	}
	const rate = evidence.hit_rate_inside;
	const imported = R.isImportedSource(evidence.rely_on_source);
	return {
		kind: "timed",
		seconds: evidence.seconds,
		approx: !imported && rate !== null && rate < APPROX_BELOW,
		imported,
	};
}

/** The seconds a tier's state knows: its lifetime's, 0 where no lifetime is safe. */
const knownSeconds = (state: TierState): number | undefined =>
	state.kind === "timed" ? state.seconds : state.kind === "unsafe" ? 0 : undefined;

/** Whether a reading leaves its cache controls unstated (nothing known asks for a tier) yet publishes a long tier. */
const unstatedLong = (reading: R.Reading): boolean =>
	reading.cache.retention.support === "unknown" && reading.cache.long_profile !== null;

/**
 * The evidence of the long tier the readings publish, for display alone: each reading's long profile as a request
 * reaches it (through a gateway, the gateway's own measured figure where there is one, without a rate, with its own
 * checks and resting on a measurement), combined as a route's estimate is: the shortest lifetime, unknown where any is.
 */
function publishedLongEvidence(readings: readonly R.Reading[], client: string | null): Evidence {
	const parts = readings.map((reading) => {
		const profile = reading.cache.profiles[reading.cache.long_profile as string];
		const through =
			client !== null && profile?.through && Object.hasOwn(profile.through, client) ? profile.through[client] : null;
		const own = through !== null && through !== undefined;
		return {
			rely_on_s: own ? through.rely_on_s : (profile?.rely_on_s ?? null),
			hit_rate_inside: own ? null : R.hitRateInside(profile),
			rely_on_checks: R.checkTotals(profile, own ? client : null),
			rely_on_source: own ? ("measured" as const) : R.profileSource(profile),
		};
	});
	const lifetimes = parts.map((part) => part.rely_on_s);
	const shortest = lifetimes.some((seconds) => seconds === null) ? null : Math.min(...(lifetimes as number[]));
	const { hit_rate_inside, rely_on_checks, rely_on_source } = R.combineEvidence(parts, shortest);
	return { seconds: shortest, hit_rate_inside, checks: rely_on_checks, rely_on_source };
}

/**
 * What the short and long tiers of a route offer (`tierLifetimes` with evidence): unknown when `adds` is null, `none`
 * when every reading says no cache, `timed`/`unsafe`/`unknown` by lifetime, `absent` when no long tier exists or
 * `long < short`, and display-only `publishedLongEvidence` when controls are unstated.
 */
export function tierStates(
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	carried?: { tier: "short" | "long"; value: string | null },
	options: TierOptions = {},
): TierStates {
	if (addsUnknown(route)) return { short: { kind: "unknown" }, long: { kind: "unknown" } };
	const bare = withoutAdds(route);
	const readings = reached(catalog, bare);
	const every = (holds: (reading: R.Reading) => boolean) => readings.length > 0 && readings.every(holds);
	if (every((reading) => reading.cache.support === "no")) return { short: { kind: "none" }, long: { kind: "none" } };
	const valueOf = (tier: "short" | "long"): string | null => {
		const carriedValue = carried?.tier === tier ? carried.value : null;
		return carriedValue !== null ? carriedValue : profileValue(catalog, bare, tier, options.api);
	};
	const stateAt = (value: string | null) => stateOf(relyOnEvidence(catalog, bare, tierSituation(at, value, options)));
	const short = stateAt(valueOf("short"));
	const longValue = valueOf("long");
	let long: TierState = { kind: "unknown" };
	if (longValue !== null) long = stateAt(longValue);
	else if (every((reading) => reading.cache.long_profile === null)) long = { kind: "absent" };
	else if (every(unstatedLong)) {
		long = stateOf(publishedLongEvidence(readings, bare.kind === "provimux" ? CLIENT_PATH : null));
	}
	const shortSeconds = knownSeconds(short);
	const longSeconds = knownSeconds(long);
	const below = shortSeconds !== undefined && longSeconds !== undefined && longSeconds < shortSeconds;
	return { short, long: below ? { kind: "absent" } : long };
}

export class RouteReader {
	readonly answers: AnswerLedger;

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;
	private readonly lastWires = new Map<string, RetentionWire | null>();

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient) {
		this.state = state;
		this.bridge = bridge;
		this.answers = new AnswerLedger(state, bridge, this.catalog);
	}

	/** Held `ReadingsCatalog` for decisions (`EMPTY_CATALOG` when `modelData` is off). */
	catalog = (): R.ReadingsCatalog => {
		if (!this.state.config.modelData) return EMPTY_CATALOG;
		if (this.bridge.isConnected()) return this.bridge.getReadingsCatalog();
		const held = this.state.profile.start.heldCatalog;
		if (held && held.snapshot !== null) return held;
		const live = this.bridge.getReadingsCatalog();
		if (live.snapshot !== null) {
			this.state.profile.start.heldCatalog = live;
			const stamp = diskStampOf(R.readingsCachePath(this.state.agentDir));
			if (stamp !== undefined) this.state.profile.start.liveDisk = { stamp, catalog: live, source: live };
			if (this.state.profile.start.checkedAt === undefined) {
				this.state.profile.start.checkedAt = this.bridge.getCheckedAtMs();
			}
		}
		return live;
	};

	/** Live `ReadingsCatalog` for period-validity, expiry, and dispatch lifetime safety (re-reads disk only on stat change). */
	liveCatalog = (): R.ReadingsCatalog => {
		if (!this.state.config.modelData) return EMPTY_CATALOG;
		return readStandaloneLiveCatalog(this.state.profile, this.catalog(), this.bridge.getReadingsCatalog());
	};

	/** Whether any `providers.dev` snapshot is currently loaded. */
	hasSnapshot = (): boolean => this.catalog().snapshot !== null;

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

	/** Whether `provider` is served by the connected `provimux:bridge:v4` host. */
	isGatewayProvider = (provider: string): boolean => this.bridge.providerId() === provider;
	/** Whether `provider` is the gateway's while it is not confirmed (rebinding, or without protocol 3). */
	gatewayUnconfirmed = (provider: string): boolean => this.isGatewayProvider(provider) && this.bridge.isUnconfirmed();

	/** Snapshot for a single gateway model (returns `undefined` while `rebindPending` or not listed). */
	gatewayModelRoute = (provider: string, modelId: string): GatewayRouteSnapshot | undefined => {
		if (!this.isGatewayProvider(provider)) return undefined;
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
		const gateway = this.isGatewayProvider(model.provider);
		const modelRoute = gateway ? this.gatewayModelRoute(model.provider, model.id) : undefined;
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
	): { route: Route; values: ShownValues; model: Model<Api>; readonly tiers: TierStates } => {
		const heldCatalog = catalogOverride ?? this.catalog();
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
		const heldCatalog = this.liveCatalog();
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
		const heldCatalog = this.liveCatalog();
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
		return profileOf(this.catalog(), route, null, { api });
	};

	requestOf = (model: Model<Api>) => {
		const captured = this.state.captured;
		if (!captured || captured.model.provider !== model.provider || captured.model.id !== model.id) return undefined;
		return captured;
	};

	defaultMsOf = (model: Model<Api>, served?: Upstream[]) =>
		defaultLifetimeMs(this.catalog(), this.routeOf(model, served), { api: model.api });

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
		const catalog = this.liveCatalog();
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

	longFor = (model: Model<Api>) => longOption(this.catalog(), this.routeOf(model), endpointOf(model) ?? model.api);

	/** The tier a request of `model` is sent in: the effective retention, lowered to `short` where `long` gains nothing. */
	tierFor = (model: Model<Api> | undefined): RetentionTier => {
		const retention = this.state.effectiveRetention(this.state.interactive);
		return retention === "long" && model && !this.allowsLong(model) ? "short" : retention;
	};

	/**
	 * The retention option a request of `model` in `tier` states, as providers.dev publishes it for the route; while the
	 * gateway is not confirmed (it lists no route), the one last read for the model and tier, so its requests keep it.
	 */
	wireFor = (model: Model<Api>, tier: RetentionTier): RetentionWire | null => {
		const key = `${model.provider}/${model.id} ${tier}`;
		if (this.gatewayUnconfirmed(model.provider)) return this.lastWires.get(key) ?? null;
		const wire = retentionWire(this.catalog(), this.routeOf(model), endpointOf(model) ?? model.api, tier);
		this.lastWires.set(key, wire);
		return wire;
	};

	standIn = (model: { provider: string; id: string }): string => {
		const upstreams = this.gatewayModelRoute(model.provider, model.id)?.upstreams;
		return upstreams ? canonical({ provider: model.provider, model: model.id, upstreams }) : "none reported";
	};

	/** Propagate active idle keep-warm ownership to `provimux:bridge:v4` `warmGuard` (backward compatibility). */
	setKeeperActive = (active: boolean): void => this.bridge.setKeeperActive(active);

	/** Whether `long` retention gains strictly over `short` for `model` when catalog data is active. */
	allowsLong = (model: Model<Api>): boolean => {
		if (!this.state.config.modelData) return true;
		const heldCatalog = this.catalog();
		if (heldCatalog.snapshot === null) return true;
		const route = this.routeOf(model);
		if (reached(heldCatalog, route).length === 0) return true;
		const lifetimes = tierLifetimes(heldCatalog, route, this.state.profile.start.at, undefined, { api: model.api });
		return longGains(lifetimes);
	};
}
