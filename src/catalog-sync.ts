/**
 * Model data refresh, each model's readings from where it is served, and the direct models' `models.json` overrides.
 *
 * - The connected Provimux gateway's models: `bridge.ensureGatewayReadings(...)`, so `pi-provimux` loads their shards
 *   from its gateway's `/v1/provimux/readings/v3/` (`provimux-readings.json`) and both extensions read one generation.
 *   providers.dev is never asked for them, whether the gateway answers or not.
 * - Every other model (Pi's own providers): this extension's own `ReadingsClient` on providers.dev, saving
 *   `cache-keeper-readings.json` (`0600`). Created at the first such model, so a session of the gateway's models alone
 *   asks providers.dev nothing and writes no such file.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProvimuxBridgeClient } from "./bridge-client.ts";
import { azureBilling } from "./azure-billing.ts";
import { describeBridgeBlock } from "./bridge-guard.ts";
import { failureNotice, GatewayReadingsUnread, successNotice } from "./catalog-report.ts";
import { settingsPath, withSettingsLock } from "./config.ts";
import { adoptLegacyRecordLocked, hasLegacyRecord, legacyRecordLabel } from "./legacy-record.ts";
import {
	DATA_MAX_AGE_MS,
	loadWrittenOverrides,
	modelsPathLabel,
	planOverrides,
	readModelsFile,
	readWrittenOverrides,
	saveWrittenOverrides,
	writeModelsFile,
} from "./models-overrides.ts";
import {
	canonical,
	DataNotApplied,
	ifSessionAlive,
	RefreshAborted,
	subscriptionReader,
	type DataSummary,
	type KeeperState,
} from "./profile-state.ts";
import * as R from "../readings/index.ts";
import type { RouteReader } from "./route-reader.ts";
import { diskStampOf, getDirectClient } from "./runtime.ts";
import { publishedOverride } from "./published-override.ts";
import { describeValues, EMPTY_CATALOG, lowerBounds, piRoute, piRouteProviders, shownValues } from "./shown.ts";

export type CatalogModel = { model: Model<Api>; subscribed: boolean };

/** One source's part of a refresh: its catalog before and after, and the shards asked of it. */
type SourceRound = { before: R.ReadingsCatalog; after: R.ReadingsCatalog; providers: string[] };

function isOfflineEnv(): boolean {
	return ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");
}

/** The shards of `needed` a catalog lacks: all of them before its `/meta`, else those it lists and does not hold. */
const unheld = (catalog: R.ReadingsCatalog, needed: readonly string[]): string[] =>
	catalog.meta === null
		? [...needed]
		: needed.filter((provider) => catalog.isListedProvider(provider) && !catalog.hasProvider(provider));

const snapshotMoved = (round: SourceRound): boolean =>
	round.before.snapshot?.dataset_version !== round.after.snapshot?.dataset_version ||
	round.before.snapshot?.generated_at !== round.after.snapshot?.generated_at;

export class CatalogSync {
	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;
	private readonly routes: RouteReader;
	private readonly onShowData: (ctx: ExtensionContext) => void;

	constructor(
		state: KeeperState,
		bridge: ProvimuxBridgeClient,
		routes: RouteReader,
		onShowData: (ctx: ExtensionContext) => void,
	) {
		this.state = state;
		this.bridge = bridge;
		this.routes = routes;
		this.onShowData = onShowData;
	}

	catalogModels = (ctx: ExtensionContext): CatalogModel[] => {
		const subscribed = subscriptionReader(ctx);
		return ctx.modelRegistry.getAvailable().map((model) => ({ model, subscribed: subscribed(model) }));
	};

	/** The models Pi lists, by where their readings come from: the Provimux gateway's, else providers.dev's. */
	private bySource = (models: readonly CatalogModel[]): { gateway: CatalogModel[]; direct: CatalogModel[] } => {
		const gateway = models.filter(({ model }) => this.routes.isGatewayProvider(model.provider, model.api));
		return { gateway, direct: models.filter((one) => !gateway.includes(one)) };
	};

