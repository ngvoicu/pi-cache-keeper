/**
 * The single dispatch gate wrapper & display-only ledger layer.
 * Every paid `streamSimple` and `ctx.compact` call in the entire extension goes strictly through
 * `dispatchStream` and `dispatchCompact`, both requiring an `Approved` quote produced only by `mayDispatch`.
 */
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { billingFlip, listedBillingOf, quotedBillingChange } from "./billing-watch.ts";
import type { KeeperTurnOutcome } from "./bridge-client.ts";
import { latestWrite } from "./cache-state.ts";
import type { Payload } from "./cached-request.ts";
import {
	bodyLifetime,
	buildSituation,
	mayDispatch,
	REFUSED,
	registeredHandlerServes,
	requestLifetime,
	samePriceAt,
	servingOf,
	type Approved,
	type DispatchInput,
	type GatewayServing,
	type PaidKind,
	type Quote,
	type Verdict,
} from "./dispatch.ts";
import { isGuarded, type KeeperPinController, type TrackedKeeperSend } from "./keeper-pin.ts";
import { azureBilling } from "./azure-billing.ts";
import { estimate, type Estimate } from "./ledger.ts";
import { written } from "./lifetime-evidence.ts";
import type { KeeperState, QuoteAsk } from "./profile-state.ts";
import type * as R from "../readings/index.ts";
import type { RouteReader } from "./route-reader.ts";
import { carriedLifetime, claudeBlockFromPayload, reached, regionFromPayload, shownValues } from "./shown.ts";

/** The ONLY `registry.streamSimple` call site in `pi-cache-keeper` (requires an `Approved` quote). */
export const dispatchStream = (
	_approved: Approved,
	registry: ExtensionContext["modelRegistry"],
	...args: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>
) => registry.streamSimple(...args);

/** The ONLY `ctx.compact` call site in `pi-cache-keeper` (requires an `Approved` quote). */
export const dispatchCompact = (
	_approved: Approved,
	ctx: ExtensionContext,
	options: Parameters<ExtensionContext["compact"]>[0],
) => ctx.compact(options);

type SendCheck = (body: RequestInit["body"], input: Parameters<typeof fetch>[0]) => string | undefined;

/** Checked transport wrapper: re-evaluates `check()` synchronously before calling `fetch`. */
export const sendChecked =
	(check: SendCheck, sent: () => void, own?: typeof fetch) =>
	(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		let why: string | undefined;
		try {
			why = check(init?.body, input);
		} catch (error) {
			why = error instanceof Error ? error.message : String(error);
		}
		if (why) return Promise.reject(new Error(why));
		sent();
		return (own ?? globalThis.fetch)(input, init);
	};

const ZERO_COST: Usage["cost"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
	totalFromProvider: false,
};

/** Attach display-only ledger estimate onto Pi's stored compaction usage object, zeroing `cost` when settlement is unknown. */
export const withEstimate = (usage: Usage, cost: Estimate | null): Usage => ({
	...usage,
	cost: cost ? { ...cost, totalFromProvider: false } : { ...ZERO_COST },
});

export class PaidGate {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly keeperPin?: KeeperPinController;

	constructor(state: KeeperState, routes: RouteReader, keeperPin?: KeeperPinController) {
		this.state = state;
		this.routes = routes;
		this.keeperPin = keeperPin;
	}

	registeredHandlerOf = (ctx: ExtensionContext | undefined, model: Model<Api>): boolean => {
		try {
			const registry = (ctx ?? this.state.sessionCtx ?? this.state.lastCtx)?.modelRegistry as
				| {
						getRegisteredProviderConfig?: (
							provider: string,
						) => { api?: string; streamSimple?: unknown } | undefined;
				  }
				| undefined;
			return registeredHandlerServes(
				registry?.getRegisteredProviderConfig?.(model.provider),
				model.api,
				this.keeperPin?.sendsKeeperFetch(model) ?? false,
			);
		} catch {
			return true;
		}
	};

