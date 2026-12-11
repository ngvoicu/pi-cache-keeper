/**
 * Idle keep-warm last gate (`lastGate`, `sendCheck`) and checked replay dispatch (`keepWarm`).
 *
 * Exposes `FetchDecorator` so `keeper-pin.ts` can plug guarded
 * `POST /v1/provimux/keeper/messages` routing directly in via `bridge.registerKeeperFetch`
 * without modifying `index.ts` or rewriting `bridge-client.ts`.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheView } from "./cache-clock.ts";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import { REFUSED, type Quote } from "./dispatch.ts";
import { formatTokens } from "./format.ts";
import {
	budgetReached,
	gateAllows,
	limitWithinCap,
	MIN_WARM_CACHED_SHARE,
	payloadThinking,
	wantsWarm,
	warmLeadMs,
	warmPayload,
} from "./keep-warm.ts";
import {
	describeGuardedFailure,
	KeeperPinError,
	type GuardedDispatchHandle,
	type KeeperPinController,
} from "./keeper-pin.ts";
import { written } from "./lifetime-evidence.ts";
import { dispatchStream, type PaidGate } from "./paid-gate.ts";
import {
	BYPASSED_SEND,
	EXPIRY_LEAD_MS,
	ifSessionAlive,
	MODEL_DATA_OFF_WARM,
	NO_USAGE,
	NO_USAGE_CANCELLED,
	OUT_REASON,
	SETTLING_REASON,
	traceUsage,
	withoutHit,
	type Handed,
	type KeeperState,
	type QuoteAsk,
	type WarmPeriod,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import type { TimerContext, WarmStop } from "./trace.ts";
import { startIdlePeriod } from "./warm-ownership.ts";
import { leave, mayLeave, settle } from "./warm-period.ts";

type GateVerdict =
	| { pass: true; sendBy: number }
	| { hold: "cancelled" | "busy" | "late" | "settling" | "out"; reason: string }
	| { refuse: string; ended?: Handed; stop?: WarmStop };

/**
 * One refresh from its quote to its settlement: whether it went out and under which quote, why it was held or refused,
 * what passed the last gate, and the upstreams a responses guard named.
 */
type RefreshAttempt = {
	sentQuote: Quote;
	out: boolean;
	late: boolean;
	held: boolean;
	settling: boolean;
	waitingOut: boolean;
	refused: string | undefined;
	refusedEnded: Handed | undefined;
	refusedStop: WarmStop | undefined;
	refreshNo: number;
	passedFor: number | undefined;
	checkedAtSend: boolean;
	builtPayload: Payload | undefined;
	leftFrom: { before: WarmPeriod["warm"]; after: WarmPeriod["warm"] } | undefined;
	respUpstreams: QuoteAsk["served"];
};

export type FetchDecorator = (
	model: Model<Api>,
	quote: Quote,
	baseFetch: typeof fetch,
) => { fetch: typeof fetch; release: () => void };

export class WarmRunner {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly gate: PaidGate;
	private readonly clock: ClockView;
	private readonly decorateFetch?: FetchDecorator;
	private readonly keeperPin?: KeeperPinController;

	constructor(
		state: KeeperState,
		routes: RouteReader,
		gate: PaidGate,
		clock: ClockView,
		decorateFetch?: FetchDecorator,
		keeperPin?: KeeperPinController,
	) {
		this.state = state;
		this.routes = routes;
		this.gate = gate;
		this.clock = clock;
		this.decorateFetch = decorateFetch;
		this.keeperPin = keeperPin;
	}

	goIdle = (ctx: ExtensionContext, fresh = false): void => {
		startIdlePeriod(this.state, this.routes, this.gate, ctx, fresh);
	};

