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
import * as R from "./readings/index.ts";

export class AnswerLedger {
	readonly answeredBy = new Map<string, Upstream[]>();
	readonly unattributedKeys = new Set<string>();
	readonly provenAnswers = new Map<string, ProvenAnswer>();
	readonly paidOutcomes = new Map<string, { seq: number; receipt: R.AnsweredAttempt; upstreams: Upstream[] }>();
	readonly namedAnswers = new Map<string, NamedAnswer>();
	readonly answerEnds = new Map<string, number>();
	readonly reports = new Map<string, RouteReport>();
	liveNamed?: { key: string; named: NamedAnswer; seq: number };
	order = 0;
	runLog: RouteReport[] = [];

	private readonly state: KeeperState;
	private readonly bridge: ProvimuxBridgeClient;
	private readonly catalog: () => R.ReadingsCatalog;

	constructor(state: KeeperState, bridge: ProvimuxBridgeClient, catalog: () => R.ReadingsCatalog) {
		this.state = state;
		this.bridge = bridge;
		this.catalog = catalog;
	}

	private isGatewayProvider = (provider: string): boolean => this.bridge.providerId() === provider;

	answeredFor = (model: { provider: string; id: string } | undefined): Upstream[] | undefined =>
		model ? this.answeredBy.get(`${model.provider}/${model.id}`) : undefined;

	/** Latest confirmed ordinary protocol-3 answer for `model` (cleared on `unattributed_ordinary`). */
	provenAnswerOf = (model: { provider: string; id: string } | undefined): ProvenAnswer | undefined =>
		model ? this.provenAnswers.get(`${model.provider}/${model.id}`) : undefined;

	recordOf = (ctx: ExtensionContext, key: string, at: number): NamedAnswer | undefined => {
		const kept = this.namedAnswers.get(`${key} ${at}`);
		if (kept) return kept;
		let all: SessionEntry[];
		try {
			all = ctx.sessionManager.getEntries();
		} catch {
			return undefined;
		}
		for (let i = all.length - 1; i >= 0; i--) {
			const entry = all[i] as SessionEntry & {
				customType?: string;
				data?: { model?: unknown; at?: unknown; entry?: unknown; upstreams?: unknown; billingMode?: unknown };
			};
			if (
				entry.type !== "custom" ||
				entry.customType !== ANSWER_ROUTE_TYPE ||
				entry.data?.model !== key ||
				entry.data.at !== at
			) {
				continue;
			}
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

	namedFor = (ctx: ExtensionContext, model: { provider: string; id: string }): NamedAnswer | undefined => {
		if (!this.isGatewayProvider(model.provider)) return undefined;
		const key = `${model.provider}/${model.id}`;
		const latest =
			this.liveNamed?.key === key && this.answeredFor(model) === this.liveNamed.named.upstreams
				? this.liveNamed
				: undefined;
		if (latest && (this.state.running || latest.seq > (this.answerEnds.get(key) ?? -1))) return latest.named;
		let branch: SessionEntry[];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			return undefined;
		}
		const last = lastAnswerOf(branch, model);
		return last ? this.recordOf(ctx, key, last.at) : undefined;
	};

	namedUpstreams = (named: NamedAnswer): Upstream[] =>
		(named.upstreams.length > 0 ? named.upstreams : [{ provider: named.entry?.split("/")[0] ?? "provimux" }]).map(
			(one) => ({
				...one,
				entry: named.entry,
				...(named.billingMode !== undefined && one.billingMode === undefined
					? { billingMode: named.billingMode }
					: {}),
			}),
		);

	lastServed = (ctx: ExtensionContext, model: Model<Api>): Upstream[] | undefined => {
		const reported = this.answeredFor(model);
		if (reported) return reported;
		if (this.unattributedKeys.has(`${model.provider}/${model.id}`)) return undefined;
		const named = this.namedFor(ctx, model);
		return named ? this.namedUpstreams(named) : undefined;
	};

	keepNamed = (ctx: ExtensionContext): void => {
		const model = ctx.model;
		if (!model) return;
		try {
			const key = `${model.provider}/${model.id}`;
			const last = lastAnswerOf(ctx.sessionManager.getBranch(), model);
			const named = last && this.namedAnswers.get(`${key} ${last.at}`);
			if (!last || !named) return;
			const written = ctx.sessionManager.getEntries().some((entry) => {
				const custom = entry as SessionEntry & { customType?: string; data?: { model?: unknown; at?: unknown } };
				return (
					custom.type === "custom" &&
					custom.customType === ANSWER_ROUTE_TYPE &&
					custom.data?.model === key &&
					custom.data.at === last.at
				);
			});
			if (!written) {
				this.state.pi.appendEntry(ANSWER_ROUTE_TYPE, {
					model: key,
					at: last.at,
					entry: named.entry,
					upstreams: named.upstreams,
					...(named.billingMode !== undefined ? { billingMode: named.billingMode } : {}),
				});
			}
		} catch {}
	};

	paidOutcomeSince = (model: { provider: string; id: string }, since: number) => {
		const hit = this.paidOutcomes.get(`${model.provider}/${model.id}`);
		return hit && hit.seq > since ? hit : undefined;
	};

	receiptAt = (
		ctx: ExtensionContext | undefined,
		model: { provider: string; id: string },
		entries?: SessionEntry[],
	) => {
		const branch = entries ?? ctx?.sessionManager.getBranch();
		const last = branch ? lastAnswerOf(branch, model) : undefined;
		const rec = last ? this.namedAnswers.get(`${model.provider}/${model.id} ${last.at}`)?.receipt : undefined;
		return last && rec ? { at: last.at, receipt: rec } : undefined;
	};

	reportSince = (model: { provider: string; id: string }, since: number): RouteReport | undefined => {
		const report = this.reports.get(`${model.provider}/${model.id}`);
		return report && report.seq > since ? report : undefined;
	};

	/** Clear cached answering account after an unattributed `keeper_paid` turn without altering ordinary `provenAnswers`. */
	clearAnsweredOnUnattributed = (model: { provider: string; id: string }, reason: string): void => {
		const key = `${model.provider}/${model.id}`;
		this.answeredBy.delete(key);
		this.paidOutcomes.delete(key);
		const p = this.state.period;
		if (p?.clock && p.taken && p.fixed?.model === key)
			p.clock.served(`unattributed keeper_paid (${reason}) (#${++this.order})`);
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
		const identity = canonical({
			provider: providerId,
			model: modelId,
			account: receipt.account,
			entry: receipt.entry,
			billing_mode: receipt.billing_mode,
		});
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
		} else this.paidOutcomes.set(key, { seq, receipt, upstreams });
		const p = this.state.period;
		if (p?.clock && p.taken && p.fixed?.model === key) p.clock.served(identity);
		const split = receipt.entry ? R.splitRef(receipt.entry) : null;
		return {
			unheldProviders: split && !this.catalog().hasProvider(split.provider) ? [split.provider] : [],
			upstreams,
		};
	};

