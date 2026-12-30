/**
 * What answered each model: protocol-3 confirmed turn outcomes (`attributed`, `unattributed_ordinary`, isolated
 * `builtin_warm`), per-fetch `keeper_paid` outcomes, and the answer route named on the session branch.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	upstreamFromReceipt,
	type ConfirmedTurnOutcomeEvent,
	type KeeperTurnOutcome,
	type ProvimuxBridgeClient,
} from "./bridge-client.ts";
import { noteToldBilling } from "./billing-watch.ts";
import { cleanEntryId, parseStoredUpstreams, type Upstream } from "./models-overrides.ts";
import {
	ANSWER_ROUTE_TYPE,
	canonical,
	lastAnswerOf,
	type KeeperState,
	type NamedAnswer,
	type ProvenAnswer,
	type RouteReport,
} from "./profile-state.ts";
import * as R from "../readings/index.ts";

type ModelId = { provider: string; id: string };
type PaidOutcome = { seq: number; receipt: R.AnsweredAttempt; upstreams: Upstream[] };
type AnswerRouteData = { model?: unknown; at?: unknown; entry?: unknown; upstreams?: unknown; billingMode?: unknown };
type AnswerRouteEntry = SessionEntry & { customType: string; data: AnswerRouteData };

const modelKeyOf = (model: ModelId): string => `${model.provider}/${model.id}`;

/** Whether `entry` is the answer route written for the model `key` answering at `at`. */
function isAnswerRouteOf(entry: SessionEntry, key: string, at: number): entry is AnswerRouteEntry {
	const custom = entry as SessionEntry & { customType?: string; data?: AnswerRouteData };
	return (
		custom.type === "custom" &&
		custom.customType === ANSWER_ROUTE_TYPE &&
		custom.data?.model === key &&
		custom.data.at === at
	);
}

const receiptIdentity = (providerId: string, modelId: string, receipt: R.AnsweredAttempt): string =>
	canonical({
		provider: providerId,
		model: modelId,
		account: receipt.account,
		entry: receipt.entry,
		billing_mode: receipt.billing_mode,
	});

