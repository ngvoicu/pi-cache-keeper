/**
 * Proactive cached compaction triggers (`compactBeforeExpiry`, `compactWhenFull`) and
 * `session_before_compact` handler (`handleBeforeCompact`).
 *
 * Uses inherited subscription reference prices (`savingsPrice`) for compaction savings comparison
 * (`piEstimate`), passes effective per-session `cacheRetention` when overriding, and enforces
 * the single-exit invariant (`ownStarted ? { cancel: true } : undefined`).
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateCost, contentText, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	estimateTokens,
	getLastAssistantUsage,
	getLatestCompactionEntry,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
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
import { autoCompactionEnabled, fullThreshold, MIN_SUMMARY_TOKENS, summaryBudget } from "./config.ts";
import { FETCH_APIS, unsentApi, type Quote, type Verdict } from "./dispatch.ts";
import { formatTokens } from "./format.ts";
import {
	describeGuardedFailure,
	KeeperPinError,
	summaryAttemptKey,
	type GuardedDispatchHandle,
	type KeeperPinController,
} from "./keeper-pin.ts";
import { dispatchCompact, dispatchStream, sendChecked, withEstimate, type PaidGate } from "./paid-gate.ts";
import {
	BYPASSED_SEND,
	COMPACTION_ABORTED,
	CUSTOM_INSTRUCTIONS,
	ifSessionAlive,
	isOpenAiResponses,
	OUTPUT_UNKNOWN,
	PREFIX_MISMATCH,
	traceUsage,
	type KeeperState,
	type QuoteAsk,
} from "./profile-state.ts";
import { streamRetentionOverride } from "./retention.ts";
import type { RouteReader } from "./route-reader.ts";
import { savingsPrice } from "./shown.ts";
import type { CompactTrace, TimerContext, Trigger } from "./trace.ts";

export class Compactor {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly gate: PaidGate;
	private readonly clock: ClockView;
	private readonly keeperPin?: KeeperPinController;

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
	}

	compactBeforeExpiry = (
		ctx: ExtensionContext,
		remainingMs: number,
		expiresAt: number,
		view: CacheView,
		traced: Set<string>,
		timer: TimerContext = {},
	): "compacting" | "postponed" | "skipped" => {
		if (!this.state.inEffect().compactBeforeExpiry) return "skipped";
		const secondsLeft = Math.ceil(remainingMs / 1000);
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		const skip = (reason: string, outcome: "postponed" | "skipped" = "skipped") => {
			if (!traced.has(reason)) {
				this.state.trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens, ...timer });
			}
			traced.add(reason);
			return outcome;
		};
		let compactionOn: boolean;
		try {
			compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, this.state.agentDir);
		} catch (error) {
			return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
		const against = ctx.model
			? this.clock.expiryAgainst(ctx.model, ctx.sessionManager.getBranch(), view)
			: "no model";
		if (against) return skip(`${against}: compacting is left to Pi`);
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages", "postponed");
		if (contextTokens === undefined) return skip("the context size is unknown");
		const { minContextTokens } = this.state.inEffect();
		if (contextTokens < minContextTokens) {
			return skip(
				`the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(minContextTokens)})`,
			);
		}
		const check = this.clock.checkCachedPath(ctx, ctx.sessionManager.getBranch(), ctx.model);
		if ("reason" in check) return skip(check.reason);
		if (!check.prefix || !FETCH_APIS.has(check.request.model.api)) return skip(unsentApi(check.request.model.api));
		const verdict = ctx.model
			? this.gate.quoteFor("summary", ctx, { model: ctx.model, request: check.request, size: contextTokens })
			: undefined;
		if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
		this.state.trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens, ...timer });
		this.state.ownTrigger = "expiry";
		this.clock.stopTimer(ctx);
		if (ctx.hasUI) {
			ctx.ui.notify(
				`Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`,
				"info",
			);
		}
		dispatchCompact(verdict.quote, ctx, {
			onComplete: () => {
				this.state.ownTrigger = undefined;
			},
			onError: () => {
				this.state.ownTrigger = undefined;
				ifSessionAlive(() => {
					if (ctx.isIdle()) this.state.restartTimer(ctx, expiresAt);
				});
			},
		});
		return "compacting";
	};

	compactWhenFull = (ctx: ExtensionContext): boolean => {
		if (!ctx.hasUI) return false;
		const { compactAtPercent, compactAtTokens } = this.state.inEffect();
		const mark = `${compactAtPercent}:${compactAtTokens}`;
		const valued = ctx.model ? this.routes.servedModel(ctx.model) : undefined;
		const threshold =
			valued && valued.contextWindow > 0 ? fullThreshold(valued, compactAtPercent, compactAtTokens) : undefined;
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		if (threshold === undefined || contextTokens === undefined || contextTokens < threshold) {
			this.state.lastFullSkip = undefined;
			this.state.fullStuck = undefined;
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
			if (reason !== this.state.lastFullSkip)
				this.state.trace(ctx, { event: "full", action: "skip", reason, ...base });
			this.state.lastFullSkip = reason;
			return false;
		};
		if (this.state.fullStuck === mark) {
			return skip(
				"the last compaction left the context past the mark (raise compactAtPercent or compactAtTokens, or keep fewer recent tokens)",
			);
		}
		let compactionOn: boolean;
		try {
			compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, this.state.agentDir);
		} catch (error) {
			return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
		const verdict = ctx.model
			? this.gate.quoteFor("summary", ctx, {
					model: ctx.model,
					request: this.routes.requestOf(ctx.model),
					size: contextTokens,
				})
			: undefined;
		if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
		this.state.lastFullSkip = undefined;
		this.state.trace(ctx, { event: "full", action: "compact", ...base });
		this.state.ownTrigger = "full";
		this.clock.stopTimer(ctx);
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
				this.state.ownTrigger = undefined;
				ifSessionAlive(() => {
					const after = ctx.getContextUsage()?.tokens;
					this.state.fullStuck = after !== undefined && after !== null && after >= threshold ? mark : undefined;
				});
			},
			onError: () => {
				this.state.ownTrigger = undefined;
				this.state.fullStuck = mark;
				ifSessionAlive(() => {
					if (ctx.isIdle()) this.state.restartTimer(ctx);
				});
			},
		});
		return true;
	};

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
		const first = ctx.model
			? this.gate.quoteFor("summary", ctx, {
					model: ctx.model,
					request: this.routes.requestOf(ctx.model),
					...sizeOf(0),
				})
			: undefined;
		if (!first?.ok) return refused(first?.reason ?? "no model");
		if (event.reason === "overflow") return fallBack("the last request overflowed the context window");
		const check = this.clock.checkCachedPath(ctx, event.branchEntries, ctx.model);
		if ("reason" in check) return fallBack(check.reason);
		const { request, prefix, trailing, cache } = check;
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
		const gate = () => {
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
			const against = this.clock.expiryAgainst(request.model, ctx.sessionManager.getBranch(), view);
			if (!against && view?.sendBy !== undefined && Date.now() < view.sendBy) return;
			expiredAtGate = against
				? `${against}, read again before the summary request left: compacting is left to Pi`
				: view?.unknown
					? `the prompt cache's expiry became unknown before the summary request left: ${view.unknown}`
					: "the prompt cache expired before the summary request left";
			throw new Error(expiredAtGate);
		};
		const thinkingLevel = this.state.pi.getThinkingLevel();
		const controller = new AbortController();
		const disableTools = isOpenAiResponses(request.model);
		const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
		const retention = this.state.effectiveRetention();
		const shared = this.routes.sharedFor(request.model, ctx.cwd, retention);
		const requestInfo = {
			thinking: thinkingLevel,
			bridgeFork: false,
			toolChoiceNone: disableTools,
			sharedPrefix: false,
		};
		record.request = requestInfo;
		const sized = sizeOf(estimateTokens(instruction));
		const asked: QuoteAsk = { model: request.model, request, ...sized };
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
			gate();
			const again = ask();
			if (!again.ok) {
				refusedAtSend = again.reason;
				return again.reason;
			}
			const differs = this.gate.sentLifetimeDiffers(
				"summary",
				ctx,
				asked,
				request.payload,
				outgoing,
				again.quote.entry,
			);
			if (differs) refusedAtSend = differs;
			else sentQuote = again.quote;
			return differs;
		};
		const elig = this.keeperPin?.eligibility(request.model);
		let guarded: GuardedDispatchHandle | undefined;
		let respGuard: ReturnType<KeeperPinController["prepareResponses"]> | undefined;
		let respUpstreams: QuoteAsk["served"];
		const checkedFetch = sendChecked(checkAtSend, () => {
			leftThroughSend = true;
		});
		if (elig?.mode === "guarded_messages") {
			if (!elig.ok) return refused(elig.reason);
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
			});
		} else if (elig?.mode === "unpinned_responses") {
			respGuard = this.keeperPin!.prepareResponses(checkedFetch, (ev) => {
				if (this.state.sessionId !== originSessionId || ev.kind === "unattributed") return;
				respUpstreams = this.routes.applyKeeperOutcome(ev).upstreams;
				ifSessionAlive(() => this.clock.showData(ctx));
			});
		}
		const sendFetch = guarded?.fetch ?? respGuard?.fetch ?? checkedFetch;
		const exitPinFail = (f: NonNullable<ReturnType<typeof describeGuardedFailure>>) => {
			if (f.kind === "redirect" && this.state.sessionId === originSessionId) this.state.paidHalted = f.reason;
			return f.kind === "zero_cost" ? refused(f.reason) : fallBack(f.reason);
		};
		const started = Date.now();
		const beforeSeq = this.routes.order;
		const sent = [...request.transcript, ...trailing, instruction];
		let response: AssistantMessage;
		try {
			response = await dispatchStream(
				approved.quote,
				ctx.modelRegistry,
				request.model,
				{ messages: convertToLlm(sent) },
				{
					reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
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
						gate();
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
			const f = describeGuardedFailure(guarded?.outcome(), "summary");
			if (f) return exitPinFail(f);
			return fallBack(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			guarded?.release();
			respGuard?.release();
		}
		const pinFail = describeGuardedFailure(guarded?.outcome(), "summary");
		if (refusedAtSend) return refused(refusedAtSend);
		if (pinFail && pinFail.kind !== "refusal") return exitPinFail(pinFail);
		const summary = contentText(response.content).trim();
		const reported =
			response.usage &&
			response.usage.input + response.usage.cacheRead + response.usage.cacheWrite + response.usage.output > 0;
		const sameSession = this.state.sessionId === originSessionId;
		const respUnattr = this.gate.checkKeeperOutcome(
			"summary",
			request.model,
			respGuard,
			Boolean(reported),
			response.stopReason !== "aborted" && response.stopReason !== "error",
			sameSession,
			response.stopReason,
		);
		if (respUnattr && sameSession) ifSessionAlive(() => this.clock.showData(ctx));
		const respOut = respGuard?.outcome();
		const paid = respGuard
			? respOut?.kind === "attributed"
				? { receipt: respOut.receipt, upstreams: respUpstreams }
				: undefined
			: this.routes.paidOutcomeSince(request.model, beforeSeq);
		if (reported && !leftThroughSend && sameSession) this.state.paidHalted = BYPASSED_SEND;
		if (reported && !respUnattr)
			this.gate.fellToFallback("summary", sentQuote, request.model, paid?.upstreams, sameSession);
		const cost =
			reported && !respUnattr
				? this.gate.ledger("summary", ctx, request.model, response.usage, request, paid?.upstreams, paid?.receipt)
				: null;
		this.state.lastBooked = cost ? cost.total : null;
		record.response = {
			stopReason: response.stopReason,
			seconds: (Date.now() - started) / 1000,
			usage: traceUsage(response.usage, reported ? this.state.lastBooked : 0),
			summaryChars: summary.length,
			error: mismatch ? undefined : response.errorMessage,
		};

		if (expiredAtGate) return fallBack(expiredAtGate);
		if (response.stopReason === "aborted") {
			this.state.decision = this.state.trace(ctx, { ...record, outcome: "cancelled", reason: COMPACTION_ABORTED });
			return { cancel: true };
		}
		if (mismatch) return fallBack(mismatch.reason, mismatch);
		if (pinFail) return exitPinFail(pinFail);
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
			const piUsage: Usage = {
				...response.usage,
				input: piInput,
				cacheRead: 0,
				cacheWrite: 0,
				cacheWrite1h: 0,
				cost: { ...response.usage.cost },
			};
			const read = this.routes.readFor(request.model, this.routes.servedNow(request.model), {
				request,
				tokens: piInput,
			});
			const refCard = savingsPrice(read.values);
			const pricedModel = {
				...read.model,
				cost: {
					input: refCard.input ?? 0,
					output: refCard.output ?? 0,
					cacheRead: refCard.cache_read ?? 0,
					cacheWrite: refCard.cache_write ?? 0,
				},
			};
			record.piEstimate = { input: piInput, cost: calculateCost(pricedModel, piUsage).total };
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
