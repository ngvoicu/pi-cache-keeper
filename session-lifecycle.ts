/**
 * Pi session event handlers and `provimux:bridge:v4` event subscriptions.
 */
import { randomUUID } from "node:crypto";
import { calculateCost, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProvimuxBridgeClient } from "./bridge-client.ts";
import { isPlainObject, withLongSettings, withSharedPrefixCache } from "./cached-request.ts";
import type { CatalogSync } from "./catalog-sync.ts";
import type { ClockView } from "./clock-view.ts";
import type { Compactor } from "./compact.ts";
import { publishedLifetime } from "./expiry-facts.ts";
import { requestCache } from "./keep-warm.ts";
import type { KeeperPinController } from "./keeper-pin.ts";
import { piWarmMisfit } from "./pi-warm-fit.ts";
import {
	BRIDGE_API,
	hhmm,
	ifSessionAlive,
	lastAnswerOf,
	RESENT_DIAGNOSTICS,
	STATUS_KEY,
	traceUsage,
	type KeeperState,
} from "./profile-state.ts";
import { bindRuntimeRetention } from "./retention.ts";
import type { RouteReader } from "./route-reader.ts";
import { savingsPrice } from "./shown.ts";
import { noteMessage } from "./stop-record.ts";
import { answerToPi } from "./warm-period.ts";
import type { WarmRunner } from "./warm-runner.ts";

export interface LifecycleDeps {
	readonly pi: ExtensionAPI;
	readonly state: KeeperState;
	readonly bridge: ProvimuxBridgeClient;
	readonly routes: RouteReader;
	readonly catalogSync: CatalogSync;
	readonly clock: ClockView;
	readonly warmRunner: WarmRunner;
	readonly compactor: Compactor;
	readonly keeperPin?: KeeperPinController;
	readonly startTimer: (ctx: ExtensionContext, triedFor?: number) => void;
}