	/**
	 * Ask providers.dev directly whenever at least one direct Pi model is listed, OR when no models at all are listed
	 * in an unpaired standalone session (`models = []`, preserving directory prefetch). Never ask providers.dev when
	 * only gateway models are listed, even if the bridge is absent or version-mismatched.
	 */
	private readsDirect = (gateway: readonly CatalogModel[], direct: readonly CatalogModel[]): boolean =>
		direct.length > 0 || (gateway.length === 0 && !this.bridge.isConnected());

	/** Shards the gateway's models need: the entries their routes list, and those the gateway's answers named. */
	private gatewayProviders = (models: readonly CatalogModel[]): string[] => {
		const needed = new Set<string>();
		const addRef = (ref: string | null | undefined) => {
			const split = ref ? R.splitRef(ref) : null;
			if (split) needed.add(split.provider);
		};
		const routes = this.routes.gatewayRoutes();
		for (const { model } of models) {
			const own = Object.hasOwn(routes, model.provider) ? routes[model.provider]?.[model.id] : undefined;
			for (const upstream of [...(own?.upstreams ?? []), ...(own?.fallbacks ?? [])]) addRef(upstream.entry);
			for (const row of own?.accounts ?? []) for (const ref of [...row.answered, row.expected]) addRef(ref);
		}
		for (const upstreams of this.routes.answers.answeredBy.values()) {
			for (const upstream of upstreams) addRef(upstream.entry);
		}
		return [...needed].sort();
	};

	/** Shards the direct models need: providers.dev's match of their Pi providers. */
	private directProviders = (models: readonly CatalogModel[], catalog: R.ReadingsCatalog): string[] => {
		const needed = new Set<string>();
		for (const { model, subscribed } of models) {
			const mapped = piRouteProviders(catalog, model.provider, subscribed);
			if (mapped) {
				for (const id of mapped) if (R.isProviderId(id)) needed.add(id);
			} else if (catalog.meta === null && R.isProviderId(model.provider)) {
				// Before meta arrives on a cold start, pass direct provider ids that may already match a shard
				// (so a cold start asks `/meta` + `/readings/<provider>` in a single round).
				needed.add(model.provider);
			}
		}
		return [...needed].sort();
	};

	writeOverrides = (catalog: R.ReadingsCatalog, models: readonly CatalogModel[], at: string): number => {
		let file: Record<string, unknown>;
		try {
			file = readModelsFile(this.state.agentDir);
		} catch (error) {
			throw new Error(
				`${modelsPathLabel(this.state.agentDir)} is not plain JSON (${error instanceof Error ? error.message : String(error)}), so it is left as it is`,
			);
		}
		const legacy = adoptLegacyRecordLocked(this.state.agentDir);
		const prevWritten = readWrittenOverrides(this.state.agentDir);
		if (legacy !== "absent" && legacy !== "adopted") {
			throw new Error(`${legacyRecordLabel(this.state.agentDir)} could not be adopted, so it is left as it is`);
		}
		const byKey = new Map(models.map((one) => [`${one.model.provider}\n${one.model.id}`, one]));
		const plan = planOverrides(
			file,
			prevWritten,
			models.map((one) => one.model),
			(provider, id) => {
				const one = byKey.get(`${provider}\n${id}`);
				if (!one || this.routes.isGatewayProvider(provider, one.model.api)) return {};
				const route = piRoute(one.model, one.subscribed);
				const azure = azureBilling(this.state.agentDir, one.model, route);
				return publishedOverride(catalog, route, at, one.model.api, azure?.region);
			},
		);
		if (plan.changed.length > 0) writeModelsFile(this.state.agentDir, plan.file);
		if (JSON.stringify(prevWritten) !== JSON.stringify(plan.written)) {
			saveWrittenOverrides(this.state.agentDir, plan.written);
		}
		return plan.changed.length;
	};

	removeOverrides = (): void => {
		withSettingsLock(settingsPath(this.state.agentDir), () => {
			if (!this.state.config.modelData) this.writeOverrides(EMPTY_CATALOG, [], new Date().toISOString());
		});
	};

