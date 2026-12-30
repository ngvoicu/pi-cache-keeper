/**
 * Human-readable status notes and setting labels for `/cache-keeper` and `/cache-keeper-settings`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REFRESH_BILLING_CAVEAT } from "./billing-watch.ts";
import type { CacheView } from "./cache-clock.ts";
import type { ClockView } from "./clock-view.ts";
import { EXPIRED, NO_ANSWER, NO_REQUEST, type ExpiryVerdict } from "./compact-policy.ts";
import {
	autoCompactionEnabled,
	fullThreshold,
	MIN_SUMMARY_TOKENS,
	SESSION_KEYS,
	SETTINGS_KEY,
	summaryBudget,
	type SessionKey,
	type SessionSettings,
} from "./config.ts";
import { pricedForWarm, REFUSED } from "./dispatch.ts";
import { expiryVerdict } from "./expiry-facts.ts";
import { keepWarmLabel, keepWarmRule } from "./keep-warm.ts";
import { NOTE_ID_COLUMNS, servedText, servedView } from "./footer-view.ts";
import { formatDuration, formatTokens } from "./format.ts";
import type { PaidGate } from "./paid-gate.ts";
import {
	BRIDGE_API,
	EXPIRY_LEAD_MS,
	hhmm,
	inputTokensOf,
	MODEL_DATA_OFF_WARM,
	type KeeperState,
} from "./profile-state.ts";
import { piWarmMisfit } from "./pi-warm-fit.ts";
import type * as R from "../readings/index.ts";
import { profileFacts, writePrices } from "./request-retention.ts";
import type { RouteReader } from "./route-reader.ts";
import {
	addsUnknown,
	describeValues,
	lowerBounds,
	mayTime,
	piRouteProviders,
	reached,
	type Route,
	type ShownValues,
} from "./shown.ts";
import { stopPathLabel } from "./stop-record.ts";
import { spendingText } from "./warm-notice.ts";

export type SessionValue = number | boolean | string;

const EXPIRY_OFF = "this extension does not compact an idle session before its cache expires";
const EXPIRY_SEND_CHECKS = "context size, price gate and expiry are checked at send";
const EXPIRY_STOP_TAIL =
	"where it is on and the last answer confirms the cache (compactBeforeExpiry); it starts no warming again.";
const GATEWAY_RULE_WARM =
	"the gateway says a payload rule set up for its account can change a request's cache settings, so how long the cache lasts and what a refresh or a miss costs are not known";

/** Waiting reasons that say no cache of this model is known yet: "nothing is compacted before it expires" adds nothing. */
const NO_CACHE_YET: ReadonlySet<string> = new Set([NO_ANSWER, NO_REQUEST, EXPIRED]);
/** An armed verdict's caveats (the published lifetime's limits, a subscription's quota), after a sentence ends. */
const caveatText = (verdict: ExpiryVerdict) =>
	verdict.kind === "available" && verdict.caveats.length > 0 ? `. ${verdict.caveats.join(" ")}` : "";

export const percentLabel = (percent: number) => (percent === 0 ? "off" : `${percent}%`);
export const capLabel = (tokens: number) => (tokens === 0 ? "off" : `${formatTokens(tokens)} tokens`);

export const valueLabel = (name: SessionKey, value: SessionValue): string => {
	if (name === "compactAtPercent") return percentLabel(value as number);
	if (name === "compactAtTokens") return capLabel(value as number);
	if (name === "compactBeforeExpiry") return value ? "on" : "off";
	if (name === "minContextTokens") return formatTokens(value as number);
	return keepWarmLabel(value as number);
};

export class StatusNotes {
	private readonly state: KeeperState;
	private readonly routes: RouteReader;
	private readonly clock: ClockView;
	private readonly gate: PaidGate;

	constructor(state: KeeperState, routes: RouteReader, clock: ClockView, gate: PaidGate) {
		this.state = state;
		this.routes = routes;
		this.clock = clock;
		this.gate = gate;
	}