	lastGate = (
		ctx: ExtensionContext,
		p: WarmPeriod & { fixed: NonNullable<WarmPeriod["fixed"]> },
		signal: AbortSignal,
		api: string,
		payload: Payload | undefined,
		unbuilt?: string,
	): GateVerdict => {
		if (signal.aborted) return { hold: "cancelled", reason: "the refresh was cancelled before it went out" };
		const setting = this.state.keepWarmSetting(true);
		if (!setting) return { refuse: "the settings could not be read" };
		if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
		if (this.state.period !== p) return { refuse: "a new idle period started" };
		const stop = this.state.stopRecord(true);
		if (stop && "unreadable" in stop) return { refuse: "the stop record could not be read" };
		this.clock.obeyStop(ctx, false, stop);
		if (p.ended) return { refuse: `keep-warm ended: ${p.ended.reason}` };
		if (!mayLeave(p.warm)) return { hold: "out", reason: OUT_REASON };
		const fellBackAt = this.state.misses.fallback.get(p.fixed.model);
		if (fellBackAt !== undefined) return { refuse: this.state.fallbackLine(p.fixed.model, fellBackAt) };
		if (this.state.unsettled(p.fixed.model)) return { hold: "settling", reason: SETTLING_REASON };
		let ended: Handed | undefined;
		const model = ctx.model;
		const now = model && `${model.provider}/${model.id}`;
		if (now !== p.fixed.model) {
			const drift = {
				reason: now
					? `the model is now ${now}, the cached request was written with ${p.fixed.model}`
					: `there is no model now, the cached request was written with ${p.fixed.model}`,
				label: "the model changed",
			};
			this.clock.handTo(ctx, p, drift, (handed) => (ended = handed));
			return { refuse: drift.reason, ...(ended ? { ended } : {}) };
		}
		const view = this.clock.look(ctx, {}, (handed) => (ended = handed));
		if (view.against) return { refuse: view.against.reason, ...(ended ? { ended } : {}) };
		if (view.sendBy === undefined || !view.lifetime) return { refuse: "the cache's expiry is unknown" };
		if (!wantsWarm(view.sendBy, p.idleSince, setting.minutes))
			return { refuse: this.clock.limitReason(), stop: "limit" };
		if (this.state.running || !ctx.isIdle() || ctx.hasPendingMessages()) {
			return { hold: "busy", reason: "Pi is busy or has queued messages" };
		}
		const lastSafe = view.sendBy - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2);
		if (Date.now() > lastSafe)
			return { hold: "late", reason: "the cache was about to expire before the refresh went out" };
		if (!payload) return { refuse: unbuilt ?? "the refresh payload could not be built" };
		const cap = limitWithinCap(api, payload);
		if ("reason" in cap) return { refuse: cap.reason };
		return { pass: true, sendBy: view.sendBy };
	};

	sendCheck = (p: WarmPeriod, sendBy: number): { refuse: string; stop?: WarmStop } | undefined => {
		const setting = this.state.keepWarmSetting(true);
		if (!setting) return { refuse: "the settings could not be read" };
		if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
		if (!this.state.config.modelData) return { refuse: MODEL_DATA_OFF_WARM };
		if (!wantsWarm(sendBy, p.idleSince, setting.minutes)) return { refuse: this.clock.limitReason(), stop: "limit" };
		return undefined;
	};

	keepWarm = (ctx: ExtensionContext, timer: TimerContext): void => {
		const p = this.state.period;
		if (!this.clock.owns(p) || !mayLeave(p.warm) || this.state.running) return;
		const view = this.clock.look(ctx);
		if (p.ended || view.sendBy === undefined || !view.lifetime) return;
		const expiresAt: number = view.sendBy;
		if (p.doneFor === expiresAt || !wantsWarm(expiresAt, p.idleSince, this.state.warmMinutes())) return;
		const base = this.clock.warmBase(ctx, p, expiresAt, timer);
		const lastSafe = expiresAt - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2);
		if (Date.now() > lastSafe) {
			p.doneFor = expiresAt;
			this.state.trace(ctx, {
				...base,
				action: "skip",
				hold: "late",
				reason:
					"too late: less than half the warm lead is left before the cache expires, so a refresh would likely arrive after it",
			});
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			if (p.busyFor !== expiresAt)
				this.state.trace(ctx, {
					...base,
					action: "skip",
					hold: "busy",
					reason: "Pi is busy or has queued messages; tried again until the last safe moment",
				});
			p.busyFor = expiresAt;
			return;
		}
		if (this.state.unsettled(p.fixed.model)) {
			if (p.busyFor !== expiresAt)
				this.state.trace(ctx, { ...base, action: "skip", hold: "settling", reason: SETTLING_REASON });
			p.busyFor = expiresAt;
			return;
		}
		const check = this.clock.checkRequestPath(ctx, ctx.sessionManager.getBranch(), ctx.model, p.request);
		if ("reason" in check) {
			this.state.trace(ctx, {
				...base,
				action: "skip",
				...this.clock.endWarm(p, "unable", check.reason),
				budget: this.clock.budgetRecord(p),
			});
			return;
		}
		if (!gateAllows(p.budget, p.spending)) {
			this.state.trace(ctx, {
				...base,
				action: "skip",
				...this.clock.endWarm(p, "budget", this.clock.budgetReason(p, true)),
				budget: this.clock.budgetRecord(p),
			});
			return;
		}
		const ask = (refreshes: number): QuoteAsk => ({
			model: check.request.model,
			request: check.request,
			size: p.quote?.size ?? 0,
			...(p.quote ? { expected: { entry: p.quote.entry, marker: p.quote.marker } } : {}),
			budget: {
				refreshes,
				refreshLimit: p.budget.refreshLimit,
				written: p.spending.written,
				writeLimit: p.budget.writeLimit,
			},
		});
		const approved = this.gate.quoteFor("refresh", ctx, ask(p.spending.refreshes));
		if (!approved.ok) {
			const stop: WarmStop = approved.reason === REFUSED.budget ? "budget" : "unable";
			this.state.trace(ctx, {
				...base,
				action: "skip",
				...this.clock.endWarm(p, stop, approved.reason),
				budget: this.clock.budgetRecord(p),
			});
			return;
		}
		p.doneFor = expiresAt;
		const { request } = check;
		const attempt: RefreshAttempt = {
			sentQuote: approved.quote,
			out: false,
			late: false,
			held: false,
			settling: false,
			waitingOut: false,
			refused: undefined,
			refusedEnded: undefined,
			refusedStop: undefined,
			refreshNo: 0,
			passedFor: undefined,
			checkedAtSend: false,
			builtPayload: undefined,
			leftFrom: undefined,
			respUpstreams: undefined,
		};
		const sent = request.payload as Payload;
		const { budget, spending } = p;
		const controller = new AbortController();
		this.state.warming = controller;
		const refreshId = ++this.state.profile.nextRefreshId;
		const open = this.state.misses.inFlight.get(p.fixed.model) ?? new Map<number, number>();
		const started = Date.now();
		const thinkingLevel = payloadThinking(request.model.api, sent);
		const goesOut = () => {
			attempt.out = true;
			const before = p.warm;
			p.warm = leave(p.warm, refreshId, Date.now());
			attempt.leftFrom = { before, after: p.warm };
			open.set(refreshId, Date.now());
			this.state.misses.inFlight.set(p.fixed.model, open);
			spending.refreshes += 1;
			attempt.refreshNo = spending.refreshes;
		};
		const takeBack = () => {
			attempt.out = false;
			if (attempt.leftFrom && p.warm === attempt.leftFrom.after) p.warm = attempt.leftFrom.before;
			open.delete(refreshId);
			if (open.size === 0 && this.state.misses.inFlight.get(p.fixed.model) === open)
				this.state.misses.inFlight.delete(p.fixed.model);
			spending.refreshes -= 1;
			attempt.refreshNo = 0;
		};
		const originSessionId = this.state.sessionId;
		const runAtSendCheck = (): { ok: true; quote: Quote } | { ok: false; reason: string; stop?: WarmStop } => {
			if (attempt.passedFor === undefined || !attempt.out || attempt.checkedAtSend)
				return { ok: true, quote: attempt.sentQuote };
			attempt.checkedAtSend = true;
			let last: ReturnType<WarmRunner["sendCheck"]>;
			try {
				last = this.sendCheck(p, attempt.passedFor);
			} catch {
				last = { refuse: "the session ended before the refresh went out" };
			}
			if (last) return { ok: false, reason: last.refuse, stop: last.stop };
			const atSend = this.gate.quoteFor("refresh", ctx, ask(spending.refreshes - 1));
			if (!atSend.ok)
				return { ok: false, reason: atSend.reason, stop: atSend.reason === REFUSED.budget ? "budget" : "unable" };
			const differs = this.gate.sentLifetimeDiffers(
				"refresh",
				ctx,
				ask(spending.refreshes - 1),
				sent,
				attempt.builtPayload,
				atSend.quote.entry,
			);
			if (differs) return { ok: false, reason: differs, stop: "unable" };
			attempt.sentQuote = atSend.quote;
			return { ok: true, quote: atSend.quote };
		};
		const rejectSend = (r: { reason: string; stop?: WarmStop }) => {
			takeBack();
			attempt.refused = r.reason;
			attempt.refusedStop = r.stop;
			return Promise.reject(new Error(r.reason));
		};
		const decorated = this.decorateFetch?.(request.model, approved.quote, (i, init) => globalThis.fetch(i, init));
		const leafFetch: typeof fetch = decorated?.fetch ?? ((i, init) => globalThis.fetch(i, init));
		const checkedFetch: typeof fetch = (i, init) => {
			const r = runAtSendCheck();
			return r.ok ? leafFetch(i, init) : rejectSend(r);
		};
		const elig = this.keeperPin?.eligibility(request.model);
		const guarded: GuardedDispatchHandle | undefined =
			elig?.mode === "guarded_messages" && elig.ok
				? this.keeperPin!.prepareGuarded({
						model: request.model,
						sessionId: ctx.sessionManager.getSessionId(),
						baseFetch: leafFetch,
						beforeSend: () => {
							const r = runAtSendCheck();
							if (!r.ok) {
								takeBack();
								attempt.refused = r.reason;
								attempt.refusedStop = r.stop;
							}
							return r;
						},
					})
				: undefined;
		const respGuard =
			!guarded && elig?.mode === "unpinned_responses"
				? this.keeperPin!.prepareResponses(checkedFetch, (ev) => {
						if (this.state.sessionId !== originSessionId || ev.kind === "unattributed") return;
						attempt.respUpstreams = this.routes.applyKeeperOutcome(ev).upstreams;
						ifSessionAlive(() => this.clock.showData(ctx));
					})
				: undefined;
		const sendFetch = guarded?.fetch ?? respGuard?.fetch ?? checkedFetch;

		void (async () => {
			let response: AssistantMessage | undefined;
			let error: string | undefined;
			const beforeSeq = this.routes.order;
			try {
				response = await dispatchStream(
					approved.quote,
					ctx.modelRegistry,
					request.model,
					{ messages: convertToLlm(request.transcript) },
					{
						reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
						maxTokens: 1,
						maxRetries: 0,
						...({ disableContinuation: true } as object),
						sessionId: ctx.sessionManager.getSessionId(),
						signal: controller.signal,
						onPayload: (params: unknown) => {
							if (attempt.out) throw new KeeperPinError("permit_reused", "guarded keeper refresh already sent");
							const built = warmPayload(params, sent);
							const payload = "payload" in built ? built.payload : undefined;
							let verdict: GateVerdict;
							try {
								verdict = this.lastGate(
									ctx,
									p,
									controller.signal,
									request.model.api,
									payload,
									"reason" in built ? built.reason : undefined,
								);
							} catch {
								verdict = { refuse: "the session ended before the refresh went out" };
							}
							if ("hold" in verdict) {
								if (verdict.hold === "busy") attempt.held = true;
								if (verdict.hold === "settling") attempt.settling = true;
								if (verdict.hold === "out") attempt.waitingOut = true;
								if (verdict.hold === "late") attempt.late = true;
								throw new Error(verdict.reason);
							}
							if ("refuse" in verdict) {
								attempt.refused = verdict.refuse;
								attempt.refusedEnded = verdict.ended;
								attempt.refusedStop = verdict.stop;
								throw new Error(verdict.refuse);
							}
							attempt.passedFor = verdict.sendBy;
							attempt.builtPayload = payload;
							goesOut();
							return payload;
						},
						...(guarded ? { onProviderStreamEvent: guarded.onProviderStreamEvent } : {}),
						fetch: sendFetch,
					},
				).result();
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			} finally {
				guarded?.release();
				respGuard?.release();
				decorated?.release();
			}
			open.delete(refreshId);
			if (open.size === 0 && this.state.misses.inFlight.get(p.fixed.model) === open)
				this.state.misses.inFlight.delete(p.fixed.model);
			if (this.state.warming === controller) this.state.warming = undefined;
			const sameSession = this.state.sessionId === originSessionId;
			const pinFail = describeGuardedFailure(guarded?.outcome(), "refresh");
			if (pinFail?.kind === "zero_cost") {
				if (attempt.out) takeBack();
				attempt.refused = pinFail.reason;
				attempt.refusedStop = "unable";
			} else if (pinFail) {
				error = pinFail.reason;
				if (pinFail.kind === "redirect" && sameSession) this.state.paidHalted = pinFail.reason;
			}
			const used0 = response?.usage;
			const reportedPrompt = used0 ? used0.input + used0.cacheRead + used0.cacheWrite : 0;
			const billed = attempt.out && used0 !== undefined && reportedPrompt + used0.output > 0;
			const seconds = (Date.now() - started) / 1000;
			const aborted = controller.signal.aborted || response?.stopReason === "aborted";
			const baseFailed =
				!aborted &&
				!attempt.held &&
				!attempt.settling &&
				!attempt.waitingOut &&
				!attempt.refused &&
				!attempt.late &&
				(!response || response.stopReason === "error");
			const respUnattr = this.gate.checkKeeperOutcome(
				"refresh",
				request.model,
				respGuard,
				billed,
				!aborted && !baseFailed,
				sameSession,
				response?.stopReason,
			);
			if (respUnattr && sameSession) ifSessionAlive(() => this.clock.showData(ctx));
			const respOut = respGuard?.outcome();
			const paid = respGuard
				? respOut?.kind === "attributed"
					? { receipt: respOut.receipt, upstreams: attempt.respUpstreams }
					: undefined
				: this.routes.paidOutcomeSince(request.model, beforeSeq);
			const fell =
				!respUnattr && attempt.out && reportedPrompt > 0 && used0
					? this.gate.fellToFallback("refresh", attempt.sentQuote, request.model, paid?.upstreams, sameSession)
					: undefined;
			const bypassed = attempt.out && !attempt.checkedAtSend && billed;
			if (bypassed && sameSession) this.state.paidHalted = BYPASSED_SEND;
			const booked = !attempt.out
				? 0
				: billed && !respUnattr
					? this.gate.ledger("refresh", ctx, request.model, used0, request, paid?.upstreams, paid?.receipt)
					: null;
			if (booked === null) spending.unknown = true;
			else if (booked) spending.spent += booked.total;
			if (attempt.out && used0 && used0.cacheWrite > 0) spending.written += used0.cacheWrite;
			const tierMoved =
				!respUnattr &&
				attempt.out &&
				reportedPrompt > 0 &&
				!this.gate.priceHoldsAt(ctx, request, attempt.sentQuote, reportedPrompt, paid?.upstreams);
			const usage = billed ? traceUsage(used0, booked === null ? null : booked ? booked.total : 0) : undefined;
			const receiptCheck =
				guarded &&
				attempt.out &&
				!aborted &&
				!attempt.held &&
				!attempt.settling &&
				!attempt.waitingOut &&
				!attempt.refused &&
				!attempt.late &&
				!baseFailed &&
				!pinFail
					? guarded.verifyReceipt(response, aborted)
					: undefined;
			const unconfirmed =
				(receiptCheck !== undefined && !receiptCheck.ok) ||
				(pinFail !== undefined && pinFail.kind !== "zero_cost") ||
				respUnattr !== undefined;
			if (receiptCheck && !receiptCheck.ok) {
				error = receiptCheck.reason;
				if (sameSession) this.state.paidHalted = receiptCheck.reason;
			} else if (respUnattr) error = respUnattr;
			const failed =
				!aborted &&
				!attempt.held &&
				!attempt.settling &&
				!attempt.waitingOut &&
				!attempt.refused &&
				!attempt.late &&
				(baseFailed || unconfirmed);
			const failure = error ?? response?.errorMessage ?? "the request failed";
			const reached = () =>
				attempt.out && budgetReached(budget, spending)
					? this.clock.endWarm(p, "budget", this.clock.budgetReason(p, false))
					: undefined;
			const share = attempt.out && used0 && reportedPrompt > 0 ? used0.cacheRead / reportedPrompt : undefined;
			const verdict = unconfirmed
				? undefined
				: share === undefined
					? undefined
					: share < MIN_WARM_CACHED_SHARE
						? "miss"
						: "hit";
			const missReason = `the refresh read only ${Math.floor(100 * (share ?? 0))}% from the cache, so it wrote the context again`;
			const unreported = attempt.out && verdict === undefined && !aborted && !failed;
			const fellBack = verdict
				? this.state.recordRefresh(p.fixed.model, verdict, started)
				: unreported
					? this.state.recordRefresh(p.fixed.model, "unreported", started)
					: false;
			let ended: ReturnType<ClockView["endWarm"]> | Partial<Handed> | undefined;
			if (attempt.out && used0) p.clock.wrote(written(used0, paid?.receipt));
			if (attempt.out) {
				ended = verdict === "miss" ? undefined : reached();
				const why: [WarmStop, string] | undefined =
					verdict === "hit"
						? undefined
						: verdict === "miss"
							? ["missed", failed ? `${missReason} before it failed: ${failure}` : missReason]
							: failed
								? ["failed", failure]
								: ["unknown", aborted ? NO_USAGE_CANCELLED : NO_USAGE];
				const before = p.warm;
				const settled = settle(
					p.warm,
					refreshId,
					why ? { hit: false, stop: why[0], reason: why[1] } : { hit: true },
				);
				p.warm = settled.state;
				if (settled.hitSentAt !== undefined) p.clock.hit(settled.hitSentAt);
				if (!ended && why && p.warm !== before) ended = { stop: why[0], reason: why[1] };
				if (!ended && fell) ended = this.clock.endWarm(p, "unable", fell.reason);
				if (!ended && bypassed) ended = this.clock.endWarm(p, "unable", BYPASSED_SEND);
				if (!ended && tierMoved) {
					const reason = `the refresh's size (${formatTokens(reportedPrompt)}) is not at the price it was quoted at (a price by size, service tier or date), so the next one's price is not known before it leaves`;
					if (sameSession) this.state.paidHalted = reason;
					ended = this.clock.endWarm(p, "unable", reason);
				}
			} else if (attempt.refused)
				ended = attempt.refusedEnded ?? this.clock.endWarm(p, attempt.refusedStop ?? "unable", attempt.refused);
			else if (failed) ended = this.clock.endWarm(p, "failed", failure);
			let after: CacheView | undefined;
			ifSessionAlive(() => {
				after = this.clock.look(ctx, {}, (handed) => (ended = { ...ended, ...handed }));
			});
			if (fell && ended) ended = { ...ended, reason: fell.reason };
			if (
				!attempt.out &&
				(aborted || attempt.held || attempt.settling || attempt.waitingOut) &&
				p.doneFor === expiresAt
			)
				p.doneFor = undefined;
			const fallback = fellBack ? { leftToPi: this.state.fallbackLine(p.fixed.model, started) } : {};
			const sentAs = attempt.out ? { refresh: attempt.refreshNo, ...(verdict ? { verdict } : {}) } : {};
			const sayFellBack = () => {
				if (fellBack)
					this.state.say(ctx, {
						level: "warning",
						text: `Two refreshes in a row without a hit for ${p.fixed.model} (${withoutHit(this.state.misses.fallbackKinds.get(p.fixed.model))}), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`,
					});
			};
			if (aborted) {
				if (!attempt.out) return;
				ifSessionAlive(() => {
					this.state.trace(ctx, {
						...base,
						action: "cancelled",
						seconds,
						...ended,
						reason: "a new request or a change of session cancelled it",
						usage,
						budget: this.clock.budgetRecord(p),
						...fallback,
						...sentAs,
					});
					sayFellBack();
					if (verdict === "hit" && sameSession && this.state.period === p && !this.state.running && ctx.isIdle())
						this.state.restartTimer(ctx);
				});
				return;
			}
			ifSessionAlive(() => {
				if (attempt.waitingOut) {
					// waits for settlement
				} else if (attempt.settling) {
					if (p.busyFor !== expiresAt)
						this.state.trace(ctx, {
							...base,
							action: "skip",
							seconds,
							hold: "settling",
							reason: SETTLING_REASON,
						});
					p.busyFor = expiresAt;
				} else if (attempt.held) {
					if (p.busyFor !== expiresAt)
						this.state.trace(ctx, {
							...base,
							action: "skip",
							seconds,
							hold: "busy",
							reason:
								"Pi got busy or a message was queued while the refresh was being prepared, so it was withheld; tried again until the last safe moment",
						});
					p.busyFor = expiresAt;
				} else if (attempt.refused) {
					this.state.trace(ctx, {
						...base,
						action: "skip",
						seconds,
						...ended,
						reason: attempt.refused,
						budget: this.clock.budgetRecord(p),
					});
				} else if (attempt.late) {
					this.state.trace(ctx, {
						...base,
						action: "skip",
						seconds,
						hold: "late",
						reason: "too late: the cache was about to expire before the refresh went out, so it was not sent",
					});
				} else if (failed) {
					this.state.trace(ctx, {
						...base,
						action: "failed",
						seconds,
						...ended,
						reason: failure,
						usage,
						budget: this.clock.budgetRecord(p),
						...fallback,
						...sentAs,
					});
					sayFellBack();
				} else {
					const until = after?.sendBy;
					const limit =
						!ended && until !== undefined && !wantsWarm(until, p.idleSince, this.state.warmMinutes())
							? this.clock.endWarm(p, "limit", this.clock.limitReason())
							: undefined;
					this.state.trace(ctx, {
						...base,
						action: verdict === "miss" ? "missed" : "warm",
						seconds,
						...(ended ?? limit),
						usage,
						budget: this.clock.budgetRecord(p),
						...fallback,
						...sentAs,
					});
					sayFellBack();
				}
				this.clock.syncKeeperActive();
				if (sameSession && ctx.isIdle()) this.state.restartTimer(ctx);
			});
		})();
	};
}
