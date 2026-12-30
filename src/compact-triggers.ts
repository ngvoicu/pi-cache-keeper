/**
 * The extension's own compaction triggers: before the prompt cache expires (`compactBeforeExpiry`) and when the
 * context is full (`compactWhenFull`). Each takes a summary quote from the paid gate and asks Pi to compact; the
 * summary itself is written by `Compactor.handleBeforeCompact` in compact.ts.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { autoCompactionEnabled, fullThreshold } from "./config.ts";
import type { CacheView } from "./cache-clock.ts";
import { isDirectCodexSseApi, unsentApi } from "./adapters.ts";
import { EXPIRED, whyNot } from "./compact-policy.ts";
import { piCompactionInput } from "./cached-request.ts";
import { piEstimateOf } from "./shown.ts";
import { FETCH_APIS } from "./dispatch.ts";
import { expiryVerdict, type CompactorParts } from "./expiry-facts.ts";
import { formatTokens } from "./format.ts";
import { dispatchCompact } from "./paid-gate.ts";
import { responseBilling } from "./billing-watch.ts";
import { ifSessionAlive, traceUsage, type CapturedRequest, type KeeperState, type QuoteAsk } from "./profile-state.ts";
import type { CompactTrace, TimerContext } from "./trace.ts";
import type { Quote } from "./dispatch.ts";

export type { CompactorParts } from "./expiry-facts.ts";

/** Why Pi's settings keep the extension from compacting: automatic compaction is off, or they could not be read. */
function autoCompactionOff(state: KeeperState, ctx: ExtensionContext): string | undefined {
	let compactionOn: boolean;
	try {
		compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, state.agentDir);
	} catch (error) {
		return `Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (!compactionOn) return "automatic compaction is off in Pi's settings";
	return undefined;
}

/** The one rule's verdict as the trigger and the send read it, before the gate's own quote (Pi's settings worded for the log). */
export const triggerVerdict = (parts: CompactorParts, ctx: ExtensionContext, view: CacheView | undefined) =>
	expiryVerdict(parts, ctx, view, autoCompactionOff(parts.state, ctx), "quote");

/**
 * Why a summary this extension timed may no longer leave, read again live up to its send (the trigger's rule, the
 * status's too, and the clock's view of the cache), or undefined where it may.
 */
export function expiredAtSend(
	parts: CompactorParts,
	ctx: ExtensionContext,
	model: Model<Api>,
	compacted: SessionEntry[],
): string | undefined {
	let view: CacheView | undefined;
	try {
		const live = parts.clock.look(ctx, { model, entries: ctx.sessionManager.getBranch() });
		view = live.regime === "period" ? live : parts.clock.look(ctx, { model, entries: compacted });
	} catch {
		view = undefined;
	}
	const ruled = triggerVerdict(parts, ctx, view);
	const against = whyNot(ruled);
	if (!against && view?.sendBy !== undefined && Date.now() < view.sendBy) return undefined;
	const byView = ruled.kind === "waiting" && ruled.cause === "request" && (view?.unknown || against === EXPIRED);
	if (against && !byView) return `${against}, read again before the summary request left: compacting is left to Pi`;
	if (view?.unknown)
		return `the prompt cache's expiry became unknown before the summary request left: ${view.unknown}`;
	return "the prompt cache expired before the summary request left";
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
	const secondsLeft = Math.ceil(remainingMs / 1000);
	const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
	const skip = (reason: string, outcome: "postponed" | "skipped" = "skipped") => {
		if (!traced.has(reason)) {
			compactor.state.trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens, ...timer });
		}
		traced.add(reason);
		return outcome;
	};
	// The one rule the status lines show (compact-policy.ts); keep-warm's wait is the timer's, which called this.
	const ruled = triggerVerdict(compactor, ctx, view);
	if (ruled.kind === "off") return "skipped";
	const why = whyNot(ruled);
	if (why)
		return skip(ruled.kind === "waiting" && ruled.cause === "answer" ? `${why}: compacting is left to Pi` : why);
	if (contextTokens === undefined) return skip("the context size is unknown");
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages", "postponed");
	const cachedPath = compactor.clock.checkCachedPath(ctx, ctx.sessionManager.getBranch(), ctx.model);
	if ("reason" in cachedPath) return skip(cachedPath.reason);
	if (
		!cachedPath.prefix ||
		(!FETCH_APIS.has(cachedPath.request.model.api) && !isDirectCodexSseApi(cachedPath.request.model.api))
	)
		return skip(unsentApi(cachedPath.request.model.api));
	const verdict = ctx.model
		? compactor.gate.quoteFor("summary", ctx, {
				model: ctx.model,
				request: cachedPath.request,
				size: contextTokens,
				timed: true,
			})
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