	dispatchInput = (
		kind: PaidKind,
		ctx: ExtensionContext | undefined,
		ask: QuoteAsk,
		forLedger = false,
		peek = false,
	): DispatchInput | Extract<Verdict, { ok: false }> => {
		if (!forLedger) {
			const blocked = this.routes.dispatchBlock(ctx, ask);
			if (blocked) return { ok: false as const, reason: blocked, halt: false };
		}
		const held = this.routes.catalog(ask.model.provider, ask.model.api);
		const isGateway = this.routes.isGatewayProvider(ask.model.provider, ask.model.api);
		const elig = isGateway && !forLedger ? this.keeperPin?.eligibility(ask.model) : undefined;
		const pin = isGuarded(elig) ? elig : undefined;
		if (pin && !pin.ok)
			return { ok: false as const, reason: pin.reason, halt: !pin.reason.includes("no confirmed ordinary") };
		const pinnedProven = pin?.proven;
		if (pinnedProven && ask.served) {
			const s = ask.served.length === 1 ? ask.served[0] : undefined;
			if (
				!s ||
				s.account !== pinnedProven.account ||
				(s.entry !== null && s.entry !== undefined && s.entry !== pinnedProven.entry)
			)
				return { ok: false as const, reason: REFUSED.routeChanged, halt: false };
		}
		const served = pinnedProven ? pinnedProven.upstreams : (ask.served ?? this.routes.servedNow(ask.model));
		const route = this.routes.routeOf(ask.model, served, undefined, elig);
		const single = served?.length === 1 ? served[0] : undefined;
		const marker = pinnedProven ? pinnedProven.account : (single?.account ?? null);
		const billingMode = pinnedProven ? pinnedProven.billingMode : single ? (single.billingMode ?? null) : undefined;
		const modelRoute = isGateway ? this.routes.gatewayModelRoute(ask.model.provider, ask.model.id) : undefined;
		if (!forLedger && ask.timed) {
			const flip = billingFlip(this.periodBilling(ask), marker, listedBillingOf(modelRoute?.accounts));
			if (flip) return { ok: false as const, reason: flip, halt: false };
		}
		const gateway: GatewayServing | undefined = isGateway
			? {
					model: ask.model.id,
					rows: modelRoute?.accounts,
					...(pinnedProven ? { pinned: true } : {}),
					answer: pinnedProven
						? { marker: pinnedProven.account, entry: pinnedProven.entry, billingMode: pinnedProven.billingMode }
						: served && served.length === 1
							? {
									marker,
									entry: served[0]?.entry ?? null,
									...(billingMode !== undefined ? { billingMode } : {}),
								}
							: undefined,
				}
			: undefined;
		const payload = ask.request?.payload;
		const azure = azureBilling(this.state.agentDir, ask.model, route, payload, forLedger ? ask.expected : undefined);
		if (azure?.region === null) {
			const reason = ask.expected?.azureBindingKey ? REFUSED.regionChanged : azure.reason;
			return { ok: false, reason, halt: false };
		}
		const read = payload ? carriedLifetime(held, route, payload, ask.model.api) : null;
		// No one lifetime can be read on a route that shows an entry: the request states several, or the route reaches
		// no reading with cache data (a listing-only entry, or one not held). Refused alike, each for its own reason.
		const unread =
			read === undefined &&
			shownValues(held, route, {
				input_tokens: 0,
				lifetime: null,
				service_tier: null,
				at: this.state.profile.start.at,
				api: ask.model.api,
			}).entries.length > 0;
		if (unread) {
			const reason = reached(held, route).length === 0 ? REFUSED.noCacheData : REFUSED.severalLifetimes;
			return { ok: false as const, reason, halt: true };
		}
		const carried = read ?? null;
		const claudeBlock = claudeBlockFromPayload(ask.model.api, payload);
		const payloadRegion = regionFromPayload(payload);
		let branch: SessionEntry[] = [];
		try {
			branch = (ctx ?? this.state.sessionCtx ?? this.state.lastCtx)?.sessionManager.getBranch() ?? [];
		} catch {}
		const proven = this.routes.answers.provenAnswerOf(ask.model);
		const receipt =
			ask.receipt ?? (proven && (!served || single?.account === proven.account) ? proven.receipt : undefined);
		const latestRec = ask.receipt
			? ask.receipt
			: receipt
				? (this.routes.answers.receiptAt(ctx ?? this.state.sessionCtx ?? this.state.lastCtx, ask.model, branch) ??
					receipt)
				: undefined;
		return {
			kind,
			timed: ask.timed,
			modelDataOn: peek ? !this.state.modelDataSeenOff && this.state.dataOnNow() : this.state.modelDataOn(),
			data: held,
			route,
			marker,
			...(gateway ? { gateway } : {}),
			...(ask.expected ? { expected: ask.expected } : {}),
			size: ask.size,
			...(this.registeredHandlerOf(ctx, ask.model) ? { registeredHandler: true } : {}),
			carried,
			// Preserve the requested retention before an unsupported long tier is lowered to short.
			...(pin?.operation ? { payload, retention: this.state.effectiveRetention() } : {}),
			evidence: ask.evidence !== undefined ? ask.evidence : latestWrite(branch, ask.model, latestRec),
			serviceTier: typeof payload?.service_tier === "string" ? payload.service_tier : null,
			at: this.state.profile.start.at,
			api: ask.model.api,
			...(billingMode !== undefined ? { billingMode } : {}),
			...azure,
			...(payloadRegion !== undefined ? { payloadRegion } : {}),
			...(claudeBlock ? { claudeBlock } : {}),
			...(receipt ? { receipt } : {}),
			...(ask.budget ? { budget: ask.budget } : {}),
		};
	};

