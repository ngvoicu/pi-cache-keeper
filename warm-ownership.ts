/**
 * Idle keep-warm period ownership decision (`evaluatePeriodOwnership`) and period initialization (`startIdlePeriod`),
 * holding the single `startFacts` call site in the extension.
 *
 * Ownership alongside Pi's default idle warmer (`cache_warming_decision` -> `warm-period.ts:answerToPi`):
 * - Taken period (`taken === true`, including guarded `keeper-pin` Claude Messages periods on equal-priority
 *   accounts `A`/`B`/`K`): Pi's idle warmer is told to stop while this extension warms, and stays stopped
 *   (`warmer === "nobody"`) if warming ends (`412` refusal, failure, budget, limit, or mid-idle lifetime/evidence/
 *   `adds`/route invalidation) so Pi never sends an unsafe or unpinned fallback request.
 * - Safety-declined period (`taken === false`, `safetyDeclined === true`, `warmer === "nobody"`): evaluated
 *   independently of non-safety declines whenever `modelDataOn`, `keepWarmMinutes > 0`, and the API is supported (plus
 *   `adds: null` on any gateway route); a Provimux gateway that is rebinding or has not confirmed protocol 3 as Pi goes
 *   idle is checked first, whatever the API or the answer. `answerToPi` returns `"stop"` and any unproven countdown is cleared.
 * - Left-to-Pi period (`taken === false`, `safetyDeclined` false, e.g. `keepWarmMinutes: 0`, `modelData` off,
 *   unsupported API, `thinking` enabled, unpriced route, pooled/multi-model alias, or `unattributed_ordinary` when
 *   lifetime safety holds): `answerToPi` returns `undefined`, leaving idle warming to Pi (unless `/cache-keeper-stop`
 *   holds, in which case Pi is told to stop).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDirectCodexSseApi } from "./adapters.ts";
import { listedBillingOf } from "./billing-watch.ts";
import { PeriodClock, startFacts, type StartFacts } from "./cache-clock.ts";
import { messageArrayKey } from "./cached-request.ts";
import {
	FETCH_APIS,
	missCostOf,
	REFUSED,
	refreshesThatFit,
	refreshLimitOf,
	writeLimitOf,
	type Quote,
} from "./dispatch.ts";
import { formatDuration } from "./format.ts";
import { outputLimitPath, whyNotReplayable, type WarmBudget } from "./keep-warm.ts";
import type { Upstream } from "./models-overrides.ts";
import type { PaidGate } from "./paid-gate.ts";
import {
	GATEWAY_RULE_LABEL,
	lastSafeMoment,
	MIN_OWNED_LIFETIME_MS,
	MODEL_DATA_OFF_WARM,
	PRICE_UNKNOWN_WARM,
	refreshInterval,
	refusalLabel,
	type KeeperState,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import { addsUnknown, reached } from "./shown.ts";
import { routedRequestCache } from "./stated-lifetime.ts";
import { seenFor } from "./stop-record.ts";
import { WAITING } from "./warm-period.ts";

const SAFETY_REFUSALS: ReadonlySet<string> = new Set([
	REFUSED.addsUnknown,
	REFUSED.lifetime,
	REFUSED.lifetimeZero,
	REFUSED.hourOption,
]);

export function evaluatePeriodOwnership(
	state: KeeperState,
	routes: RouteReader,
	gate: PaidGate,
	facts: StartFacts | undefined,
	model: Model<Api> | undefined,
	route: { identity: string; changed?: "while out" | "after the answer" | "unnamed"; upstreams?: Upstream[] },
	ctx: ExtensionContext,
):
	| { reason: string; label?: string; safetyDeclined?: boolean }
	| { clock: PeriodClock; quote: Quote; adds: Record<string, string> } {
	const no = (label: string | undefined, reason: string, safetyDeclined = false) => ({
		reason,
		...(label ? { label } : {}),
		...(safetyDeclined ? { safetyDeclined: true } : {}),
	});
	// Nothing paid goes through a gateway that is missing, mismatched, or not confirmed, Pi's own refreshes included.
	const unconfirmed =
		model && state.modelDataOn() ? routes.gatewayUnconfirmedReason(model.provider, model.api) : undefined;
	if (unconfirmed) return no(refusalLabel(unconfirmed), unconfirmed, true);
	const fellBack = state.fallbackFor(model);
	if (fellBack) return no("until your next message", state.fallbackLine(fellBack.key, fellBack.at));
	if (facts?.answeredAt === undefined) return no(undefined, "no answer has read or written the prompt cache yet");
	if (!state.modelDataOn()) return no("model data off", MODEL_DATA_OFF_WARM);
	if (route.changed === "unnamed") {
		return no(
			"the route is unknown",
			"the proxy did not name the route that served the last answer, so which route's cache it wrote is not known",
		);
	}
	const currentRoute = model ? routes.routeOf(model, route.upstreams) : undefined;
	if (currentRoute && addsUnknown(currentRoute)) {
		return no(GATEWAY_RULE_LABEL, REFUSED.addsUnknown, true);
	}
	const answerRequest = state.answerRequest;
	const request = answerRequest && answerRequest.answeredAt === facts.answeredAt ? answerRequest : undefined;
	const activeApi = request?.model.api ?? model?.api;
	const supportedApi = activeApi !== undefined && (FETCH_APIS.has(activeApi) || isDirectCodexSseApi(activeApi));
	if (model && activeApi && isDirectCodexSseApi(activeApi)) {
		const codexRefusal = state.codexSse.refusal(ctx, model, request, state.sessionId, routes.isGatewayProvider);
		if (codexRefusal) return no(refusalLabel(codexRefusal), codexRefusal);
	}
	const liveCatalog = model ? routes.liveCatalog(model.provider, model.api) : undefined;
	const knownEntry =
		liveCatalog !== undefined &&
		liveCatalog.snapshot !== null &&
		currentRoute !== undefined &&
		reached(liveCatalog, currentRoute).length > 0;
	if (!facts.lifetime) {
		const askedLong =
			answerRequest !== undefined && (answerRequest.tier === "long" || answerRequest.cache?.tier === "long");
		const safety = supportedApi && knownEntry && askedLong;
		return no("no cache lifetime", safety ? REFUSED.lifetime : "the cache lifetime is unknown", safety);
	}
	if (facts.lifetime.ms <= 0 && supportedApi) {
		return no("no safe cache lifetime", REFUSED.lifetimeZero, true);
	}
	if (facts.lifetime.ms < MIN_OWNED_LIFETIME_MS) {
		return no(
			"lifetime under a minute",
			`the cache lifetime (${formatDuration(facts.lifetime.ms)}) is under a minute, the shortest this extension keeps warm`,
		);
	}
	if (!facts.cached) return no("last answer used no cache", "the last answer did not use the prompt cache");

	// Evaluate lifetime/evidence/adds safety independently of non-safety declines (e.g. thinking enabled,
	// missing price, missing output limit, route change, or low-discount pricing) whenever the API is
	// supported and providers.dev publishes an entry for this route.
	const cache =
		request?.payload && !request.resent
			? (request.cache ?? routedRequestCache(routes, request.model, request.payload))
			: undefined;
	let live: ReturnType<RouteReader["livePeriodData"]> | undefined;
	let started: ReturnType<typeof PeriodClock.start> | undefined;
	const checkLifetimeSafety = () => {
		if (!request || !cache) return undefined;
		if (cache.tier === "long" && routes.longAskedUnread(request, route.upstreams)) {
			return no(
				"lifetime differs from the data",
				"the request's cache lifetime does not match the model data",
				true,
			);
		}
		const asking = {
			request,
			...(facts.answerPrompt !== undefined ? { tokens: facts.answerPrompt } : {}),
		};
		live = routes.livePeriodData(request.model, route.upstreams, asking);
		started = PeriodClock.start({
			facts,
			api: request.model.api,
			cache,
			dataMs: live.dataMs,
			baseMs: live.baseMs,
			longMs: live.longMs,
			routeKey: route.identity,
			adds: live.adds,
		});
		if ("declined" in started) {
			const reason =
				started.declined.reason === "the cache lifetime is unknown"
					? live.dataMs !== undefined && live.dataMs <= 0
						? REFUSED.lifetimeZero
						: REFUSED.lifetime
					: started.declined.reason;
			return no(started.declined.label, reason, true);
		}
		return undefined;
	};
	if (supportedApi && knownEntry && request && cache && !cache.unreadable && !cache.mixed) {
		const unsafe = checkLifetimeSafety();
		if (unsafe) return unsafe;
	}

	if (Date.now() > lastSafeMoment(facts.answeredAt, facts.lifetime.ms)) {
		return no(
			"no time to refresh",
			"the cache counted from the last answer, which started streaming more than one cache lifetime before its end, reached its last safe refresh moment before Pi went idle",
		);
	}
	if (!request) {
		return no("request not seen", "the request of the last answer was not captured");
	}
	if (request.resent) {
		return no(
			"request re-sent",
			"Pi re-sent the last answer's request in another form after the provider rejected it (strict tools over the provider's limits), so the request the extension saw is not the one whose cache the answer wrote",
		);
	}
	if (!request.payload) {
		return no("no request to re-send", `${request.model.api} requests cannot be re-sent`);
	}
	if (!FETCH_APIS.has(request.model.api) && !isDirectCodexSseApi(request.model.api)) {
		return no(
			`${request.model.api} not re-sent`,
			`this API's requests are not re-sent by the extension (${request.model.api})`,
		);
	}
	if (!messageArrayKey(request.payload)) {
		return no(
			"request not checkable",
			`the ${request.model.api} request has no message list the extension can check`,
		);
	}
	if (!outputLimitPath(request.model.api, request.payload)) {
		return no("no output limit", "the request carries no output limit the extension can cap");
	}
	const thinking = whyNotReplayable(request.payload);
	if (thinking) return no("thinking on", thinking);
	if (cache!.unreadable) {
		return no(
			"unreadable cache marker",
			`the request carries a cache marker the extension does not read (${cache!.unreadable})`,
		);
	}
	if (cache!.mixed) {
		return no("several cache lifetimes", REFUSED.severalLifetimes);
	}
	if (route.changed === "while out") {
		return no(
			"the route changed",
			"the proxy reported different routes for this model while the last answer's request was out, so which route's cache it wrote is not known",
		);
	}
	if (route.changed === "after the answer") {
		return no(
			"the route changed",
			"the proxy reported a route for this model after the last answer ended that is not the answer's own (or none for the answer itself), so which route's cache it wrote is not known",
		);
	}
	const gated = gate.quoteFor("refresh", ctx, {
		model: request.model,
		request,
		size: facts.answerPrompt ?? 0,
		...(route.upstreams ? { served: route.upstreams } : {}),
	});
	if (!gated.ok) {
		return no(
			refusalLabel(gated.reason),
			gated.reason === REFUSED.price ? PRICE_UNKNOWN_WARM : gated.reason,
			SAFETY_REFUSALS.has(gated.reason),
		);
	}
	if (!live || !started) {
		const unsafe = checkLifetimeSafety();
		if (unsafe) return unsafe;
	}
	if (!(missCostOf(gated.quote) > 0)) {
		return no(
			"a miss costs nothing",
			"providers.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read, so there is nothing to keep warm",
		);
	}
	if (refreshLimitOf(gated.quote) < 1) {
		return no("a refresh costs a miss", "at this model's prices a refresh costs as much as a miss");
	}
	return { clock: (started as { clock: PeriodClock }).clock, quote: gated.quote, adds: { ...(live!.adds ?? {}) } };
}

/** Enter idle and initialize a new `WarmPeriod` when a fresh answer arrived (the sole `startFacts` call site). */
export function startIdlePeriod(
	state: KeeperState,
	routes: RouteReader,
	gate: PaidGate,
	ctx: ExtensionContext,
	fresh = false,
): void {
	state.lastCtx = ctx;
	state.running = false;
	const answerRequest = state.answerRequest;
	let requested = answerRequest?.tier ?? answerRequest?.cache?.tier ?? "short";
	const model = ctx.model;
	const key = model ? `${model.provider}/${model.id}` : "";
	const asked =
		answerRequest && `${answerRequest.model.provider}/${answerRequest.model.id}` === key ? answerRequest : undefined;
	const sentSeq = asked?.sentSeq ?? routes.answers.order;
	const answeredSeq = asked?.answeredSeq ?? routes.answers.order;
	const ofModel = routes.answers.runLog.filter((r) => r.key === key);
	const inWindow = ofModel.filter((r) => r.seq > sentSeq && r.seq < answeredSeq);
	const reported = inWindow[0];
	const later = ofModel.filter((r) => r.seq > answeredSeq);
	const postCompleted = !reported && later.length === 1 ? later[0] : undefined;
	const chosen = reported ?? postCompleted;
	const extraLater = postCompleted ? [] : later;
	if (chosen && chosen.upstreams.length === 1 && chosen.upstreams[0]?.account && asked) {
		requested = routes.shownTier(asked, chosen.upstreams) ?? requested;
	}
	const route = {
		identity: chosen?.identity ?? (model ? routes.standIn(model) : "none reported"),
		changed:
			chosen?.upstreams.length === 0
				? ("unnamed" as const)
				: inWindow.some((r) => r.identity !== chosen?.identity)
					? ("while out" as const)
					: extraLater.some((r) => chosen === undefined || r.identity !== chosen.identity)
						? ("after the answer" as const)
						: undefined,
		...(chosen ? { upstreams: chosen.upstreams } : {}),
	};
	const asking = { request: answerRequest };
	const branch = model ? ctx.sessionManager.getBranch() : [];
	const facts = model
		? startFacts(
				routes.livePeriodData(model, chosen?.upstreams, asking).model,
				branch,
				requested,
				routes.answers.receiptAt(ctx, model, branch),
			)
		: undefined;
	const answeredAt = facts?.answeredAt;
	if (!fresh && state.period && (answeredAt === undefined || answeredAt === state.period.answeredAt)) return;
	state.paidHalted = undefined;
	const took = evaluatePeriodOwnership(state, routes, gate, facts, answerRequest?.model ?? ctx.model, route, ctx);
	const why = "reason" in took ? took : undefined;
	const clock = "clock" in took ? took.clock : undefined;
	const request = clock ? answerRequest : undefined;
	const onAtStart = state.warmMinutes(true) > 0;
	const startQuote = "quote" in took ? took.quote : undefined;
	// The billing the route is quoted at as Pi goes idle, keep-warm on or off: a timed send billed otherwise is refused.
	// Read only: a quote that can't be read leaves nothing to compare, never the idle period unstarted.
	const previewed = (): Quote | undefined => {
		try {
			const verdict =
				asked &&
				gate.preview("summary", ctx, {
					model: asked.model,
					request: asked,
					size: facts?.answerPrompt ?? 0,
				});
			return verdict && verdict.ok ? verdict.quote : undefined;
		} catch {
			return undefined;
		}
	};
	const quotedAtIdle = startQuote ?? previewed();
	const startAdds = "adds" in took ? took.adds : undefined;
	const budget: WarmBudget | undefined =
		request && startQuote
			? {
					priced: true,
					refreshCost: startQuote.expected,
					missCost: missCostOf(startQuote),
					refreshLimit: refreshLimitOf(
						startQuote,
						refreshesThatFit(state.warmMinutes(true), refreshInterval(facts?.lifetime?.ms ?? 0) / 1000),
					),
					writeLimit: writeLimitOf(startQuote.size),
					billing: startQuote.billing ?? null,
				}
			: undefined;
	const fixed =
		request && model && clock
			? { model: `${model.provider}/${model.id}`, tier: requested, requested, adds: startAdds ?? {} }
			: undefined;
	state.period = {
		warm: WAITING,
		get ended() {
			return this.warm.phase === "ended" ? { stop: this.warm.stop, reason: this.warm.reason } : undefined;
		},
		answeredAt,
		idleSince: Date.now(),
		notOwned: why?.reason,
		...(why?.label ? { notOwnedLabel: why.label } : {}),
		...(model ? { model: `${model.provider}/${model.id}` } : {}),
		onAtStart,
		seen: seenFor(ctx.sessionManager.getSessionId(), state.agentDir, state.instanceScope),
		since: sentSeq,
		taken: onAtStart && clock !== undefined && budget !== undefined && fixed !== undefined,
		...(why?.safetyDeclined && onAtStart ? { safetyDeclined: true } : {}),
		...(clock ? { clock } : {}),
		...(fixed && facts?.lifetime
			? {
					logged: {
						model: fixed.model,
						lifetimeSeconds: facts.lifetime.ms / 1000,
						lifetimeSource: facts.lifetime.source,
					},
				}
			: {}),
		request,
		budget,
		...(startQuote ? { quote: startQuote } : {}),
		spending: { spent: 0, refreshes: 0, written: 0 },
		fixed,
		billing: {
			atStart: model && listedBillingOf(routes.gatewayModelRoute(model.provider, model.id)?.accounts),
			...(quotedAtIdle?.billing !== undefined ? { quoted: quotedAtIdle.billing } : {}),
		},
	};
}
