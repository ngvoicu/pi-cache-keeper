/**
 * The one place that decides whether what the extension has seen agrees with the lifetime a keep-warm period counts with.
 *
 * A request asks for a tier (short, long); how long a tier lasts is the route's live published data; what a provider
 * reports writing (Anthropic's 5-minute or 1-hour cache) is evidence of a lifetime, never the name of a tier. A period
 * counts with one lifetime: the one its request states (`ttl`, OpenAI's and Kimi's values), else the route's live
 * published lifetime (`dataMs`) for the tier asked. It never upgrades a shorter route lifetime from a write report and
 * never falls back to a frozen format default when `dataMs` is unknown or zero. Everything else is a report about it,
 * and this file answers one question from them: does everything seen agree with that lifetime?
 *
 * - A report is usage seen for the period's model: the period's own answer; the model's latest write on the branch up to
 *   and including it (for "against" and for proving a prior confirmed 1-hour write before a pure read); Pi's refreshes
 *   after it; and the responses of the extension's own refreshes. From each, what it wrote (`Written`).
 * - Confirmation: where a period relies on an unstated lifetime above baseline (`confirm`), the period's own answer must
 *   confirm it with a write all in that cache. On split-capable `anthropic-messages` relying on a lifetime above baseline
 *   (`requireLongProof`), every write must report raw-wire 1-hour proof (`"no breakdown"` is rejected), and at least one
 *   confirmed `"hour"` write must exist on the branch since compaction.
 * - Against: a report that wrote into a cache of another lifetime, into both, or with `"no breakdown"` under
 *   `requireLongProof`; or the route's live lifetime being unknown/zero or differing from the period's lifetime (for a
 *   stated lifetime after period start, a shorter or unknown/zero live route lifetime or shorter write report).
 * - Formats whose answers report no breakdown (OpenAI, Kimi) go by the live data, need no confirmation, and none of
 *   their reports is ever against.
 *
 * Callers act fail-closed: at period start, disagreement or missing confirmation safety-declines the period
 * (`warmer === "nobody"`, stopping Pi's built-in idle warmer and clearing any unproven countdown); on each countdown
 * read, when Pi's warming asks, at the last gate, at synchronous `fetch` send (`sendCheck`), and on settlement,
 * disagreement ends warming permanently for the period (`warmer === "nobody"`, keeping Pi's warmer stopped).
 */

/** The lifetime a cache marker is timed on: the published one of an option it states (stated-lifetime.ts), else its own. */
export const markerMs = (marker: { ms?: number; published?: number }): number | undefined =>
	marker.published ?? marker.ms;

/** The lifetimes of the two caches an answer can report writing to (Anthropic, Bedrock). */
export const FIVE_MINUTES_MS = 300_000;
export const ONE_HOUR_MS = 3_600_000;

/**
 * What a report wrote: nothing; all of it in the 1-hour cache; some in each; explicit 5-minute write; or not told which
 * (`no breakdown`). Only a positive raw-wire 1-hour count (`cacheWrite1h >= cacheWrite > 0`) confirms `"hour"`;
 * `receipt.write_tokens` is used only for conservative `"five"` / `"both"` detection so synthesized receipts cannot
 * confirm 1-hour writes. Pi's adapter reports an omitted split as `0`, which yields `"no breakdown"` — accepted on
 * baseline 5-minute periods and rejected whenever `requireLongProof` holds.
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
		if (five > 0 && (hour > 0 || (usage.cacheWrite1h !== undefined && usage.cacheWrite1h > 0))) return "both";
		if (five > 0) return "five";
	}
	if (usage.cacheWrite1h === undefined || !(usage.cacheWrite1h > 0)) return "no breakdown";
	return usage.cacheWrite1h >= usage.cacheWrite ? "hour" : "both";
}

/** Whether two gateway `adds` maps are known (non-null) and identical. `null` never equals `null`. */
export function sameAdds(
	a: Readonly<Record<string, string>> | null | undefined,
	b: Readonly<Record<string, string>> | null | undefined,
): boolean {
	if (a === null || b === null) return false;
	const left = a ?? {};
	const right = b ?? {};
	const leftKeys = Object.keys(left);
	if (leftKeys.length !== Object.keys(right).length) return false;
	return leftKeys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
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
	/** It relies on an unstated lifetime above baseline: the period's own answer must confirm it with a write. */
	confirm: boolean;
	/**
	 * Split-capable `anthropic-messages` relying on `ms > baseMs`: every write must prove `"hour"` (`"no breakdown"` is
	 * rejected across answer, earlier answer, Keeper refresh, and Pi refresh), and at least one confirmed `"hour"` write
	 * must exist on the branch since compaction.
	 */
	requireLongProof?: boolean;
}

