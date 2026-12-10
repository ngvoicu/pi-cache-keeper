/**
 * Single cache-clock read (`look`), period warmer/hand-over/stop helpers, cached-path prefix check,
 * and footer view rendering.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheView, type CacheView, type PeriodClock } from "./cache-clock.ts";
import { cacheTier, DATA_LIFETIME, expiryEvidence, latestWrite, lifetimeFor } from "./cache-state.ts";
import { messageArrayKey, trailingMessages, type CachedPrefix } from "./cached-request.ts";
import { formatFooter } from "./footer.ts";
import {
	lifetimesView,
	sentView,
	servedView,
	tierInUse,
	type DataView,
	type FooterView,
	type KeepWarmView,
	type PriceView,
} from "./footer-view.ts";
import { formatTokens } from "./format.ts";
import { formatUsd, keepWarmLabel, requestCache, spendingText, wantsWarm, type WarmBudget } from "./keep-warm.ts";
import { viaOf } from "./models-overrides.ts";
import {
	BRIDGE_API,
	EXPIRY_UNKNOWN,
	hhmm,
	inputTokensOf,
	latestAnswerIsOthers,
	MARKERS_READ,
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
import { addsUnknown, claudeBlockFromPayload, priceSizes, savingsPrice } from "./shown.ts";
import { covers, firstSaid, type StopRead } from "./stop-record.ts";
import type { TimerContext, WarmStop, WarmTrace } from "./trace.ts";
import { stopLabel, SWITCHED_OFF } from "./warm-notice.ts";
import { end, onAgainst, warmer, type Warmer } from "./warm-period.ts";

const footerWidth = () =>
	process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : Number.POSITIVE_INFINITY;

export class ClockView {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;

	constructor(state: KeeperState, routes: RouteReader) {
		this.state = state;
		this.routes = routes;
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

	keepWarmView = (model: Model<Api>): KeepWarmView | undefined => {
		const minutes = this.state.warmMinutes();
		if (minutes <= 0) return undefined;
		if (this.state.fallbackFor(model)) return { fallback: true };
		const p = this.state.period;
		if (!p || p.model !== `${model.provider}/${model.id}`) return { goal: { minutes } };
		if (this.owns(p)) {
			if (this.state.running) return { goal: { minutes } };
			if (p.ended) {
				return {
					ended: {
						stop: p.ended.stop,
						limit: keepWarmLabel(minutes),
						amounts: spendingText(p.budget, p.spending),
					},
				};
			}
			const budget = {
				spent: String(p.spending.refreshes),
				of: String(p.budget.refreshLimit),
				refreshes: true as const,
			};
			return { goal: { minutes, until: p.idleSince + minutes * 60_000, budget } };
		}
		if (!p.onAtStart) return { pending: true };
		return p.notOwnedLabel ? { leftToPi: p.notOwnedLabel } : { goal: { minutes } };
	};

	modelViewOf = (ctx: ExtensionContext, model: Model<Api>): Omit<FooterView, "countdown" | "keepWarm"> => {
		this.state.lastCtx = ctx;
		const entries = ctx.sessionManager.getBranch();
		const bridge = model.api === BRIDGE_API;
		const catalog = this.routes.catalog();
		const fetched = catalog.snapshot !== null;
		const request = this.routes.requestOf(model);
		const lastAnswer = this.routes.lastServed(ctx, model);
		const otherwise = this.routes.servedOtherwise(model, lastAnswer);
		const tokens = inputTokensOf(entries, model);
		const read = this.routes.readFor(model, lastAnswer, { request, tokens });
		const served = read.model;
		const values = read.values;
		const p = this.state.period;
		const key = `${model.provider}/${model.id}`;
		const view = this.look(ctx, { model, entries });
		this.state.shownLifetimeMs = view.lifetime?.ms;
		const inPeriod = view.regime === "period" && p?.fixed !== undefined;
		const fixed = inPeriod ? p?.fixed : undefined;
		const asked =
			request !== undefined ||
			entries.some(
				(e) =>
					e.type === "message" &&
					e.message.role === "assistant" &&
					e.message.provider === model.provider &&
					e.message.model === model.id,
			);
		const rawRetention = this.state.effectiveRetention();
		const retention = rawRetention === "long" && !this.routes.allowsLong(model) ? "short" : rawRetention;
		const addedTier = bridge || asked ? undefined : this.routes.gatewayTier(read.route, model.api);
		const ownTier =
			!asked || bridge
				? addedTier
				: fixed
					? fixed.tier
					: cacheTier(entries, model, this.routes.shownTier(request), retention);
		const countdownTier = fixed
			? fixed.tier
			: cacheTier(entries, undefined, this.routes.shownTier(request), retention);
		const counted = view.lifetime;
		const cache =
			request?.payload && MARKERS_READ.has(model.api) ? (request.cache ?? requestCache(request.payload)) : undefined;
		const countdownMs = counted?.ms;
		const askedTier = cache ? (this.routes.shownTier(request) ?? cache.tier) : fixed?.requested;
		const periodTier = (tier: "short" | "long"): "short" | "long" => {
			const ms = (one: "short" | "long") =>
				served.promptCache?.[one] === undefined ? undefined : (served.promptCache[one] as number) * 1000;
			const matching = (["short", "long"] as const).filter((one) => ms(one) === counted?.ms);
			return matching.length === 1 && ms(tier) !== undefined && ms(tier) !== counted?.ms ? matching[0]! : tier;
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
		const inUse = fixed
			? counted && counted.ms / 1000
			: (reportedHere ??
				declared ??
				(tier === countdownTier && counted && counted.source !== DATA_LIFETIME ? counted.ms / 1000 : undefined));
		const claudeBlock = claudeBlockFromPayload(model.api, request?.payload);
		const lifetimes = {
			...lifetimesView(served.promptCache, { tier, seconds: inUse }),
			...(addsUnknown(read.route, claudeBlock) ? { unknownWhy: "gateway" as const } : {}),
		};
		const wholeHour =
			cache !== undefined && latestWrite(entries, model, this.routes.receiptAt(ctx, model, entries)) === "hour";
		const sent =
			cache && tier
				? sentView(
						cache,
						{ tier, ms: inUse === undefined ? undefined : inUse * 1000, ...(wholeHour ? { wholeHour } : {}) },
						served.promptCache,
						retention,
					)
				: undefined;
		const shownCard = savingsPrice(values);
		const serviceTier = typeof request?.payload?.service_tier === "string" ? request.payload.service_tier : null;
		const above =
			tokens !== undefined
				? [...priceSizes(catalog, read.route, serviceTier)].reverse().find((b) => tokens > b)
				: undefined;
		const price: PriceView = {
			...(bridge ? {} : { via: viaOf(values.access) }),
			...(values.entries.length > 0 ? { billing: values.billing } : {}),
			...(values.price_from ? { priceFrom: values.price_from } : {}),
			...(shownCard.input !== null && shownCard.output !== null
				? { rates: { input: shownCard.input, output: shownCard.output, ...(above !== undefined ? { above } : {}) } }
				: {}),
		};
		const dataView: DataView = {};
		if (this.state.config.modelData) {
			if (!fetched && this.state.dataError !== undefined) dataView.fetch = "failed";
			else if (!fetched && process.env.PI_OFFLINE) dataView.fetch = "offline";
			const checkedAt =
				this.state.profile.start.checkedAt ??
				(catalog.snapshot ? Date.parse(catalog.snapshot.generated_at) : undefined);
			if (fetched && this.state.dataError !== undefined && checkedAt !== undefined && Number.isFinite(checkedAt)) {
				dataView.staleMs = Math.max(0, Date.now() - checkedAt);
			}
			if (fetched && values.entries.length === 0) {
				if (read.route.kind === "provimux") {
					dataView.noData =
						read.route.accounts.length === 0
							? [null]
							: read.route.accounts.map((one) => one.answered[0] ?? one.expected ?? null);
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
	};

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
