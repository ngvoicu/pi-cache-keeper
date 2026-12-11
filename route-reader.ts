/**
 * Active route resolution, v2 catalog reads, and the shown values and lifetimes of the route a model is served by.
 * What answered each model is kept by `answer-ledger.ts` (`RouteReader.answers`).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { AnswerLedger } from "./answer-ledger.ts";
import { toGatewayRouteSnapshot, type ProvimuxBridgeClient } from "./bridge-client.ts";
import type { Payload } from "./cached-request.ts";
import { payloadTier } from "./keep-warm.ts";
import type { GatewayRouteSnapshot, Upstream } from "./models-overrides.ts";
import { canonical, sharedPrefixKey, subscriptionReader, type Asked, type KeeperState } from "./profile-state.ts";
import type * as R from "./readings/index.ts";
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
	shownValues,
	tierLifetimes,
	valuedModel,
	type Route,
	type ShownValues,
} from "./shown.ts";

export class RouteReader {
	readonly answers: AnswerLedger;

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient) {
		this.state = state;
		this.bridge = bridge;
		this.answers = new AnswerLedger(state, bridge, this.catalog);
	}

	/** Held v2 `ReadingsCatalog` for decisions (`EMPTY_CATALOG` when `modelData` is off). */
	catalog = (): R.ReadingsCatalog => {
		if (!this.state.config.modelData) return EMPTY_CATALOG;
		if (this.bridge.isConnected()) return this.bridge.getReadingsCatalog();
		const held = this.state.profile.start.heldCatalog;
		if (held && held.snapshot !== null) return held;
		const live = this.bridge.getReadingsCatalog();
		if (live.snapshot !== null) {
			this.state.profile.start.heldCatalog = live;
			if (this.state.profile.start.checkedAt === undefined)
				this.state.profile.start.checkedAt = this.bridge.getCheckedAtMs();
		}
		return live;
	};

	/** Whether any `providers.dev` v2 snapshot is currently loaded. */
	hasSnapshot = (): boolean => this.catalog().snapshot !== null;

	/** Snapshot of gateway routes keyed by provider -> modelId (empty while `rebindPending`). */
	gatewayRoutes = (): Record<string, Record<string, GatewayRouteSnapshot>> => {
		const providerId = this.bridge.providerId();
		if (!providerId) return {};
		const raw = this.bridge.getAllModelRoutes();
		if (raw.size === 0) return {};
		const models: Record<string, GatewayRouteSnapshot> = {};
		for (const [id, view] of raw) models[id] = toGatewayRouteSnapshot(view);
		return { [providerId]: models };
	};

	/** Whether `provider` is served by the connected `provimux:bridge:v3` host. */
	isGatewayProvider = (provider: string): boolean => this.bridge.providerId() === provider;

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
			const accounts = route.accounts.flatMap((account, i) => {
				const ref = account.answered[0];
				const marker = served[i]?.account;
				const own = marker ? listed.filter((row) => row.account === marker) : [];
				const rows = own.length === 1 ? own : ref ? listed.filter((row) => namesOf(row).includes(ref)) : [];
				return rows.length === 0
					? [account]
					: rows.map((row) => ({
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
	): { route: Route; values: ShownValues; model: Model<Api> } => {
		const held = this.catalog();
		const route = this.routeOf(model, served, subscribed);
		const at = this.state.profile.start.at;
		const request = asked.request;
		const carried =
			asked.lifetime ?? (request?.payload ? carriedLifetime(held, route, request.payload, model.api) : undefined);
		const tier = typeof request?.payload?.service_tier === "string" ? request.payload.service_tier : null;
		const claudeBlock = claudeBlockFromPayload(model.api, request?.payload);
		const payloadRegion = regionFromPayload(request?.payload);
		const billingMode =
			asked.billingMode !== undefined
				? asked.billingMode
				: served?.length === 1
					? (served[0]?.billingMode ?? null)
					: undefined;
		const optCtx = {
			api: model.api,
			...(billingMode !== undefined ? { billing_mode: billingMode } : {}),
			...(payloadRegion !== undefined ? { payload_region: payloadRegion } : {}),
			...(claudeBlock ? { claude_block: claudeBlock } : {}),
		};
		const values = shownValues(held, route, {
			input_tokens: asked.tokens ?? 0,
			lifetime: carried ?? null,
			service_tier: tier,
			at,
			...optCtx,
		});
		const lifetimes = tierLifetimes(
			held,
			route,
			at,
			request && carried !== undefined ? { tier: request.tier, value: carried } : undefined,
			optCtx,
		);
		return { route, values, model: valuedModel(model, values, lifetimes) };
	};

	shownTier = (
		request: { model: Model<Api>; payload?: Payload } | undefined,
		served?: Upstream[],
	): "short" | "long" | undefined => {
		if (!request?.payload) return undefined;
		const held = this.catalog();
		const activeServed = served ?? this.servedNow(request.model);
		const route = this.routeOf(request.model, activeServed);
		const carried = carriedLifetime(held, route, request.payload, request.model.api);
		const claudeBlock = claudeBlockFromPayload(request.model.api, request.payload);
		const billingMode =
			activeServed && activeServed.length === 1 ? (activeServed[0]?.billingMode ?? null) : undefined;
		const profile =
			carried === undefined
				? undefined
				: profileOf(held, route, carried, {
						api: request.model.api,
						...(billingMode !== undefined ? { billing_mode: billingMode } : {}),
						...(claudeBlock ? { claude_block: claudeBlock } : {}),
					});
		return profile ?? payloadTier(request.model.api, request.payload);
	};

	longAskedUnread = (request: { model: Model<Api>; payload?: Payload }, served?: Upstream[]): boolean => {
		if (!request.payload) return false;
		const held = this.catalog();
		const route = this.routeOf(request.model, served ?? this.servedNow(request.model));
		return (
			carriedLifetime(held, route, request.payload, request.model.api) === null &&
			profileOf(held, route, null, { api: request.model.api }) === "short"
		);
	};

	gatewayTier = (route: Route, api?: string): "short" | "long" | undefined =>
		route.kind === "provimux" &&
		route.accounts.some((account) => account.adds !== null && account.adds["cache.retention"] !== undefined) &&
		route.accounts.every((account) => account.adds !== null)
			? profileOf(this.catalog(), route, null, { api })
			: undefined;

	requestOf = (model: Model<Api>) =>
		this.state.captured &&
		this.state.captured.model.provider === model.provider &&
		this.state.captured.model.id === model.id
			? this.state.captured
			: undefined;

	defaultMsOf = (model: Model<Api>, served?: Upstream[]) =>
		defaultLifetimeMs(this.catalog(), this.routeOf(model, served), { api: model.api });

	servedOtherwise = (
		model: Model<Api> | undefined,
		upstreams = this.answers.answeredFor(model),
	): Upstream[] | undefined => {
		const route = model ? this.gatewayModelRoute(model.provider, model.id) : undefined;
		if (!model || !upstreams || !route || upstreams.length === 0) return undefined;
		const rows = route.accounts ?? [];
		if (
			rows.length > 0 &&
			rows.every((row) => row.account !== undefined && row.priority !== undefined) &&
			upstreams.every((one) => one.account !== undefined)
		) {
			const top = Math.max(...rows.map((row) => row.priority as number));
			const first = new Set(rows.filter((row) => row.priority === top).map((row) => row.account));
			return upstreams.every((one) => first.has(one.account)) ? undefined : upstreams;
		}
		const unlisted = (one: Upstream) =>
			one.account !== undefined &&
			rows.length > 0 &&
			rows.every((row) => row.account !== undefined && row.account !== one.account);
		return upstreams.every(
			(one) =>
				!unlisted(one) &&
				route.upstreams.some((listed) =>
					listed.entry
						? one.entry === listed.entry
						: one.provider === listed.provider &&
							(listed.subscription === undefined || one.subscription === listed.subscription) &&
							(listed.model === undefined || one.model === listed.model),
				),
		)
			? undefined
			: upstreams;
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

	longFor = (model: Model<Api>) => longOption(this.catalog(), this.routeOf(model), endpointOf(model) ?? model.api);

	sharedFor = (
		model: Model<Api>,
		cwd: string,
		retention = this.state.effectiveRetention(),
	): { key: string; ttl: string } | undefined => {
		if (!model.baseUrl) return undefined;
		const key = sharedPrefixKey(cwd, retention);
		const long = key ? this.longFor(model) : null;
		return key && long && long.settings.some((one) => one.path === "/prompt_cache_options/ttl")
			? { key, ttl: long.value }
			: undefined;
	};

	standIn = (model: { provider: string; id: string }): string => {
		const upstreams = this.gatewayModelRoute(model.provider, model.id)?.upstreams;
		return upstreams ? canonical({ provider: model.provider, model: model.id, upstreams }) : "none reported";
	};

	/** Propagate active idle keep-warm ownership to `provimux:bridge:v3` `warmGuard` (backward compatibility). */
	setKeeperActive = (active: boolean): void => this.bridge.setKeeperActive(active);

	/** Whether `long` retention gains strictly over `short` for `model` when catalog data is active. */
	allowsLong = (model: Model<Api>): boolean => {
		if (!this.state.config.modelData) return true;
		const cat = this.catalog();
		if (cat.snapshot === null) return true;
		const route = this.routeOf(model);
		return (
			reached(cat, route).length === 0 ||
			longGains(tierLifetimes(cat, route, this.state.profile.start.at, undefined, { api: model.api }))
		);
	};
}
