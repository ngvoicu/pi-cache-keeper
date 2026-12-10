/**
 * Active route resolution, v2 catalog reads, protocol-3 confirmed turn outcome tracking
 * (`attributed`, `unattributed_ordinary`, isolated `builtin_warm`), and branch answer-route lookup.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	toGatewayRouteSnapshot,
	upstreamFromReceipt,
	type ConfirmedTurnOutcomeEvent,
	type KeeperTurnOutcome,
	type ProvimuxBridgeClient,
} from "./bridge-client.ts";
import type { Payload } from "./cached-request.ts";
import { payloadTier } from "./keep-warm.ts";
import { cleanEntryId, parseStoredUpstreams, type GatewayRouteSnapshot, type Upstream } from "./models-overrides.ts";
import {
	ANSWER_ROUTE_TYPE,
	canonical,
	lastAnswerOf,
	sharedPrefixKey,
	subscriptionReader,
	type Asked,
	type KeeperState,
	type NamedAnswer,
	type ProvenAnswer,
	type RouteReport,
} from "./profile-state.ts";
import * as R from "./readings/index.ts";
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
	readonly answeredBy = new Map<string, Upstream[]>();
	readonly unattributedKeys = new Set<string>();
	readonly provenAnswers = new Map<string, ProvenAnswer>();
	readonly paidOutcomes = new Map<string, { seq: number; receipt: R.AnsweredAttempt; upstreams: Upstream[] }>();
	readonly namedAnswers = new Map<string, NamedAnswer>();
	readonly answerEnds = new Map<string, number>();
	readonly reports = new Map<string, RouteReport>();
	liveNamed?: { key: string; named: NamedAnswer; seq: number };
	order = 0;
	runLog: RouteReport[] = [];

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient) {
		this.state = state;
		this.bridge = bridge;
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

	answeredFor = (model: { provider: string; id: string } | undefined): Upstream[] | undefined =>
		model ? this.answeredBy.get(`${model.provider}/${model.id}`) : undefined;

	/** Latest confirmed ordinary protocol-3 answer for `model` (cleared on `unattributed_ordinary`). */
	provenAnswerOf = (model: { provider: string; id: string } | undefined): ProvenAnswer | undefined =>
		model ? this.provenAnswers.get(`${model.provider}/${model.id}`) : undefined;

	servedOtherwise = (model: Model<Api> | undefined, upstreams = this.answeredFor(model)): Upstream[] | undefined => {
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
		return ctx ? this.lastServed(ctx, model) : this.answeredFor(model);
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

	recordOf = (ctx: ExtensionContext, key: string, at: number): NamedAnswer | undefined => {
		const kept = this.namedAnswers.get(`${key} ${at}`);
		if (kept) return kept;
		let all: SessionEntry[];
		try {
			all = ctx.sessionManager.getEntries();
		} catch {
			return undefined;
		}
		for (let i = all.length - 1; i >= 0; i--) {
			const entry = all[i] as SessionEntry & {
				customType?: string;
				data?: { model?: unknown; at?: unknown; entry?: unknown; upstreams?: unknown; billingMode?: unknown };
			};
			if (
				entry.type !== "custom" ||
				entry.customType !== ANSWER_ROUTE_TYPE ||
				entry.data?.model !== key ||
				entry.data.at !== at
			) {
				continue;
			}
			const upstreams = parseStoredUpstreams(entry.data.upstreams);
			const namedEntry = entry.data.entry === null ? null : (cleanEntryId(entry.data.entry) ?? null);
			if (!upstreams) return undefined;
			const billingMode = typeof entry.data.billingMode === "string" ? entry.data.billingMode : null;
			const answer: NamedAnswer = { entry: namedEntry, upstreams, billingMode };
			this.namedAnswers.set(`${key} ${at}`, answer);
			return answer;
		}
		return undefined;
	};

	namedFor = (ctx: ExtensionContext, model: { provider: string; id: string }): NamedAnswer | undefined => {
		if (!this.isGatewayProvider(model.provider)) return undefined;
		const key = `${model.provider}/${model.id}`;
		const latest =
			this.liveNamed?.key === key && this.answeredFor(model) === this.liveNamed.named.upstreams
				? this.liveNamed
				: undefined;
		if (latest && (this.state.running || latest.seq > (this.answerEnds.get(key) ?? -1))) return latest.named;
		let branch: SessionEntry[];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			return undefined;
		}
		const last = lastAnswerOf(branch, model);
		return last ? this.recordOf(ctx, key, last.at) : undefined;
	};

	namedUpstreams = (named: NamedAnswer): Upstream[] =>
		(named.upstreams.length > 0 ? named.upstreams : [{ provider: named.entry?.split("/")[0] ?? "provimux" }]).map(
			(one) => ({
				...one,
				entry: named.entry,
				...(named.billingMode !== undefined && one.billingMode === undefined
					? { billingMode: named.billingMode }
					: {}),
			}),
		);

	lastServed = (ctx: ExtensionContext, model: Model<Api>): Upstream[] | undefined => {
		const reported = this.answeredFor(model);
		if (reported) return reported;
		if (this.unattributedKeys.has(`${model.provider}/${model.id}`)) return undefined;
		const named = this.namedFor(ctx, model);
		return named ? this.namedUpstreams(named) : undefined;
	};

	keepNamed = (ctx: ExtensionContext): void => {
		const model = ctx.model;
		if (!model) return;
		try {
			const key = `${model.provider}/${model.id}`;
			const last = lastAnswerOf(ctx.sessionManager.getBranch(), model);
			const named = last && this.namedAnswers.get(`${key} ${last.at}`);
			if (!last || !named) return;
			const written = ctx.sessionManager.getEntries().some((entry) => {
				const custom = entry as SessionEntry & { customType?: string; data?: { model?: unknown; at?: unknown } };
				return (
					custom.type === "custom" &&
					custom.customType === ANSWER_ROUTE_TYPE &&
					custom.data?.model === key &&
					custom.data.at === last.at
				);
			});
			if (!written) {
				this.state.pi.appendEntry(ANSWER_ROUTE_TYPE, {
					model: key,
					at: last.at,
					entry: named.entry,
					upstreams: named.upstreams,
					...(named.billingMode !== undefined ? { billingMode: named.billingMode } : {}),
				});
			}
		} catch {}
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

	paidOutcomeSince = (model: { provider: string; id: string }, since: number) => {
		const hit = this.paidOutcomes.get(`${model.provider}/${model.id}`);
		return hit && hit.seq > since ? hit : undefined;
	};

	receiptAt = (
		ctx: ExtensionContext | undefined,
		model: { provider: string; id: string },
		entries?: SessionEntry[],
	) => {
		const branch = entries ?? ctx?.sessionManager.getBranch();
		const last = branch ? lastAnswerOf(branch, model) : undefined;
		const rec = last ? this.namedAnswers.get(`${model.provider}/${model.id} ${last.at}`)?.receipt : undefined;
		return last && rec ? { at: last.at, receipt: rec } : undefined;
	};

	reportSince = (model: { provider: string; id: string }, since: number): RouteReport | undefined => {
		const report = this.reports.get(`${model.provider}/${model.id}`);
		return report && report.seq > since ? report : undefined;
	};

	/** Clear cached answering account after an unattributed `keeper_paid` turn without altering ordinary `provenAnswers`. */
	clearAnsweredOnUnattributed = (model: { provider: string; id: string }, reason: string): void => {
		const key = `${model.provider}/${model.id}`;
		this.answeredBy.delete(key);
		this.paidOutcomes.delete(key);
		const p = this.state.period;
		if (p?.clock && p.taken && p.fixed?.model === key)
			p.clock.served(`unattributed keeper_paid (${reason}) (#${++this.order})`);
	};

	private storeReceipt = (
		providerId: string,
		modelId: string,
		receipt: R.AnsweredAttempt,
		isOrdinary: boolean,
		completedAt: string,
	) => {
		const key = `${providerId}/${modelId}`;
		const upstreams = upstreamFromReceipt(receipt, this.bridge.getModelRoute(modelId));
		const identity = canonical({
			provider: providerId,
			model: modelId,
			account: receipt.account,
			entry: receipt.entry,
			billing_mode: receipt.billing_mode,
		});
		const seq = ++this.order;
		const report: RouteReport = { at: Date.now(), seq, key, identity, upstreams };
		this.answeredBy.set(key, upstreams);
		this.reports.set(key, report);
		if (isOrdinary) {
			const named: NamedAnswer = { entry: receipt.entry, upstreams, billingMode: receipt.billing_mode, receipt };
			this.liveNamed = { key, named, seq };
			this.unattributedKeys.delete(key);
			this.provenAnswers.set(key, {
				modelKey: key,
				account: receipt.account,
				entry: receipt.entry,
				billingMode: receipt.billing_mode,
				receipt,
				completedAt,
				upstreams,
			});
			this.runLog.push(report);
		} else this.paidOutcomes.set(key, { seq, receipt, upstreams });
		const p = this.state.period;
		if (p?.clock && p.taken && p.fixed?.model === key) p.clock.served(identity);
		const split = receipt.entry ? R.splitRef(receipt.entry) : null;
		return {
			unheldProviders: split && !this.catalog().hasProvider(split.provider) ? [split.provider] : [],
			upstreams,
		};
	};

	/** Apply a per-fetch `keeper_paid` outcome without touching ordinary `provenAnswers`, `liveNamed`, or `runLog`. */
	applyKeeperOutcome = (event: KeeperTurnOutcome): { unheldProviders: string[]; upstreams?: Upstream[] } => {
		if (
			event.sessionId !== undefined &&
			this.state.sessionId !== undefined &&
			event.sessionId !== this.state.sessionId
		)
			return { unheldProviders: [] };
		if (event.kind === "unattributed") {
			this.clearAnsweredOnUnattributed({ provider: event.providerId, id: event.modelId }, event.reason);
			return { unheldProviders: [] };
		}
		return this.storeReceipt(event.providerId, event.modelId, event.receipt, false, event.completedAt);
	};

	/** Apply a post-completion protocol-3 turn outcome (`ordinary`, `builtin_warm`, or `unattributed_ordinary`). */
	applyConfirmedOutcome = (event: ConfirmedTurnOutcomeEvent): { unheldProviders: string[] } => {
		if (
			event.sessionId !== undefined &&
			this.state.sessionId !== undefined &&
			event.sessionId !== this.state.sessionId
		)
			return { unheldProviders: [] };
		const key = `${event.providerId}/${event.modelId}`;
		const p = this.state.period;
		if (event.kind === "unattributed_ordinary") {
			this.answeredBy.delete(key);
			this.paidOutcomes.delete(key);
			this.unattributedKeys.add(key);
			this.provenAnswers.delete(key);
			if (this.liveNamed?.key === key) this.liveNamed = undefined;
			const seq = ++this.order;
			const report: RouteReport = {
				at: Date.now(),
				seq,
				key,
				identity: `unattributed ordinary turn (${event.reason}) (#${seq})`,
				upstreams: [],
			};
			this.reports.set(key, report);
			this.runLog.push(report);
			if (p?.clock && p.taken && p.fixed?.model === key) p.clock.served(report.identity);
			return { unheldProviders: [] };
		}
		const ownWarm = event.operation === "builtin_warm" && this.state.warming !== undefined && p?.fixed?.model === key;
		if (event.operation === "builtin_warm" && !ownWarm) {
			if (p?.clock && p.taken && p.fixed?.model === key) {
				p.clock.served(
					canonical({
						provider: event.providerId,
						model: event.modelId,
						account: event.receipt.account,
						entry: event.receipt.entry,
						billing_mode: event.receipt.billing_mode,
					}),
				);
			}
			return { unheldProviders: [] };
		}
		return {
			unheldProviders: this.storeReceipt(event.providerId, event.modelId, event.receipt, !ownWarm, event.completedAt)
				.unheldProviders,
		};
	};
}