	/** Apply a per-fetch `keeper_paid` outcome without touching ordinary `provenAnswers`, `liveNamed`, or `runLog`. */
	applyKeeperOutcome = (event: KeeperTurnOutcome): { unheldProviders: string[]; upstreams?: Upstream[] } => {
		if (
			event.sessionId !== undefined &&
			this.state.sessionId !== undefined &&
			event.sessionId !== this.state.sessionId
		)
			return { unheldProviders: [] };
		if (event.kind === "unattributed") {
			this.clearAnsweredOnUnattributed({ provider: event.providerId, id: event.modelId }, event.reason);
			return { unheldProviders: [] };
		}
		return this.storeReceipt(event.providerId, event.modelId, event.receipt, false, event.completedAt);
	};

	/** Apply a post-completion protocol-3 turn outcome (`ordinary`, `builtin_warm`, or `unattributed_ordinary`). */
	applyConfirmedOutcome = (event: ConfirmedTurnOutcomeEvent): { unheldProviders: string[] } => {
		if (
			event.sessionId !== undefined &&
			this.state.sessionId !== undefined &&
			event.sessionId !== this.state.sessionId
		)
			return { unheldProviders: [] };
		const key = `${event.providerId}/${event.modelId}`;
		const p = this.state.period;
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
			if (p?.clock && p.taken && p.fixed?.model === key) p.clock.served(report.identity);
			return { unheldProviders: [] };
		}
		const ownWarm = event.operation === "builtin_warm" && this.state.warming !== undefined && p?.fixed?.model === key;
		if (event.operation === "builtin_warm" && !ownWarm) {
			if (p?.clock && p.taken && p.fixed?.model === key) {
				p.clock.served(
					canonical({
						provider: event.providerId,
						model: event.modelId,
						account: event.receipt.account,
						entry: event.receipt.entry,
						billing_mode: event.receipt.billing_mode,
					}),
				);
			}
			return { unheldProviders: [] };
		}
		return {
			unheldProviders: this.storeReceipt(event.providerId, event.modelId, event.receipt, !ownWarm, event.completedAt)
				.unheldProviders,
		};
	};
}
