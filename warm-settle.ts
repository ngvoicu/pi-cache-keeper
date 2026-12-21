/**
 * A keep-warm refresh in flight and settled: booking it as out (`goesOut`) or taking it back (`takeBack`), and
 * once its answer is in (`settleRefresh`), classifying it as a hit, a miss or a failure, booking what it cost,
 * moving the period on, and reporting it in the trace and the transcript.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { responseBilling } from "./billing-watch.ts";
import type { CacheView } from "./cache-clock.ts";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import type { Quote } from "./dispatch.ts";
import { cachedPercent, formatTokens } from "./format.ts";
import { budgetReached, MIN_WARM_CACHED_SHARE, refreshOutputOverrun, wantsWarm } from "./keep-warm.ts";
import { describeGuardedFailure, type GuardedDispatchHandle, type KeeperPinController } from "./keeper-pin.ts";
import { written } from "./lifetime-evidence.ts";
import type { OwnedPeriod } from "./model-view.ts";
import type { PaidGate } from "./paid-gate.ts";
import {
	BYPASSED_SEND,
	ifSessionAlive,
	NO_USAGE,
	NO_USAGE_CANCELLED,
	SETTLING_REASON,
	traceUsage,
	withoutHit,
	type CapturedRequest,
	type Handed,
	type KeeperState,
	type QuoteAsk,
	type WarmPeriod,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import type { WarmStop } from "./trace.ts";
import { leave, settle } from "./warm-period.ts";

/**
 * One refresh from its quote to its settlement: whether it went out and under which quote, why it was held or refused,
 * what passed the last gate, and the upstreams a responses guard named.
 */
export type RefreshAttempt = {
	sentQuote: Quote;
	out: boolean;
	late: boolean;
	held: boolean;
	settling: boolean;
	waitingOut: boolean;
	refused: string | undefined;
	refusedEnded: Handed | undefined;
	refusedStop: WarmStop | undefined;
	refreshNumber: number;
	passedFor: number | undefined;
	checkedAtSend: boolean;
	builtPayload: Payload | undefined;
	leftFrom: { before: WarmPeriod["warm"]; after: WarmPeriod["warm"] } | undefined;
	responsesUpstreams: QuoteAsk["served"];
};

/** What the settlement uses of the warm runner: the keeper's state, its routes, the paid gate and the clock. */
export interface WarmRunnerParts {
	readonly state: KeeperState;
	readonly routes: RouteReader;
	readonly gate: PaidGate;
	readonly clock: ClockView;
}

/** What keepWarm fixed for one refresh before it left: its period, request and trace base, and when the cache was to be sent by. */
export interface RefreshRun {
	readonly period: OwnedPeriod;
	readonly request: CapturedRequest;
	readonly traceBase: ReturnType<ClockView["warmBase"]>;
	/** The cache's send-by time the refresh is for, as keepWarm read it from the clock. */
	readonly sendBy: number;
	readonly refreshId: number;
	readonly open: Map<number, number>;
	readonly started: number;
	readonly controller: AbortController;
	readonly originSessionId: string | undefined;
}

/** What came back from dispatching a refresh, and the guards it went out through. */
export interface Dispatched {
	readonly response: AssistantMessage | undefined;
	readonly error: string | undefined;
	readonly orderBefore: number;
	readonly guarded: GuardedDispatchHandle | undefined;
	readonly responsesGuard: ReturnType<KeeperPinController["prepareResponses"]> | undefined;
}

/** What a refresh booked: nothing (0) when it did not go out, its estimate, or null when its cost is unknown. */
type Booked = ReturnType<PaidGate["ledger"]> | 0;

/** A refresh's booked cost as the trace shows it: null when unknown, else the total (0 when it did not go out). */
function bookedTotal(booked: Booked): number | null {
	if (booked === null) return null;
	if (booked === 0) return 0;
	return booked.total;
}

export function goesOut(runner: WarmRunnerParts, run: RefreshRun, attempt: RefreshAttempt): void {
	const { period, refreshId, open } = run;
	const { spending } = period;
	attempt.out = true;
	const before = period.warm;
	period.warm = leave(period.warm, refreshId, Date.now());
	attempt.leftFrom = { before, after: period.warm };
	open.set(refreshId, Date.now());
	runner.state.misses.inFlight.set(period.fixed.model, open);
	spending.refreshes += 1;
	attempt.refreshNumber = spending.refreshes;
}

