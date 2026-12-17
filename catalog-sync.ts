/**
 * Shared-first `providers.dev` shard refresh and direct-provider `models.json` override sync.
 *
 * - Paired with `pi-provimux`: calls `bridge.ensureReadingsProviders(...)` so both extensions share
 *   one `/api/v3/meta`, one `/api/v3/readings/<provider>` per shared shard, and one disk write to
 *   `providers-dev-readings.json` — ZERO `cache-keeper-readings.json` written!
 * - Standalone: uses `pi-cache-keeper`'s lazy `ReadingsClient` saving `cache-keeper-readings.json` (`0600`).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProvimuxBridgeClient } from "./bridge-client.ts";
import { settingsPath, withSettingsLock } from "./config.ts";
import {
	DATA_MAX_AGE_MS,
	DATA_SOURCE,
	loadWrittenOverrides,
	modelsPathLabel,
	planOverrides,
	readModelsFile,
	saveWrittenOverrides,
	writeModelsFile,
	type GatewayRouteSnapshot,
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
import * as R from "./readings/index.ts";
import type { RouteReader } from "./route-reader.ts";
import { diskStampOf } from "./runtime.ts";
import { publishedOverride } from "./published-override.ts";
import { describeValues, lowerBounds, piRoute, piRouteProviders, shownValues } from "./shown.ts";

export type CatalogModel = { model: Model<Api>; subscribed: boolean };

function isOfflineEnv(): boolean {
	return ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");
}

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

	/** Compute sorted `providers.dev` v3 provider shard ids required by available models, gateway routes, and answered entries. */
	neededProviders = (
		models: readonly CatalogModel[],
		catalog: R.ReadingsCatalog,
		gatewayRoutes: Record<string, Record<string, GatewayRouteSnapshot>>,
	): string[] => {
		const needed = new Set<string>();
		const addRef = (ref: string | null | undefined) => {
			const split = ref ? R.splitRef(ref) : null;
			if (split) needed.add(split.provider);
		};
		for (const { model, subscribed } of models) {
			const route = Object.hasOwn(gatewayRoutes, model.provider) ? gatewayRoutes[model.provider] : undefined;
			if (route || this.routes.isGatewayProvider(model.provider)) {
				const own = route?.[model.id];
				for (const upstream of [...(own?.upstreams ?? []), ...(own?.fallbacks ?? [])]) addRef(upstream.entry);
				for (const row of own?.accounts ?? []) for (const ref of [...row.answered, row.expected]) addRef(ref);
				continue;
			}
			const mapped = piRouteProviders(catalog, model.provider, subscribed);
			if (mapped) {
				for (const id of mapped) if (R.isProviderId(id)) needed.add(id);
			} else if (catalog.meta === null && R.isProviderId(model.provider)) {
				// Before meta arrives on a cold start, pass direct provider ids that may already match a shard
				// (so cold paired boot coalesces `/meta` + `/readings/<provider>` in a single round).
				needed.add(model.provider);
			}
		}
		for (const upstreams of this.routes.answers.answeredBy.values()) {
			for (const upstream of upstreams) addRef(upstream.entry);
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
		const prevWritten = loadWrittenOverrides(this.state.agentDir);
		const byKey = new Map(models.map((one) => [`${one.model.provider}\n${one.model.id}`, one]));
		const plan = planOverrides(
			file,
			prevWritten,
			models.map((one) => one.model),
			(provider, id) => {
				const one = byKey.get(`${provider}\n${id}`);
				return one && !this.routes.isGatewayProvider(provider)
					? publishedOverride(catalog, piRoute(one.model, one.subscribed), at, one.model.api)
					: {};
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
			if (!this.state.config.modelData) {
				this.writeOverrides(R.createReadingsCatalog(null, [], true), [], new Date().toISOString());
			}
		});
	};

	describeModelInCatalog = (
		model: Model<Api>,
		subscribed: boolean,
		catalog: R.ReadingsCatalog,
		at: string,
	): string => {
		const route = this.routes.routeOf(model, undefined, () => subscribed);
		const values = shownValues(catalog, route, {
			input_tokens: 0,
			lifetime: null,
			service_tier: null,
			at,
			api: model.api,
		});
		return describeValues(values, lowerBounds(catalog, route, values));
	};

	canRefreshData = (ctx: ExtensionContext): boolean => this.state.config.modelData && ctx.hasUI && !isOfflineEnv();

	missingProviders = (ctx: ExtensionContext, catalog: R.ReadingsCatalog): string[] => {
		const needed = this.neededProviders(this.catalogModels(ctx), catalog, this.routes.gatewayRoutes());
		if (catalog.meta === null) return needed;
		return needed.filter((provider) => catalog.isListedProvider(provider) && !catalog.hasProvider(provider));
	};

	refreshData = (ctx: ExtensionContext, force: boolean): Promise<DataSummary> => {
		const controller = new AbortController();
		this.state.dataAbort = controller;
		const checkOn = () => {
			if (controller.signal.aborted || !this.state.dataOnNow()) throw new RefreshAborted();
		};
		const run = (async (): Promise<DataSummary> => {
			checkOn();
			const available = this.catalogModels(ctx);
			const currentModel = force ? ctx.model : undefined;
			const currentSubscription = currentModel !== undefined && subscriptionReader(ctx)(currentModel);
			const beforeCatalog = this.bridge.getReadingsCatalog();
			const beforeSnap = beforeCatalog.snapshot;
			const beforeRoutes = canonical(beforeCatalog.meta?.directory.pi_routes ?? null);
			const gwRoutes = this.routes.gatewayRoutes();
			const initialNeeded = this.neededProviders(available, beforeCatalog, gwRoutes);

			let nextCatalog = await this.bridge.ensureReadingsProviders(initialNeeded, {
				force,
				signal: controller.signal,
				shouldCommit: () => this.state.dataOnNow(),
			});
			checkOn();
			if (!this.bridge.isConnected() && this.state.profile.start.lastWarning) {
				const warning = this.state.profile.start.lastWarning;
				this.state.profile.start.lastWarning = undefined;
				throw new Error(warning);
			}

			// If meta was just loaded (or updated) and pi_routes reveals additional shards (e.g. `claude-subscription`),
			// fetch only those missing shards on the already-fresh generation (zero extra `/meta` round-trips).
			const afterGwRoutes = this.routes.gatewayRoutes();
			const followUpNeeded = this.neededProviders(available, nextCatalog, afterGwRoutes).filter(
				(p) => nextCatalog.isListedProvider(p) && !nextCatalog.hasProvider(p),
			);
			if (followUpNeeded.length > 0) {
				nextCatalog = await this.bridge.ensureReadingsProviders(followUpNeeded, {
					signal: controller.signal,
					shouldCommit: () => this.state.dataOnNow(),
				});
				checkOn();
				if (!this.bridge.isConnected() && this.state.profile.start.lastWarning) {
					const warning = this.state.profile.start.lastWarning;
					this.state.profile.start.lastWarning = undefined;
					throw new Error(warning);
				}
			}

			if (nextCatalog.snapshot === null && !isOfflineEnv()) {
				throw new Error("providers.dev v3 catalog could not be fetched");
			}

			const at = new Date().toISOString();
			const hadStandaloneHeld =
				this.state.profile.start.heldCatalog?.snapshot !== null &&
				this.state.profile.start.heldCatalog !== undefined;
			if (!this.bridge.isConnected() && !hadStandaloneHeld && nextCatalog.snapshot !== null) {
				this.state.profile.start.heldCatalog = nextCatalog;
				this.state.profile.start.at = at;
				const stamp = diskStampOf(R.readingsCachePath(this.state.agentDir));
				if (stamp !== undefined) this.state.profile.start.liveDisk = { stamp, catalog: nextCatalog };
			}
			this.state.profile.start.checkedAt = Date.now();

			const models = withSettingsLock(settingsPath(this.state.agentDir), () => {
				try {
					return this.writeOverrides(nextCatalog, available, at);
				} catch (error) {
					throw new DataNotApplied("models.json unchanged", error);
				}
			});

			const changedSnap =
				beforeSnap?.dataset_version !== nextCatalog.snapshot?.dataset_version ||
				beforeSnap?.generated_at !== nextCatalog.snapshot?.generated_at;
			const allProviders = [...new Set([...initialNeeded, ...followUpNeeded])].sort();
			const providers = allProviders.filter(
				(p) => nextCatalog.hasProvider(p) && (!beforeCatalog.hasProvider(p) || changedSnap),
			);
			const matchChanged = beforeRoutes !== canonical(nextCatalog.meta?.directory.pi_routes ?? null);
			let current: string | undefined;
			if (currentModel) {
				const before = this.describeModelInCatalog(currentModel, currentSubscription, beforeCatalog, at);
				const after = this.describeModelInCatalog(currentModel, currentSubscription, nextCatalog, at);
				current = before === after ? after : `Before: ${before}\nNext start: ${after}`;
			}
			return {
				models,
				dataset: nextCatalog.snapshot?.dataset_version,
				downloaded: changedSnap || providers.length > 0 || (beforeSnap === null && nextCatalog.snapshot !== null),
				providers,
				matchChanged,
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
			if (force && this.state.dataRefresh) await this.state.dataRefresh.catch(() => {});
			const summary = await (this.state.dataRefresh ?? this.refreshData(ctx, force));
			this.state.dataError = undefined;
			ifSessionAlive(() => {
				const changed = summary.models > 0 || summary.providers.length > 0 || summary.matchChanged;
				this.state.trace(ctx, {
					event: "data",
					action: changed ? "updated" : "unchanged",
					models: summary.models,
					dataset: summary.dataset,
					downloaded: summary.downloaded,
				});
				this.onShowData(ctx);
				if (!ctx.hasUI || (!announce && !changed)) return;
				const models =
					summary.models > 0
						? `${summary.models} model${summary.models === 1 ? "" : "s"} updated in ${modelsPathLabel(this.state.agentDir)}`
						: `no model's values changed in ${modelsPathLabel(this.state.agentDir)}`;
				const providers =
					summary.providers.length > 0
						? `Provider data changed for ${summary.providers.join(", ")}.`
						: "Provider data is unchanged.";
				const matches = summary.matchChanged ? "\nThe Pi provider match changed." : "";
				const current = summary.current ? `\nThis model:\n${summary.current}` : "";
				ctx.ui.notify(
					`Model data from ${DATA_SOURCE}: ${models}\n${providers}${matches}${current}\nRestart Pi to use them`,
					"info",
				);
			});
		} catch (error) {
			if (error instanceof RefreshAborted || !this.state.config.modelData) return;
			this.state.dataError = error instanceof Error ? error.message : String(error);
			const text = !(error instanceof DataNotApplied)
				? `pi-cache-keeper could not fetch the model data from providers.dev: ${this.state.dataError}. The data fetched before stays in use; /cache-keeper-refresh tries again.`
				: error.stage === "not saved"
					? `pi-cache-keeper fetched the model data from providers.dev but could not save it: ${this.state.dataError}. /cache-keeper-refresh tries again.`
					: `pi-cache-keeper fetched and saved the model data from providers.dev but could not update ${modelsPathLabel(this.state.agentDir)}: ${this.state.dataError}. /cache-keeper-refresh tries again.\nRestart Pi to use them`;
			ifSessionAlive(() => {
				this.state.trace(ctx, { event: "data", action: "failed", reason: this.state.dataError });
				this.onShowData(ctx);
				if (ctx.hasUI && announce) ctx.ui.notify(text, "warning");
			});
		}
	};

	fetchMissingProviders = (ctx: ExtensionContext): void => {
		if (this.state.dataRefresh || !this.canRefreshData(ctx)) return;
		const catalog = this.bridge.getReadingsCatalog();
		if (this.missingProviders(ctx, catalog).length > 0) void this.refreshAndReport(ctx, false, false);
	};

	refreshDataIfDue = (ctx: ExtensionContext): void => {
		if (!this.state.config.modelData) {
			if (Object.keys(loadWrittenOverrides(this.state.agentDir)).length > 0) {
				ifSessionAlive(this.removeOverrides);
			}
			return;
		}
		if (!this.canRefreshData(ctx)) return;
		const live = this.bridge.getReadingsCatalog();
		const checkedAt = this.state.profile.start.checkedAt ?? this.bridge.getCheckedAtMs();
		if (this.state.profile.start.checkedAt === undefined && checkedAt !== undefined) {
			this.state.profile.start.checkedAt = checkedAt;
		}
		const missing = this.missingProviders(ctx, live);
		const stale = checkedAt !== undefined && Date.now() - checkedAt > DATA_MAX_AGE_MS;
		const due = live.snapshot === null || stale || missing.length > 0;
		if (due && !this.state.dataRefresh) void this.refreshAndReport(ctx, false, false);
	};
}
