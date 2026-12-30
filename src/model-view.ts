/**
 * The footer's view of a model: keep-warm's part (the goal, or why warming ended or stepped back) and the values in use
 * (the cache lifetimes, what the last request asked for, the price, the state of providers.dev's data).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { CacheView, PeriodClock } from "./cache-clock.ts";
import { cacheTier, DATA_LIFETIME, latestWrite } from "./cache-state.ts";
import {
	lifetimesView,
	sentView,
	servedView,
	tierInUse,
	type DataView as FooterDataView,
	type FooterView,
	type KeepWarmView,
	type PriceView,
	type Tier,
} from "./footer-view.ts";
import { keepWarmLabel, type WarmBudget } from "./keep-warm.ts";
import { viaOf } from "./models-overrides.ts";
import {
	BRIDGE_API,
	inputTokensOf,
	latestAnswerIsOthers,
	MARKERS_READ,
	type KeeperState,
	type WarmPeriod,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import { addsUnknown, priceSizes, savingsPrice } from "./shown.ts";
import { routedRequestCache } from "./stated-lifetime.ts";
import { spendingText } from "./warm-notice.ts";

/** A period the extension keeps warm: its budget, the model and tier fixed at its start, and its clock. */
export type OwnedPeriod = WarmPeriod & {
	budget: WarmBudget;
	fixed: NonNullable<WarmPeriod["fixed"]>;
	clock: PeriodClock;
};

/** What a model's view reads of the clock: the keeper's state, its routes, the one cache read, and who owns the period. */
export interface ClockReads {
	readonly state: KeeperState;
	readonly routes: RouteReader;
	readonly look: (ctx: ExtensionContext, at?: { model?: Model<Api>; entries?: SessionEntry[] }) => CacheView;
	readonly owns: (period: WarmPeriod | undefined) => period is OwnedPeriod;
}

export function keepWarmView(clock: ClockReads, model: Model<Api>): KeepWarmView | undefined {
	const minutes = clock.state.warmMinutes();
	if (minutes <= 0) return undefined;
	if (clock.state.fallbackFor(model)) return { fallback: true };
	const period = clock.state.period;
	if (!period || period.model !== `${model.provider}/${model.id}`) return { goal: { minutes } };
	if (clock.owns(period)) {
		if (clock.state.running) return { goal: { minutes } };
		if (period.ended) {
			return {
				ended: {
					stop: period.ended.stop,
					limit: keepWarmLabel(minutes),
					amounts: spendingText(period.budget, period.spending),
				},
			};
		}
		const budget = {
			spent: String(period.spending.refreshes),
			of: String(period.budget.refreshLimit),
			refreshes: true as const,
		};
		return { goal: { minutes, until: period.idleSince + minutes * 60_000, budget } };
	}
	if (!period.onAtStart) return { pending: true };
	if (period.safetyDeclined && period.notOwnedLabel) return { stopped: period.notOwnedLabel };
	return period.notOwnedLabel ? { leftToPi: period.notOwnedLabel } : { goal: { minutes } };
}