export function takeBack(runner: WarmRunnerParts, run: RefreshRun, attempt: RefreshAttempt): void {
	const { period, refreshId, open } = run;
	const { spending } = period;
	attempt.out = false;
	if (attempt.leftFrom && period.warm === attempt.leftFrom.after) period.warm = attempt.leftFrom.before;
	open.delete(refreshId);
	if (open.size === 0 && runner.state.misses.inFlight.get(period.fixed.model) === open)
		runner.state.misses.inFlight.delete(period.fixed.model);
	spending.refreshes -= 1;
	attempt.refreshNumber = 0;
}

export function settleRefresh(
	runner: WarmRunnerParts,
	ctx: ExtensionContext,
	run: RefreshRun,
	attempt: RefreshAttempt,
	dispatched: Dispatched,
): void {
	const { period, request, traceBase, sendBy, refreshId, open, started, controller, originSessionId } = run;
	const { response, orderBefore, guarded, responsesGuard } = dispatched;
	let { error } = dispatched;
	const { budget, spending } = period;
	open.delete(refreshId);
	if (open.size === 0 && runner.state.misses.inFlight.get(period.fixed.model) === open)
		runner.state.misses.inFlight.delete(period.fixed.model);
	if (runner.state.warming === controller) runner.state.warming = undefined;
	const sameSession = runner.state.sessionId === originSessionId;
	const pinFailure = describeGuardedFailure(guarded?.outcome(), "refresh");
	if (pinFailure?.kind === "zero_cost") {
		if (attempt.out) takeBack(runner, run, attempt);
		attempt.refused = pinFailure.reason;
		attempt.refusedStop = "unable";
	} else if (pinFailure) {
		error = pinFailure.reason;
		if (pinFailure.kind === "redirect" && sameSession) runner.state.paidHalted = pinFailure.reason;
	}
	const reportedUsage = response?.usage;
	const reportedPrompt = reportedUsage ? reportedUsage.input + reportedUsage.cacheRead + reportedUsage.cacheWrite : 0;
	const billed = attempt.out && reportedUsage !== undefined && reportedPrompt + reportedUsage.output > 0;
	const seconds = (Date.now() - started) / 1000;
	const aborted = controller.signal.aborted || response?.stopReason === "aborted";
	const withheld = attempt.held || attempt.settling || attempt.waitingOut || Boolean(attempt.refused) || attempt.late;
	const baseFailed = !aborted && !withheld && (!response || response.stopReason === "error");
	const tracked = responsesGuard ?? guarded?.tracked;
	const unattributed = runner.gate.checkKeeperOutcome(
		"refresh",
		request.model,
		tracked,
		billed,
		!aborted && !baseFailed,
		sameSession,
		response?.stopReason,
	);
	if (unattributed && sameSession) ifSessionAlive(() => runner.clock.showData(ctx));
	const keeperOutcome = tracked?.outcome();
	const attributed =
		keeperOutcome?.kind === "attributed"
			? { receipt: keeperOutcome.receipt, upstreams: attempt.responsesUpstreams }
			: undefined;
	const paid = tracked ? attributed : runner.routes.answers.paidOutcomeSince(request.model, orderBefore);
	const fallbackAnswer =
		!unattributed && attempt.out && reportedPrompt > 0 && reportedUsage
			? runner.gate.fellToFallback("refresh", attempt.sentQuote, request.model, paid?.upstreams, sameSession)
			: undefined;
	const bypassed = attempt.out && !attempt.checkedAtSend && billed;
	if (bypassed && sameSession) runner.state.paidHalted = BYPASSED_SEND;
	let booked: Booked = 0;
	if (attempt.out) {
		booked =
			billed && !unattributed
				? runner.gate.ledger(
						"refresh",
						ctx,
						request.model,
						reportedUsage,
						request,
						paid?.upstreams,
						paid?.receipt,
						attempt.sentQuote,
					)
				: null;
	}
	if (booked === null) spending.unknown = true;
	else if (booked) spending.spent += booked.total;
	if (attempt.out && reportedUsage && reportedUsage.cacheWrite > 0) spending.written += reportedUsage.cacheWrite;
	const tierMoved =
		!unattributed &&
		attempt.out &&
		reportedPrompt > 0 &&
		!runner.gate.priceHoldsAt(ctx, request, attempt.sentQuote, reportedPrompt, paid?.upstreams);
	const tracedUsage = billed ? traceUsage(reportedUsage, bookedTotal(booked)) : undefined;
	const { sentQuote } = attempt;
	const billing = {
		billing: responseBilling({
			stamped: guarded?.outcome().receipt,
			read: (served) => runner.routes.readFor(request.model, served, { request }),
			served: paid?.upstreams ?? runner.routes.answers.answeredFor(request.model),
			receipt: paid?.receipt,
			quote: sentQuote,
			period: attempt.out ? period : undefined,
		}),
	};
	// Noted as the response told it; a change noted before the send would have refused it.
	const billingChanged = attempt.out ? period.billing?.changed : undefined;
	const receiptCheck =
		guarded && attempt.out && !aborted && !withheld && !baseFailed && !pinFailure
			? guarded.verifyReceipt(response, aborted)
			: undefined;
	const unconfirmed =
		(receiptCheck !== undefined && !receiptCheck.ok) ||
		(pinFailure !== undefined && pinFailure.kind !== "zero_cost") ||
		unattributed !== undefined;
	if (receiptCheck && !receiptCheck.ok) {
		error = receiptCheck.reason;
		if (sameSession) runner.state.paidHalted = receiptCheck.reason;
	} else if (unattributed) error = unattributed;
	const failed = !aborted && !withheld && (baseFailed || unconfirmed);
	const failure = error ?? response?.errorMessage ?? "the request failed";
	const endIfBudgetReached = () =>
		attempt.out && budgetReached(budget, spending)
			? runner.clock.endWarm(period, "budget", runner.clock.budgetReason(period, false))
			: undefined;
	const cachedShare =
		attempt.out && reportedUsage && reportedPrompt > 0 ? reportedUsage.cacheRead / reportedPrompt : undefined;
	let verdict: "hit" | "miss" | undefined;
	if (!unconfirmed && cachedShare !== undefined) verdict = cachedShare < MIN_WARM_CACHED_SHARE ? "miss" : "hit";
	const readPercent =
		reportedUsage && reportedPrompt > 0 ? cachedPercent(reportedUsage.cacheRead, reportedPrompt) : "0%";
	const missReason = `the refresh read only ${readPercent} from the cache, so it wrote the context again`;
	const unreported = attempt.out && verdict === undefined && !aborted && !failed;
	let leftToPi = false;
	if (verdict) leftToPi = runner.state.recordRefresh(period.fixed.model, verdict, started);
	else if (unreported) leftToPi = runner.state.recordRefresh(period.fixed.model, "unreported", started);
	let ended: ReturnType<ClockView["endWarm"]> | Partial<Handed> | undefined;
	if (attempt.out && reportedUsage) period.clock.wrote(written(reportedUsage, paid?.receipt));
	if (attempt.out) {
		// A change of billing ends warming before anything else: no further refresh is sent on a billing not agreed to.
		ended = billingChanged
			? runner.clock.endWarm(period, "billing", billingChanged)
			: verdict === "miss"
				? undefined
				: endIfBudgetReached();
		let notHit: [WarmStop, string] | undefined;
		if (verdict === "miss") notHit = ["missed", failed ? `${missReason} before it failed: ${failure}` : missReason];
		else if (verdict === undefined && failed) notHit = ["failed", failure];
		else if (verdict === undefined) notHit = ["unknown", aborted ? NO_USAGE_CANCELLED : NO_USAGE];
		const before = period.warm;
		const settled = settle(
			period.warm,
			refreshId,
			notHit ? { hit: false, stop: notHit[0], reason: notHit[1] } : { hit: true },
		);
		period.warm = settled.state;
		if (settled.hitSentAt !== undefined) period.clock.hit(settled.hitSentAt);
		if (!ended && notHit && period.warm !== before) ended = { stop: notHit[0], reason: notHit[1] };
		if (!ended && fallbackAnswer) ended = runner.clock.endWarm(period, "unable", fallbackAnswer.reason);
		if (!ended && bypassed) ended = runner.clock.endWarm(period, "unable", BYPASSED_SEND);
		if (!ended && tierMoved) {
			const reason = `the refresh's size (${formatTokens(reportedPrompt)}) is not at the price it was quoted at (a price by size, service tier or date), so the next one's price is not known before it leaves`;
			if (sameSession) runner.state.paidHalted = reason;
			ended = runner.clock.endWarm(period, "unable", reason);
		}
		const overrun = reportedUsage && refreshOutputOverrun(request.model.api, reportedUsage.output);
		if (!ended && overrun) ended = runner.clock.endWarm(period, "unable", overrun);
	} else if (attempt.refused)
		ended = attempt.refusedEnded ?? runner.clock.endWarm(period, attempt.refusedStop ?? "unable", attempt.refused);
	else if (failed) ended = runner.clock.endWarm(period, "failed", failure);
	let viewAfter: CacheView | undefined;
	ifSessionAlive(() => {
		viewAfter = runner.clock.look(ctx, {}, (handed) => (ended = { ...ended, ...handed }));
	});
	if (fallbackAnswer && ended) ended = { ...ended, reason: fallbackAnswer.reason };
	if (!attempt.out && (aborted || attempt.held || attempt.settling || attempt.waitingOut) && period.doneFor === sendBy)
		period.doneFor = undefined;
	const leftToPiRecord = leftToPi ? { leftToPi: runner.state.fallbackLine(period.fixed.model, started) } : {};
	const sentAs = attempt.out ? { refresh: attempt.refreshNumber, ...(verdict ? { verdict } : {}) } : {};
	const sayLeftToPi = () => {
		if (leftToPi)
			runner.state.say(ctx, {
				level: "warning",
				text: `Two refreshes in a row without a hit for ${period.fixed.model} (${withoutHit(runner.state.misses.fallbackKinds.get(period.fixed.model))}), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`,
			});
	};
	if (aborted) {
		if (!attempt.out) return;
		ifSessionAlive(() => {
			runner.state.trace(ctx, {
				...traceBase,
				action: "cancelled",
				seconds,
				...ended,
				reason: "a new request or a change of session cancelled it",
				usage: tracedUsage,
				...billing,
				budget: runner.clock.budgetRecord(period),
				...leftToPiRecord,
				...sentAs,
			});
			sayLeftToPi();
			if (
				verdict === "hit" &&
				sameSession &&
				runner.state.period === period &&
				!runner.state.running &&
				ctx.isIdle()
			)
				runner.state.restartTimer(ctx);
		});
		return;
	}
	ifSessionAlive(() => {
		if (attempt.waitingOut) {
			// waits for settlement
		} else if (attempt.settling) {
			if (period.busyFor !== sendBy)
				runner.state.trace(ctx, {
					...traceBase,
					action: "skip",
					seconds,
					hold: "settling",
					reason: SETTLING_REASON,
				});
			period.busyFor = sendBy;
		} else if (attempt.held) {
			if (period.busyFor !== sendBy)
				runner.state.trace(ctx, {
					...traceBase,
					action: "skip",
					seconds,
					hold: "busy",
					reason:
						"Pi got busy or a message was queued while the refresh was being prepared, so it was withheld; tried again until the last safe moment",
				});
			period.busyFor = sendBy;
		} else if (attempt.refused) {
			runner.state.trace(ctx, {
				...traceBase,
				action: "skip",
				seconds,
				...ended,
				reason: attempt.refused,
				budget: runner.clock.budgetRecord(period),
			});
		} else if (attempt.late) {
			runner.state.trace(ctx, {
				...traceBase,
				action: "skip",
				seconds,
				hold: "late",
				reason: "too late: the cache was about to expire before the refresh went out, so it was not sent",
			});
		} else if (failed) {
			runner.state.trace(ctx, {
				...traceBase,
				action: "failed",
				seconds,
				...ended,
				reason: failure,
				usage: tracedUsage,
				...billing,
				budget: runner.clock.budgetRecord(period),
				...leftToPiRecord,
				...sentAs,
			});
			sayLeftToPi();
		} else {
			const nextSendBy = viewAfter?.sendBy;
			const limitEnded =
				!ended && nextSendBy !== undefined && !wantsWarm(nextSendBy, period.idleSince, runner.state.warmMinutes())
					? runner.clock.endWarm(period, "limit", runner.clock.limitReason())
					: undefined;
			runner.state.trace(ctx, {
				...traceBase,
				action: verdict === "miss" ? "missed" : "warm",
				seconds,
				...(ended ?? limitEnded),
				usage: tracedUsage,
				...billing,
				budget: runner.clock.budgetRecord(period),
				...leftToPiRecord,
				...sentAs,
			});
			sayLeftToPi();
		}
		if (sameSession && ctx.isIdle()) runner.state.restartTimer(ctx);
	});
}
