/**
 * Keep-warm's refresh (`keepWarm`): the pre-flight that decides a refresh is due, its quote, the check at send and the
 * checked replay dispatch. The last gate and the send check are in warm-gate.ts; booking and settling the refresh, in
 * warm-settle.ts.
 *
 * Exposes `FetchDecorator` so `keeper-pin.ts` can plug guarded
 * `POST /v1/provimux/keeper/{messages,responses}` routing directly in via `bridge.registerKeeperFetch`
 * without modifying `index.ts` or rewriting `bridge-client.ts`.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDirectCodexSseApi } from "./adapters.ts";
import { isBillingChange } from "./billing-watch.ts";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import { CODEX_REFUSED, type KeeperCodexHandle } from "./codex-sse.ts";
import { REFUSED, type Quote } from "./dispatch.ts";
import { gateAllows, payloadThinking, wantsWarm, warmLeadMs, warmPayload } from "./keep-warm.ts";
import type { KeeperTurnOutcome } from "./bridge-client.ts";
import {
	isGuarded,
	KeeperPinError,
	onlyPinned,
	PERMIT_NOT_TAKEN,
	type GuardedDispatchHandle,
	type KeeperPinController,
} from "./keeper-pin.ts";
import { decodeSyncBody } from "./keeper-pin-request.ts";
import { azureSendRefusal, fetchWithoutRedirect } from "./azure-billing.ts";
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

/** Why warming ends on a refusal: the budget, a change of billing, or a request that can't be re-sent. */
const stopOf = (reason: string): WarmStop =>
	reason === REFUSED.budget ? "budget" : isBillingChange(reason) ? "billing" : "unable";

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
		const period = this.state.period;
		if (!this.clock.owns(period) || !mayLeave(period.warm) || this.state.running) return;
		const view = this.clock.look(ctx);
		if (period.ended || view.sendBy === undefined || !view.lifetime) return;
		const sendBy: number = view.sendBy;
		if (period.doneFor === sendBy || !wantsWarm(sendBy, period.idleSince, this.state.warmMinutes())) return;
		const traceBase = this.clock.warmBase(ctx, period, sendBy, timer);
		const lastSafe = sendBy - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2);
		if (Date.now() > lastSafe) {
			period.doneFor = sendBy;
			this.state.trace(ctx, {
				...traceBase,
				action: "skip",
				hold: "late",
				reason:
					"too late: less than half the warm lead is left before the cache expires, so a refresh would likely arrive after it",
			});
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			if (period.busyFor !== sendBy)
				this.state.trace(ctx, {
					...traceBase,
					action: "skip",
					hold: "busy",
					reason: "Pi is busy or has queued messages; tried again until the last safe moment",
				});
			period.busyFor = sendBy;
			return;
		}
		if (this.state.unsettled(period.fixed.model)) {
			if (period.busyFor !== sendBy)
				this.state.trace(ctx, { ...traceBase, action: "skip", hold: "settling", reason: SETTLING_REASON });
			period.busyFor = sendBy;
			return;
		}
		const requestPath = this.clock.checkRequestPath(ctx, ctx.sessionManager.getBranch(), ctx.model, period.request);
		if ("reason" in requestPath) {
			this.state.trace(ctx, {
				...traceBase,
				action: "skip",
				...this.clock.endWarm(period, "unable", requestPath.reason),
				budget: this.clock.budgetRecord(period),
			});
			return;
		}
		if (!gateAllows(period.budget, period.spending)) {
			this.state.trace(ctx, {
				...traceBase,
				action: "skip",
				...this.clock.endWarm(period, "budget", this.clock.budgetReason(period, true)),
				budget: this.clock.budgetRecord(period),
			});
			return;
		}
		const ask = (refreshes: number): QuoteAsk => ({
			model: requestPath.request.model,
			request: requestPath.request,
			size: period.quote?.size ?? 0,
			timed: true,
			...(period.quote
				? {
						expected: {
							entry: period.quote.entry,
							marker: period.quote.marker,
							region: period.quote.region,
							azureBindingKey: period.quote.azureBindingKey,
							adds: period.fixed.adds,
						},
					}
				: {}),
			budget: {
				refreshes,
				refreshLimit: period.budget.refreshLimit,
				written: period.spending.written,
				writeLimit: period.budget.writeLimit,
			},
		});
		const endOn = (reason: string) =>
			this.state.trace(ctx, {
				...traceBase,
				action: "skip",
				...this.clock.endWarm(period, stopOf(reason), reason),
				budget: this.clock.budgetRecord(period),
			});
		const approved = this.gate.quoteFor("refresh", ctx, ask(period.spending.refreshes));
		if (!approved.ok) return void endOn(approved.reason);
		period.doneFor = sendBy;
		const { request } = requestPath;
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
			refreshNumber: 0,
			passedFor: undefined,
			checkedAtSend: false,
			builtPayload: undefined,
			leftFrom: undefined,
			responsesUpstreams: undefined,
		};
		const sent = request.payload as Payload;
		const { spending } = period;
		const controller = new AbortController();
		this.state.warming = controller;
		const refreshId = ++this.state.profile.nextRefreshId;
		const open = this.state.misses.inFlight.get(period.fixed.model) ?? new Map<number, number>();
		const started = Date.now();
		const thinkingLevel = payloadThinking(request.model.api, sent);
		const originSessionId = this.state.sessionId;
		const run: RefreshRun = {
			period,
			request,
			traceBase,
			sendBy,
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
			let sendRefusal: ReturnType<typeof sendCheck>;
			try {
				sendRefusal = sendCheck(this.parts, ctx, period, attempt.passedFor);
			} catch {
				sendRefusal = { refuse: "the session ended before the refresh went out" };
			}
			if (sendRefusal) return { ok: false, reason: sendRefusal.refuse, stop: sendRefusal.stop };
			const atSend = this.gate.quoteFor("refresh", ctx, ask(spending.refreshes - 1));
			if (!atSend.ok) return { ok: false, reason: atSend.reason, stop: stopOf(atSend.reason) };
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
		const rejectSend = (refusal: { reason: string; stop?: WarmStop }) => {
			takeBack(this.parts, run, attempt);
			attempt.refused = refusal.reason;
			attempt.refusedStop = refusal.stop;
			return Promise.reject(new Error(refusal.reason));
		};
		const baseFetch: typeof fetch = (input, init) => {
			if (!approved.quote.azureBindingKey) return globalThis.fetch(input, init);
			const reason = azureSendRefusal(
				this.state.agentDir,
				request.model,
				approved.quote,
				input,
				decodeSyncBody(init?.body)?.parsed,
			);
			return reason ? rejectSend({ reason, stop: "unable" }) : fetchWithoutRedirect(input, init);
		};
		const decorated = this.decorateFetch?.(request.model, approved.quote, baseFetch);
		const leafFetch = decorated?.fetch ?? baseFetch;
		const checkedFetch: typeof fetch = (input, init) => {
			const checked = runAtSendCheck();
			return checked.ok ? leafFetch(input, init) : rejectSend(checked);
		};
		const eligibility = this.keeperPin?.eligibility(request.model);
		// The `keeper_paid` outcome of a Responses refresh, pinned or not: the account and entry that answered it.
		const onKeeperPaid = (keeperOutcome: KeeperTurnOutcome) => {
			if (this.state.sessionId !== originSessionId || keeperOutcome.kind === "unattributed") return;
			attempt.responsesUpstreams = this.routes.answers.applyKeeperOutcome(keeperOutcome).upstreams;
			ifSessionAlive(() => this.clock.showData(ctx));
		};
		const guarded: GuardedDispatchHandle | undefined =
			isGuarded(eligibility) && eligibility.ok
				? this.keeperPin!.prepareGuarded({
						model: request.model,
						sessionId: ctx.sessionManager.getSessionId(),
						baseFetch: leafFetch,
						beforeSend: () => {
							const checked = runAtSendCheck();
							if (!checked.ok) {
								takeBack(this.parts, run, attempt);
								attempt.refused = checked.reason;
								attempt.refusedStop = checked.stop;
							}
							return checked;
						},
						onKeeperOutcome: onKeeperPaid,
					})
				: undefined;
		const responsesGuard =
			!guarded && eligibility?.mode === "unpinned_responses"
				? this.keeperPin!.prepareResponses(checkedFetch, onKeeperPaid)
				: undefined;
		const isCodex = isDirectCodexSseApi(request.model.api);
		let codexGuard: KeeperCodexHandle | undefined;
		if (isCodex) {
			const prepared = this.state.codexSse.prepareKeeperSend(
				leafFetch,
				() => {
					const checked = runAtSendCheck();
					if (!checked.ok) {
						takeBack(this.parts, run, attempt);
						attempt.refused = checked.reason;
						attempt.refusedStop = checked.stop;
						return checked.reason;
					}
					return undefined;
				},
				request.model,
				ctx.sessionManager.getSessionId(),
				() => attempt.builtPayload,
			);
			if ("reason" in prepared) {
				endOn(prepared.reason);
				decorated?.release();
				return;
			}
			codexGuard = prepared;
		}
		const sendFetch = codexGuard?.fetch ?? guarded?.fetch ?? responsesGuard?.fetch ?? checkedFetch;
		// pi-provimux's own stream leaves only through a pinned permit it took (it then sends over HTTP, through that fetch).
		const notTaken = onlyPinned(request.model.api) && !guarded?.outcome().registered;

		void (async () => {
			let response: AssistantMessage | undefined;
			let error: string | undefined;
			const orderBefore = this.routes.answers.order;
			try {
				if (notTaken) {
					attempt.refused = PERMIT_NOT_TAKEN;
					attempt.refusedStop = "unable";
					throw new Error(PERMIT_NOT_TAKEN);
				}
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
							const built = warmPayload(request.model.api, params, sent);
							const payload = "payload" in built ? built.payload : undefined;
							let verdict: GateVerdict;
							try {
								verdict = lastGate(
									this.parts,
									ctx,
									period,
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
						...(codexGuard
							? { transport: "sse", onProviderStreamEvent: codexGuard.onProviderStreamEvent }
							: guarded
								? { onProviderStreamEvent: guarded.onProviderStreamEvent }
								: {}),
						fetch: sendFetch,
					},
				).result();
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
				if (codexGuard?.wasRedirected() && this.state.sessionId === originSessionId) {
					this.state.paidHalted = CODEX_REFUSED.redirected;
				}
			} finally {
				codexGuard?.release();
				guarded?.release();
				responsesGuard?.release();
				decorated?.release();
			}
			if (codexGuard && response && response.stopReason !== "error" && response.stopReason !== "aborted") {
				const codexErr = codexGuard.verifyTerminal(response);
				if (codexErr) {
					error = codexErr;
					response = undefined;
					if (this.state.sessionId === originSessionId) this.state.paidHalted = codexErr;
				}
			}
			settleRefresh(this.parts, ctx, run, attempt, { response, error, orderBefore, guarded, responsesGuard });
		})();
	};
}
