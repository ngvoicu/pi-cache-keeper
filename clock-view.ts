/**
 * Single cache-clock read (`look`), period warmer/hand-over/stop helpers, cached-path prefix check,
 * and footer rendering (the model's part of the footer is model-view.ts's).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheView, type CacheView } from "./cache-clock.ts";
import { expiryEvidence } from "./cache-state.ts";
import { messageArrayKey, trailingMessages, type CachedPrefix } from "./cached-request.ts";
import { EXPIRED, NO_REQUEST, NOT_CACHED } from "./compact-policy.ts";
import { formatFooter } from "./footer.ts";
import type { FooterView, KeepWarmView } from "./footer-view.ts";
import { formatTokens } from "./format.ts";
import { formatUsd, keepWarmLabel, wantsWarm, type WarmBudget } from "./keep-warm.ts";
import * as modelView from "./model-view.ts";
import {
	EXPIRY_UNKNOWN,
	hhmm,
	REQUEST_LET_GO,
	REQUEST_LET_GO_LABEL,
	STATUS_KEY,
	type CachedPath,
	type CapturedRequest,
	type Handed,
	type KeeperState,
	type WarmPeriod,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import { addsUnknown } from "./shown.ts";
import { covers, firstSaid, type StopRead } from "./stop-record.ts";
import type { TimerContext, WarmStop, WarmTrace } from "./trace.ts";
import { spendingText, spentText, stopLabel, SWITCHED_OFF } from "./warm-notice.ts";
import { end, onAgainst, warmer, type Warmer } from "./warm-period.ts";

const footerWidth = () =>
	process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : Number.POSITIVE_INFINITY;

export class ClockView {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly reads: modelView.ClockReads;

	constructor(state: KeeperState, routes: RouteReader) {
		this.state = state;
		this.routes = routes;
		this.reads = { state, routes, look: this.look, owns: this.owns };
	}

	warmerOf = (period: WarmPeriod | undefined): Warmer =>
		period === undefined
			? "Pi"
			: warmer({
					stopped: period.stopped !== undefined,
					taken: period.taken,
					on: this.state.warmMinutes() > 0,
					fellBack: period.fixed !== undefined && this.state.misses.fallback.has(period.fixed.model),
					handedOver: period.handedOver !== undefined,
					safetyDeclined: period.safetyDeclined === true,
					warm: period.warm,
				});

	syncKeeperActive = (): void => {
		const who = this.warmerOf(this.state.period);
		this.routes.setKeeperActive(
			!this.state.running && (who === "the extension" || who === "nobody" || who === "nobody, stopped"),
		);
	};

	owns = (period: WarmPeriod | undefined): period is modelView.OwnedPeriod => {
		const who = this.warmerOf(period);
		return period?.taken === true && (who === "the extension" || who === "nobody" || who === "nobody, stopped");
	};

	budgetRecord = (period: WarmPeriod & { budget: WarmBudget }): WarmTrace["budget"] => ({
		unit: "count",
		refreshes: period.spending.refreshes,
		limit: period.budget.refreshLimit,
		written: period.spending.written,
		writeLimit: period.budget.writeLimit,
		spent: period.spending.unknown ? null : period.spending.spent,
		missCost: period.budget.missCost,
		billing: period.budget.billing ?? null,
	});

	endedStatus = (period: WarmPeriod & { budget: WarmBudget }): string | undefined => {
		if (!period.ended) return undefined;
		const limit = keepWarmLabel(this.state.warmMinutes());
		return `keep-warm ended (${stopLabel(period.ended.stop, limit)}): ${spendingText(period.budget, period.spending)}`;
	};

	warmBase = (ctx: ExtensionContext, period: WarmPeriod, expiresAt: number, timer: TimerContext) => ({
		event: "warm" as const,
		secondsLeft: Math.ceil((expiresAt - Date.now()) / 1000),
		contextTokens: ctx.getContextUsage()?.tokens ?? undefined,
		idleMinutes: Math.floor((Date.now() - period.idleSince) / 60_000),
		...timer,
	});

	endWarm = (
		period: WarmPeriod,
		stop: WarmStop,
		reason: string,
	): { stop: WarmStop; reason: string } | Record<string, never> => {
		if (period.ended) return {};
		period.warm = end(period.warm, stop, reason);
		// Ended for a change of billing: the period's amounts rest on no one billing since.
		if (stop === "billing" && period.budget) period.budget.billing = null;
		return { stop, reason };
	};

	budgetReason = (period: WarmPeriod & { budget: WarmBudget }, gate: boolean): string => {
		const { budget, spending } = period;
		const said = gate ? "another refresh would pass the limit" : "the limit is reached";
		if (spending.written >= budget.writeLimit) {
			return `the refreshes since the last answer wrote ${formatTokens(spending.written)} tokens to the cache, a tenth of the context (${formatTokens(budget.writeLimit * 10)}) or more; ${said}`;
		}
		const priced =
			budget.billing === "per_use"
				? `(${formatUsd(budget.missCost)}) pays for at ${formatUsd(budget.refreshCost)} a refresh`
				: `pays for at providers.dev's published prices (${spentText("", budget.billing)})`;
		return `${spending.refreshes} refreshes since the last answer, as many as one cache miss ${priced}; ${said}`;
	};

	limitReason = (): string =>
		`the cache lasts to the end of the ${keepWarmLabel(this.state.warmMinutes())} limit after Pi went idle`;

	changeHands = (
		period: WarmPeriod,
		against: { reason: string; label: string },
		why: "evidence" | "let go",
	): Handed | Record<string, never> => {
		const what = onAgainst(this.warmerOf(period), period.warm, why);
		if (what === "stays") return {};
		// A change of billing a response showed is why, where the clock reads it as another route.
		const billingChanged = period.billing?.changed;
		const reason = billingChanged ?? against.reason;
		const ended =
			what === "end" || what === "end and hand over"
				? this.endWarm(period, billingChanged ? "billing" : "unable", reason)
				: {};
		if (what === "end") return { ...ended, reason };
		period.notOwned = against.reason;
		period.notOwnedLabel = against.label;
		period.handedOver = why;
		return { ...ended, reason: against.reason, handedOver: why };
	};

	handTo = (
		ctx: ExtensionContext,
		period: WarmPeriod,
		against: { reason: string; label: string },
		taken?: (handed: Handed) => void,
		view?: CacheView,
		why: "evidence" | "let go" = "evidence",
	): void => {
		const changed = this.changeHands(period, against, why);
		if (!("handedOver" in changed) && !("stop" in changed)) return;
		const handed = changed as Handed;
		if (taken) return taken(handed);
		this.state.trace(ctx, {
			...this.warmBase(ctx, period, view?.sendBy ?? Date.now(), period.logged ?? {}),
			action: "skip",
			...handed,
			budget: this.budgetRecord(period as WarmPeriod & { budget: WarmBudget }),
		});
	};

	/** The single cache read (`cacheView`) for the entire extension. */
	look = (
		ctx: ExtensionContext,
		at: { model?: Model<Api>; entries?: SessionEntry[] } = {},
		taken?: (handed: Handed) => void,
	): CacheView => {
		this.state.lastCtx = ctx;
		const model = at.model ?? ctx.model;
		if (!model) return { regime: "plain", cached: false, replied: false };
		const entries = at.entries ?? ctx.sessionManager.getBranch();
		const key = `${model.provider}/${model.id}`;
		const period = this.state.period;
		const mine = period?.taken === true && period.fixed?.model === key;
		const own = mine && period ? this.routes.answers.reportSince(model, period.since) : undefined;
		const request = (mine ? period?.request : undefined) ?? this.routes.requestOf(model);
		const asking = { request };
		const lastServed = this.routes.answers.lastServed(ctx, model);
		const servedLive = this.routes.livePeriodData(model, lastServed, asking);
		const periodLive = mine ? this.routes.livePeriodData(model, own?.upstreams, asking) : servedLive;
		if (period?.fixed && key !== period.fixed.model && model === ctx.model) {
			this.handTo(
				ctx,
				period,
				{
					reason: `the model is now ${key}, the cached request was written with ${period.fixed.model}`,
					label: "the model changed",
				},
				taken,
				undefined,
				"let go",
			);
		}
		const clock = period?.taken && period.fixed?.model === key ? period.clock : undefined;
		const captured = this.state.captured;
		const currentRoute = servedLive.route;
		const capturedHere = captured && `${captured.model.provider}/${captured.model.id}` === key;
		const capturedTier = capturedHere ? this.routes.shownTier(captured) : undefined;
		const asked = capturedTier ?? this.routes.gatewayTier(currentRoute, model.api);
		const rawRetention = this.state.effectiveRetention();
		const retention = rawRetention === "long" && !this.routes.allowsLong(model) ? "short" : rawRetention;
		const keptPeriod =
			clock && period?.fixed
				? {
						clock,
						on: this.state.warmMinutes() > 0,
						served: periodLive.model,
						routeKey: own?.identity ?? this.routes.standIn(model),
						dataMs: periodLive.dataMs,
						longMs: periodLive.longMs,
						adds: periodLive.adds,
						requested: period.fixed.requested,
					}
				: undefined;
		const view = cacheView(
			servedLive.model,
			entries,
			keptPeriod,
			asked,
			retention,
			this.routes.answers.receiptAt(ctx, model, entries),
		);
		if (period && view.regime === "period" && view.against) this.handTo(ctx, period, view.against, taken, view);
		const safetyUnproven =
			view.regime === "plain" &&
			period?.safetyDeclined === true &&
			this.state.warmMinutes() > 0 &&
			period.model === key &&
			period.answeredAt !== undefined &&
			view.answeredAt === period.answeredAt;
		if (view.regime === "plain" && (addsUnknown(currentRoute) || safetyUnproven)) {
			return {
				regime: "plain",
				cached: view.cached,
				replied: view.replied,
				...(view.answeredAt !== undefined ? { answeredAt: view.answeredAt } : {}),
				...(view.cached ? { unknown: "no lifetime can be read" as const } : {}),
			};
		}
		return view;
	};

	expiryAgainst = (model: Model<Api>, entries: SessionEntry[], view: CacheView | undefined): string | undefined => {
		const key = `${model.provider}/${model.id}`;
		const period = this.state.period;
		const captured = this.state.captured;
		const periodTier = period?.fixed?.model === key ? period.fixed.requested : undefined;
		const capturedHere = captured && `${captured.model.provider}/${captured.model.id}` === key;
		const asked =
			periodTier ??
			(capturedHere ? this.routes.shownTier(captured) : undefined) ??
			this.routes.gatewayTier(this.routes.routeOf(model, this.routes.servedNow(model)), model.api) ??
			this.state.effectiveRetention();
		const deadline =
			view?.regime === "period" && view.hourMs !== undefined
				? { hourMs: view.hourMs, ms: view.lifetime?.ms }
				: undefined;
		return expiryEvidence(
			this.routes.livePeriodData(model, this.routes.servedNow(model)).model,
			entries,
			asked,
			deadline,
			this.routes.answers.receiptAt(this.state.sessionCtx ?? this.state.lastCtx, model, entries),
		);
	};

	obeyStop = (ctx: ExtensionContext, fresh = false, reading?: StopRead): void => {
		const period = this.state.period;
		if (!period || this.state.running || period.stopped) return;
		const record = reading !== undefined ? reading : this.state.stopRecord(fresh);
		if (!record || "unreadable" in record || !covers(record, period.seen)) return;
		period.stopped = { id: record.id, at: record.at };
		let amounts: string | undefined;
		if (period.taken && period.budget) {
			const ended = this.endWarm(period, "stopped", `given at ${hhmm(record.at)}`);
			if ("stop" in ended) {
				const sendBy = this.look(ctx).sendBy;
				this.state.trace(ctx, {
					...this.warmBase(ctx, period, sendBy ?? Date.now(), period.fixed ? { model: period.fixed.model } : {}),
					action: "skip",
					...ended,
					budget: this.budgetRecord({ ...period, budget: period.budget }),
				});
			}
			amounts = spendingText(period.budget, period.spending);
		}
		this.renderFooter(ctx);
		if (
			ctx.hasUI &&
			firstSaid(ctx.sessionManager.getSessionId(), record.id, this.state.agentDir, this.state.instanceScope)
		) {
			const refreshes = amounts ? ` This idle period's refreshes: ${amounts}.` : "";
			this.state.say(ctx, {
				level: "info",
				text: `Warming is stopped in this window until your next message: /cache-keeper-stop was given at ${hhmm(record.at)}.${refreshes}`,
			});
		}
	};

	noteLeft = (ctx: ExtensionContext): void => {
		const period = this.state.period;
		if (!period) return;
		if (period.taken) {
			this.state.lastLeft = undefined;
			return;
		}
		if (period.stopped || !period.onAtStart || !period.notOwnedLabel || period.notOwned === undefined) return;
		const action = period.safetyDeclined ? ("declined" as const) : ("left" as const);
		const key = `${period.model} ${action} ${period.notOwnedLabel}`;
		if (key === this.state.lastLeft) return;
		this.state.lastLeft = key;
		const sendBy = this.look(ctx).sendBy;
		this.state.trace(ctx, {
			event: "warm",
			action,
			reason: period.notOwned,
			secondsLeft: sendBy === undefined ? 0 : Math.ceil((sendBy - Date.now()) / 1000),
			...(period.model ? { model: period.model } : {}),
		});
	};

	noteLimit = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext): void => {
		const period = this.state.period;
		if (
			!this.owns(period) ||
			period.ended ||
			this.state.running ||
			wantsWarm(expiresAt, period.idleSince, this.state.warmMinutes())
		) {
			return;
		}
		this.state.trace(ctx, {
			...this.warmBase(ctx, period, expiresAt, timer),
			action: "skip",
			...this.endWarm(period, "limit", this.limitReason()),
			budget: this.budgetRecord(period),
		});
	};

	noteSwitchOff = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext): void => {
		const period = this.state.period;
		if (!period || !period.taken || period.handedOver || !period.budget || period.ended || this.state.running) return;
		const budget = period.budget;
		const reason = this.state.keepWarmSetting() ? SWITCHED_OFF : "the settings could not be read";
		this.state.trace(ctx, {
			...this.warmBase(ctx, period, expiresAt, timer),
			action: "skip",
			...this.endWarm(period, "unable", reason),
			budget: this.budgetRecord({ ...period, budget }),
		});
	};

	keepWarmView = (model: Model<Api>): KeepWarmView | undefined => modelView.keepWarmView(this.reads, model);

	modelViewOf = (ctx: ExtensionContext, model: Model<Api>): Omit<FooterView, "countdown" | "keepWarm"> =>
		modelView.modelViewOf(this.reads, ctx, model);

	renderFooter = (ctx: ExtensionContext): void => {
		this.syncKeeperActive();
		if (!ctx.hasUI) return;
		const model = ctx.model;
		const text = model
			? formatFooter(
					{
						countdown: this.state.countdown,
						keepWarm: this.keepWarmView(model),
						stopped: this.state.period?.stopped !== undefined && !this.state.running,
						...this.state.modelView,
					},
					footerWidth(),
					(piece, tone) => ctx.ui.theme.fg(tone, piece),
				)
			: undefined;
		if (text === this.state.footerText) return;
		this.state.footerText = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	showData = (ctx: ExtensionContext): void => {
		this.syncKeeperActive();
		if (!ctx.hasUI) return;
		this.state.modelView = ctx.model ? this.modelViewOf(ctx, ctx.model) : undefined;
		this.renderFooter(ctx);
	};

	stopTimer = (ctx: ExtensionContext, render = true): void => {
		clearInterval(this.state.ticker);
		this.state.ticker = undefined;
		this.state.countdown = undefined;
		if (render) this.renderFooter(ctx);
	};

	forget = (ctx: ExtensionContext): void => {
		this.state.pendingTranscript = undefined;
		this.state.captured = this.state.answerRequest = undefined;
		const period = this.state.period;
		if (period) {
			const letGo = { reason: REQUEST_LET_GO, label: REQUEST_LET_GO_LABEL };
			this.handTo(ctx, period, letGo, undefined, undefined, "let go");
			period.request = undefined;
		}
		this.state.abortWarm();
		this.stopTimer(ctx);
	};

	checkCachedPath = (
		ctx: ExtensionContext,
		entries: SessionEntry[],
		model: Model<Api> | undefined,
	): CachedPath | { reason: string } => this.checkRequestPath(ctx, entries, model, this.state.captured);

	checkRequestPath = (
		ctx: ExtensionContext,
		entries: SessionEntry[],
		model: Model<Api> | undefined,
		request: CapturedRequest | undefined,
	): CachedPath | { reason: string } => {
		if (!request) return { reason: NO_REQUEST };
		if (model?.provider !== request.model.provider || model.id !== request.model.id) {
			return { reason: "the model changed since the last request" };
		}
		let prefix: CachedPrefix | undefined;
		if (request.payload) {
			const key = messageArrayKey(request.payload);
			if (!key) return { reason: `${request.model.api} requests are not supported` };
			prefix = { payload: request.payload, key };
		}
		const trailing = trailingMessages(entries, request.transcript);
		if ("reason" in trailing)
			return { reason: `the conversation changed since the last request: ${trailing.reason}` };
		const cache = this.look(ctx, { model: request.model, entries });
		if (!cache.cached) return { reason: NOT_CACHED };
		if (cache.unknown) return { reason: `${EXPIRY_UNKNOWN}: ${cache.unknown}` };
		if (cache.sendBy !== undefined && Date.now() >= cache.sendBy) return { reason: EXPIRED };
		return { request, prefix, trailing: trailing.messages, cache };
	};
}
