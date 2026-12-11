/**
 * Keep-warm's refresh (`keepWarm`): the pre-flight that decides a refresh is due, its quote, the check at send and the
 * checked replay dispatch. The last gate and the send check are in warm-gate.ts; booking and settling the refresh, in
 * warm-settle.ts.
 *
 * Exposes `FetchDecorator` so `keeper-pin.ts` can plug guarded
 * `POST /v1/provimux/keeper/messages` routing directly in via `bridge.registerKeeperFetch`
 * without modifying `index.ts` or rewriting `bridge-client.ts`.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import { REFUSED, type Quote } from "./dispatch.ts";
import { gateAllows, payloadThinking, wantsWarm, warmLeadMs, warmPayload } from "./keep-warm.ts";
import { KeeperPinError, type GuardedDispatchHandle, type KeeperPinController } from "./keeper-pin.ts";
import { dispatchStream, type PaidGate } from "./paid-gate.ts";
import { EXPIRY_LEAD_MS, ifSessionAlive, SETTLING_REASON, type KeeperState, type QuoteAsk } from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import type { TimerContext, WarmStop } from "./trace.ts";
import { lastGate, sendCheck, type GateVerdict } from "./warm-gate.ts";
import { startIdlePeriod } from "./warm-ownership.ts";
import { mayLeave } from "./warm-period.ts";
import {
	goesOut,
	settleRefresh,
	takeBack,
	type RefreshAttempt,
	type RefreshRun,
	type WarmRunnerParts,
} from "./warm-settle.ts";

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
	private readonly parts: WarmRunnerParts;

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
		this.parts = { state, routes, gate, clock };
	}

	goIdle = (ctx: ExtensionContext, fresh = false): void => {
		startIdlePeriod(this.state, this.routes, this.gate, ctx, fresh);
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
		const { spending } = p;
		const controller = new AbortController();
		this.state.warming = controller;
		const refreshId = ++this.state.profile.nextRefreshId;
		const open = this.state.misses.inFlight.get(p.fixed.model) ?? new Map<number, number>();
		const started = Date.now();
		const thinkingLevel = payloadThinking(request.model.api, sent);
		const originSessionId = this.state.sessionId;
		const run: RefreshRun = {
			period: p,
			request,
			base,
			sendBy: expiresAt,
			refreshId,
			open,
			started,
			controller,
			originSessionId,
		};
		const runAtSendCheck = (): { ok: true; quote: Quote } | { ok: false; reason: string; stop?: WarmStop } => {
			if (attempt.passedFor === undefined || !attempt.out || attempt.checkedAtSend)
				return { ok: true, quote: attempt.sentQuote };
			attempt.checkedAtSend = true;
			let last: ReturnType<typeof sendCheck>;
			try {
				last = sendCheck(this.parts, p, attempt.passedFor);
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
			takeBack(this.parts, run, attempt);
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
								takeBack(this.parts, run, attempt);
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
								verdict = lastGate(
									this.parts,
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
							goesOut(this.parts, run, attempt);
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
			settleRefresh(this.parts, ctx, run, attempt, { response, error, beforeSeq, guarded, respGuard });
		})();
	};
}
