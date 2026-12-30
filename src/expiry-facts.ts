/**
 * The facts compacting before expiry is decided on (compact-policy.ts's one rule), gathered alike for the status lines,
 * the trigger and the send. Read-only: the status asks the gate through `preview` (nothing quoted or latched) and model
 * data through `dataOnNow`; the trigger and the send leave both to the gate's own quote, which follows them. The
 * published lifetime is read from the live catalog, and the clock only through the view the caller holds.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheView } from "./cache-clock.ts";
import type { ClockView } from "./clock-view.ts";
import { adapterOf, isDirectCodexSseApi } from "./adapters.ts";
import { CODEX_REFUSED } from "./codex-wire.ts";
import {
	cacheUse,
	evaluateCompactBeforeExpiry,
	EXPIRED,
	LIFETIME_CHANGED,
	NO_CACHED_ANSWER,
	NO_REQUEST,
	NOT_CACHED,
	STATED_LIFETIME_DIFFERS,
	type ExpiryFacts,
	type ExpiryVerdict,
} from "./compact-policy.ts";
import { REFUSED } from "./dispatch.ts";
import { expiryMissOf } from "./expiry-miss.ts";
import { formatTokens } from "./format.ts";
import { markerMs } from "./lifetime-evidence.ts";
import type { PaidGate } from "./paid-gate.ts";
import { EXPIRY_UNKNOWN, type CapturedRequest, type KeeperState } from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import { routedRequestCache } from "./stated-lifetime.ts";

/** What the triggers and the status read: the keeper's state, its routes, the paid gate and the clock. */
export interface CompactorParts {
	readonly state: KeeperState;
	readonly routes: RouteReader;
	readonly gate: PaidGate;
	readonly clock: ClockView;
}

/**
 * Gate refusals that hold for the route whatever the next answer brings: the rule reads them first. An account the
 * gateway does not pin the format on is named in its refusal.
 */
const FOR_GOOD: ReadonlySet<string> = new Set([
	REFUSED.registeredHandler,
	REFUSED.pool,
	REFUSED.addsUnknown,
	REFUSED.openRouterTimed,
	CODEX_REFUSED.invalidEndpoint,
	CODEX_REFUSED.unverifiedHandler,
]);
const forGood = (refusal: string): boolean => FOR_GOOD.has(refusal) || refusal.startsWith(REFUSED.accountUnpinned);

/** Why the cached request cannot be repeated now, read from the request captured and the clock's view. */
function requestProblem(captured: boolean, view: CacheView | undefined): string | undefined {
	if (!captured) return NO_REQUEST;
	if (!view) return undefined;
	if (!view.cached) return NOT_CACHED;
	if (view.unknown) return `${EXPIRY_UNKNOWN}: ${view.unknown}`;
	return view.sendBy !== undefined && Date.now() >= view.sendBy ? EXPIRED : undefined;
}

/**
 * The lifetime providers.dev publishes for `request` now, from the live catalog: what the use rule holds a cache to. Kept on the request when its answer settles (`CapturedRequest.settledLifetime`), so a lifetime that changes later
 * (30 min to 12 h, say) cannot time a cache written under the old one.
 */
export const publishedLifetime = (routes: RouteReader, model: Model<Api>, request: CapturedRequest): number | null =>
	routes.readFor(model, undefined, { request }, undefined, routes.liveCatalog(model.provider, model.api)).values
		.lifetime_s;

/**
 * The lifetimes, in ms, a request's own cache markers state (OpenAI's and Kimi's `ttl`), each as it is timed: a published
 * option of the route on its published lifetime (stated-lifetime.ts); none for an implied one.
 */
function statedLifetimes(routes: RouteReader, request: CapturedRequest): number[] {
	const cache =
		request.cache ?? (request.payload ? routedRequestCache(routes, request.model, request.payload) : undefined);
	return (
		cache?.markers.flatMap((marker) => (marker.ms !== undefined && !marker.implied ? [markerMs(marker)!] : [])) ?? []
	);
}

/**
 * The use rule's doubt about the cache in use, if any. It is held to the request whose answer used it (`written`, kept
 * as it settles), not to a later one that failed or was aborted before using it: the lifetime published for that
 * request and for the current one must both be the lifetime the cache was written with (`settled`), and the lifetime
 * either request states itself must be that one too, both ways, as keep-warm's start requires (lifetime-evidence.ts's
 * `agrees`): a cache asked for 30 minutes is not timed on a published 40, nor on 25. A request that states several
 * (a 12-hour breakpoint beside a 30-minute ttl) is the price gate's to refuse, as carrying more than one. With no such
 * answer since the model or branch changed, which cache is alive is not known.
 */
function useRuleDoubt(
	routes: RouteReader,
	model: Model<Api>,
	written: CapturedRequest | undefined,
	request: CapturedRequest,
): string | undefined {
	const settled = written?.settledLifetime;
	if (written === undefined || settled === undefined) return NO_CACHED_ANSWER;
	const asked = [written, request];
	if (asked.some((one) => publishedLifetime(routes, model, one) !== settled)) return LIFETIME_CHANGED;
	const settledMs = settled === null ? null : settled * 1000;
	const statesAnother = (one: CapturedRequest) => {
		const stated = new Set<number | null>(statedLifetimes(routes, one));
		return stated.size === 1 && !stated.has(settledMs);
	};
	return asked.some(statesAnother) ? STATED_LIFETIME_DIFFERS : undefined;
}