export function modelViewOf(
	clock: ClockReads,
	ctx: ExtensionContext,
	model: Model<Api>,
): Omit<FooterView, "countdown" | "keepWarm"> {
	clock.state.lastCtx = ctx;
	const entries = ctx.sessionManager.getBranch();
	const bridge = model.api === BRIDGE_API;
	const catalog = clock.routes.catalog(model.provider, model.api);
	const fetched = catalog.snapshot !== null;
	const request = clock.routes.requestOf(model);
	const lastAnswer = clock.routes.answers.lastServed(ctx, model);
	const otherwise = clock.routes.servedOtherwise(model, lastAnswer);
	const tokens = inputTokensOf(entries, model);
	const read = clock.routes.readFor(model, lastAnswer, { request, tokens });
	const served = read.model;
	const values = read.values;
	const period = clock.state.period;
	const key = `${model.provider}/${model.id}`;
	const view = clock.look(ctx, { model, entries });
	clock.state.shownLifetimeMs = view.lifetime?.ms;
	const inPeriod = view.regime === "period" && period?.fixed !== undefined;
	const fixed = inPeriod ? period?.fixed : undefined;
	const asked =
		request !== undefined ||
		entries.some(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.provider === model.provider &&
				entry.message.model === model.id,
		);
	const retention = clock.routes.tierFor(model);
	const addedTier = bridge || asked ? undefined : clock.routes.gatewayTier(read.route, model.api);
	// This model's own tier: none through the bridge, the gateway's where nothing was asked of it yet, else the period's,
	// else what its answers show.
	let ownTier: Tier | undefined;
	if (!asked || bridge) ownTier = addedTier;
	else if (fixed) ownTier = fixed.tier;
	else ownTier = cacheTier(entries, model, clock.routes.shownTier(request), retention);
	const countdownTier = fixed ? fixed.tier : cacheTier(entries, undefined, clock.routes.shownTier(request), retention);
	const counted = view.lifetime;
	const cache =
		request?.payload && MARKERS_READ.has(model.api)
			? (request.cache ?? routedRequestCache(clock.routes, model, request.payload))
			: undefined;
	const countdownMs = counted?.ms;
	const askedTier = cache ? (clock.routes.shownTier(request) ?? cache.tier) : fixed?.requested;
	const periodTier = (tier: Tier): Tier => {
		const routeMs = (candidate: Tier) =>
			served.promptCache?.[candidate] === undefined ? undefined : (served.promptCache[candidate] as number) * 1000;
		const matching = (["short", "long"] as const).filter((candidate) => routeMs(candidate) === counted?.ms);
		const countedAsOther = matching.length === 1 && routeMs(tier) !== undefined && routeMs(tier) !== counted?.ms;
		return countedAsOther ? matching[0]! : tier;
	};
	const ownTierShown = fixed && ownTier !== undefined ? periodTier(ownTier) : ownTier;
	const tier =
		ownTierShown === undefined
			? undefined
			: tierInUse({
					asked: askedTier,
					countdownMs,
					route: served.promptCache,
					retention,
					fallback: ownTierShown,
				});
	const declared = tier === undefined ? undefined : served.promptCache?.[tier];
	const reportedHere =
		tier === countdownTier && counted?.source === "reported by the provider" ? counted.ms / 1000 : undefined;
	const countedHere =
		tier === countdownTier && counted && counted.source !== DATA_LIFETIME ? counted.ms / 1000 : undefined;
	const inUse = fixed ? counted && counted.ms / 1000 : (reportedHere ?? declared ?? countedHere);
	const lifetimes = {
		...lifetimesView(served.promptCache, { tier, seconds: inUse }, read.tiers),
		...(addsUnknown(read.route) ? { unknownWhy: "gateway" as const } : {}),
	};
	const wholeHour =
		cache !== undefined &&
		latestWrite(entries, model, clock.routes.answers.receiptAt(ctx, model, entries)) === "hour";
	const inUseMs = inUse === undefined ? undefined : inUse * 1000;
	const sent =
		cache && tier
			? sentView(cache, { tier, ms: inUseMs, ...(wholeHour ? { wholeHour } : {}) }, served.promptCache, retention)
			: undefined;
	const shownCard = savingsPrice(values);
	const serviceTier = typeof request?.payload?.service_tier === "string" ? request.payload.service_tier : null;
	const above =
		tokens !== undefined
			? [...priceSizes(catalog, read.route, serviceTier)].reverse().find((size) => tokens > size)
			: undefined;
	const price: PriceView = {
		...(bridge ? {} : { via: viaOf(values.access) }),
		...(values.entries.length > 0 ? { billing: values.billing } : {}),
		...(values.price_from ? { priceFrom: values.price_from } : {}),
		...(shownCard.input !== null && shownCard.output !== null
			? { rates: { input: shownCard.input, output: shownCard.output, ...(above !== undefined ? { above } : {}) } }
			: {}),
	};
	const dataView: FooterDataView = {};
	if (clock.state.config.modelData) {
		const mismatch = clock.routes.bridgeMismatch(model.provider, model.api);
		const gateway = clock.routes.isGatewayProvider(model.provider, model.api);
		if (gateway) dataView.gateway = true;
		const { error, checkedAt } = clock.state.dataStatus(gateway, catalog.snapshot?.generated_at);
		if (mismatch) {
			dataView.bridgeMismatch = mismatch.kind === "version" ? mismatch.detectedVersion : "malformed";
		} else if (!fetched && error !== undefined) {
			dataView.fetch = "failed";
		} else if (!fetched && process.env.PI_OFFLINE) {
			dataView.fetch = "offline";
		} else if (fetched && error !== undefined && checkedAt !== undefined && Number.isFinite(checkedAt)) {
			dataView.staleMs = Math.max(0, Date.now() - checkedAt);
		}
		if (fetched && values.entries.length === 0) {
			if (read.route.kind === "provimux") {
				dataView.noData =
					read.route.accounts.length === 0
						? [null]
						: read.route.accounts.map((account) => account.answered[0] ?? account.expected ?? null);
			} else dataView.noEntry = true;
		}
		if (otherwise) dataView.served = servedView(otherwise);
	}
	const otherTier =
		!fixed && ((ownTier !== undefined && countdownTier !== ownTier) || latestAnswerIsOthers(entries, key))
			? countdownTier
			: undefined;
	return {
		lifetimes,
		...(sent ? { sent } : {}),
		...(otherTier ? { countdownTier: otherTier } : {}),
		price,
		data: dataView,
	};
}