export async function compactWhenFull(compactor: CompactorParts, ctx: ExtensionContext): Promise<boolean> {
	const { state } = compactor;
	if (state.cancelFull) return false;
	const resumeCountdown = () => {
		state.restartTimer(ctx);
		return false;
	};
	if (!ctx.hasUI) return resumeCountdown();
	const { compactAtPercent, compactAtTokens } = state.inEffect();
	const mark = `${compactAtPercent}:${compactAtTokens}`;
	const servedModel = ctx.model ? compactor.routes.servedModel(ctx.model) : undefined;
	const threshold =
		servedModel && servedModel.contextWindow > 0
			? fullThreshold(servedModel, compactAtPercent, compactAtTokens)
			: undefined;
	const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
	if (threshold === undefined || contextTokens === undefined || contextTokens < threshold) {
		state.lastFullSkip = undefined;
		state.fullStuck = undefined;
		return resumeCountdown();
	}
	const tokenCap = compactAtTokens > 0 && threshold === compactAtTokens ? compactAtTokens : undefined;
	const fullTrace = {
		contextTokens,
		threshold,
		percent: compactAtPercent,
		...(tokenCap === undefined ? {} : { tokens: tokenCap }),
	};
	const skip = (reason: string) => {
		if (reason !== state.lastFullSkip) state.trace(ctx, { event: "full", action: "skip", reason, ...fullTrace });
		state.lastFullSkip = reason;
		return resumeCountdown();
	};
	if (state.fullStuck === mark) {
		return skip(
			"the last compaction left the context past the mark (raise compactAtPercent or compactAtTokens, or keep fewer recent tokens)",
		);
	}
	const compactionOff = autoCompactionOff(state, ctx);
	if (compactionOff) return skip(compactionOff);
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
	const verdict = ctx.model
		? compactor.gate.quoteFor("summary", ctx, {
				model: ctx.model,
				request: compactor.routes.requestOf(ctx.model),
				size: contextTokens,
			})
		: undefined;
	if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
	state.lastFullSkip = undefined;
	state.trace(ctx, { event: "full", action: "compact", ...fullTrace });
	state.ownTrigger = "full";
	compactor.clock.stopTimer(ctx);
	if (ctx.hasUI) {
		const past =
			tokenCap === undefined
				? `${compactAtPercent}% of the model's window`
				: `your ${formatTokens(tokenCap)}-token cap`;
		ctx.ui.notify(
			`The context holds ${formatTokens(contextTokens)} tokens, past ${past}. Compacting now, while the cache is warm.`,
			"info",
		);
	}
	// Pi reports completion after saving the summary. Shutdown can end the wait without a callback.
	const outcome = await new Promise<"complete" | "error" | "shutdown">((resolve) => {
		state.cancelFull = () => resolve("shutdown");
		try {
			dispatchCompact(verdict.quote, ctx, {
				onComplete: () => resolve("complete"),
				onError: () => resolve("error"),
			});
		} catch {
			resolve("error");
		}
	});
	state.cancelFull = undefined;
	state.ownTrigger = undefined;
	if (outcome === "shutdown") return false;
	if (outcome === "error") {
		state.fullStuck = mark;
		ifSessionAlive(() => {
			if (ctx.isIdle()) state.restartTimer(ctx);
		});
		return false;
	}
	ifSessionAlive(() => {
		const tokensAfter = ctx.getContextUsage()?.tokens;
		state.fullStuck =
			tokensAfter !== undefined && tokensAfter !== null && tokensAfter >= threshold ? mark : undefined;
	});
	return true;
}

/** Compute Pi's comparison cost estimate for a cached compaction summary record. */
export function summaryPiEstimate(
	parts: CompactorParts,
	preparation: SessionBeforeCompactEvent["preparation"],
	request: CapturedRequest,
	sent: AgentMessage[],
	usage: AssistantMessage["usage"],
) {
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	if (promptTokens <= 0) return undefined;
	const piInput = piCompactionInput(preparation, sent, promptTokens);
	const read = parts.routes.readFor(request.model, parts.routes.servedNow(request.model), {
		request,
		tokens: piInput,
	});
	return piEstimateOf(read.values, read.model, usage, piInput);
}

/** Populate billing and response trace fields for a completed cached summary call. */
export function fillSummaryResponse(
	parts: CompactorParts,
	record: CompactTrace,
	request: CapturedRequest,
	response: AssistantMessage,
	opts: {
		stamped: Parameters<typeof responseBilling>[0]["stamped"];
		served: QuoteAsk["served"];
		receipt: Parameters<typeof responseBilling>[0]["receipt"];
		quote: Quote;
		started: number;
		usageReported: boolean;
		summaryChars: number;
		hideError: boolean;
	},
): void {
	const period = parts.state.period;
	record.billing = responseBilling({
		stamped: opts.stamped,
		read: (served) => parts.routes.readFor(request.model, served, { request }),
		served: opts.served ?? parts.routes.answers.answeredFor(request.model),
		receipt: opts.receipt,
		quote: opts.quote,
		period: period?.model === `${request.model.provider}/${request.model.id}` ? period : undefined,
	});
	record.response = {
		stopReason: response.stopReason,
		seconds: (Date.now() - opts.started) / 1000,
		usage: traceUsage(response.usage, opts.usageReported ? (parts.state.lastBooked ?? null) : 0),
		summaryChars: opts.summaryChars,
		error: opts.hideError ? undefined : response.errorMessage,
	};
}
