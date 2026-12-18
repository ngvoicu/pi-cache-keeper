/**
 * The `session_before_compact` handler (`handleBeforeCompact`), and the compactor that hands the proactive triggers
 * (`compactBeforeExpiry`, `compactWhenFull`, in compact-triggers.ts) what they use.
 *
 * Uses inherited subscription reference prices (`piEstimateOf`) for compaction savings comparison
 * (`piEstimate`), passes effective per-session `cacheRetention` when overriding, and enforces
 * the single-exit invariant (`ownStarted ? { cancel: true } : undefined`).
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	estimateTokens,
	getLastAssistantUsage,
	getLatestCompactionEntry,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { responseBilling } from "./billing-watch.ts";
import type { CacheView } from "./cache-clock.ts";
import {
	checkpointSummary,
	keptStart,
	piCompactionInput,
	summaryInstruction,
	summaryPayload,
	type Payload,
	type PrefixMismatch,
} from "./cached-request.ts";
import type { ClockView } from "./clock-view.ts";
import { adapterOf, effortAfterPrefix, EXPIRED, summaryEffort, unsentApi, whyNot } from "./compact-policy.ts";
import * as triggers from "./compact-triggers.ts";
import { MIN_SUMMARY_TOKENS, summaryBudget } from "./config.ts";
import { FETCH_APIS, type Quote, type Verdict } from "./dispatch.ts";
import { formatTokens } from "./format.ts";
import type { KeeperTurnOutcome } from "./bridge-client.ts";
import {
	describeGuardedFailure,
	isGuarded,
	KeeperPinError,
	summaryAttemptKey,
	type GuardedDispatchHandle,
	type KeeperPinController,
} from "./keeper-pin.ts";
import { dispatchStream, sendChecked, withEstimate, type PaidGate } from "./paid-gate.ts";
import {
	BYPASSED_SEND,
	COMPACTION_ABORTED,
	CUSTOM_INSTRUCTIONS,
	ifSessionAlive,
	OUTPUT_UNKNOWN,
	PREFIX_MISMATCH,
	traceUsage,
	type KeeperState,
	type QuoteAsk,
} from "./profile-state.ts";
import { streamRetentionOverride } from "./retention.ts";
import type { RouteReader } from "./route-reader.ts";
import { piEstimateOf } from "./shown.ts";
import type { CompactTrace, TimerContext, Trigger } from "./trace.ts";

export class Compactor {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly gate: PaidGate;
	private readonly clock: ClockView;
	private readonly keeperPin?: KeeperPinController;
	private readonly parts: triggers.CompactorParts;

	constructor(
		state: KeeperState,
		routes: RouteReader,
		gate: PaidGate,
		clock: ClockView,
		keeperPin?: KeeperPinController,
	) {
		this.state = state;
		this.routes = routes;
		this.gate = gate;
		this.clock = clock;
		this.keeperPin = keeperPin;
		this.parts = { state, routes, gate, clock };
	}

	compactBeforeExpiry = (
		ctx: ExtensionContext,
		remainingMs: number,
		expiresAt: number,
		view: CacheView,
		traced: Set<string>,
		timer?: TimerContext,
	): "compacting" | "postponed" | "skipped" =>
		triggers.compactBeforeExpiry(this.parts, ctx, remainingMs, expiresAt, view, traced, timer);

	compactWhenFull = (ctx: ExtensionContext): boolean => triggers.compactWhenFull(this.parts, ctx);

	handleBeforeCompact = async (
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
	): Promise<SessionBeforeCompactResult | undefined> => {
		const fromExpiry = this.state.ownTrigger === "expiry";
		const trigger: Trigger = this.state.ownTrigger ?? event.reason;
		this.state.compactionTrigger = trigger;
		const { preparation } = event;
		const record: CompactTrace = {
			event: "compact",
			trigger,
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none",
			outcome: "cached",
			tokensBefore: preparation.tokensBefore,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
		};
		const ownStarted = this.state.ownTrigger !== undefined;
		const fallBack = (reason: string, mismatch?: PrefixMismatch) => {
			const diff =
				mismatch?.captured === undefined ? undefined : { captured: mismatch.captured, rebuilt: mismatch.rebuilt };
			this.state.decision = this.state.trace(ctx, {
				...record,
				outcome: ownStarted ? "cancelled" : "fallback",
				reason,
				mismatch: diff,
			});
			return ownStarted ? { cancel: true } : undefined;
		};
		const refused = (reason: string) => fallBack(reason);
		if (event.customInstructions?.trim()) return fallBack(CUSTOM_INSTRUCTIONS);
		const lastUsage = getLastAssistantUsage(event.branchEntries);
		const reportedPrompt = lastUsage ? lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite : 0;
		const sizeOf = (instructionTokens: number) => ({
			size: reportedPrompt + Math.max(0, preparation.tokensBefore - reportedPrompt) + instructionTokens,
		});
		const firstVerdict = ctx.model
			? this.gate.quoteFor("summary", ctx, {
					model: ctx.model,
					request: this.routes.requestOf(ctx.model),
					...sizeOf(0),
				})
			: undefined;
		if (!firstVerdict?.ok) return refused(firstVerdict?.reason ?? "no model");
		if (event.reason === "overflow") return fallBack("the last request overflowed the context window");
		const cachedPath = this.clock.checkCachedPath(ctx, event.branchEntries, ctx.model);
		if ("reason" in cachedPath) return fallBack(cachedPath.reason);
		const { request, prefix, trailing, cache } = cachedPath;
		if (!prefix || !FETCH_APIS.has(request.model.api)) return fallBack(unsentApi(request.model.api));
		record.lastRequest = {
			secondsAgo: Math.round((Date.now() - request.at) / 1000),
			messages: request.transcript.length,
			promptTokens: lastUsage && lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
			newMessages: trailing.length,
		};
		record.cache = {
			lifetimeSeconds: cache.lifetime && cache.lifetime.ms / 1000,
			source: cache.lifetime?.source,
			expiresInSeconds: cache.sendBy === undefined ? undefined : Math.round((cache.sendBy - Date.now()) / 1000),
		};

		const budget = summaryBudget(
			this.routes.servedModel(request.model, undefined, { request }),
			preparation.tokensBefore,
		);
		if (budget !== undefined && budget < MIN_SUMMARY_TOKENS) {
			return fallBack(
				`only ${formatTokens(budget)} tokens of the context window are left for the summary (it needs ${formatTokens(MIN_SUMMARY_TOKENS)})`,
			);
		}
		if (budget === undefined) return fallBack(OUTPUT_UNKNOWN);
		const maxTokens = budget;

		const kept = keptStart(event.branchEntries, preparation.firstKeptEntryId, [...request.transcript, ...trailing]);
		if (!kept) return fallBack("no kept message in the request has text to mark where the summary ends");
		const instructionText = summaryInstruction(kept, event.customInstructions);
		const instruction: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: instructionText }],
			timestamp: Date.now(),
		};

		let mismatch: PrefixMismatch | undefined;
		let expiredAtGate: string | undefined;
		const throwIfExpired = () => {
			if (!fromExpiry) return;
			let view: CacheView | undefined;
			try {
				const live = this.clock.look(ctx, { model: request.model, entries: ctx.sessionManager.getBranch() });
				view =
					live.regime === "period"
						? live
						: this.clock.look(ctx, { model: request.model, entries: event.branchEntries });
			} catch {
				view = undefined;
			}
			// The trigger's rule (the status's too), read again live up to the send.
			const ruled = triggers.triggerVerdict(this.parts, ctx, view);
			const against = whyNot(ruled);
			if (!against && view?.sendBy !== undefined && Date.now() < view.sendBy) return;
			const byView = ruled.kind === "waiting" && ruled.cause === "request" && (view?.unknown || against === EXPIRED);
			if (against && !byView)
				expiredAtGate = `${against}, read again before the summary request left: compacting is left to Pi`;
			else if (view?.unknown)
				expiredAtGate = `the prompt cache's expiry became unknown before the summary request left: ${view.unknown}`;
			else expiredAtGate = "the prompt cache expired before the summary request left";
			throw new Error(expiredAtGate);
		};
		const adapter = adapterOf(request.model.api);
		const cap = fromExpiry ? adapter?.effortCap : undefined;
		const level = summaryEffort(this.state.pi.getThinkingLevel(), cap, effortAfterPrefix(prefix.payload[prefix.key]));
		const controller = new AbortController();
		const disableTools = adapter?.toolChoiceNone === true;
		const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
		const retention = this.state.effectiveRetention();
		const shared = this.routes.sharedFor(request.model, ctx.cwd, retention);
		const requestInfo = {
			thinking: level ?? "off",
			bridgeFork: false,
			toolChoiceNone: disableTools,
			sharedPrefix: false,
		};
		record.request = requestInfo;
		const summarySize = sizeOf(estimateTokens(instruction));
		const asked: QuoteAsk = { model: request.model, request, ...summarySize, ...(fromExpiry ? { timed: true } : {}) };
		const ask = (): Verdict => this.gate.quoteFor("summary", ctx, asked);
		const approved = ask();
		if (!approved.ok) return refused(approved.reason);
		const retentionOverride = streamRetentionOverride(retention, this.routes.allowsLong(request.model));
		const originSessionId = this.state.sessionId;
		const sessionId = ctx.sessionManager.getSessionId();
		let outgoing: Payload | undefined;
		let refusedAtSend: string | undefined;
		let leftThroughSend = false;
		let sentQuote: Quote = approved.quote;
		const checkAtSend = () => {
			throwIfExpired();
			const atSend = ask();
			if (!atSend.ok) {
				refusedAtSend = atSend.reason;
				return atSend.reason;
			}
			const differs = this.gate.sentLifetimeDiffers(
				"summary",
				ctx,
				asked,
				request.payload,
				outgoing,
				atSend.quote.entry,
			);
			if (differs) refusedAtSend = differs;
			else sentQuote = atSend.quote;
			return differs;
		};
		const eligibility = this.keeperPin?.eligibility(request.model);
		let guarded: GuardedDispatchHandle | undefined;
		let responsesGuard: ReturnType<KeeperPinController["prepareResponses"]> | undefined;
		let responsesUpstreams: QuoteAsk["served"];
		const checkedFetch = sendChecked(checkAtSend, () => {
			leftThroughSend = true;
		});
		// The `keeper_paid` outcome of a Responses summary, pinned or not: the account and entry that answered it.
		const onKeeperPaid = (keeperOutcome: KeeperTurnOutcome) => {
			if (this.state.sessionId !== originSessionId || keeperOutcome.kind === "unattributed") return;
			responsesUpstreams = this.routes.answers.applyKeeperOutcome(keeperOutcome).upstreams;
			ifSessionAlive(() => this.clock.showData(ctx));
		};
		if (isGuarded(eligibility)) {
			if (!eligibility.ok) return refused(eligibility.reason);
			const key = summaryAttemptKey({
				sessionId,
				branchEntries: event.branchEntries,
				preparation,
				instruction: instructionText,
				customInstructions: event.customInstructions,
			});
			const reserved = this.keeperPin!.acquireSummary(key);
			if (!reserved.ok) return refused("a guarded summary was already attempted for these messages in this session");
			guarded = this.keeperPin!.prepareGuarded({
				model: request.model,
				sessionId,
				reservation: reserved.reservation,
				baseFetch: sendChecked(
					() => refusedAtSend,
					() => {
						leftThroughSend = true;
					},
				),
				beforeSend: () => {
					const why = checkAtSend();
					return why ? { ok: false, reason: why } : { ok: true, quote: sentQuote };
				},
				onKeeperOutcome: onKeeperPaid,
			});
		} else if (eligibility?.mode === "unpinned_responses") {
			responsesGuard = this.keeperPin!.prepareResponses(checkedFetch, onKeeperPaid);
		}
		const sendFetch = guarded?.fetch ?? responsesGuard?.fetch ?? checkedFetch;
		const exitOnPinFailure = (failure: NonNullable<ReturnType<typeof describeGuardedFailure>>) => {
			if (failure.kind === "redirect" && this.state.sessionId === originSessionId)
				this.state.paidHalted = failure.reason;
			return failure.kind === "zero_cost" ? refused(failure.reason) : fallBack(failure.reason);
		};
		const started = Date.now();
		const beforeSeq = this.routes.answers.order;
		const sent = [...request.transcript, ...trailing, instruction];
		let response: AssistantMessage;
		try {
			response = await dispatchStream(
				approved.quote,
				ctx.modelRegistry,
				request.model,
				{ messages: convertToLlm(sent) },
				{
					reasoning: level,
					maxTokens,
					...(guarded
						? {
								maxRetries: 0,
								...({ disableContinuation: true } as object),
								onProviderStreamEvent: guarded.onProviderStreamEvent,
							}
						: {}),
					sessionId,
					signal: AbortSignal.any([event.signal, controller.signal]),
					...(retentionOverride ? { cacheRetention: retentionOverride } : {}),
					...(disableTools ? { toolChoice: "none" as const } : {}),
					onPayload: (params: unknown) => {
						if (guarded && leftThroughSend)
							throw new KeeperPinError("permit_reused", "guarded keeper summary already sent");
						throwIfExpired();
						const built = summaryPayload(params, prefix, shared, cacheNeutral);
						requestInfo.sharedPrefix = built.sharedPrefix;
						if ("reason" in built) {
							mismatch = built;
							throw new Error(PREFIX_MISMATCH);
						}
						outgoing = built.payload as Payload;
						return built.payload;
					},
					fetch: sendFetch,
				},
			).result();
		} catch (error) {
			if (expiredAtGate) return fallBack(expiredAtGate);
			if (refusedAtSend) return refused(refusedAtSend);
			const failure = describeGuardedFailure(guarded?.outcome(), "summary");
			if (failure) return exitOnPinFailure(failure);
			return fallBack(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			guarded?.release();
			responsesGuard?.release();
		}
		const pinFailure = describeGuardedFailure(guarded?.outcome(), "summary");
		if (refusedAtSend) return refused(refusedAtSend);
		if (pinFailure && pinFailure.kind !== "refusal") return exitOnPinFailure(pinFailure);
		const summary = contentText(response.content).trim();
		const usageReported =
			response.usage &&
			response.usage.input + response.usage.cacheRead + response.usage.cacheWrite + response.usage.output > 0;
		const sameSession = this.state.sessionId === originSessionId;
		const tracked = responsesGuard ?? guarded?.tracked;
		const unattributed = this.gate.checkKeeperOutcome(
			"summary",
			request.model,
			tracked,
			Boolean(usageReported),
			response.stopReason !== "aborted" && response.stopReason !== "error",
			sameSession,
			response.stopReason,
		);
		if (unattributed && sameSession) ifSessionAlive(() => this.clock.showData(ctx));
		const keeperOutcome = tracked?.outcome();
		const attributed =
			keeperOutcome?.kind === "attributed"
				? { receipt: keeperOutcome.receipt, upstreams: responsesUpstreams }
				: undefined;
		const paid = tracked ? attributed : this.routes.answers.paidOutcomeSince(request.model, beforeSeq);
		if (usageReported && !leftThroughSend && sameSession) this.state.paidHalted = BYPASSED_SEND;
		if (usageReported && !unattributed)
			this.gate.fellToFallback("summary", sentQuote, request.model, paid?.upstreams, sameSession);
		const cost =
			usageReported && !unattributed
				? this.gate.ledger("summary", ctx, request.model, response.usage, request, paid?.upstreams, paid?.receipt)
				: null;
		this.state.lastBooked = cost ? cost.total : null;
		// Billed as the response tells, else as quoted; a change of billing it shows refuses the idle period's timed sends.
		const period = this.state.period;
		record.billing = responseBilling({
			stamped: guarded?.outcome().receipt,
			read: (served) => this.routes.readFor(request.model, served, { request }),
			served: paid?.upstreams ?? this.routes.answers.answeredFor(request.model),
			receipt: paid?.receipt,
			quote: sentQuote,
			period: period?.model === `${request.model.provider}/${request.model.id}` ? period : undefined,
		});
		record.response = {
			stopReason: response.stopReason,
			seconds: (Date.now() - started) / 1000,
			usage: traceUsage(response.usage, usageReported ? this.state.lastBooked : 0),
			summaryChars: summary.length,
			error: mismatch ? undefined : response.errorMessage,
		};

		if (expiredAtGate) return fallBack(expiredAtGate);
		if (response.stopReason === "aborted") {
			this.state.decision = this.state.trace(ctx, { ...record, outcome: "cancelled", reason: COMPACTION_ABORTED });
			return { cancel: true };
		}
		if (mismatch) return fallBack(mismatch.reason, mismatch);
		if (pinFailure) return exitOnPinFailure(pinFailure);
		if (response.stopReason === "error") return fallBack(response.errorMessage ?? "the summary request failed");
		if (guarded) {
			const receipt = guarded.verifyReceipt(response, false);
			if (!receipt.ok) {
				if (this.state.sessionId === originSessionId) this.state.paidHalted = receipt.reason;
				return fallBack(receipt.reason);
			}
		}
		if (response.stopReason === "length") return fallBack("the summary hit the output limit");
		if (response.stopReason === "toolUse") return fallBack("the model called a tool instead of writing the summary");
		if (!summary) return fallBack("the model returned no summary text");

		const checkpoint = checkpointSummary(
			summary,
			preparation.fileOps,
			getLatestCompactionEntry(event.branchEntries)?.details,
		);
		const promptTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
		if (promptTokens > 0) {
			const piInput = piCompactionInput(preparation, sent, promptTokens);
			const read = this.routes.readFor(request.model, this.routes.servedNow(request.model), {
				request,
				tokens: piInput,
			});
			record.piEstimate = piEstimateOf(read.values, read.model, response.usage, piInput);
		}
		this.state.decision = this.state.trace(ctx, record);

		return {
			compaction: {
				summary: checkpoint.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: withEstimate(response.usage, cost),
				details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
			},
		};
	};
}