	/**
	 * Verify live disk catalog lifetime safety for refresh dispatch without altering start-catalog prices or ledger quotes.
	 */
	private liveRefreshLifetimeRefusal = (
		input: DispatchInput,
		live: R.ReadingsCatalog,
	): Extract<Verdict, { ok: false }> | undefined => {
		if (live === input.data) return undefined;
		const serving = servingOf(input, false);
		if ("reason" in serving) return undefined;
		const { route, lifetime, unknown } = requestLifetime(live, serving.route, input.evidence, input.carried, {
			api: input.api,
		});
		const blockActive = route === serving.route && lifetime === input.carried;
		const values = shownValues(
			live,
			route,
			buildSituation(input, input.size, lifetime, serving.billingMode, blockActive),
		);
		if (values.entries.length === 0) return { ok: false, reason: REFUSED.noEntry, halt: true };
		if (unknown) return { ok: false, reason: REFUSED.hourOption, halt: true };
		if (values.lifetime_s === null) return { ok: false, reason: REFUSED.lifetime, halt: true };
		if (!(values.lifetime_s > 0)) return { ok: false, reason: REFUSED.lifetimeZero, halt: true };
		return undefined;
	};

	/**
	 * The gate's verdict on `ask` as a status reads it: nothing is quoted or latched (`paidHalted`, model data), and a
	 * halt latched already refuses as `quoteFor` does.
	 */
	preview = (kind: PaidKind, ctx: ExtensionContext | undefined, ask: QuoteAsk): Verdict => {
		if (this.state.paidHalted) return { ok: false, reason: this.state.paidHalted, halt: false };
		const input = this.dispatchInput(kind, ctx, ask, false, true);
		return this.billedAsAtIdle(ask, "ok" in input ? input : mayDispatch(input));
	};

	quoteFor = (kind: PaidKind, ctx: ExtensionContext | undefined, ask: QuoteAsk): Verdict => {
		if (this.state.paidHalted) return { ok: false, reason: this.state.paidHalted, halt: false };
		const input = this.dispatchInput(kind, ctx, ask);
		let verdict = this.billedAsAtIdle(ask, "ok" in input ? input : mayDispatch(input));
		if (verdict.ok && kind === "refresh" && !("ok" in input)) {
			const liveRefusal = this.liveRefreshLifetimeRefusal(
				input,
				this.routes.liveCatalog(ask.model.provider, ask.model.api),
			);
			if (liveRefusal) verdict = liveRefusal;
		}
		if (!verdict.ok && verdict.halt) this.state.paidHalted = verdict.reason;
		return verdict;
	};

	/** What the idle period of `ask`'s model knows of its billing (billing-watch.ts); timed sends check it. */
	private periodBilling = (ask: QuoteAsk) => {
		const period = this.state.period;
		return period?.model === `${ask.model.provider}/${ask.model.id}` ? period.billing : undefined;
	};

	/** A timed send's quote billed otherwise than the route was quoted as Pi went idle is refused, without halting. */
	private billedAsAtIdle = (ask: QuoteAsk, verdict: Verdict): Verdict => {
		if (!verdict.ok || !ask.timed) return verdict;
		const changed = quotedBillingChange(this.periodBilling(ask)?.quoted, verdict.quote.billing);
		return changed ? { ok: false, reason: changed, halt: false } : verdict;
	};

	lifetimeAsBuilt = (
		kind: PaidKind,
		ctx: ExtensionContext | undefined,
		ask: QuoteAsk,
		payload: Payload | undefined,
		entry: string,
	): string | null | undefined => {
		if (!payload) return undefined;
		try {
			const input = this.dispatchInput(kind, ctx, { ...ask, request: { ...ask.request, payload } });
			return "ok" in input ? undefined : bodyLifetime(input, entry);
		} catch {
			return undefined;
		}
	};

	sentLifetimeDiffers = (
		kind: PaidKind,
		ctx: ExtensionContext | undefined,
		ask: QuoteAsk,
		quoted: Payload | undefined,
		outgoing: Payload | undefined,
		entry: string,
	): string | undefined => {
		const was = this.lifetimeAsBuilt(kind, ctx, ask, quoted, entry);
		const now = this.lifetimeAsBuilt(kind, ctx, ask, outgoing, entry);
		return was === undefined || now === undefined || was !== now
			? `${REFUSED.sentLifetime}: quoted on ${was ?? "an unknown lifetime"}, sent with ${now ?? "an unknown lifetime"}`
			: undefined;
	};

	/** True when the gateway pins a Keeper send of `model`'s format at the moment it leaves (keeper-pin). */
	pinsAtSend = (model: Pick<Model<Api>, "provider" | "api">): boolean => this.keeperPin?.pinsAtSend(model) ?? false;

