/**
 * One-second cache countdown ticker coordinating footer updates, `WarmRunner.keepWarm`,
 * and `Compactor.compactBeforeExpiry`.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ClockView } from "./clock-view.ts";
import type { Compactor } from "./compact.ts";
import { warmLeadMs } from "./keep-warm.ts";
import { EXPIRY_LEAD_MS, type KeeperState } from "./profile-state.ts";
import type { TimerContext } from "./trace.ts";
import type { WarmRunner } from "./warm-runner.ts";

/** How long after Pi's own warmer answered that this extension times no summary. */
export const PI_WARM_SETTLE_MS = 30_000;

export function createTimerStarter(
	state: KeeperState,
	clock: ClockView,
	warmRunner: WarmRunner,
	compactor: Compactor,
): (ctx: ExtensionContext, triedFor?: number) => void {
	const startTimer = (ctx: ExtensionContext, triedFor?: number): void => {
		clock.stopTimer(ctx, false);
		const first = clock.look(ctx);
		if (triedFor !== undefined) state.spentFor(first.answeredAt).add(triedFor);
		state.timerRegime = first.regime;
		if (first.regime === "period" && first.lifetime?.ms !== state.shownLifetimeMs) {
			state.modelView = ctx.hasUI && ctx.model ? clock.modelViewOf(ctx, ctx.model) : state.modelView;
		}
		if (first.regime !== "period" && first.sendBy === undefined) {
			clock.renderFooter(ctx);
			return;
		}
		let view = first;
		let expiresAt: number | undefined = first.sendBy;
		let warmLead = first.lifetime ? warmLeadMs(first.lifetime.ms, EXPIRY_LEAD_MS) : 0;
		const timer: TimerContext = {
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			lifetimeSeconds: first.lifetime && first.lifetime.ms / 1000,
			lifetimeSource: first.lifetime?.source,
		};
		let ticks = 0;
		const skipsTraced = new Set<string>();
		let warmChecked = false;
		const shown = (now: number): number | undefined => {
			if (
				view.regime !== "period" ||
				view.unknown === "the route changed" ||
				(expiresAt !== undefined && expiresAt > now) ||
				view.goneBy === undefined ||
				view.goneBy <= now
			) {
				return expiresAt;
			}
			const who = clock.warmerOf(state.period);
			return who === "Pi" || who === "Pi, handed over" || who === "nobody, stopped" ? view.goneBy : expiresAt;
		};
		const read = (): boolean => {
			view = clock.look(ctx);
			if (view.regime !== state.timerRegime) {
				startTimer(ctx);
				return false;
			}
			if (view.regime === "period") {
				expiresAt = view.sendBy;
				if (view.lifetime) warmLead = warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS);
				if (view.lifetime?.ms !== state.shownLifetimeMs) clock.showData(ctx);
			} else expiresAt = view.sendBy;
			return true;
		};
		const tick = () => {
			clock.obeyStop(ctx);
			const near = (at: number | undefined) =>
				at !== undefined && at - Date.now() <= Math.max(EXPIRY_LEAD_MS, warmLead);
			if ((++ticks % 15 === 0 || near(expiresAt) || near(shown(Date.now()))) && !read()) return;
			const now = Date.now();
			const remaining = expiresAt === undefined ? 0 : expiresAt - now;
			const showing = shown(now);
			const keepWarmOn = state.warmMinutes() > 0;
			if (keepWarmOn && expiresAt !== undefined && remaining > 0 && !state.warming) {
				clock.noteLimit(ctx, expiresAt, timer);
			}
			const out = state.period?.warm.phase === "out";
			if (!keepWarmOn) clock.noteSwitchOff(ctx, expiresAt ?? now, timer);
			state.countdown = state.warming
				? { state: "refreshing" }
				: showing !== undefined && showing > now
					? { state: "warm", ms: showing - now }
					: showing === undefined && view.lifetime === undefined && view.unknown !== "the route changed"
						? undefined
						: { state: "cold" };
			clock.renderFooter(ctx);
			if (remaining <= 0) {
				if (view.regime !== "period") {
					clearInterval(state.ticker);
					state.ticker = undefined;
				}
			} else if (state.warming) {
				// wait for the in-flight refresh to settle
			} else {
				// A summary is due in the last seconds, once per answer and expiry, and never within 30 s of Pi's own warmer
				// answering: on either branch, keep-warm off or on.
				const piJustWarmed = state.piWarmAt !== undefined && Date.now() - state.piWarmAt < PI_WARM_SETTLE_MS;
				const summaryDue = () =>
					expiresAt !== undefined &&
					remaining <= EXPIRY_LEAD_MS &&
					!piJustWarmed &&
					!state.spentFor(view.answeredAt).has(expiresAt);
				const compact = (withTimer?: TimerContext) => {
					if (
						compactor.compactBeforeExpiry(ctx, remaining, expiresAt!, view, skipsTraced, withTimer) !==
						"postponed"
					)
						state.spentFor(view.answeredAt).add(expiresAt!);
				};
				if (!keepWarmOn || view.regime !== "period") {
					if (remaining <= warmLead && !warmChecked) warmChecked = true;
					else if (summaryDue()) compact();
				} else {
					if (remaining <= warmLead) warmRunner.keepWarm(ctx, timer);
					if (!state.warming && !out && summaryDue()) compact(timer);
				}
			}
		};
		const own = setInterval(() => {
			try {
				tick();
			} catch {
				clearInterval(own);
				if (state.ticker === own) state.ticker = undefined;
			}
		}, 1000);
		state.ticker = own;
		own.unref();
		tick();
	};
	return startTimer;
}
