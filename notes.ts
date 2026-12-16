/**
 * Human-readable status notes and setting labels for `/cache-keeper` and `/cache-keeper-settings`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CacheView } from "./cache-clock.ts";
import type { ClockView } from "./clock-view.ts";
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
import { FETCH_APIS, REFUSED, registeredHandlerServes, unsentApi } from "./dispatch.ts";
import { keepWarmLabel, keepWarmRule, spendingText } from "./keep-warm.ts";
import { NOTE_ID_COLUMNS, servedText, servedView } from "./footer-view.ts";
import { formatDuration, formatTokens } from "./format.ts";
import {
	BRIDGE_API,
	EXPIRY_LEAD_MS,
	hhmm,
	inputTokensOf,
	MODEL_DATA_OFF_WARM,
	type KeeperState,
} from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import {
	addsUnknown,
	describeValues,
	fullyPriced,
	lowerBounds,
	piRouteProviders,
	type Route,
	type ShownValues,
} from "./shown.ts";
import { stopPathLabel } from "./stop-record.ts";

export type SessionValue = number | boolean | string;

export type ExpiryState =
	| { readonly kind: "off" }
	| { readonly kind: "blocked"; readonly scope: "setting" | "route"; readonly reason: string; readonly model?: string }
	| {
			readonly kind: "waiting";
			readonly cause: "answer" | "context" | "keep-warm";
			readonly reason: string;
			readonly model: string;
	  }
	| { readonly kind: "available"; readonly model: string };

type RegisteredRegistry = {
	getRegisteredProviderConfig?: (provider: string) => { api?: string; streamSimple?: unknown } | undefined;
};

const EXPIRY_OFF = "this extension does not compact an idle session before its cache expires";
const EXPIRY_SEND_CHECKS = "context size, price gate and expiry are checked at send";
const EXPIRY_STOP_TAIL =
	"where it is on and the model's answers confirm the cache's lifetime (compactBeforeExpiry); it starts no warming again.";

const hasRegisteredHandler = (ctx: ExtensionContext, model: Model<Api>): boolean => {
	try {
		const registry = ctx.modelRegistry as RegisteredRegistry | undefined;
		return registeredHandlerServes(registry?.getRegisteredProviderConfig?.(model.provider), model.api);
	} catch {
		return true;
	}
};

const unsentApiReason = (api: string): string => unsentApi(api).replace(/, so this extension .*$/, "");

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

	constructor(state: KeeperState, routes: RouteReader, clock: ClockView) {
		this.state = state;
		this.routes = routes;
		this.clock = clock;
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

	/** Strictly read-only compact-before-expiry status on the current connection (never calls `gate.quoteFor`). */
	expiryState = (ctx: ExtensionContext, view?: CacheView, piBlocked = this.compactionBlocked(ctx)): ExpiryState => {
		const { compactBeforeExpiry, minContextTokens } = this.state.inEffect();
		if (!compactBeforeExpiry) return { kind: "off" };
		if (piBlocked) return { kind: "blocked", scope: "setting", reason: piBlocked };
		if (this.state.modelDataSeenOff || !this.state.dataOnNow()) {
			const reason =
				this.state.modelDataSeenOff && this.state.dataOnNow()
					? "model data from providers.dev was turned off in this session"
					: "model data from providers.dev is off";
			return { kind: "blocked", scope: "setting", reason };
		}
		const model = ctx.model;
		if (!model) return { kind: "blocked", scope: "route", reason: "no model is selected" };
		const here = `${model.provider}/${model.id}`;
		if (!FETCH_APIS.has(model.api))
			return { kind: "blocked", scope: "route", model: here, reason: unsentApiReason(model.api) };
		if (hasRegisteredHandler(ctx, model))
			return { kind: "blocked", scope: "route", model: here, reason: REFUSED.registeredHandler };
		const against = this.clock.expiryAgainst(model, ctx.sessionManager.getBranch(), view);
		if (against) return { kind: "waiting", cause: "answer", model: here, reason: against };
		const contextTokens = ctx.getContextUsage?.()?.tokens ?? undefined;
		if (contextTokens === undefined)
			return { kind: "waiting", cause: "context", model: here, reason: "the context size is unknown" };
		if (contextTokens < minContextTokens) {
			return {
				kind: "waiting",
				cause: "context",
				model: here,
				reason: `the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(minContextTokens)})`,
			};
		}
		const p = this.state.period;
		if (
			!this.state.running &&
			p &&
			!p.ended &&
			!p.stopped &&
			p.fixed?.model === here &&
			this.clock.warmerOf(p) === "the extension"
		) {
			return {
				kind: "waiting",
				cause: "keep-warm",
				model: here,
				reason:
					"keep-warm is still keeping this cache warm; compacting before expiry waits until warming ends or is stopped",
			};
		}
		return { kind: "available", model: here };
	};

	expiryNow = (ctx: ExtensionContext, view?: CacheView): string => {
		const current = this.expiryState(ctx, view);
		if (current.kind === "off") return `Now: off — ${EXPIRY_OFF}`;
		if (current.kind === "blocked") {
			return current.model
				? `Now on ${current.model}: blocked — ${current.reason}`
				: `Now: blocked — ${current.reason}`;
		}
		if (current.kind === "waiting") return `Now on ${current.model}: waiting — ${current.reason}`;
		return `Now on ${current.model}: armed from ${formatTokens(this.state.inEffect().minContextTokens)} tokens (${EXPIRY_SEND_CHECKS})`;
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
				current.cause === "keep-warm" || current.reason === "no answer of this model since the last compaction"
					? ""
					: " — nothing is compacted before this cache expires";
			return `on${m("compactBeforeExpiry")}, from ${formatTokens(minContextTokens)} tokens of context${m("minContextTokens")}; waiting on ${current.model}: ${current.reason}${tail}`;
		}
		return `on${m("compactBeforeExpiry")}, from ${formatTokens(minContextTokens)} tokens of context${m("minContextTokens")} (armed on ${current.model}; ${EXPIRY_SEND_CHECKS}): in the last ${EXPIRY_LEAD_MS / 1000} s before the cache expires, while Pi is idle with no message queued and the cache can be read, it starts a compaction from the still-warm cache; when that succeeds, your next message writes a summary and the recent messages again, not the whole session`;
	};

	retentionNote = (model: Model<Api> | undefined): string => {
		if (model?.api === BRIDGE_API) return "set by Claude Code";
		const retention = this.state.rawRetention();
		const here = model ? `${model.provider}/${model.id}` : undefined;
		if (retention === "long") {
			const long = model ? this.routes.longFor(model) : null;
			const option = !here
				? ""
				: long
					? `; for ${here} providers.dev publishes the long option ${long.value}`
					: `; for ${here} providers.dev publishes no long option for this request's endpoint, so none is asked for beyond what Pi's adapter sends`;
			return `long: Pi asks for the longer cache where its adapter for the provider can (writing it can cost more)${option}`;
		}
		if (retention === "short") {
			const ms = model ? this.routes.defaultMsOf(model) : undefined;
			return `short: Pi asks for its default cache${here ? ` (for ${here} providers.dev publishes ${ms === undefined ? "no default lifetime" : `a default of ${formatDuration(ms)}`})` : ""}`;
		}
		return retention;
	};

	keepWarmNote = (model: Model<Api> | undefined): string => {
		const minutes = this.state.warmMinutes(true);
		if (minutes <= 0)
			return "off: this extension sends no refresh while you are away; Pi's own warming works as usual";
		if (!this.state.modelDataOn()) return `on, but ${MODEL_DATA_OFF_WARM}`;
		const p = this.state.period;
		// A safety decline stops Pi only on the model it was made for; on another model, Pi's warming is free.
		const declined = p?.safetyDeclined === true && model !== undefined && p.model === `${model.provider}/${model.id}`;
		const configured = model
			? this.routes.readFor(model, undefined, { request: this.routes.requestOf(model) })
			: undefined;
		const price = configured?.values.price;
		const rule = keepWarmRule(
			minutes,
			p?.budget ? p.budget.priced : !price || fullyPriced(price),
			p?.budget
				? p.budget.readPriceUnknown === true
				: price !== undefined && price.input !== null && !fullyPriced(price),
			configured !== undefined && addsUnknown(configured.route),
			!this.state.running && declined,
		);
		if (!p || this.state.running) return rule;
		const fellBack = this.state.fallbackFor(model);
		const line = fellBack && this.state.fallbackLine(fellBack.key, fellBack.at);
		if (p.stopped && (!p.ended || p.ended.stop === "stopped")) return line ? `${rule}; ${line}` : rule;
		if (p.notOwned !== undefined) {
			return `${rule}; ${
				line && p.notOwned === line
					? line
					: declined
						? `warming is stopped for this idle period (Pi's own warming is told to stop): ${p.notOwned}`
						: `this session is left to Pi's own warming: ${p.notOwned}`
			}`;
		}
		if (!this.clock.owns(p)) return line ? `${rule}; ${line}` : rule;
		const window = line ? `; ${line}` : "";
		if (p.ended) return `${rule}; ${this.clock.endedStatus(p)}, until your next message (${p.ended.reason})${window}`;
		return `${rule}; so far ${spendingText(p.budget, p.spending)}`;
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

	describeRead = (read: { route: Route; values: ShownValues }): string =>
		describeValues(read.values, lowerBounds(this.routes.catalog(), read.route, read.values));

	dataNote = (ctx: ExtensionContext): string => {
		if (!this.state.config.modelData) {
			return "off. Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi.";
		}
		const failed = this.state.dataError ? `; the last refresh failed: ${this.state.dataError}` : "";
		const catalog = this.routes.catalog();
		const snap = catalog.snapshot;
		const checkedAt = this.state.profile.start.checkedAt ?? (snap ? Date.parse(snap.generated_at) : undefined);
		const checked = !snap
			? `not fetched yet${failed}; /cache-keeper-refresh fetches it`
			: `dataset ${snap.dataset_version.slice(0, 8) || "unknown"}, checked ${formatDuration(Math.max(0, Date.now() - (checkedAt ?? Date.now())))} ago${failed}; /cache-keeper-refresh fetches it again`;
		const model = ctx.model;
		if (!model) return `no model (${checked})`;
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