	describeModelInCatalog = (
		model: Model<Api>,
		subscribed: boolean,
		catalog: R.ReadingsCatalog,
		at: string,
	): string => {
		const route = this.routes.routeOf(model, undefined, () => subscribed);
		const azure = azureBilling(this.state.agentDir, model, route);
		const values = shownValues(catalog, route, {
			...(azure ? { region: azure.region } : {}),
			input_tokens: 0,
			lifetime: null,
			service_tier: null,
			at,
			api: model.api,
		});
		return describeValues(values, lowerBounds(catalog, route, values));
	};

	canRefreshData = (ctx: ExtensionContext): boolean => this.state.config.modelData && ctx.hasUI && !isOfflineEnv();

	/** The catalogs the listed models read now, each with the shards it lacks for them. */
	private held = (models: readonly CatalogModel[]): Array<{ catalog: R.ReadingsCatalog; missing: string[] }> => {
		const { gateway, direct } = this.bySource(models);
		const held: Array<{ catalog: R.ReadingsCatalog; missing: string[] }> = [];
		if (gateway.length > 0) {
			const catalog = this.bridge.gatewayReadings();
			held.push({ catalog, missing: unheld(catalog, this.gatewayProviders(gateway)) });
		}
		if (this.readsDirect(gateway, direct)) {
			const catalog = getDirectClient(this.state.profile).getCatalog();
			held.push({ catalog, missing: unheld(catalog, this.directProviders(direct, catalog)) });
		}
		return held;
	};

	/** The gateway's part of a refresh: through `pi-provimux`, from its gateway alone. */
	private refreshGateway = async (
		models: readonly CatalogModel[],
		options: R.EnsureProvidersOptions,
	): Promise<SourceRound> => {
		const before = this.bridge.gatewayReadings();
		const providers = this.gatewayProviders(models);
		const after = await this.bridge.ensureGatewayReadings(providers, options);
		if (after.snapshot === null && !isOfflineEnv()) {
			throw new GatewayReadingsUnread(
				this.bridge.isConnected() ? undefined : describeBridgeBlock(this.bridge.mismatch()).refreshError,
			);
		}
		return { before, after, providers };
	};

	/** The direct models' part of a refresh: this extension's own client on providers.dev; a warning fails it. */
	private refreshDirect = async (
		models: readonly CatalogModel[],
		options: R.EnsureProvidersOptions,
		checkOn: () => void,
	): Promise<SourceRound> => {
		const start = this.state.profile.start;
		const client = getDirectClient(this.state.profile);
		const ensure = async (providers: readonly string[], force: boolean) => {
			start.lastWarning = undefined;
			const catalog = await client.ensureProviders(providers, { ...options, force });
			checkOn();
			const warning = start.lastWarning;
			start.lastWarning = undefined;
			if (warning) throw new Error(warning);
			return catalog;
		};
		const before = client.getCatalog();
		const initial = this.directProviders(models, before);
		let after = await ensure(initial, options.force === true);
		// If meta was just loaded (or updated) and pi_routes reveals additional shards (e.g. `claude-subscription`),
		// fetch only those missing shards on the already-fresh generation (zero extra `/meta` round-trips).
		const followUp = this.directProviders(models, after).filter(
			(p) => after.isListedProvider(p) && !after.hasProvider(p),
		);
		if (followUp.length > 0) after = await ensure(followUp, false);
		if (after.snapshot === null && !isOfflineEnv()) {
			throw new Error("providers.dev v3 catalog could not be fetched");
		}
		return { before, after, providers: [...initial, ...followUp] };
	};

