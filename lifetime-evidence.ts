/**
 * The one place that decides whether what the extension has seen agrees with the lifetime a keep-warm period counts with.
 *
 * A request asks for a tier (short, long); how long a tier lasts is the route's (its model data); what a provider reports
 * writing (Anthropic's 5-minute or 1-hour cache) is evidence of a lifetime, never the name of a tier. A period counts with
 * one lifetime: the one its request states (`ttl`, OpenAI's and Kimi's values), else the route's for the tier asked (the
 * 1-hour cache's, where the period's own answer reported all of its write as 1-hour writes for a request that states none
 * and the data gives less; else the data), else the request format's default (cache-clock.ts reads which and passes it here as
 * the route's). Everything else is a report about it, and this file answers one question from them:
 * does everything seen agree with that lifetime?
 *
 * - A report is usage seen for the period's model: the period's own answer; the model's latest write on the branch up to
 *   and including it (for "against" only, never for confirmation); Pi's refreshes after it; and the responses of the
 *   extension's own refreshes. From each, what it wrote (`Written`).
 * - Confirmation: only where the period relies on a lifetime its request does not state and that is not the format's
 *   default (`confirm`): the period's own answer wrote, all of it in the cache of that lifetime. Nothing else confirms.
 * - Against: a report that wrote into a cache of another lifetime, or into both; or the route read now giving the
 *   request's tier another lifetime. For a period whose request states its lifetime, a report after the period's answer,
 *   and the route read after the period's start, are against only where they show a shorter lifetime (a 5-minute write, a
 *   write in both caches, the route now giving the tier less): the cache outliving the countdown costs nothing.
 * - Formats whose answers report no breakdown (OpenAI, Kimi) have no default of their own: they go by the data, need no
 *   confirmation, and none of their reports is ever against.
 *
 * Who asks, and what follows, is index.ts's: at the period's start (not confirmed, or against: the period is Pi's); on
 * each countdown read, when Pi's warming asks and at the last gate (against: warming ends, the period is Pi's, nothing
 * leaves); when one of the extension's refreshes settles, its report added first; and for a period whose warming ended
 * on its time limit, for what Pi's warming is told. After a hand-over on evidence against, `shortestMs` is the lifetime the
 * period's countdown counts with, from the period's own last fact.
 */

/** The lifetimes of the two caches an answer can report writing to (Anthropic, Bedrock). */
export const FIVE_MINUTES_MS = 300_000;
export const ONE_HOUR_MS = 3_600_000;

/**
 * What a report wrote: nothing; all of it in the 1-hour cache; some in each; or not told which (`no breakdown`). Only a
 * positive 1-hour count is evidence: Pi's adapter reports a split the provider left out as 0 (`cacheWrite1h || 0`), so a
 * zero, like a format that reports no split (`cacheWrite1h` undefined), never says five minutes. Where a report is not
 * told, the lifetime is R5's next source: what the gateway adds, then the request's own value, then the default.
 */
export type Written = "nothing" | "five" | "hour" | "both" | "no breakdown";

export interface ReceiptWriteEvidence {
	readonly write_tokens?: { readonly "5m"?: number | null; readonly "1h"?: number | null } | null;
}

export function written(
	usage: { cacheWrite: number; cacheWrite1h?: number },
	receipt?: ReceiptWriteEvidence | null,
): Written {
	if (!(usage.cacheWrite > 0)) return "nothing";
	const wt = receipt?.write_tokens;
	if (wt) {
		const five = typeof wt["5m"] === "number" && wt["5m"] > 0 ? wt["5m"] : 0;
		const hour = typeof wt["1h"] === "number" && wt["1h"] > 0 ? wt["1h"] : 0;
		if (five > 0 && hour > 0) return "both";
		if (hour > 0) return "hour";
		if (five > 0) return "five";
	}
	if (usage.cacheWrite1h === undefined || !(usage.cacheWrite1h > 0)) return "no breakdown";
	return usage.cacheWrite1h >= usage.cacheWrite ? "hour" : "both";
}

/**
 * The lifetime a write is evidence of: the 1-hour cache's (`hourMs`, see hourCacheMs) for a write all in that cache; the
 * shorter, five minutes, for an explicit 5-minute write (from Protocol-3 `write_tokens`) or a split write; none for the rest.
 */
export function writtenMs(w: Written, hourMs = ONE_HOUR_MS): number | undefined {
	return w === "hour" ? hourMs : w === "both" || w === "five" ? FIVE_MINUTES_MS : undefined;
}

/**
 * The lifetime to rely on in the 1-hour cache: providers.dev's for the route's long tier (`longMs`) where it is one of
 * that cache, above five minutes and up to the hour (3,300 s for Fable 5.2 through Provimux, measured), else the hour. A
 * write says which cache it went to, not how long to rely on it.
 */
export function hourCacheMs(longMs: number | undefined): number {
	return longMs !== undefined && longMs > FIVE_MINUTES_MS && longMs <= ONE_HOUR_MS ? longMs : ONE_HOUR_MS;
}

