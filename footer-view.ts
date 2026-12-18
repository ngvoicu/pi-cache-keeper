// What the footer shows, as values: the view types and the builders that read them from the cache, the request and
// the price. Their wording is footer.ts's.
import { visibleWidth } from "@earendil-works/pi-tui";
import type { CacheMarker } from "./keep-warm.ts";
import { hourCacheMs, markerMs } from "./lifetime-evidence.ts";
import { accessVia, type Upstream, type Via } from "./models-overrides.ts";
import type { HeldBackReason } from "./retention.ts";
import type { ShownBilling, TierState, TierStates } from "./shown.ts";
import type { WarmStop } from "./trace.ts";

export type Tier = "short" | "long";

/**
 * Text that comes from outside (a provider id a proxy reported), as plain text: control and format characters (an escape
 * sequence's ESC, a line break, a bidi override) become a space, runs of blanks one, and what is wider than `columns` is
 * cut at its end ("…"). Never markup: the theme only colours it.
 */
export function outsideText(text: string, columns: number): string {
	const plain = text.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
	if (visibleWidth(plain) <= columns) return plain;
	let cut = "";
	for (const char of plain) {
		if (visibleWidth(cut + char) > columns - 1) break;
		cut += char;
	}
	return `${cut.trimEnd()}…`;
}
/** The widest a reported provider id is shown in the footer, and in `/cache-keeper`. */
export const FOOTER_ID_COLUMNS = 24;
export const NOTE_ID_COLUMNS = 64;

/**
 * What answered, as a proxy reported it: the provider by its id as the report gives it (`by`, cut to `columns`), where
 * the report names one upstream with a readable id, and the kind of credential. Several upstreams name none.
 */
export interface ServedView {
	via: Via;
	by?: string;
}
export function servedView(upstreams: Upstream[], columns = FOOTER_ID_COLUMNS): ServedView {
	const via = accessVia(upstreams);
	const by = upstreams.length === 1 ? outsideText(upstreams[0].provider, columns) : "";
	return by ? { via, by } : { via };
}
/** The kind alone, where nothing is named: "a login", "an API key", "another account". */
export const SERVED_KIND: Record<Via, string> = { api: "an API key", sub: "a login", "sub or api": "another account" };
/** The kind beside a name: "login", "API key"; none where the report does not say. */
export const SERVED_NAMED: Record<Via, string | undefined> = { api: "API key", sub: "login", "sub or api": undefined };
/** "devin (login)", "openrouter (API key)", "devin" (the kind not reported); unnamed: the kind alone. */
export function servedText(view: ServedView): string {
	if (!view.by) return SERVED_KIND[view.via];
	const kind = SERVED_NAMED[view.via];
	return kind ? `${view.by} (${kind})` : view.by;
}

/** The cache countdown: warm with the time left, cold, in use while a request runs, or being refreshed. */
export type Countdown =
	| { state: "warm"; ms: number }
	| { state: "cold" }
	| { state: "running" }
	| { state: "refreshing" };

/**
 * Keeping the cache warm, where it matters to the user: two missed refreshes left the model to Pi's own warming (until
 * /cache-keeper-warm), warming ended for this idle period and why (with the amounts), warming was stopped for lifetime
 * safety (and Pi's own warming is told to stop too), the period is left to Pi's own warming and why, or keep-warm was
 * switched on during a period and starts with the next message.
 */
export type KeepWarmView =
	| { fallback: true }
	| { ended: { stop: WarmStop; limit: string; amounts: string } }
	| { stopped: string }
	| { leftToPi: string }
	| { pending: true }
	| { goal: WarmGoal };

/**
 * Keep-warm is on and nothing above applies: the goal (`minutes`, the setting in force). While the extension keeps this
 * idle period warm, also when the time limit runs out (`until`, the period's idle start plus the limit) and what the
 * period's refreshes against its limit (as many as one cache miss pays for, fixed at the period's start).
 */
export interface WarmGoal {
	minutes: number;
	until?: number;
	budget?: { spent: string; of: string; refreshes?: true };
}

/**
 * A cache lifetime: seconds when known (providers.dev's, or the one the countdown runs on), 0 where none is safe (with
 * the hits and checks that rests on, where exact), `approx` where it is best effort, `imported` where a lifetime above 0
 * rests on an imported source (models.dev, pi.dev) that nobody checked; else no cache (`none`), no long tier (`absent`),
 * or, with nothing, unknown.
 */
export interface LifetimeValue {
	seconds?: number;
	approx?: true;
	imported?: true;
	state?: "none" | "absent";
	hits?: number;
	checks?: number;
}
/** The two cache lifetimes of the model and the tier in use (none for Claude through pi-claude-bridge: Claude Code picks it). */
export interface LifetimesView {
	inUse?: Tier;
	/** Why both are unknown, where it is said: the gateway says a payload rule can change a request's cache settings. */
	unknownWhy?: "gateway";
	/** Why the long tier is not asked, where `long` is held back (request-retention.ts). */
	longHeld?: HeldBackReason;
	short: LifetimeValue;
	long: LifetimeValue;
}