	/** Hold the first direct catalog for this process. Later rounds update live safety checks and the next start. */
	private applyDirect(after: R.ReadingsCatalog, available: CatalogModel[], checkOn: () => void): number {
		const start = this.state.profile.start;
		const at = new Date().toISOString();
		if (after.snapshot !== null) {
			if (!start.heldCatalog?.snapshot) {
				start.heldCatalog = after;
				start.at = at;
			}
			const stamp = diskStampOf(R.readingsCachePath(this.state.agentDir));
			if (stamp !== undefined) start.liveDisk = { stamp, catalog: after, source: after };
			start.checkedAt = Date.now();
		}
		try {
			return withSettingsLock(settingsPath(this.state.agentDir), () => {
				checkOn();
				return this.writeOverrides(after, available, at);
			});
		} catch (error) {
			if (error instanceof RefreshAborted) throw error;
			throw new DataNotApplied("models.json unchanged", error);
		}
	}

	refreshData = (ctx: ExtensionContext, force: boolean): Promise<DataSummary> => {
		const controller = new AbortController();
		this.state.dataAbort = controller;
		const checkOn = () => {
			if (controller.signal.aborted || !this.state.dataOnNow()) throw new RefreshAborted();
		};
		const run = (async (): Promise<DataSummary> => {
			checkOn();
			const available = this.catalogModels(ctx);
			const { gateway, direct } = this.bySource(available);
			const currentModel = force ? ctx.model : undefined;
			const currentSubscription = currentModel !== undefined && subscriptionReader(ctx)(currentModel);
			const options = { force, signal: controller.signal, shouldCommit: () => this.state.dataOnNow() };

			let models = 0;
			const refresh = async (source: "gateway" | "direct"): Promise<SourceRound> => {
				try {
					let round: SourceRound;
					if (source === "gateway") {
						round = await this.refreshGateway(gateway, options);
						checkOn();
						this.state.gatewayCheckedAt = Date.now();
						this.state.gatewayDataError = undefined;
					} else {
						round = await this.refreshDirect(direct, options, checkOn);
						checkOn();
						models = this.applyDirect(round.after, available, checkOn);
						this.state.directDataError = undefined;
					}
					return round;
				} catch (error) {
					if (error instanceof RefreshAborted) controller.abort();
					checkOn();
					const message = error instanceof Error ? error.message : String(error);
					if (source === "direct") {
						this.state.directDataError = message;
						throw error;
					}
					this.state.gatewayDataError = message;
					throw error instanceof GatewayReadingsUnread ? error : new GatewayReadingsUnread(message);
				} finally {
					if (!controller.signal.aborted && this.state.dataOnNow()) ifSessionAlive(() => this.onShowData(ctx));
				}
			};

			const [gatewayResult, directResult] = await Promise.allSettled([
				gateway.length > 0 ? refresh("gateway") : undefined,
				this.readsDirect(gateway, direct) ? refresh("direct") : undefined,
			]);
			checkOn();
			if (gatewayResult.status === "rejected" && directResult.status === "rejected") {
				throw new AggregateError(
					[gatewayResult.reason, directResult.reason],
					"Both the Provimux gateway and providers.dev failed",
				);
			}
			if (gatewayResult.status === "rejected") throw gatewayResult.reason;
			if (directResult.status === "rejected") throw directResult.reason;

			const gatewayRound = gatewayResult.value;
			const directRound = directResult.value;
			const at = new Date().toISOString();
			const rounds = [gatewayRound, directRound].filter((round): round is SourceRound => round !== undefined);
			const providers = rounds.flatMap((round) =>
				round.providers.filter(
					(p) => round.after.hasProvider(p) && (!round.before.hasProvider(p) || snapshotMoved(round)),
				),
			);
			const routesOf = (catalog: R.ReadingsCatalog) => canonical(catalog.meta?.directory.pi_routes ?? null);
			const datasets = rounds.flatMap((round) => round.after.snapshot?.dataset_version ?? []);
			let current: string | undefined;
			if (currentModel) {
				const round = this.routes.isGatewayProvider(currentModel.provider, currentModel.api)
					? gatewayRound
					: directRound;
				const beforeCatalog = round?.before ?? this.routes.catalog(currentModel.provider, currentModel.api);
				const before = this.describeModelInCatalog(currentModel, currentSubscription, beforeCatalog, at);
				const after = this.describeModelInCatalog(
					currentModel,
					currentSubscription,
					round?.after ?? beforeCatalog,
					at,
				);
				current = before === after ? after : `Before: ${before}\nNext start: ${after}`;
			}
			return {
				source: gatewayRound ? (directRound ? "both" : "gateway") : directRound ? "direct" : null,
				models,
				dataset: datasets.length > 0 ? [...new Set(datasets)].join(", ") : undefined,
				downloaded: rounds.some(snapshotMoved) || providers.length > 0,
				providers: [...new Set(providers)].sort(),
				matchChanged: directRound !== undefined && routesOf(directRound.before) !== routesOf(directRound.after),
				current,
			};
		})().finally(() => {
			if (this.state.dataRefresh === run) this.state.dataRefresh = undefined;
			if (this.state.dataAbort === controller) this.state.dataAbort = undefined;
		});
		this.state.dataRefresh = run;
		return run;
	};

