/**
 * Single cache-clock read (`look`), period warmer/hand-over/stop helpers, cached-path prefix check,
 * and footer view rendering.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheView, type CacheView, type PeriodClock } from "./cache-clock.ts";
import { expiryEvidence, lifetimeFor } from "./cache-state.ts";
import { messageArrayKey, trailingMessages, type CachedPrefix } from "./cached-request.ts";
import { formatFooter } from "./footer.ts";
import type { FooterView, KeepWarmView } from "./footer-view.ts";
import { formatTokens } from "./format.ts";
import { formatUsd, keepWarmLabel, spendingText, wantsWarm, type WarmBudget } from "./keep-warm.ts";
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
import { addsUnknown, claudeBlockFromPayload } from "./shown.ts";
import { covers, firstSaid, type StopRead } from "./stop-record.ts";
import type { TimerContext, WarmStop, WarmTrace } from "./trace.ts";
import { stopLabel, SWITCHED_OFF } from "./warm-notice.ts";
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

	warmerOf = (p: WarmPeriod | undefined): Warmer =>
		p === undefined
			? "Pi"
			: warmer({
					stopped: p.stopped !== undefined,
					taken: p.taken,
					on: this.state.warmMinutes() > 0,
					fellBack: p.fixed !== undefined && this.state.misses.fallback.has(p.fixed.model),
					handedOver: p.handedOver !== undefined,
					warm: p.warm,
				});

	syncKeeperActive = (): void => {
		const who = this.warmerOf(this.state.period);
		this.routes.setKeeperActive(
			!this.state.running && (who === "the extension" || who === "nobody" || who === "nobody, stopped"),
		);
	};

	owns = (
		p: WarmPeriod | undefined,
	): p is WarmPeriod & { budget: WarmBudget; fixed: NonNullable<WarmPeriod["fixed"]>; clock: PeriodClock } => {
		const who = this.warmerOf(p);
		return who === "the extension" || who === "nobody" || (who === "nobody, stopped" && p?.taken === true);
	};

	budgetRecord = (p: WarmPeriod & { budget: WarmBudget }): WarmTrace["budget"] => ({
		unit: "count",
		refreshes: p.spending.refreshes,
		limit: p.budget.refreshLimit,
		written: p.spending.written,
		writeLimit: p.budget.writeLimit,
		spent: p.spending.unknown ? null : p.spending.spent,
		missCost: p.budget.missCost,
	});

	endedStatus = (p: WarmPeriod & { budget: WarmBudget }): string | undefined =>
		p.ended &&
		`keep-warm ended (${stopLabel(p.ended.stop, keepWarmLabel(this.state.warmMinutes()))}): ${spendingText(p.budget, p.spending)}`;

	warmBase = (ctx: ExtensionContext, p: WarmPeriod, expiresAt: number, timer: TimerContext) => ({
		event: "warm" as const,
		secondsLeft: Math.ceil((expiresAt - Date.now()) / 1000),
		contextTokens: ctx.getContextUsage()?.tokens ?? undefined,
		idleMinutes: Math.floor((Date.now() - p.idleSince) / 60_000),
		...timer,
	});

	endWarm = (
		p: WarmPeriod,
		stop: WarmStop,
		reason: string,
	): { stop: WarmStop; reason: string } | Record<string, never> => {
		if (p.ended) return {};
		p.warm = end(p.warm, stop, reason);
		return { stop, reason };
	};

	budgetReason = (p: WarmPeriod & { budget: WarmBudget }, gate: boolean): string => {
		const { budget, spending } = p;
		const said = gate ? "another refresh would pass the limit" : "the limit is reached";
		if (spending.written >= budget.writeLimit) {
			return `the refreshes since the last answer wrote ${formatTokens(spending.written)} tokens to the cache, a tenth of the context (${formatTokens(budget.writeLimit * 10)}) or more; ${said}`;
		}
		return `${spending.refreshes} refreshes since the last answer, as many as one cache miss (${formatUsd(budget.missCost)}) pays for at ${formatUsd(budget.refreshCost)} a refresh; ${said}`;
	};

	limitReason = (): string =>
		`the cache lasts to the end of the ${keepWarmLabel(this.state.warmMinutes())} limit after Pi went idle`;

	changeHands = (
		p: WarmPeriod,
		against: { reason: string; label: string },
		why: "evidence" | "let go",
	): Handed | Record<string, never> => {
		const what = onAgainst(this.warmerOf(p), p.warm);
		if (what === "stays") return {};
		const ended = what === "end and hand over" ? this.endWarm(p, "unable", against.reason) : {};
		p.notOwned = against.reason;
		p.notOwnedLabel = against.label;
		p.handedOver = why;
		return { ...ended, reason: against.reason, handedOver: why };
	};

	handTo = (
		ctx: ExtensionContext,
		p: WarmPeriod,
		against: { reason: string; label: string },
		taken?: (handed: Handed) => void,
		view?: CacheView,
		why: "evidence" | "let go" = "evidence",
	): void => {
		const changed = this.changeHands(p, against, why);
		if (!("handedOver" in changed)) return;
		const handed = changed as Handed;
		if (taken) return taken(handed);
		this.state.trace(ctx, {
			...this.warmBase(ctx, p, view?.sendBy ?? Date.now(), p.logged ?? {}),
			action: "skip",
			...handed,
			budget: this.budgetRecord(p as WarmPeriod & { budget: WarmBudget }),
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
		const p = this.state.period;
		const mine = p?.taken === true && p.fixed?.model === key;
		const own = mine && p ? this.routes.reportSince(model, p.since) : undefined;
		const served = this.routes.servedModel(model);
		const req = (mine ? p?.request : undefined) ?? this.routes.requestOf(model);
		const asking = { request: req };
		const routed = own
			? this.routes.servedModel(model, own.upstreams, asking)
			: this.routes.configuredModel(model, asking);
		if (p?.fixed && key !== p.fixed.model && model === ctx.model) {
			this.handTo(
				ctx,
				p,
				{
					reason: `the model is now ${key}, the cached request was written with ${p.fixed.model}`,
					label: "the model changed",
				},
				taken,
			);
		}
		const clock = p?.taken && p.fixed?.model === key ? p.clock : undefined;
		const captured = this.state.captured;
		const currentRoute = this.routes.routeOf(model, this.routes.lastServed(ctx, model));
		const asked =
			(captured && `${captured.model.provider}/${captured.model.id}` === key
				? this.routes.shownTier(captured)
				: undefined) ?? this.routes.gatewayTier(currentRoute, model.api);
		const rawRetention = this.state.effectiveRetention();
		const retention = rawRetention === "long" && !this.routes.allowsLong(model) ? "short" : rawRetention;
		const view = cacheView(
			served,
			entries,
			clock && p?.fixed
				? {
						clock,
						on: this.state.warmMinutes() > 0,
						served: routed,
						routeKey: own?.identity ?? this.routes.standIn(model),
						dataMs: lifetimeFor(routed, p.fixed.tier)?.ms,
						requested: p.fixed.requested,
					}
				: undefined,
			asked,
			retention,
			this.routes.receiptAt(ctx, model, entries),
		);
		if (p && view.regime === "period" && view.against) this.handTo(ctx, p, view.against, taken, view);
		const claudeBlock = claudeBlockFromPayload(model.api, req?.payload);
		if (view.regime === "plain" && addsUnknown(currentRoute, claudeBlock)) {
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
		const p = this.state.period;
		const captured = this.state.captured;
		const asked =
			(p?.fixed?.model === key ? p.fixed.requested : undefined) ??
			(captured && `${captured.model.provider}/${captured.model.id}` === key
				? this.routes.shownTier(captured)
				: undefined) ??
			this.routes.gatewayTier(this.routes.routeOf(model, this.routes.servedNow(model)), model.api) ??
			this.state.effectiveRetention();
		const deadline =
			view?.regime === "period" && view.hourMs !== undefined
				? { hourMs: view.hourMs, ms: view.lifetime?.ms }
				: undefined;
		return expiryEvidence(
			this.routes.servedModel(model),
			entries,
			asked,
			deadline,
			this.routes.receiptAt(this.state.sessionCtx ?? this.state.lastCtx, model, entries),
		);
	};

	obeyStop = (ctx: ExtensionContext, fresh = false, reading?: StopRead): void => {
		const p = this.state.period;
		if (!p || this.state.running || p.stopped) return;
		const record = reading !== undefined ? reading : this.state.stopRecord(fresh);
		if (!record || "unreadable" in record || !covers(record, p.seen)) return;
		p.stopped = { id: record.id, at: record.at };
		let amounts: string | undefined;
		if (p.taken && p.budget) {
			const ended = this.endWarm(p, "stopped", `given at ${hhmm(record.at)}`);
			if ("stop" in ended) {
				const sendBy = this.look(ctx).sendBy;
				this.state.trace(ctx, {
					...this.warmBase(ctx, p, sendBy ?? Date.now(), p.fixed ? { model: p.fixed.model } : {}),
					action: "skip",
					...ended,
					budget: this.budgetRecord({ ...p, budget: p.budget }),
				});
			}
			amounts = spendingText(p.budget, p.spending);
		}
		this.renderFooter(ctx);
		if (
			ctx.hasUI &&
			firstSaid(ctx.sessionManager.getSessionId(), record.id, this.state.agentDir, this.state.instanceScope)
		) {
			this.state.say(ctx, {
				level: "info",
				text: `Warming is stopped in this window until your next message: /cache-keeper-stop was given at ${hhmm(record.at)}.${amounts ? ` This idle period's refreshes: ${amounts}.` : ""}`,
			});
		}
	};

	noteLeft = (ctx: ExtensionContext): void => {
		const p = this.state.period;
		if (!p) return;
		if (p.taken) {
			this.state.lastLeft = undefined;
			return;
		}
		if (p.stopped || !p.onAtStart || !p.notOwnedLabel || p.notOwned === undefined) return;
		const key = `${p.model} ${p.notOwnedLabel}`;
		if (key === this.state.lastLeft) return;
		this.state.lastLeft = key;
		const sendBy = this.look(ctx).sendBy;
		this.state.trace(ctx, {
			event: "warm",
			action: "left",
			reason: p.notOwned,
			secondsLeft: sendBy === undefined ? 0 : Math.ceil((sendBy - Date.now()) / 1000),
			...(p.model ? { model: p.model } : {}),
		});
	};

	noteLimit = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext): void => {
		const p = this.state.period;
		if (
			!this.owns(p) ||
			p.ended ||
			this.state.running ||
			wantsWarm(expiresAt, p.idleSince, this.state.warmMinutes())
		) {
			return;
		}
		this.state.trace(ctx, {
			...this.warmBase(ctx, p, expiresAt, timer),
			action: "skip",
			...this.endWarm(p, "limit", this.limitReason()),
			budget: this.budgetRecord(p),
		});
	};

	noteSwitchOff = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext): void => {
		const p = this.state.period;
		if (!p || !p.taken || p.handedOver || !p.budget || p.ended || this.state.running) return;
		const budget = p.budget;
		const reason = this.state.keepWarmSetting() ? SWITCHED_OFF : "the settings could not be read";
		this.state.trace(ctx, {
			...this.warmBase(ctx, p, expiresAt, timer),
			action: "skip",
			...this.endWarm(p, "unable", reason),
			budget: this.budgetRecord({ ...p, budget }),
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
		const p = this.state.period;
		if (p)
			this.handTo(ctx, p, { reason: REQUEST_LET_GO, label: REQUEST_LET_GO_LABEL }, undefined, undefined, "let go");
		if (p) p.request = undefined;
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
		if (!request)
			return { reason: "no request since the session started or compacted, or since the model or branch changed" };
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
		if (!cache.cached) return { reason: "the last request did not use the prompt cache" };
		if (cache.unknown) return { reason: `${EXPIRY_UNKNOWN}: ${cache.unknown}` };
		if (cache.sendBy !== undefined && Date.now() >= cache.sendBy) return { reason: "the prompt cache has expired" };
		return { request, prefix, trailing: trailing.messages, cache };
	};
}
