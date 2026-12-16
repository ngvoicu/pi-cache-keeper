/**
 * The last gate of a keep-warm refresh (`lastGate`), run as its payload is built, and the check at send
 * (`sendCheck`), run as it leaves: what must still hold for the refresh to go out, or why it is held or refused.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Payload } from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import { limitWithinCap, wantsWarm, warmLeadMs } from "./keep-warm.ts";
import {
	EXPIRY_LEAD_MS,
	MODEL_DATA_OFF_WARM,
	OUT_REASON,
	SETTLING_REASON,
	type Handed,
	type KeeperState,
	type WarmPeriod,
} from "./profile-state.ts";
import type { WarmStop } from "./trace.ts";
import { mayLeave } from "./warm-period.ts";

export type GateVerdict =
	| { pass: true; sendBy: number }
	| { hold: "cancelled" | "busy" | "late" | "settling" | "out"; reason: string }
	| { refuse: string; ended?: Handed; stop?: WarmStop };

/** What the gate reads of the warm runner: the keeper's state and the clock. */
export interface GateReads {
	readonly state: KeeperState;
	readonly clock: ClockView;
}

export function lastGate(
	runner: GateReads,
	ctx: ExtensionContext,
	period: WarmPeriod & { fixed: NonNullable<WarmPeriod["fixed"]> },
	signal: AbortSignal,
	api: string,
	payload: Payload | undefined,
	unbuilt?: string,
): GateVerdict {
	if (signal.aborted) return { hold: "cancelled", reason: "the refresh was cancelled before it went out" };
	const setting = runner.state.keepWarmSetting(true);
	if (!setting) return { refuse: "the settings could not be read" };
	if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
	if (runner.state.period !== period) return { refuse: "a new idle period started" };
	const stopRecord = runner.state.stopRecord(true);
	if (stopRecord && "unreadable" in stopRecord) return { refuse: "the stop record could not be read" };
	runner.clock.obeyStop(ctx, false, stopRecord);
	if (period.ended) return { refuse: `keep-warm ended: ${period.ended.reason}` };
	if (!mayLeave(period.warm)) return { hold: "out", reason: OUT_REASON };
	const fellBackAt = runner.state.misses.fallback.get(period.fixed.model);
	if (fellBackAt !== undefined) return { refuse: runner.state.fallbackLine(period.fixed.model, fellBackAt) };
	if (runner.state.unsettled(period.fixed.model)) return { hold: "settling", reason: SETTLING_REASON };
	let ended: Handed | undefined;
	const model = ctx.model;
	const modelNow = model && `${model.provider}/${model.id}`;
	if (modelNow !== period.fixed.model) {
		const drift = {
			reason: modelNow
				? `the model is now ${modelNow}, the cached request was written with ${period.fixed.model}`
				: `there is no model now, the cached request was written with ${period.fixed.model}`,
			label: "the model changed",
		};
		runner.clock.handTo(ctx, period, drift, (handed) => (ended = handed), undefined, "let go");
		return { refuse: drift.reason, ...(ended ? { ended } : {}) };
	}
	const view = runner.clock.look(ctx, {}, (handed) => (ended = handed));
	if (view.against) return { refuse: view.against.reason, ...(ended ? { ended } : {}) };
	if (view.sendBy === undefined || !view.lifetime) return { refuse: "the cache's expiry is unknown" };
	if (!wantsWarm(view.sendBy, period.idleSince, setting.minutes))
		return { refuse: runner.clock.limitReason(), stop: "limit" };
	if (runner.state.running || !ctx.isIdle() || ctx.hasPendingMessages()) {
		return { hold: "busy", reason: "Pi is busy or has queued messages" };
	}
	const lastSafe = view.sendBy - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2);
	if (Date.now() > lastSafe)
		return { hold: "late", reason: "the cache was about to expire before the refresh went out" };
	if (!payload) return { refuse: unbuilt ?? "the refresh payload could not be built" };
	const withinCap = limitWithinCap(api, payload);
	if ("reason" in withinCap) return { refuse: withinCap.reason };
	return { pass: true, sendBy: view.sendBy };
}

export function sendCheck(
	runner: GateReads,
	ctx: ExtensionContext,
	period: WarmPeriod,
	sendBy: number,
): { refuse: string; stop?: WarmStop } | undefined {
	const setting = runner.state.keepWarmSetting(true);
	if (!setting) return { refuse: "the settings could not be read" };
	if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
	if (!runner.state.config.modelData) return { refuse: MODEL_DATA_OFF_WARM };
	if (runner.state.period !== period) return { refuse: "a new idle period started" };
	if (period.ended) return { refuse: `keep-warm ended: ${period.ended.reason}` };
	const view = runner.clock.look(ctx);
	if (view.against) return { refuse: view.against.reason, stop: "unable" };
	if (view.sendBy === undefined) return { refuse: "the cache's expiry is unknown", stop: "unable" };
	if (
		!wantsWarm(view.sendBy, period.idleSince, setting.minutes) ||
		!wantsWarm(sendBy, period.idleSince, setting.minutes)
	)
		return { refuse: runner.clock.limitReason(), stop: "limit" };
	return undefined;
}