/** Where a report comes from. */
export type ReportSource = "answer" | "earlier answer" | "Pi's refresh" | "refresh";
export interface Report {
	from: ReportSource;
	written: Written;
}

/** The lifetime a period counts with, and how its request came by it. */
export interface PeriodLifetime {
	ms: number;
	/** The request states it (`ttl`, OpenAI's and Kimi's values). */
	stated: boolean;
	/** It relies on a lifetime the request does not state and that is not the format's default: the answer must confirm it. */
	confirm: boolean;
}

/** How a request came by its lifetime: one it states, and the default of its format where it states none. */
export interface RequestLifetime {
	statedMs?: number;
	defaultMs?: number;
}

/**
 * A request that states no lifetime gets the default of the route's cache-retention control (`defaultMs`, providers.dev's
 * row 16: the control's default value, then that option's seconds), where it carries a marker without one (`implied`:
 * Anthropic's `cache_control` without `ttl`, wherever it sits), and in Anthropic Messages without any marker (the one
 * format re-sent whose answers report which cache they wrote). A request without markers in a format that reports no
 * breakdown has no default of its own: it goes by the route's data. No default published: none.
 */
export function requestLifetime(
	api: string,
	statedMs: number | undefined,
	defaultMs?: number,
	implied = false,
): RequestLifetime {
	if (statedMs !== undefined) return { statedMs };
	if (defaultMs === undefined) return {};
	return implied || api === "anthropic-messages" ? { defaultMs } : {};
}

/** The route's lifetime for the request's tier read now (`dataMs`, the model data), with the format's default. */
export function routeLifetime(request: RequestLifetime, dataMs: number | undefined): number | undefined {
	return request.statedMs !== undefined ? dataMs : (dataMs ?? request.defaultMs);
}

/** The lifetime a period counts with: the one its request states, else the route's (with the format's default). */
export function periodLifetime(request: RequestLifetime, dataMs: number | undefined): PeriodLifetime | undefined {
	const ms = request.statedMs ?? routeLifetime(request, dataMs);
	if (ms === undefined) return undefined;
	return {
		ms,
		stated: request.statedMs !== undefined,
		confirm: request.statedMs === undefined && request.defaultMs !== undefined && ms !== request.defaultMs,
	};
}

/** What is read now: the reports so far, and the route's lifetime for the request's tier (undefined: unknown). */
export interface Evidence {
	reports: readonly Report[];
	routeMs: number | undefined;
	/** The lifetime to rely on in the 1-hour cache on this route (hourCacheMs); by default the hour. */
	hourMs?: number;
}

export type Verdict =
	| { agrees: true }
	| { agrees: false; why: "unconfirmed" }
	| { agrees: false; why: "route"; routeMs: number | undefined }
	| { agrees: false; why: "write"; report: Report; ms: number };

/**
 * Whether everything seen agrees with the period's lifetime. `atStart`: asked when the period starts, where a stated
 * lifetime must also be the route's.
 */
export function agrees(period: PeriodLifetime, evidence: Evidence, atStart: boolean): Verdict {
	const own = evidence.reports.find((r) => r.from === "answer");
	// The period's own answer wrote into both caches: two lifetimes, whatever the request says.
	if (own?.written === "both") return { agrees: false, why: "write", report: own, ms: FIVE_MINUTES_MS };
	const { routeMs } = evidence;
	const routeAgainst = period.stated
		? routeMs !== undefined && (atStart ? routeMs !== period.ms : routeMs < period.ms)
		: routeMs !== period.ms;
	if (routeAgainst) return { agrees: false, why: "route", routeMs };
	for (const report of evidence.reports) {
		const ms = writtenMs(report.written, evidence.hourMs);
		if (ms === undefined) continue;
		// What the request's own write, or the latest before it, says is compared both ways (the period's start); a later
		// report about a lifetime the request states only where it is shorter.
		const later = report.from === "Pi's refresh" || report.from === "refresh";
		const against = period.stated && later ? ms < period.ms : report.written === "both" || ms !== period.ms;
		if (against) return { agrees: false, why: "write", report, ms };
	}
	if (period.confirm && (own === undefined || writtenMs(own.written, evidence.hourMs) !== period.ms))
		return { agrees: false, why: "unconfirmed" };
	return { agrees: true };
}

/**
 * The lifetime a period handed over on evidence against counts with: the shortest of its own and every lifetime read
 * (the route now, every report's write, a write in both caches as the shorter). Zero where the route's lifetime is
 * unknown for a lifetime the request does not state: when in doubt, expired.
 */
export function shortestMs(period: PeriodLifetime, evidence: Evidence): number {
	if (evidence.routeMs === undefined && !period.stated) return 0;
	const read = evidence.reports
		.map((r) => writtenMs(r.written, evidence.hourMs))
		.filter((ms): ms is number => ms !== undefined);
	return Math.min(period.ms, ...(evidence.routeMs === undefined ? [] : [evidence.routeMs]), ...read);
}