/** How a request came by its lifetime: one it states, and the baseline short lifetime without gateway `adds`. */
export interface RequestLifetime {
	statedMs?: number;
	baseMs?: number;
	splitCapable?: boolean;
}

/**
 * Derive a request's stated lifetime (if any) and baseline format lifetime without gateway `adds`.
 * Baseline is used ONLY to decide whether confirmation / 1h wire proof is required — NEVER as a `dataMs` fallback.
 */
export function requestLifetime(
	api: string,
	statedMs: number | undefined,
	baseMs?: number,
	implied = false,
): RequestLifetime {
	const splitCapable = api === "anthropic-messages";
	const baseline = splitCapable
		? baseMs !== undefined
			? Math.min(baseMs, FIVE_MINUTES_MS)
			: FIVE_MINUTES_MS
		: implied
			? baseMs
			: undefined;
	return {
		...(statedMs !== undefined ? { statedMs } : {}),
		...(baseline !== undefined ? { baseMs: baseline } : {}),
		...(splitCapable ? { splitCapable: true } : {}),
	};
}

/** The lifetime a period counts with: the one its request states, else the route's live published lifetime. */
export function periodLifetime(request: RequestLifetime, dataMs: number | undefined): PeriodLifetime | undefined {
	const ms = request.statedMs ?? dataMs;
	if (ms === undefined) return undefined;
	const requireLongProof = request.splitCapable === true && request.baseMs !== undefined && ms > request.baseMs;
	return {
		ms,
		stated: request.statedMs !== undefined,
		confirm: request.statedMs === undefined && request.baseMs !== undefined && ms !== request.baseMs,
		...(requireLongProof ? { requireLongProof: true } : {}),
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
	| { agrees: false; why: "unconfirmed"; report?: Report }
	| { agrees: false; why: "route"; routeMs: number | undefined }
	| { agrees: false; why: "write"; report: Report; ms: number };

/**
 * Whether everything seen agrees with the period's lifetime. `atStart`: asked when the period starts, where a stated
 * lifetime must also match the route's. `routeMs === undefined` or `<= 0` is always invalid, even when `stated: true`.
 */
export function agrees(period: PeriodLifetime, evidence: Evidence, atStart: boolean): Verdict {
	const own = evidence.reports.find((r) => r.from === "answer");
	// The period's own answer wrote into both caches: two lifetimes, whatever the request says.
	if (own?.written === "both") return { agrees: false, why: "write", report: own, ms: FIVE_MINUTES_MS };
	const { routeMs } = evidence;
	const routeAgainst =
		routeMs === undefined ||
		routeMs <= 0 ||
		(period.stated ? (atStart ? routeMs !== period.ms : routeMs < period.ms) : routeMs !== period.ms);
	if (routeAgainst) return { agrees: false, why: "route", routeMs };
	for (const report of evidence.reports) {
		if (period.requireLongProof && report.written === "no breakdown") {
			return { agrees: false, why: "unconfirmed", report };
		}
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
	if (period.requireLongProof) {
		const earlier = evidence.reports.find((r) => r.from === "earlier answer");
		const branchProof =
			own?.written === "hour"
				? own
				: own?.written === "nothing" && earlier?.written === "hour"
					? earlier
					: undefined;
		if (branchProof === undefined || writtenMs(branchProof.written, evidence.hourMs) !== period.ms)
			return { agrees: false, why: "unconfirmed" };
	}
	return { agrees: true };
}

/**
 * The shortest lifetime allowed by the evidence (0 whenever the route's lifetime is unknown/zero, or a write without
 * breakdown leaves a split-capable long period unproven).
 */
export function shortestMs(period: PeriodLifetime, evidence: Evidence): number {
	if (evidence.routeMs === undefined || evidence.routeMs <= 0) return 0;
	if (period.requireLongProof && evidence.reports.some((r) => r.written === "no breakdown")) return 0;
	const read = evidence.reports
		.map((r) => writtenMs(r.written, evidence.hourMs))
		.filter((ms): ms is number => ms !== undefined);
	return Math.min(period.ms, evidence.routeMs, ...read);
}