	defaultOf = (name: SessionKey): SessionValue => this.state.defaultsNow()[name];

	ownKeys = (values: SessionSettings = this.state.own) => SESSION_KEYS.filter((name) => values[name] !== undefined);

	describeOwn = (values: SessionSettings, withDefaults: boolean): string =>
		this.ownKeys(values)
			.map(
				(name) =>
					`${name} ${valueLabel(name, values[name] as SessionValue)}${withDefaults ? ` (default ${valueLabel(name, this.defaultOf(name))})` : ""}`,
			)
			.join(", ");

	ownMark = (name: SessionKey): string => (this.state.own[name] !== undefined ? " (this session)" : "");

	compactionBlocked = (ctx: ExtensionContext): string | undefined => {
		try {
			return autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined, this.state.agentDir)
				? undefined
				: "Pi's automatic compaction is off in its settings";
		} catch {
			return "Pi's settings could not be read";
		}
	};

	fullNote = (model: Model<Api> | undefined, marked = false, blocked?: string): string => {
		const { compactAtPercent: percent, compactAtTokens: cap } = this.state.inEffect();
		const m = (name: SessionKey) => (marked ? this.ownMark(name) : "");
		if (percent === 0 && cap === 0) {
			const mine = marked
				? (["compactAtPercent", "compactAtTokens"] as const).filter((name) => this.state.own[name] !== undefined)
				: [];
			const from =
				mine.length === 2
					? " (this session)"
					: mine.length === 1
						? ` (${mine[0]} this session's, ${mine[0] === "compactAtPercent" ? "compactAtTokens" : "compactAtPercent"} the default)`
						: "";
			return `off${from}: this extension doesn't compact as the context fills; Pi's own automatic compaction, where it is on in Pi's settings, starts at its threshold (by default when the window is nearly full), often with too little room left to summarize from the cache`;
		}
		const piOff = blocked ? `; but ${blocked}, so this extension doesn't compact as the context fills either` : "";
		const valued = model ? this.routes.servedModel(model) : undefined;
		const at = valued && valued.contextWindow > 0 ? fullThreshold(valued, percent, cap) : undefined;
		if (!model) {
			const marks = [
				percent > 0 ? `at ${percent}%${m("compactAtPercent")} of the window` : "",
				cap > 0 ? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}` : "",
			];
			return `${marks.filter(Boolean).join(" or ")}; no model is selected${piOff}`;
		}
		if (at === undefined || !valued) {
			const marks = [
				percent > 0 ? `at ${percent}%${m("compactAtPercent")} of the window` : "",
				cap > 0 ? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}` : "",
			];
			return `${marks.filter(Boolean).join(" or ")}, but providers.dev publishes no window for the current model, so this extension compacts nothing on it${piOff}`;
		}
		const byCap = cap > 0 && at === cap;
		const budget = summaryBudget(valued, at);
		const room = budget === undefined ? "" : `, leaving ${formatTokens(budget)} for the summary`;
		const tight =
			budget !== undefined && budget < MIN_SUMMARY_TOKENS
				? `, too little to summarize from the cache: pick a lower ${byCap ? "token cap" : "percentage"} in /cache-keeper-settings`
				: "";
		const mark = byCap
			? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}`
			: `at ${percent}%${m("compactAtPercent")} of the window: ${formatTokens(at)} of ${formatTokens(valued.contextWindow)} tokens`;
		return `${mark} on ${model.provider}/${model.id}${room}${tight}${piOff}`;
	};

	/**
	 * Strictly read-only compact-before-expiry status on the current connection: the trigger's and the send's own rule
	 * (expiry-facts.ts), read without quoting or latching anything.
	 */
	expiryState = (ctx: ExtensionContext, view?: CacheView, piBlocked = this.compactionBlocked(ctx)): ExpiryVerdict =>
		expiryVerdict(
			{ state: this.state, routes: this.routes, gate: this.gate, clock: this.clock },
			ctx,
			view,
			piBlocked,
		);

	expiryNow = (ctx: ExtensionContext, view?: CacheView): string => {
		const current = this.expiryState(ctx, view);
		if (current.kind === "off") return `Now: off — ${EXPIRY_OFF}`;
		if (current.kind === "blocked") {
			return current.model
				? `Now on ${current.model}: blocked — ${current.reason}`
				: `Now: blocked — ${current.reason}`;
		}
		if (current.kind === "waiting") return `Now on ${current.model}: waiting — ${current.reason}`;
		return `Now on ${current.model}: armed from ${formatTokens(this.state.inEffect().minContextTokens)} tokens (${EXPIRY_SEND_CHECKS})${caveatText(current)}`;
	};

	expirySummary = (ctx: ExtensionContext, view?: CacheView): string => {
		const current = this.expiryState(ctx, view);
		if (current.kind === "off") return `off: ${EXPIRY_OFF}`;
		if (current.kind === "blocked")
			return current.model ? `blocked on ${current.model}: ${current.reason}` : `blocked: ${current.reason}`;
		if (current.kind === "waiting") return `waiting on ${current.model}: ${current.reason}`;
		return `armed on ${current.model} from ${formatTokens(this.state.inEffect().minContextTokens)} tokens; ${EXPIRY_SEND_CHECKS}`;
	};

	stopExpiryLine = (ctx: ExtensionContext, view?: CacheView): string | undefined => {
		const current = this.expiryState(ctx, view);
		if (current.kind === "off") return undefined;
		const base = `Compacting before the cache expires still runs ${EXPIRY_STOP_TAIL}`;
		if (current.kind === "available") return base;
		if (current.kind === "blocked") {
			return current.scope === "route" && current.model
				? `Compacting before the cache expires still runs in other windows ${EXPIRY_STOP_TAIL} Not in this window (${current.model}): ${current.reason}.`
				: `${base} Not in this window: ${current.reason}.`;
		}
		return `${base} Not on this window's current cache (${current.model}): ${current.reason}.`;
	};

	expiryNote = (
		ctx: ExtensionContext,
		view?: CacheView,
		marked = false,
		piBlocked = this.compactionBlocked(ctx),
	): string => {
		const { minContextTokens } = this.state.inEffect();
		const m = (name: SessionKey) => (marked ? this.ownMark(name) : "");
		const current = this.expiryState(ctx, view, piBlocked);
		if (current.kind === "off") return `off${m("compactBeforeExpiry")}: ${EXPIRY_OFF}`;
		if (current.kind === "blocked") {
			if (current.scope === "setting") {
				return `on${m("compactBeforeExpiry")}, but ${current.reason}, so this extension does not compact before the cache expires${current.reason === piBlocked ? " either" : ""}`;
			}
			if (!current.model) {
				return `on${m("compactBeforeExpiry")}, but ${current.reason}, so this extension does not compact before the cache expires here`;
			}
			const sep = current.reason.includes(", so ") ? "; " : ", so ";
			return `on${m("compactBeforeExpiry")}, but not on ${current.model}: ${current.reason}${sep}this extension does not compact before the cache expires here`;
		}
		if (current.kind === "waiting") {
			const tail =
				current.cause === "keep-warm" || NO_CACHE_YET.has(current.reason)
					? ""
					: " — nothing is compacted before this cache expires";
			return `on${m("compactBeforeExpiry")}, from ${formatTokens(minContextTokens)} tokens of context${m("minContextTokens")}; waiting on ${current.model}: ${current.reason}${tail}`;
		}
		return `on${m("compactBeforeExpiry")}, from ${formatTokens(minContextTokens)} tokens of context${m("minContextTokens")} (armed on ${current.model}; ${EXPIRY_SEND_CHECKS}): in the last ${EXPIRY_LEAD_MS / 1000} s before the cache expires, while Pi is idle with no message queued and the cache can be read, it starts a compaction from the still-warm cache; when that succeeds, your next message writes a summary and the recent messages again, not the whole session${caveatText(current)}`;
	};

	/** Why `model`'s requests ask no option of their own, where none is read: the gateway unconfirmed, or none published. */
	private noOption = (model: Model<Api>, tier: string): string => {
		const why = this.routes.gatewayUnconfirmedReason(model.provider, model.api);
		if (why) {
			return why === REFUSED.gatewayUnconfirmed
				? `the Provimux gateway is rebinding or has not confirmed protocol 3, so the entry that serves ${model.provider}/${model.id} is not known: until it is, its requests go as Pi's adapter builds them`
				: `${why.replace(/, so nothing paid.*$/, "")}, so the entry that serves ${model.provider}/${model.id} is not known: until it is, its requests go as Pi's adapter builds them`;
		}
		return `on ${model.provider}/${model.id} providers.dev publishes no ${tier} option for this request's endpoint, so none is asked beyond what Pi's adapter sends`;
	};

	/**
	 * The retention setting, what it asks of the model in use (providers.dev's option for the tier, where its lifetime is
	 * from, what writing it costs) and what this session asks.
	 */
	retentionNote = (model: Model<Api> | undefined): string => {
		if (model?.api === BRIDGE_API) return "set by Claude Code";
		const retention = this.state.rawRetention();
		if (retention !== "long" && retention !== "short") return retention;
		const what = `${retention}: asks the ${retention} lifetime providers.dev publishes for the model in use`;
		if (!model) return what;
		const here = `${model.provider}/${model.id}`;
		const wire = this.routes.wireFor(model, retention);
		if (!wire) return `${what}; ${this.noOption(model, retention)}`;
		const { source } = profileFacts(this.routes, model, wire.profile);
		const asked = this.routes.wireFor(model, this.routes.tierFor(model))?.profile;
		return `${what}. On ${here}: ${wire.profile}${source ? ` (${source})` : ""}; ${writePrices(this.routes, model, [wire.profile])}.${asked ? ` This session asks ${asked}.` : ""}`;
	};

	/** Both published options of `model` and their write prices: "On m: long 12h, cache writes $20.00 per 1M tokens; short 30m, $10.00." */
	retentionChoice = (model: Model<Api> | undefined): string => {
		if (!model || model.api === BRIDGE_API) return "";
		const here = `${model.provider}/${model.id}`;
		const options = (["long", "short"] as const).flatMap((tier) => {
			const wire = this.routes.wireFor(model, tier);
			return wire
				? [{ tier, profile: wire.profile, write: profileFacts(this.routes, model, wire.profile).write }]
				: [];
		});
		if (options.length === 0) return `${this.noOption(model, "retention").replace(/^./, (c) => c.toUpperCase())}.`;
		const unitAt = options.findIndex((option) => option.write !== null);
		const priced = options.map(({ tier, profile, write }, index) => {
			if (write === null) return `${tier} ${profile}, no published write price`;
			return `${tier} ${profile}, ${index === 0 ? "cache writes " : ""}${write}${index === unitAt ? " per 1M tokens" : ""}`;
		});
		return `On ${here}: ${priced.join("; ")}.`;
	};

	/** Where Pi's own warming does not fit the cache in use (pi-warm-fit.ts): that it is told to stop, and why. */
	piWarmingNote = (model: Model<Api> | undefined): string | undefined => {
		const ctx = this.state.sessionCtx ?? this.state.lastCtx;
		const misfit = model && ctx && piWarmMisfit(this.state, this.routes, model, ctx.sessionManager.getBranch());
		return misfit ? `Pi's own warming is told to stop when it asks: ${misfit.reason}` : undefined;
	};

	keepWarmNote = (model: Model<Api> | undefined): string => {
		const minutes = this.state.warmMinutes(true);
		const piNote = this.piWarmingNote(model);
		const pi = piNote ? `; ${piNote}` : "";
		if (minutes <= 0)
			return `off: this extension sends no refresh while you are away; ${piNote ?? "Pi's own warming works as usual"}`;
		if (!this.state.modelDataOn()) return `on, but ${MODEL_DATA_OFF_WARM}`;
		const p = this.state.period;
		// A safety decline stops Pi only on the model it was made for; on another model, Pi's warming is free.
		const declined = p?.safetyDeclined === true && model !== undefined && p.model === `${model.provider}/${model.id}`;
		const configured = model
			? this.routes.readFor(model, undefined, { request: this.routes.requestOf(model) })
			: undefined;
		const priced =
			p?.budget?.priced ?? (!configured || pricedForWarm(configured.catalog, model?.api, configured.values));
		// Through a gateway that is not confirmed, or whose account may rewrite the cache settings, nothing is warmed.
		const unconfirmed = model ? this.routes.gatewayUnconfirmedReason(model.provider, model.api) : undefined;
		const gatewayStop =
			unconfirmed ?? (configured !== undefined && addsUnknown(configured.route) ? GATEWAY_RULE_WARM : undefined);
		const untimed =
			configured && !reached(configured.catalog, configured.route).every(mayTime)
				? REFUSED.openRouterTimed
				: undefined;
		const rule = keepWarmRule(
			minutes,
			priced,
			p?.budget ? p.budget.readPriceUnknown === true : !priced && configured?.values.price.input !== null,
			gatewayStop,
			!this.state.running && declined,
			untimed,
		);
		if (!p || this.state.running) return `${rule}${pi}`;
		const fellBack = this.state.fallbackFor(model);
		const line = fellBack && this.state.fallbackLine(fellBack.key, fellBack.at);
		if (p.stopped && (!p.ended || p.ended.stop === "stopped")) return line ? `${rule}; ${line}` : rule;
		if (p.notOwned !== undefined) {
			return `${rule}; ${
				line && p.notOwned === line
					? line
					: declined
						? `warming is stopped for this idle period (Pi's own warming is told to stop)${p.notOwned === gatewayStop ? "" : `: ${p.notOwned}`}`
						: `this session is left to Pi's own warming: ${p.notOwned}${pi}`
			}`;
		}
		if (!this.clock.owns(p)) return `${line ? `${rule}; ${line}` : rule}${pi}`;
		const window = line ? `; ${line}` : "";
		if (p.ended) return `${rule}; ${this.clock.endedStatus(p)}, until your next message (${p.ended.reason})${window}`;
		const movable = p.quote?.billingMode || p.quote?.billing === "included";
		return `${rule}; so far ${spendingText(p.budget, p.spending)}${movable ? `; ${REFRESH_BILLING_CAVEAT}` : ""}`;
	};

	stopNote = (
		ctx: ExtensionContext,
		view?: CacheView,
		piBlocked = this.compactionBlocked(ctx),
	): string | undefined => {
		const read = this.state.stopRecord(true);
		if (read && "unreadable" in read) {
			return `the stop record (${stopPathLabel(this.state.agentDir)}) can't be read: ${read.unreadable}; the extension sends no refresh while that lasts, and /cache-keeper-stop writes it again`;
		}
		const p = this.state.period;
		if (!p?.stopped || this.state.running) return undefined;
		const expiry =
			this.expiryState(ctx, view, piBlocked).kind === "available" ? "; compacting before expiry still runs" : "";
		const amounts =
			p.taken && p.budget ? `; this idle period's refreshes: ${spendingText(p.budget, p.spending)}` : "";
		return `by /cache-keeper-stop at ${hhmm(p.stopped.at)}, until your next message: nothing is sent to keep this window's cache warm, and Pi's own warming is told to stop when it asks${expiry}${amounts}`;
	};

	describeRead = (read: { route: Route; values: ShownValues; catalog: R.ReadingsCatalog }): string =>
		describeValues(read.values, lowerBounds(read.catalog, read.route, read.values));

	dataNote = (ctx: ExtensionContext): string => {
		if (!this.state.config.modelData) {
			return "off. Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi.";
		}
		const model = ctx.model;
		if (!model) return "no model";
		const gateway = this.routes.isGatewayProvider(model.provider, model.api);
		const catalog = this.routes.catalog(model.provider, model.api);
		const snap = catalog.snapshot;
		const { error, checkedAt } = this.state.dataStatus(gateway, snap?.generated_at);
		const failed = error !== undefined ? `; the last refresh failed: ${error}` : "";
		const via = gateway ? ", read through the Provimux gateway" : "";
		const checked = !snap
			? `not fetched yet${via}${failed}; /cache-keeper-refresh fetches it`
			: `dataset ${snap.dataset_version.slice(0, 8) || "unknown"}${via}, checked ${formatDuration(Math.max(0, Date.now() - (checkedAt ?? Date.now())))} ago${failed}; /cache-keeper-refresh fetches it again`;
		const size = inputTokensOf(ctx.sessionManager.getBranch(), model);
		const configured = this.routes.readFor(model, undefined, {
			request: this.routes.requestOf(model),
			...(size !== undefined ? { tokens: size } : {}),
		});
		let found = this.describeRead(configured);
		const last = this.routes.answers.lastServed(ctx, model);
		if (last) {
			const answer = this.describeRead(
				this.routes.readFor(model, last, {
					request: this.routes.requestOf(model),
					...(size !== undefined ? { tokens: size } : {}),
				}),
			);
			if (this.routes.servedOtherwise(model, last)) {
				const marker = last.length === 1 && last[0]?.account ? ` via account ${last[0].account}` : "";
				found += `; the last answer came from ${servedText(servedView(last, NOTE_ID_COLUMNS))}${marker}: ${answer}. The footer shows the last answer's values`;
			} else if (answer !== found) {
				found += `; the last answer: ${answer}. The footer shows the last answer's values`;
			}
		}
		if (configured.route.kind !== "provimux") {
			const subscription = configured.route.kind === "pi_login";
			const providers = piRouteProviders(catalog, model.provider, subscription);
			const how = subscription ? "with a subscription login" : "with an API key";
			const match = !catalog.meta
				? `providers.dev's match of Pi's providers has not been read yet, so Pi's ${model.provider} has no entry`
				: !providers || providers.length === 0
					? `providers.dev's match of Pi's providers has no provider for Pi's ${model.provider} ${how}`
					: `Pi's ${model.provider} ${how} is ${providers.join(" or ")} on providers.dev${providers.length > 1 ? " (one of them, not known which: the smallest window and lifetime, the dearest whole price)" : ""}`;
			found += `; ${match}`;
		}
		return `${found} (${checked})`;
	};

	settingsListing = (ctx: ExtensionContext): string => {
		const layer = (name: SessionKey) => {
			const mine = this.state.own[name];
			const shown = (value: SessionValue) => (value === "" ? '""' : String(value));
			return mine === undefined
				? `${shown(this.defaultOf(name))} [default]`
				: `${shown(mine)} [this session; default ${shown(this.defaultOf(name))}]`;
		};
		return [
			`pi-cache-keeper settings: the defaults for all sessions (${SETTINGS_KEY} in ~/.pi/agent/settings.json), and over them this session's own values (saved in the session); /cache-keeper-settings in the TUI changes either`,
			`compactAtPercent: ${layer("compactAtPercent")} · compactAtTokens: ${layer("compactAtTokens")} (${this.fullNote(ctx.model)})`,
			`compactBeforeExpiry: ${layer("compactBeforeExpiry")} · minContextTokens: ${layer("minContextTokens")} (${this.expirySummary(ctx)})`,
			`keepWarmMinutes: ${layer("keepWarmMinutes")} (${this.keepWarmNote(ctx.model)})`,
			`cacheRetention: ${this.state.config.cacheRetention} (all sessions)`,
			`modelData: ${this.state.config.modelData} (all sessions) (${this.state.config.modelData ? `from providers.dev: ${this.dataNote(ctx)}` : "off"})`,
			this.ownKeys().length > 0
				? `This session's own: ${this.describeOwn(this.state.own, true)}; every other setting follows the defaults.`
				: "This session has no settings of its own: every setting follows the defaults.",
		].join("\n");
	};
}