export class AnswerLedger {
	readonly answeredBy = new Map<string, Upstream[]>();
	readonly unattributedKeys = new Set<string>();
	readonly provenAnswers = new Map<string, ProvenAnswer>();
	readonly paidOutcomes = new Map<string, PaidOutcome>();
	readonly namedAnswers = new Map<string, NamedAnswer>();
	readonly answerEnds = new Map<string, number>();
	readonly reports = new Map<string, RouteReport>();
	liveNamed?: { key: string; named: NamedAnswer; seq: number };
	order = 0;
	runLog: RouteReport[] = [];

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;
	private readonly catalog: (provider: string) => R.ReadingsCatalog;

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient, catalog: (provider: string) => R.ReadingsCatalog) {
		this.state = state;
		this.bridge = bridge;
		this.catalog = catalog;
	}

	private isGatewayProvider = (provider: string): boolean => this.bridge.providerId() === provider;

	/** Whether an outcome belongs to another session than the one this keeper is in. */
	private isOtherSession = (event: { sessionId?: string }): boolean =>
		event.sessionId !== undefined && this.state.sessionId !== undefined && event.sessionId !== this.state.sessionId;

	/** The clock of the held period when that period is taken and fixed on the model `key`. */
	private takenClockOf = (key: string) => {
		const period = this.state.period;
		if (period?.clock && period.taken && period.fixed?.model === key) return period.clock;
		return undefined;
	};

	answeredFor = (model: ModelId | undefined): Upstream[] | undefined =>
		model ? this.answeredBy.get(modelKeyOf(model)) : undefined;

	/** Latest confirmed ordinary protocol-3 answer for `model` (cleared on `unattributed_ordinary`). */
	provenAnswerOf = (model: ModelId | undefined): ProvenAnswer | undefined =>
		model ? this.provenAnswers.get(modelKeyOf(model)) : undefined;

	recordOf = (ctx: ExtensionContext, key: string, at: number): NamedAnswer | undefined => {
		const cached = this.namedAnswers.get(`${key} ${at}`);
		if (cached) return cached;
		let entries: SessionEntry[];
		try {
			entries = ctx.sessionManager.getEntries();
		} catch {
			return undefined;
		}
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (!isAnswerRouteOf(entry, key, at)) continue;
			const upstreams = parseStoredUpstreams(entry.data.upstreams);
			const namedEntry = entry.data.entry === null ? null : (cleanEntryId(entry.data.entry) ?? null);
			if (!upstreams) return undefined;
			const billingMode = typeof entry.data.billingMode === "string" ? entry.data.billingMode : null;
			const answer: NamedAnswer = { entry: namedEntry, upstreams, billingMode };
			this.namedAnswers.set(`${key} ${at}`, answer);
			return answer;
		}
		return undefined;
	};

	namedFor = (ctx: ExtensionContext, model: ModelId): NamedAnswer | undefined => {
		if (!this.isGatewayProvider(model.provider)) return undefined;
		const key = modelKeyOf(model);
		const live = this.liveNamed;
		if (live?.key === key && this.answeredFor(model) === live.named.upstreams) {
			if (this.state.running || live.seq > (this.answerEnds.get(key) ?? -1)) return live.named;
		}
		let branch: SessionEntry[];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			return undefined;
		}
		const lastAnswer = lastAnswerOf(branch, model);
		return lastAnswer ? this.recordOf(ctx, key, lastAnswer.at) : undefined;
	};

	namedUpstreams = (named: NamedAnswer): Upstream[] => {
		const upstreams: Upstream[] =
			named.upstreams.length > 0 ? named.upstreams : [{ provider: named.entry?.split("/")[0] ?? "provimux" }];
		return upstreams.map((upstream) => {
			const inheritsBillingMode = named.billingMode !== undefined && upstream.billingMode === undefined;
			return { ...upstream, entry: named.entry, ...(inheritsBillingMode ? { billingMode: named.billingMode } : {}) };
		});
	};

	lastServed = (ctx: ExtensionContext, model: Model<Api>): Upstream[] | undefined => {
		const reported = this.answeredFor(model);
		if (reported) return reported;
		if (this.unattributedKeys.has(modelKeyOf(model))) return undefined;
		const named = this.namedFor(ctx, model);
		return named ? this.namedUpstreams(named) : undefined;
	};

	keepNamed = (ctx: ExtensionContext): void => {
		const model = ctx.model;
		if (!model) return;
		try {
			const key = modelKeyOf(model);
			const lastAnswer = lastAnswerOf(ctx.sessionManager.getBranch(), model);
			if (!lastAnswer) return;
			const named = this.namedAnswers.get(`${key} ${lastAnswer.at}`);
			if (!named) return;
			const entries = ctx.sessionManager.getEntries();
			const alreadyWritten = entries.some((entry) => isAnswerRouteOf(entry, key, lastAnswer.at));
			if (!alreadyWritten) {
				this.state.pi.appendEntry(ANSWER_ROUTE_TYPE, {
					model: key,
					at: lastAnswer.at,
					entry: named.entry,
					upstreams: named.upstreams,
					...(named.billingMode !== undefined ? { billingMode: named.billingMode } : {}),
				});
			}
		} catch {}
	};

	paidOutcomeSince = (model: ModelId, since: number): PaidOutcome | undefined => {
		const outcome = this.paidOutcomes.get(modelKeyOf(model));
		return outcome && outcome.seq > since ? outcome : undefined;
	};

	receiptAt = (ctx: ExtensionContext | undefined, model: ModelId, entries?: SessionEntry[]) => {
		const branch = entries ?? ctx?.sessionManager.getBranch();
		const lastAnswer = branch ? lastAnswerOf(branch, model) : undefined;
		if (!lastAnswer) return undefined;
		const receipt = this.namedAnswers.get(`${modelKeyOf(model)} ${lastAnswer.at}`)?.receipt;
		return receipt ? { at: lastAnswer.at, receipt } : undefined;
	};

	reportSince = (model: ModelId, since: number): RouteReport | undefined => {
		const report = this.reports.get(modelKeyOf(model));
		return report && report.seq > since ? report : undefined;
	};

	/** Clear cached answering account after an unattributed `keeper_paid` turn without altering ordinary `provenAnswers`. */
	clearAnsweredOnUnattributed = (model: ModelId, reason: string): void => {
		const key = modelKeyOf(model);
		this.answeredBy.delete(key);
		this.paidOutcomes.delete(key);
		const clock = this.takenClockOf(key);
		if (clock) clock.served(`unattributed keeper_paid (${reason}) (#${++this.order})`);
	};

	private storeReceipt = (
		providerId: string,
		modelId: string,
		receipt: R.AnsweredAttempt,
		isOrdinary: boolean,
		completedAt: string,
	) => {
		const key = `${providerId}/${modelId}`;
		const upstreams = upstreamFromReceipt(receipt, this.bridge.getModelRoute(modelId));
		const identity = receiptIdentity(providerId, modelId, receipt);
		const seq = ++this.order;
		const report: RouteReport = { at: Date.now(), seq, key, identity, upstreams };
		this.answeredBy.set(key, upstreams);
		this.reports.set(key, report);
		if (isOrdinary) {
			const named: NamedAnswer = { entry: receipt.entry, upstreams, billingMode: receipt.billing_mode, receipt };
			this.liveNamed = { key, named, seq };
			this.unattributedKeys.delete(key);
			this.provenAnswers.set(key, {
				modelKey: key,
				account: receipt.account,
				entry: receipt.entry,
				billingMode: receipt.billing_mode,
				receipt,
				completedAt,
				upstreams,
			});
			this.runLog.push(report);
		} else {
			this.paidOutcomes.set(key, { seq, receipt, upstreams });
			// The answering account's billing, noted before the clock hears of it (another billing reads as another route
			// there); another account answering is a fallback, not a change of billing.
			const period = this.state.period;
			const answered = this.provenAnswers.get(key);
			if (period?.model === key && answered?.account === receipt.account)
				noteToldBilling(period, answered.billingMode, receipt.billing_mode);
		}
		this.takenClockOf(key)?.served(identity);
		const entryRef = receipt.entry ? R.splitRef(receipt.entry) : null;
		const unheld = entryRef !== null && !this.catalog(providerId).hasProvider(entryRef.provider);
		return { unheldProviders: unheld ? [entryRef.provider] : [], upstreams };
	};

	/** Apply a per-fetch `keeper_paid` outcome without touching ordinary `provenAnswers`, `liveNamed`, or `runLog`. */
	applyKeeperOutcome = (event: KeeperTurnOutcome): { unheldProviders: string[]; upstreams?: Upstream[] } => {
		if (this.isOtherSession(event)) return { unheldProviders: [] };
		if (event.kind === "unattributed") {
			this.clearAnsweredOnUnattributed({ provider: event.providerId, id: event.modelId }, event.reason);
			return { unheldProviders: [] };
		}
		return this.storeReceipt(event.providerId, event.modelId, event.receipt, false, event.completedAt);
	};

	/** Apply a post-completion protocol-3 turn outcome (`ordinary`, `builtin_warm`, or `unattributed_ordinary`). */
	applyConfirmedOutcome = (event: ConfirmedTurnOutcomeEvent): { unheldProviders: string[] } => {
		if (this.isOtherSession(event)) return { unheldProviders: [] };
		const key = `${event.providerId}/${event.modelId}`;
		if (event.kind === "unattributed_ordinary") {
			this.answeredBy.delete(key);
			this.paidOutcomes.delete(key);
			this.unattributedKeys.add(key);
			this.provenAnswers.delete(key);
			if (this.liveNamed?.key === key) this.liveNamed = undefined;
			const seq = ++this.order;
			const report: RouteReport = {
				at: Date.now(),
				seq,
				key,
				identity: `unattributed ordinary turn (${event.reason}) (#${seq})`,
				upstreams: [],
			};
			this.reports.set(key, report);
			this.runLog.push(report);
			this.takenClockOf(key)?.served(report.identity);
			return { unheldProviders: [] };
		}
		const isBuiltinWarm = event.operation === "builtin_warm";
		const ownWarm = isBuiltinWarm && this.state.warming !== undefined && this.state.period?.fixed?.model === key;
		if (isBuiltinWarm && !ownWarm) {
			this.takenClockOf(key)?.served(receiptIdentity(event.providerId, event.modelId, event.receipt));
			return { unheldProviders: [] };
		}
		const stored = this.storeReceipt(event.providerId, event.modelId, event.receipt, !ownWarm, event.completedAt);
		return { unheldProviders: stored.unheldProviders };
	};
}