/**
 * What the last request asked the provider's cache for, read from its cache markers (see requestCache): no marker (the
 * provider's default cache), one it cannot read, or the lifetimes the markers state and the tiers they ask for without
 * stating one (a lifetime the request does not state, such as Anthropic's 5-minute default, is not shown as sent).
 * `conflict`: the lifetime it asked for is not the one in use, so the countdown may not follow the cache the request
 * asked for; or the markers are mixed or unreadable. `retention`: the retention in force, when the request asked for
 * another tier.
 */
export interface SentView {
	what: "none" | "unreadable" | { lifetimes: number[]; tiers: Tier[] };
	conflict: boolean;
	retention?: Tier;
}

/**
 * The price in use, as providers.dev publishes it for the entry (rows 4, 6 to 10): the entry's access (`via`; unknown:
 * either), what the price is (`billing`: per use; a reference price a subscription is counted at, whose list price
 * `priceFrom` names; no per-token price; not established), and the input and output price per million tokens for the
 * request (`above`: the size a tier of the price starts at). No rates: the price is not published.
 */
export interface PriceView {
	via?: Via;
	billing?: ShownBilling;
	priceFrom?: string;
	rates?: { input: number; output: number; above?: number };
}

/**
 * providers.dev: never fetched because the fetch failed or Pi runs with PI_OFFLINE, the saved data shown after a refresh
 * failed (`staleMs`: its age), no entry for this model, and an answer from another kind of credential than the values
 * are for.
 */
export interface DataView {
	fetch?: "failed" | "offline";
	staleMs?: number;
	noEntry?: boolean;
	/**
	 * Behind a gateway that names the providers.dev entry of what answered (Provimux): the entries it named and has no
	 * values for (null: it named none). Shown in place of `noEntry`.
	 */
	noData?: Array<string | null>;
	served?: ServedView;
}

export interface FooterView {
	countdown?: Countdown;
	/**
	 * The tier the countdown runs on, where it is not the current model's own: with keep-warm off the countdown takes
	 * the tier the latest answer of any model reported, which after a model switch can be another model's.
	 */
	countdownTier?: Tier;
	keepWarm?: KeepWarmView;
	/**
	 * A /cache-keeper-stop holds in this window (not shown while a run is going on): said in the place of keep-warm's own
	 * muted part, with keep-warm on or off; keep-warm's warnings stay beside it.
	 */
	stopped?: boolean;
	lifetimes?: LifetimesView;
	sent?: SentView;
	price?: PriceView;
	data?: DataView;
}

/** A tier's state as the footer shows it, with the seconds it stands for (0 for no safe lifetime and for no cache). */
function stateValue(state: TierState): { value: LifetimeValue; seconds?: number } {
	switch (state.kind) {
		case "timed":
			return {
				value: {
					seconds: state.seconds,
					...(state.approx ? { approx: true } : {}),
					...(state.imported && state.seconds > 0 ? { imported: true } : {}),
				},
				seconds: state.seconds,
			};
		case "unsafe": {
			const counted = state.hits !== undefined && state.checks !== undefined;
			return { value: { seconds: 0, ...(counted ? { hits: state.hits, checks: state.checks } : {}) }, seconds: 0 };
		}
		case "none":
			return { value: { state: "none" }, seconds: 0 };
		case "absent":
			return { value: { state: "absent" } };
		case "unknown":
			return { value: {} };
	}
}

/**
 * The lifetimes to show: each tier's state (`states`, route-reader.ts; without them providers.dev's lifetimes,
 * `published`, shown.ts), and for the tier in use the lifetime the countdown runs on (`inUse.seconds`, which may come
 * from the provider's report of its write) where it is another than the tier's own. Where it is the same, the tier's own
 * stays, with what it says beside its seconds (best effort, imported, the checks of a lifetime of 0, no cache).
 */
export function lifetimesView(
	published: { short?: number; long?: number } | undefined,
	inUse: { tier?: Tier; seconds?: number },
	states?: TierStates,
): LifetimesView {
	const value = (tier: Tier): LifetimeValue => {
		const seconds = published?.[tier];
		const own = states ? stateValue(states[tier]) : { value: seconds !== undefined ? { seconds } : {}, seconds };
		const counted = tier === inUse.tier ? inUse.seconds : undefined;
		return counted !== undefined && counted !== own.seconds ? { seconds: counted } : own.value;
	};
	return { ...(inUse.tier ? { inUse: inUse.tier } : {}), short: value("short"), long: value("long") };
}

