/**
 * The extension's own compaction triggers: before the prompt cache expires (`compactBeforeExpiry`) and when the
 * context is full (`compactWhenFull`). Each takes a summary quote from the paid gate and asks Pi to compact; the
 * summary itself is written by `Compactor.handleBeforeCompact` in compact.ts.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheView } from "./cache-clock.ts";
import type { ClockView } from "./clock-view.ts";
import { autoCompactionEnabled, fullThreshold } from "./config.ts";
import { FETCH_APIS, unsentApi } from "./dispatch.ts";
import { formatTokens } from "./format.ts";
import { dispatchCompact, type PaidGate } from "./paid-gate.ts";
import { ifSessionAlive, type KeeperState } from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import type { TimerContext } from "./trace.ts";

/** What the triggers use of the compactor: the keeper's state, its routes, the paid gate and the clock. */
export interface CompactorParts {
	readonly state: KeeperState;
	readonly routes: RouteReader;
	readonly gate: PaidGate;
	readonly clock: ClockView;
}

export function compactBeforeExpiry(
	compactor: CompactorParts,
	ctx: ExtensionContext,
	remainingMs: number,
	expiresAt: number,
	view: CacheView,
	traced: Set<string>,
	timer: TimerContext = {},
): "compacting" | "postponed" | "skipped" {
	if (!compactor.state.inEffect().compactBeforeExpiry) return "skipped";
	const secondsLeft = Math.ceil(remainingMs / 1000);
	const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
	const skip = (reason: string, outcome: "postponed" | "skipped" = "skipped") => {
		if (!traced.has(reason)) {
			compactor.state.trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens, ...timer });
		}
		traced.add(reason);
		return outcome;
	};
	let compactionOn: boolean;
	try {
		compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, compactor.state.agentDir);
	} catch (error) {
		return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
	const against = ctx.model
		? compactor.clock.expiryAgainst(ctx.model, ctx.sessionManager.getBranch(), view)
		: "no model";
	if (against) return skip(`${against}: compacting is left to Pi`);
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages", "postponed");
	if (contextTokens === undefined) return skip("the context size is unknown");
	const { minContextTokens } = compactor.state.inEffect();
	if (contextTokens < minContextTokens) {
		return skip(
			`the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(minContextTokens)})`,
		);
	}
	const check = compactor.clock.checkCachedPath(ctx, ctx.sessionManager.getBranch(), ctx.model);
	if ("reason" in check) return skip(check.reason);
	if (!check.prefix || !FETCH_APIS.has(check.request.model.api)) return skip(unsentApi(check.request.model.api));
	const verdict = ctx.model
		? compactor.gate.quoteFor("summary", ctx, { model: ctx.model, request: check.request, size: contextTokens })
		: undefined;
	if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
	compactor.state.trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens, ...timer });
	compactor.state.ownTrigger = "expiry";
	compactor.clock.stopTimer(ctx);
	if (ctx.hasUI) {
		ctx.ui.notify(
			`Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`,
			"info",
		);
	}
	dispatchCompact(verdict.quote, ctx, {
		onComplete: () => {
			compactor.state.ownTrigger = undefined;
		},
		onError: () => {
			compactor.state.ownTrigger = undefined;
			ifSessionAlive(() => {
				if (ctx.isIdle()) compactor.state.restartTimer(ctx, expiresAt);
			});
		},
	});
	return "compacting";
}

export function compactWhenFull(compactor: CompactorParts, ctx: ExtensionContext): boolean {
	if (!ctx.hasUI) return false;
	const { compactAtPercent, compactAtTokens } = compactor.state.inEffect();
	const mark = `${compactAtPercent}:${compactAtTokens}`;
	const valued = ctx.model ? compactor.routes.servedModel(ctx.model) : undefined;
	const threshold =
		valued && valued.contextWindow > 0 ? fullThreshold(valued, compactAtPercent, compactAtTokens) : undefined;
	const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
	if (threshold === undefined || contextTokens === undefined || contextTokens < threshold) {
		compactor.state.lastFullSkip = undefined;
		compactor.state.fullStuck = undefined;
		return false;
	}
	const cap = compactAtTokens > 0 && threshold === compactAtTokens ? compactAtTokens : undefined;
	const base = {
		contextTokens,
		threshold,
		percent: compactAtPercent,
		...(cap === undefined ? {} : { tokens: cap }),
	};
	const skip = (reason: string) => {
		if (reason !== compactor.state.lastFullSkip)
			compactor.state.trace(ctx, { event: "full", action: "skip", reason, ...base });
		compactor.state.lastFullSkip = reason;
		return false;
	};
	if (compactor.state.fullStuck === mark) {
		return skip(
			"the last compaction left the context past the mark (raise compactAtPercent or compactAtTokens, or keep fewer recent tokens)",
		);
	}
	let compactionOn: boolean;
	try {
		compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, compactor.state.agentDir);
	} catch (error) {
		return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
	const verdict = ctx.model
		? compactor.gate.quoteFor("summary", ctx, {
				model: ctx.model,
				request: compactor.routes.requestOf(ctx.model),
				size: contextTokens,
			})
		: undefined;
	if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
	compactor.state.lastFullSkip = undefined;
	compactor.state.trace(ctx, { event: "full", action: "compact", ...base });
	compactor.state.ownTrigger = "full";
	compactor.clock.stopTimer(ctx);
	if (ctx.hasUI) {
		const past =
			cap === undefined ? `${compactAtPercent}% of the model's window` : `your ${formatTokens(cap)}-token cap`;
		ctx.ui.notify(
			`The context holds ${formatTokens(contextTokens)} tokens, past ${past}. Compacting now, while the cache is warm.`,
			"info",
		);
	}
	dispatchCompact(verdict.quote, ctx, {
		onComplete: () => {
			compactor.state.ownTrigger = undefined;
			ifSessionAlive(() => {
				const after = ctx.getContextUsage()?.tokens;
				compactor.state.fullStuck = after !== undefined && after !== null && after >= threshold ? mark : undefined;
			});
		},
		onError: () => {
			compactor.state.ownTrigger = undefined;
			compactor.state.fullStuck = mark;
			ifSessionAlive(() => {
				if (ctx.isIdle()) compactor.state.restartTimer(ctx);
			});
		},
	});
	return true;
}