	/**
	 * Book an unpinned Responses refresh that stopped on its output limit (`response.incomplete`, `max_output_tokens`)
	 * without a receipt, strictly on a single-account route matching any recorded answering account.
	 */
	private allowUnreceiptedLength = (
		model: Model<Api>,
		out: KeeperTurnOutcome | undefined,
		stopReason: string | undefined,
	): boolean => {
		if (out?.kind !== "unattributed" || out.reason !== "no_receipt") return false;
		if (stopReason !== "length" || (out.stopReason !== undefined && out.stopReason !== "length")) return false;
		const modelRoute = this.routes.gatewayModelRoute(model.provider, model.id);
		if (!modelRoute || !Array.isArray(modelRoute.accounts) || modelRoute.accounts.length !== 1) return false;
		const soleAccount = modelRoute.accounts[0]?.account;
		if (!soleAccount) return false;
		const answered = this.routes.answers.answeredFor(model);
		if (answered !== undefined && (answered.length !== 1 || answered[0]?.account !== soleAccount)) return false;
		const proven = this.routes.answers.provenAnswerOf(model);
		if (proven !== undefined && proven.account !== soleAccount) return false;
		return true;
	};

	/** Fail closed when a billed tracked Responses dispatch returns unattributed or lacks an expected per-fetch outcome. */
	checkKeeperOutcome = (
		kind: PaidKind,
		model: Model<Api>,
		handle: TrackedKeeperSend | undefined,
		billed: boolean,
		completedCleanly: boolean,
		sameSession: boolean,
		stopReason?: string,
	): string | undefined => {
		if (!handle) return undefined;
		const out = handle.outcome();
		const matchesSession =
			sameSession &&
			(out?.sessionId === undefined || this.state.sessionId === undefined || out.sessionId === this.state.sessionId);
		if (!billed) {
			if (matchesSession && out?.kind === "unattributed")
				this.routes.answers.clearAnsweredOnUnattributed(model, out.reason);
			return undefined;
		}
		if (out?.kind === "attributed") return undefined;
		if (out === undefined && (!handle.outcomesSupported || !completedCleanly)) return undefined;
		if (!handle.pinned && this.allowUnreceiptedLength(model, out, stopReason)) return undefined;
		const why = out?.kind === "unattributed" ? out.reason : "no_outcome";
		if (matchesSession) this.routes.answers.clearAnsweredOnUnattributed(model, why);
		const reason = `the ${kind} completed without an attributed protocol-3 receipt (${why}); ${REFUSED.fallback}`;
		if (sameSession) this.state.paidHalted = reason;
		return reason;
	};

	fellToFallback = (
		kind: PaidKind,
		quote: Quote,
		model: Model<Api>,
		served?: QuoteAsk["served"],
		halt = true,
	): { reason: string } | undefined => {
		const answer = served ?? this.routes.answers.answeredFor(model);
		const now = answer && answer.length === 1 ? answer[0] : undefined;
		if (!now || quote.marker === null || (now.account ?? null) === quote.marker) return undefined;
		const reason = `the ${kind} was answered by another account (${now.account ?? "not named"}) than ${quote.marker}; ${REFUSED.fallback}`;
		if (halt) this.state.paidHalted = reason;
		return { reason };
	};

	ledger = (
		kind: PaidKind,
		ctx: ExtensionContext | undefined,
		model: Model<Api>,
		usage: Usage | undefined,
		request?: QuoteAsk["request"],
		served?: QuoteAsk["served"],
		receipt?: QuoteAsk["receipt"],
		sent?: Quote,
	): Estimate | null => {
		if (!usage) return null;
		const answer = served ?? this.routes.answers.answeredFor(model);
		let input: ReturnType<PaidGate["dispatchInput"]>;
		try {
			input = this.dispatchInput(
				kind,
				ctx,
				{
					model,
					request,
					expected: sent,
					size: usage.input + usage.cacheRead + usage.cacheWrite,
					served: answer,
					receipt,
					evidence: written(usage, receipt),
				},
				true,
			);
		} catch {
			return null;
		}
		return "ok" in input ? null : estimate(input, usage);
	};

	priceHoldsAt = (
		ctx: ExtensionContext | undefined,
		request: QuoteAsk["request"] & { model: Model<Api> },
		quote: Quote,
		size: number,
		served?: QuoteAsk["served"],
	): boolean => {
		try {
			const answer = served ?? this.routes.answers.answeredFor(request.model);
			const input = this.dispatchInput(
				quote.kind,
				ctx,
				{ model: request.model, request, size, ...(answer ? { served: answer } : {}) },
				true,
			);
			return "ok" in input ? false : samePriceAt(input, quote, size);
		} catch {
			return false;
		}
	};
}