	refreshAndReport = async (ctx: ExtensionContext, force: boolean, announce: boolean): Promise<void> => {
		try {
			if (force && this.state.dataRefresh) {
				await this.state.dataRefresh.catch((error) => {
					if (error instanceof RefreshAborted) throw error;
				});
			}
			const summary = await (this.state.dataRefresh ?? this.refreshData(ctx, force));
			ifSessionAlive(() => {
				const changed = summary.models > 0 || summary.providers.length > 0 || summary.matchChanged;
				this.state.trace(ctx, {
					event: "data",
					source: summary.source,
					action: changed ? "updated" : "unchanged",
					models: summary.models,
					dataset: summary.dataset,
					downloaded: summary.downloaded,
				});
				if (!ctx.hasUI || (!announce && !changed)) return;
				ctx.ui.notify(successNotice(summary, this.state.agentDir), "info");
			});
		} catch (error) {
			if (error instanceof RefreshAborted || !this.state.config.modelData) return;
			const reason = error instanceof Error ? error.message : String(error);
			ifSessionAlive(() => {
				const source =
					error instanceof AggregateError ? "both" : error instanceof GatewayReadingsUnread ? "gateway" : "direct";
				this.state.trace(ctx, { event: "data", source, action: "failed", reason });
				if (ctx.hasUI && announce) ctx.ui.notify(failureNotice(error, this.state.agentDir), "warning");
			});
		}
	};

	fetchMissingProviders = (ctx: ExtensionContext): void => {
		if (this.state.dataRefresh || !this.canRefreshData(ctx)) return;
		const held = this.held(this.catalogModels(ctx));
		if (held.some(({ missing }) => missing.length > 0)) void this.refreshAndReport(ctx, false, false);
	};

	refreshDataIfDue = (ctx: ExtensionContext): void => {
		if (!this.state.config.modelData) {
			const hasOwned =
				Object.keys(loadWrittenOverrides(this.state.agentDir)).length > 0 || hasLegacyRecord(this.state.agentDir);
			if (hasOwned) ifSessionAlive(this.removeOverrides);
			return;
		}
		if (!this.canRefreshData(ctx)) return;
		const models = this.catalogModels(ctx);
		const { gateway, direct } = this.bySource(models);
		const start = this.state.profile.start;
		// Before this process refreshed: when the direct cache was last checked, where a direct model reads it.
		const readsDirect = this.readsDirect(gateway, direct);
		if (start.checkedAt === undefined && readsDirect) {
			start.checkedAt = getDirectClient(this.state.profile).getCheckedAtMs();
		}
		const stale = (at?: number) => at !== undefined && Date.now() - at > DATA_MAX_AGE_MS;
		const due =
			(readsDirect && stale(start.checkedAt)) ||
			(gateway.length > 0 && stale(this.state.gatewayCheckedAt)) ||
			this.held(models).some(({ catalog, missing }) => catalog.snapshot === null || missing.length > 0);
		if (due && !this.state.dataRefresh) void this.refreshAndReport(ctx, false, false);
	};
}