/** How the gate's own facts (model data, the route's binding, prices and limits) are read. */
export type GateFacts = "preview" | "quote";

/**
 * The facts on the current connection. `piBlocked` is why Pi's settings keep compaction off, worded by the caller (the
 * trigger's log and the status say it differently); `view` is the clock's read the caller holds, if any. `gateFacts`:
 * the status previews what the gate would say ("preview"); the trigger and the send leave those facts to the gate's
 * quote that follows them ("quote"), so its refusals keep their words and what they latch.
 */
export function expiryFacts(
	{ state, routes, gate, clock }: CompactorParts,
	ctx: ExtensionContext,
	view: CacheView | undefined,
	piBlocked: string | undefined,
	gateFacts: GateFacts = "preview",
): ExpiryFacts {
	const { compactBeforeExpiry, minContextTokens } = state.inEffect();
	const previewed = gateFacts === "preview";
	const dataOn = state.dataOnNow();
	const dataOff =
		previewed && (state.modelDataSeenOff || !dataOn)
			? state.modelDataSeenOff && dataOn
				? "model data from providers.dev was turned off in this session"
				: "model data from providers.dev is off"
			: undefined;
	const tokens = ctx.getContextUsage?.()?.tokens ?? undefined;
	const facts: ExpiryFacts = {
		on: compactBeforeExpiry,
		settingBlock: piBlocked ?? dataOff,
		viaGateway: false,
		gatewayPin: false,
		lifetime: { seconds: null, source: null, hitRate: null },
		cacheUse: "none",
		context:
			tokens === undefined
				? "the context size is unknown"
				: tokens < minContextTokens
					? `the context holds ${formatTokens(tokens)} tokens, under minContextTokens (${formatTokens(minContextTokens)})`
					: undefined,
		keepWarm: false,
		included: false,
	};
	const model = ctx.model;
	// Nothing past the first permanent blocker is read: the rule stops there.
	if (!facts.on || facts.settingBlock || !model) return facts;
	const key = `${model.provider}/${model.id}`;
	const adapter = adapterOf(model.api);
	const viaGateway = routes.isGatewayProvider(model.provider, model.api);
	if (!adapter) return { ...facts, model: { key, api: model.api }, viaGateway };
	// Claude Messages is relied on as pinned, as always; Responses only while the gateway lists its keeper-pin (read live,
	// as pi-provimux read the gateway's model list).
	const gatewayPin = viaGateway && (adapter.pinFormat === "messages" || gate.pinsAtSend(model));
	const branch = ctx.sessionManager.getBranch();
	const request = routes.requestOf(model);
	const read = routes.readFor(
		model,
		routes.servedNow(model),
		{ request, ...(tokens !== undefined ? { tokens } : {}) },
		undefined,
		routes.liveCatalog(model.provider, model.api),
	);
	const answered = state.answerRequest;
	const written = answered?.model.provider === model.provider && answered.model.id === model.id ? answered : undefined;
	const cacheUnknown =
		adapter.wire !== "use" || request === undefined ? undefined : useRuleDoubt(routes, model, written, request);
	const preview = previewed
		? gate.preview("summary", ctx, { model, request, size: tokens ?? 0, timed: true })
		: undefined;
	const refusal = preview && !preview.ok ? preview.reason : undefined;
	const codexRefusal = isDirectCodexSseApi(model.api)
		? state.codexSse.refusal(ctx, model, request, state.sessionId, routes.isGatewayProvider)
		: undefined;
	// What the next answer or its size may change is waited for, not a refusal of the route.
	const waits = new Set([codexRefusal, REFUSED.summaryTier]);
	const period = state.period;
	const gatewayUnconfirmed = viaGateway ? routes.gatewayUnconfirmedReason(model.provider, model.api) : undefined;
	return {
		...facts,
		model: { key, api: model.api },
		viaGateway,
		gatewayPin,
		...(gatewayUnconfirmed ? { gatewayUnconfirmed } : {}),
		routeBlock: [codexRefusal, refusal].find((one) => one !== undefined && forGood(one)),
		lifetime: {
			seconds: read.values.lifetime_s,
			source: read.values.rely_on_source,
			hitRate: read.values.hit_rate_inside,
		},
		tierEvidence: clock.expiryAgainst(model, branch, view),
		cacheUse: cacheUse(branch, model),
		...(cacheUnknown ? { cacheUnknown } : {}),
		missed: expiryMissOf(state.expiryMisses, model),
		gateRefusal: refusal !== undefined && !waits.has(refusal) && !forGood(refusal) ? refusal : undefined,
		request: requestProblem(request !== undefined, view) ?? codexRefusal,
		tierSpan: refusal === REFUSED.summaryTier ? refusal : undefined,
		keepWarm:
			!state.running &&
			period !== undefined &&
			!period.ended &&
			!period.stopped &&
			period.fixed?.model === key &&
			clock.warmerOf(period) === "the extension",
		included: read.values.raw_billing === "included",
	};
}

/** The one rule's verdict on the current connection (`evaluateCompactBeforeExpiry` over `expiryFacts`). */
export const expiryVerdict = (
	parts: CompactorParts,
	ctx: ExtensionContext,
	view: CacheView | undefined,
	piBlocked: string | undefined,
	gateFacts: GateFacts = "preview",
): ExpiryVerdict => evaluateCompactBeforeExpiry(expiryFacts(parts, ctx, view, piBlocked, gateFacts));