/**
 * The tier the footer marks "(in use)". A request asks for a tier; how long a tier lasts is the route's (its model data);
 * an answer reports the write bucket the provider used (5 minutes or 1 hour), which is the tier's name only on
 * Anthropic's own API: a route can write its short tier as a one-hour cache. So:
 * - the tier the request asked for (`asked`), where this route's lifetime for it is the one the countdown runs on;
 * - without a request the extension read (after /reload, /resume, /fork, a compaction or /tree, or a form whose markers
 *   it does not read): the tier whose lifetime on this route is the countdown's, and where both tiers have it, the
 *   retention in force (what the next request asks for);
 * - otherwise `fallback`, the tier the countdown runs on as the answer's bucket names it (a stated hour the provider
 *   wrote as 5 minutes reads as the 5-minute tier, and "sent" warns).
 * `route` is in seconds, `countdownMs` in milliseconds.
 */
export function tierInUse(facts: {
	asked?: Tier;
	countdownMs?: number;
	route?: { short?: number; long?: number };
	retention: Tier;
	fallback?: Tier;
}): Tier | undefined {
	const routeMs = (tier: Tier) =>
		facts.route?.[tier] === undefined ? undefined : (facts.route[tier] as number) * 1000;
	if (facts.countdownMs !== undefined) {
		if (facts.asked) {
			if (routeMs(facts.asked) === facts.countdownMs) return facts.asked;
		} else {
			const matching = (["short", "long"] as const).filter((tier) => routeMs(tier) === facts.countdownMs);
			if (matching.length === 1) return matching[0];
			if (matching.length === 2) return facts.retention;
		}
	}
	return facts.fallback;
}

/**
 * What the request asked for, against the lifetime in use (`inUse`), this route's lifetimes in seconds (`declared`), and
 * the retention in force. The lifetime asked for is the one the request states, else the route's lifetime for the tier
 * it asks; where neither is known there is nothing to compare, and different tier names alone are not a difference.
 * `inUse.wholeHour`: the last answer wrote all of its write as 1-hour writes; for a request that states no lifetime,
 * counted as that hour, it is no difference.
 */
export function sentView(
	cache: { tier: Tier; markers: CacheMarker[]; unreadable?: string; mixed: boolean },
	inUse: { tier?: Tier; ms?: number; wholeHour?: boolean },
	declared: { short?: number; long?: number } | undefined,
	retention: Tier,
): SentView {
	const counted = inUse.ms !== undefined;
	if (cache.unreadable) return { what: "unreadable", conflict: counted };
	// Only a lifetime the request states; a provider's default for a marker that states none is not one.
	const statedMs = (marker: CacheMarker) => (marker.implied ? undefined : marker.ms);
	const lifetimes = [
		...new Set(
			cache.markers.flatMap((marker) => (statedMs(marker) === undefined ? [] : [statedMs(marker) as number])),
		),
	].sort((first, second) => first - second);
	// A tier is named only where no marker for it states a lifetime.
	const stated = new Set(
		cache.markers.flatMap((marker) => (statedMs(marker) !== undefined && marker.tier ? [marker.tier] : [])),
	);
	const unstatedTier = (marker: CacheMarker) =>
		statedMs(marker) === undefined && marker.tier && !stated.has(marker.tier) ? [marker.tier] : [];
	const tiers = [...new Set(cache.markers.flatMap(unstatedTier))].sort().reverse() as Tier[];
	const what: SentView["what"] = cache.markers.length === 0 ? "none" : { lifetimes, tiers };
	// The lifetime asked for: the one stated, as it is timed (a published option's published lifetime,
	// stated-lifetime.ts), else this route's for the tier asked.
	const seconds = declared?.[cache.tier];
	const routeMs = seconds === undefined ? undefined : seconds * 1000;
	const firstStated = cache.markers.find((marker) => statedMs(marker) !== undefined);
	const ms = cache.mixed ? undefined : ((firstStated && markerMs(firstStated)) ?? routeMs);
	// A request that states no lifetime, whose last answer wrote all of it as 1-hour writes, counted as the hour: the route
	// served it for an hour (Provimux on a Claude login), which is no mistake of the request. Counted as that cache's
	// lifetime on this route: the data's for the long tier where it is one of that cache (3,300 s for Fable 5.2), else the hour.
	const longMs = declared?.long === undefined ? undefined : declared.long * 1000;
	const routeHour =
		inUse.wholeHour === true && !cache.mixed && lifetimes.length === 0 && inUse.ms === hourCacheMs(longMs);
	const conflict = counted && !routeHour && (cache.mixed || (ms !== undefined && ms !== inUse.ms));
	return { what, conflict, ...(!conflict && cache.tier !== retention ? { retention } : {}) };
}

/** The input and output price for a context of `tokens`: the highest tier whose threshold it passes, as Pi prices it. */
export function priceAt(
	cost: { input: number; output: number; tiers?: Array<{ inputTokensAbove: number; input: number; output: number }> },
	tokens?: number,
): NonNullable<PriceView["rates"]> {
	const tier =
		tokens === undefined
			? undefined
			: [...(cost.tiers ?? [])]
					.sort((first, second) => second.inputTokensAbove - first.inputTokensAbove)
					.find((candidate) => tokens > candidate.inputTokensAbove);
	return tier
		? { input: tier.input, output: tier.output, above: tier.inputTokensAbove }
		: { input: cost.input, output: cost.output };
}