export function registerSessionLifecycle(deps: LifecycleDeps): void {
	const { pi, state, bridge, routes, catalogSync, clock, warmRunner, compactor, keeperPin, startTimer } = deps;
	const instanceId = `keeper-${randomUUID()}`;
	let unbindRetention: (() => void) | undefined;

	const reconcileTimer = (ctx: ExtensionContext): void => {
		if (state.running || state.warming) return;
		const view = clock.look(ctx);
		if (view.sendBy !== undefined) return;
		if (view.regime !== "period") {
			if (state.ticker) clock.stopTimer(ctx, false);
			if (view.lifetime === undefined || !view.cached) state.countdown = undefined;
		} else if (state.ticker) {
			startTimer(ctx);
		} else if (view.lifetime === undefined) {
			state.countdown = undefined;
		}
	};

	const unsubConnect = bridge.onConnect(() => clock.syncKeeperActive());

	const unsubStartup = bridge.onStartupUpdate(() => {
		const ctx = state.sessionCtx;
		if (!ctx || bridge.isRebindPending()) return;
		ifSessionAlive(() => {
			reconcileTimer(ctx);
			clock.showData(ctx);
			catalogSync.fetchMissingProviders(ctx);
		});
	});

	const turnSentSeq = new Map<string, number>();
	const unattrSeq = new Map<string, number>();
	const unattributedEnds = new Set<string>();

	const unsubOutcome = bridge.onConfirmedTurnOutcome((event) => {
		const { unheldProviders } = routes.answers.applyConfirmedOutcome(event);
		const key = `${event.providerId}/${event.modelId}`;
		if (event.kind === "unattributed_ordinary") unattrSeq.set(key, routes.answers.order);
		const ctx = state.sessionCtx;
		if (!ctx) return;
		if (event.kind === "attributed" && event.operation === "ordinary" && routes.answers.liveNamed?.key === key) {
			ifSessionAlive(() => {
				const sentSeq = turnSentSeq.get(key);
				if (sentSeq !== undefined && (routes.answers.answerEnds.get(key) ?? -1) < sentSeq) return;
				const last = lastAnswerOf(ctx.sessionManager.getBranch(), {
					provider: event.providerId,
					id: event.modelId,
				});
				if (last && routes.answers.liveNamed) {
					const entryKey = `${key} ${last.at}`;
					if (!routes.answers.namedAnswers.has(entryKey) && !unattributedEnds.has(entryKey))
						routes.answers.namedAnswers.set(entryKey, routes.answers.liveNamed.named);
				}
			});
		}
		ifSessionAlive(() => {
			reconcileTimer(ctx);
			clock.showData(ctx);
		});
		if (unheldProviders.length > 0) ifSessionAlive(() => catalogSync.fetchMissingProviders(ctx));
	});

	pi.on("context_with_system", (event) => {
		state.pendingTranscript = [...event.messages];
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!ctx.model || !isPlainObject(event.payload)) {
			state.pendingTranscript = undefined;
			return undefined;
		}
		if (typeof event.payload.model === "string" && event.payload.model !== ctx.model.id) return undefined;
		const reqSeq = ++routes.answers.order;
		turnSentSeq.set(`${ctx.model.provider}/${ctx.model.id}`, reqSeq);
		const transcript = state.pendingTranscript;
		state.pendingTranscript = undefined;
		const retention = state.effectiveRetention();
		const shared = routes.sharedFor(ctx.model, ctx.cwd, retention);
		let payload = shared ? withSharedPrefixCache(event.payload, shared.key, shared.ttl) : event.payload;
		const sharedPrefix = payload !== event.payload;
		const long = retention === "long" ? routes.longFor(ctx.model) : null;
		if (long) payload = withLongSettings(payload, long.settings);
		if (transcript) {
			const tier = routes.shownTier({ model: ctx.model, payload }) ?? retention;
			state.captured = {
				transcript,
				payload,
				model: ctx.model,
				at: Date.now(),
				tier,
				cache: requestCache(payload, routes.longFor(ctx.model)?.value),
				sharedPrefix,
				sentSeq: reqSeq,
			};
		}
		return payload === event.payload ? undefined : payload;
	});

	pi.on("message_start", (event, ctx) => {
		const transcript = state.pendingTranscript;
		state.pendingTranscript = undefined;
		let startSeq: number | undefined;
		if (event.message.role === "assistant") {
			const msg = event.message as { provider?: unknown; model?: unknown };
			const startKey =
				typeof msg.provider === "string" && typeof msg.model === "string"
					? `${msg.provider}/${msg.model}`
					: ctx.model
						? `${ctx.model.provider}/${ctx.model.id}`
						: undefined;
			if (startKey) turnSentSeq.set(startKey, (startSeq = ++routes.answers.order));
		}
		if (transcript && event.message.role === "assistant" && ctx.model?.api === BRIDGE_API) {
			state.captured = {
				transcript,
				model: ctx.model,
				at: Date.now(),
				tier: state.effectiveRetention(),
				sentSeq: startSeq ?? ++routes.answers.order,
			};
		}
	});

	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			const key = `${message.provider}/${message.model}`;
			const since = routes.answers.answerEnds.get(key) ?? -1;
			routes.answers.answerEnds.set(key, routes.answers.order);
			if (routes.answers.liveNamed && routes.answers.liveNamed.key === key && routes.answers.liveNamed.seq > since) {
				routes.answers.namedAnswers.set(`${key} ${message.timestamp}`, routes.answers.liveNamed.named);
			} else if ((unattrSeq.get(key) ?? -1) > since) {
				unattributedEnds.add(`${key} ${message.timestamp}`);
			}
		}
		if (message.role !== "assistant" || !state.captured || state.captured.answeredAt !== undefined) return;
		if (message.usage.cacheRead + message.usage.cacheWrite <= 0) return;
		state.captured.answeredAt = message.timestamp;
		state.captured.answeredSeq = ++routes.answers.order;
		state.captured.settledLifetime = publishedLifetime(routes, state.captured.model, state.captured);
		if (message.diagnostics?.some((d) => RESENT_DIAGNOSTICS.has(d.type))) state.captured.resent = true;
		state.answerRequest = state.captured;
	});

	pi.on("session_start", (_event, ctx) => {
		state.sessionCtx = ctx;
		state.interactive = ctx.hasUI;
		state.modelDataSeenOff = false;
		state.paidHalted = undefined;
		const nextSessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== undefined && state.sessionId !== nextSessionId) {
			routes.answers.provenAnswers.clear();
			routes.answers.paidOutcomes.clear();
			state.expiryMisses.clear();
			turnSentSeq.clear();
			unattrSeq.clear();
			unattributedEnds.clear();
		}
		state.sessionId = nextSessionId;
		state.readOwn(ctx);
		state.ownWriter.hasUI = ctx.hasUI;
		state.lineWriters.set(state.sessionId, state.ownWriter);
		unbindRetention?.();
		unbindRetention = bindRuntimeRetention(
			ctx.modelRegistry,
			instanceId,
			() => state.sessionId,
			(model) => {
				const eff = state.effectiveRetention(state.interactive);
				if (eff !== "long") return eff;
				const m =
					isPlainObject(model) && typeof model.provider === "string" && typeof model.id === "string"
						? (model as unknown as Model<Api>)
						: ctx.model;
				return m && !routes.allowsLong(m) ? "short" : eff;
			},
		);
		warmRunner.goIdle(ctx, true);
		clock.obeyStop(ctx, true);
		clock.noteLeft(ctx);
		startTimer(ctx);
		if (state.config.modelData) bridge.rediscover();
		clock.showData(ctx);
		catalogSync.refreshDataIfDue(ctx);
		if (ctx.hasUI && !state.onResize) {
			state.onResize = () => {
				const current = state.sessionCtx;
				if (current) ifSessionAlive(() => clock.renderFooter(current));
			};
			process.stdout.on("resize", state.onResize);
		}
	});

	pi.on("cache_warming_decision", (event, ctx) => {
		const p = state.period;
		state.keepWarmSetting(true);
		clock.obeyStop(ctx, true);
		const idle = !state.running && ctx.isIdle();
		const view = idle && p?.taken ? clock.look(ctx) : undefined;
		const currentKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const otherModel = p?.model !== undefined && currentKey !== undefined && p.model !== currentKey;
		const rawWho = clock.warmerOf(state.period);
		const who =
			(rawWho === "Pi, handed over" && view?.regime !== "period") ||
			(rawWho === "nobody" && p?.safetyDeclined === true && otherModel)
				? "Pi"
				: rawWho;
		clock.syncKeeperActive();
		const action = answerToPi({ warmer: who, idle, goneBy: view?.goneBy, now: Date.now() });
		if (action && p) {
			const given = p.stopped && `/cache-keeper-stop (given at ${hhmm(p.stopped.at)}) holds until your next message`;
			state.trace(ctx, {
				...clock.warmBase(ctx, p, view?.sendBy ?? Date.now(), {
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					lifetimeSeconds: view?.lifetime && view.lifetime.ms / 1000,
					lifetimeSource: view?.lifetime?.source,
				}),
				action: "pi-stopped",
				reason: `${
					who === "nobody, stopped" && given
						? given
						: who === "Pi, handed over"
							? "this idle period's cache is gone by everything seen, Pi's own refreshes included, so a refresh would write it again"
							: who === "nobody" && p.safetyDeclined && p.notOwned
								? p.notOwned
								: "this extension keeps this idle period's cache warm"
				} (Pi would have ${event.action === "warm" ? "refreshed" : "stopped"})`,
				...(p.taken && p.budget ? { budget: clock.budgetRecord({ ...p, budget: p.budget }) } : {}),
			});
			return { action };
		}
		// Pi's refresh comes at a time set by another lifetime than the cache in use: told to stop, idle or running.
		const entries = ctx.model ? ctx.sessionManager.getBranch() : [];
		const misfit = ctx.model && piWarmMisfit(state, routes, ctx.model, entries);
		const mistimed = misfit && answerToPi({ warmer: who, idle, goneBy: view?.goneBy, now: Date.now(), misfit: true });
		if (misfit && mistimed && ctx.model) {
			const answer = lastAnswerOf(entries, ctx.model);
			const expiresAt =
				answer && misfit.lifetimeSeconds !== undefined ? answer.at + misfit.lifetimeSeconds * 1000 : 0;
			state.trace(ctx, {
				event: "warm",
				action: "pi-stopped",
				secondsLeft: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
				model: currentKey,
				...(misfit.lifetimeSeconds !== undefined ? { lifetimeSeconds: misfit.lifetimeSeconds } : {}),
				...(idle ? {} : { running: true as const }),
				reason: `${misfit.reason} (Pi would have ${event.action === "warm" ? "refreshed" : "stopped"})`,
			});
			return { action: mistimed };
		}
		if (event.action === "warm") state.piWarmAt = Date.now();
		return undefined;
	});

	pi.on("input", (_event, ctx) => {
		const record = state.stopRecord(true);
		if (record === null || !("unreadable" in record)) {
			noteMessage(ctx.sessionManager.getSessionId(), record?.id ?? null, state.agentDir, state.instanceScope);
		}
		return undefined;
	});

	pi.on("agent_start", (_event, ctx) => {
		routes.answers.liveNamed = undefined;
		routes.answers.runLog = [];
		state.abortWarm();
		state.running = true;
		clock.stopTimer(ctx, false);
		if (ctx.hasUI && ctx.model && clock.look(ctx).lifetime) state.countdown = { state: "running" };
		clock.renderFooter(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		warmRunner.goIdle(ctx);
		routes.answers.keepNamed(ctx);
		clock.obeyStop(ctx, true);
		clock.noteLeft(ctx);
		clock.showData(ctx);
		if (!compactor.compactWhenFull(ctx)) startTimer(ctx);
	});

	pi.on("session_before_compact", (event, ctx) => compactor.handleBeforeCompact(event, ctx));

	pi.on("session_compact", (event, ctx) => {
		const entry = event.compactionEntry;
		const read =
			ctx.model && routes.readFor(ctx.model, routes.servedNow(ctx.model), { request: routes.requestOf(ctx.model) });
		const piCost = (): number | null => {
			if (!read || !entry.usage) return 0;
			const card = savingsPrice(read.values);
			if (card.input === null || card.output === null) return null;
			// A cache meter the summary used with no price makes the cost unknown; a known zero is a price, and a meter
			// it did not use leaves the estimate as it is.
			const { cacheRead, cacheWrite } = entry.usage;
			if ((cacheRead > 0 && card.cache_read === null) || (cacheWrite > 0 && card.cache_write === null)) return null;
			return calculateCost(
				{
					...read.model,
					cost: {
						input: card.input ?? 0,
						output: card.output ?? 0,
						cacheRead: card.cache_read ?? 0,
						cacheWrite: card.cache_write ?? 0,
					},
				},
				{ ...entry.usage, cost: { ...entry.usage.cost } },
			).total;
		};
		const result = state.trace(ctx, {
			event: "result",
			trigger: state.compactionTrigger ?? event.reason,
			by: event.fromExtension ? "extension" : "pi",
			entryId: entry.id,
			tokensBefore: entry.tokensBefore,
			usage: entry.usage
				? traceUsage(
						entry.usage,
						event.fromExtension && state.lastBooked !== undefined ? state.lastBooked : piCost(),
					)
				: undefined,
			...(!event.fromExtension && read ? { billing: read.values.raw_billing } : {}),
			summaryChars: entry.summary.length,
		});
		const records = state.decision ? [state.decision, result] : [result];
		setTimeout(() => ifSessionAlive(() => state.showCard(records)), 0);
		state.decision = undefined;
		state.compactionTrigger = undefined;
		clock.forget(ctx);
		clock.showData(ctx);
	});

	pi.on("session_compact_failed", (event, ctx) => {
		const failed = state.trace(ctx, {
			event: "failed",
			trigger: state.compactionTrigger ?? event.reason,
			aborted: event.aborted,
			error: event.errorMessage,
		});
		if (state.decision) {
			state.showCard(
				state.decision.outcome === "cancelled" && event.aborted ? [state.decision] : [state.decision, failed],
			);
		}
		state.decision = undefined;
		state.compactionTrigger = undefined;
	});

	pi.on("model_select", (_event, ctx) => {
		routes.answers.answeredBy.clear();
		routes.answers.paidOutcomes.clear();
		routes.answers.unattributedKeys.clear();
		routes.answers.provenAnswers.clear();
		clock.forget(ctx);
		clock.showData(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		routes.answers.answeredBy.clear();
		routes.answers.paidOutcomes.clear();
		routes.answers.liveNamed = undefined;
		routes.answers.provenAnswers.clear();
		turnSentSeq.clear();
		unattrSeq.clear();
		unattributedEnds.clear();
		state.readOwn(ctx);
		clock.forget(ctx);
		startTimer(ctx);
		clock.showData(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		state.sessionCtx = undefined;
		if (state.sessionId !== undefined && state.lineWriters.get(state.sessionId) === state.ownWriter) {
			state.lineWriters.delete(state.sessionId);
		}
		unbindRetention?.();
		unbindRetention = undefined;
		unsubConnect();
		unsubStartup();
		unsubOutcome();
		keeperPin?.disposeAll();
		bridge.dispose();
		if (!state.config.modelData) state.dataAbort?.abort();
		state.dataAbort = undefined;
		if (state.onResize) process.stdout.off("resize", state.onResize);
		state.onResize = undefined;
		state.abortWarm();
		clock.stopTimer(ctx, false);
		state.footerText = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
