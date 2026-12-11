/**
 * A keep-warm refresh in flight and settled: booking it as out (`goesOut`) or taking it back (`takeBack`), and
 * once its answer is in (`settleRefresh`), classifying it as a hit, a miss or a failure, booking what it cost,
 * moving the period on, and reporting it in the trace and the transcript.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheView } from "./cache-clock.ts";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import type { Quote } from "./dispatch.ts";
import { formatTokens } from "./format.ts";
import { budgetReached, MIN_WARM_CACHED_SHARE, wantsWarm } from "./keep-warm.ts";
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
	refreshNo: number;
	passedFor: number | undefined;
	checkedAtSend: boolean;
	builtPayload: Payload | undefined;
	leftFrom: { before: WarmPeriod["warm"]; after: WarmPeriod["warm"] } | undefined;
	respUpstreams: QuoteAsk["served"];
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
	readonly base: ReturnType<ClockView["warmBase"]>;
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
	readonly beforeSeq: number;
	readonly guarded: GuardedDispatchHandle | undefined;
	readonly respGuard: ReturnType<KeeperPinController["prepareResponses"]> | undefined;
}

export function goesOut(runner: WarmRunnerParts, run: RefreshRun, attempt: RefreshAttempt): void {
	const { period: p, refreshId, open } = run;
	const { spending } = p;
	attempt.out = true;
	const before = p.warm;
	p.warm = leave(p.warm, refreshId, Date.now());
	attempt.leftFrom = { before, after: p.warm };
	open.set(refreshId, Date.now());
	runner.state.misses.inFlight.set(p.fixed.model, open);
	spending.refreshes += 1;
	attempt.refreshNo = spending.refreshes;
}

export function takeBack(runner: WarmRunnerParts, run: RefreshRun, attempt: RefreshAttempt): void {
	const { period: p, refreshId, open } = run;
	const { spending } = p;
	attempt.out = false;
	if (attempt.leftFrom && p.warm === attempt.leftFrom.after) p.warm = attempt.leftFrom.before;
	open.delete(refreshId);
	if (open.size === 0 && runner.state.misses.inFlight.get(p.fixed.model) === open)
		runner.state.misses.inFlight.delete(p.fixed.model);
	spending.refreshes -= 1;
	attempt.refreshNo = 0;
}

export function settleRefresh(
	runner: WarmRunnerParts,
	ctx: ExtensionContext,
	run: RefreshRun,
	attempt: RefreshAttempt,
	dispatched: Dispatched,
): void {
	const { period: p, request, base, sendBy: expiresAt, refreshId, open, started, controller, originSessionId } = run;
	const { response, beforeSeq, guarded, respGuard } = dispatched;
	let { error } = dispatched;
	const { budget, spending } = p;
	open.delete(refreshId);
	if (open.size === 0 && runner.state.misses.inFlight.get(p.fixed.model) === open)
		runner.state.misses.inFlight.delete(p.fixed.model);
	if (runner.state.warming === controller) runner.state.warming = undefined;
	const sameSession = runner.state.sessionId === originSessionId;
	const pinFail = describeGuardedFailure(guarded?.outcome(), "refresh");
	if (pinFail?.kind === "zero_cost") {
		if (attempt.out) takeBack(runner, run, attempt);
		attempt.refused = pinFail.reason;
		attempt.refusedStop = "unable";
	} else if (pinFail) {
		error = pinFail.reason;
		if (pinFail.kind === "redirect" && sameSession) runner.state.paidHalted = pinFail.reason;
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
	const respUnattr = runner.gate.checkKeeperOutcome(
		"refresh",
		request.model,
		respGuard,
		billed,
		!aborted && !baseFailed,
		sameSession,
		response?.stopReason,
	);
	if (respUnattr && sameSession) ifSessionAlive(() => runner.clock.showData(ctx));
	const respOut = respGuard?.outcome();
	const paid = respGuard
		? respOut?.kind === "attributed"
			? { receipt: respOut.receipt, upstreams: attempt.respUpstreams }
			: undefined
		: runner.routes.paidOutcomeSince(request.model, beforeSeq);
	const fell =
		!respUnattr && attempt.out && reportedPrompt > 0 && used0
			? runner.gate.fellToFallback("refresh", attempt.sentQuote, request.model, paid?.upstreams, sameSession)
			: undefined;
	const bypassed = attempt.out && !attempt.checkedAtSend && billed;
	if (bypassed && sameSession) runner.state.paidHalted = BYPASSED_SEND;
	const booked = !attempt.out
		? 0
		: billed && !respUnattr
			? runner.gate.ledger("refresh", ctx, request.model, used0, request, paid?.upstreams, paid?.receipt)
			: null;
	if (booked === null) spending.unknown = true;
	else if (booked) spending.spent += booked.total;
	if (attempt.out && used0 && used0.cacheWrite > 0) spending.written += used0.cacheWrite;
	const tierMoved =
		!respUnattr &&
		attempt.out &&
		reportedPrompt > 0 &&
		!runner.gate.priceHoldsAt(ctx, request, attempt.sentQuote, reportedPrompt, paid?.upstreams);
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
		if (sameSession) runner.state.paidHalted = receiptCheck.reason;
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
			? runner.clock.endWarm(p, "budget", runner.clock.budgetReason(p, false))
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
		? runner.state.recordRefresh(p.fixed.model, verdict, started)
		: unreported
			? runner.state.recordRefresh(p.fixed.model, "unreported", started)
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
		const settled = settle(p.warm, refreshId, why ? { hit: false, stop: why[0], reason: why[1] } : { hit: true });
		p.warm = settled.state;
		if (settled.hitSentAt !== undefined) p.clock.hit(settled.hitSentAt);
		if (!ended && why && p.warm !== before) ended = { stop: why[0], reason: why[1] };
		if (!ended && fell) ended = runner.clock.endWarm(p, "unable", fell.reason);
		if (!ended && bypassed) ended = runner.clock.endWarm(p, "unable", BYPASSED_SEND);
		if (!ended && tierMoved) {
			const reason = `the refresh's size (${formatTokens(reportedPrompt)}) is not at the price it was quoted at (a price by size, service tier or date), so the next one's price is not known before it leaves`;
			if (sameSession) runner.state.paidHalted = reason;
			ended = runner.clock.endWarm(p, "unable", reason);
		}
	} else if (attempt.refused)
		ended = attempt.refusedEnded ?? runner.clock.endWarm(p, attempt.refusedStop ?? "unable", attempt.refused);
	else if (failed) ended = runner.clock.endWarm(p, "failed", failure);
	let after: CacheView | undefined;
	ifSessionAlive(() => {
		after = runner.clock.look(ctx, {}, (handed) => (ended = { ...ended, ...handed }));
	});
	if (fell && ended) ended = { ...ended, reason: fell.reason };
	if (!attempt.out && (aborted || attempt.held || attempt.settling || attempt.waitingOut) && p.doneFor === expiresAt)
		p.doneFor = undefined;
	const fallback = fellBack ? { leftToPi: runner.state.fallbackLine(p.fixed.model, started) } : {};
	const sentAs = attempt.out ? { refresh: attempt.refreshNo, ...(verdict ? { verdict } : {}) } : {};
	const sayFellBack = () => {
		if (fellBack)
			runner.state.say(ctx, {
				level: "warning",
				text: `Two refreshes in a row without a hit for ${p.fixed.model} (${withoutHit(runner.state.misses.fallbackKinds.get(p.fixed.model))}), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`,
			});
	};
	if (aborted) {
		if (!attempt.out) return;
		ifSessionAlive(() => {
			runner.state.trace(ctx, {
				...base,
				action: "cancelled",
				seconds,
				...ended,
				reason: "a new request or a change of session cancelled it",
				usage,
				budget: runner.clock.budgetRecord(p),
				...fallback,
				...sentAs,
			});
			sayFellBack();
			if (verdict === "hit" && sameSession && runner.state.period === p && !runner.state.running && ctx.isIdle())
				runner.state.restartTimer(ctx);
		});
		return;
	}
	ifSessionAlive(() => {
		if (attempt.waitingOut) {
			// waits for settlement
		} else if (attempt.settling) {
			if (p.busyFor !== expiresAt)
				runner.state.trace(ctx, {
					...base,
					action: "skip",
					seconds,
					hold: "settling",
					reason: SETTLING_REASON,
				});
			p.busyFor = expiresAt;
		} else if (attempt.held) {
			if (p.busyFor !== expiresAt)
				runner.state.trace(ctx, {
					...base,
					action: "skip",
					seconds,
					hold: "busy",
					reason:
						"Pi got busy or a message was queued while the refresh was being prepared, so it was withheld; tried again until the last safe moment",
				});
			p.busyFor = expiresAt;
		} else if (attempt.refused) {
			runner.state.trace(ctx, {
				...base,
				action: "skip",
				seconds,
				...ended,
				reason: attempt.refused,
				budget: runner.clock.budgetRecord(p),
			});
		} else if (attempt.late) {
			runner.state.trace(ctx, {
				...base,
				action: "skip",
				seconds,
				hold: "late",
				reason: "too late: the cache was about to expire before the refresh went out, so it was not sent",
			});
		} else if (failed) {
			runner.state.trace(ctx, {
				...base,
				action: "failed",
				seconds,
				...ended,
				reason: failure,
				usage,
				budget: runner.clock.budgetRecord(p),
				...fallback,
				...sentAs,
			});
			sayFellBack();
		} else {
			const until = after?.sendBy;
			const limit =
				!ended && until !== undefined && !wantsWarm(until, p.idleSince, runner.state.warmMinutes())
					? runner.clock.endWarm(p, "limit", runner.clock.limitReason())
					: undefined;
			runner.state.trace(ctx, {
				...base,
				action: verdict === "miss" ? "missed" : "warm",
				seconds,
				...(ended ?? limit),
				usage,
				budget: runner.clock.budgetRecord(p),
				...fallback,
				...sentAs,
			});
			sayFellBack();
		}
		runner.clock.syncKeeperActive();
		if (sameSession && ctx.isIdle()) runner.state.restartTimer(ctx);
	});
}
