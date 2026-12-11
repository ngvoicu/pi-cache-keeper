// What a cache profile publishes beside its lifetime. Neither key is part of the validated profile shape, so a shard
// without them, or with a malformed value, still loads; these readers turn anything unreadable into `null`.
import { isNonNegInt, isObj } from "./guards.ts";
import type { CacheProfile, CheckTotals, EvalResult } from "./types.ts";

type Evidence = Pick<EvalResult, "hit_rate_inside" | "rely_on_checks">;

/** The profile's published share of checks that hit inside its lifetime: a finite number from 0 to 1, else `null`. */
export function hitRateInside(profile: CacheProfile | undefined): number | null {
	const rate = (profile as { hit_rate_inside?: unknown } | undefined)?.hit_rate_inside;
	return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : null;
}

/**
 * Hits and checks summed over the profile's `checks` rows that count (`counts: true`), only `client`'s rows when a
 * client is named. `null` when there is no such row, the rows hold no check, or any row taken is unreadable (counts
 * that are not whole numbers, or more hits than checks).
 */
export function checkTotals(profile: CacheProfile | undefined, client: string | null): CheckTotals | null {
	const rows = (profile as { checks?: unknown } | undefined)?.checks;
	if (!Array.isArray(rows)) return null;
	let hits = 0;
	let checks = 0;
	for (const row of rows) {
		if (!isObj(row) || row.counts !== true || (client !== null && row.client !== client)) continue;
		if (!isNonNegInt(row.hits) || !isNonNegInt(row.checks) || row.hits > row.checks) return null;
		hits += row.hits;
		checks += row.checks;
	}
	if (!Number.isSafeInteger(checks)) return null;
	return checks === 0 ? null : { hits, checks };
}

/**
 * The evidence of several parts (accounts or readings) whose lifetimes combine into `combined`, the smallest.
 * - `combined === null`: nothing.
 * - `hit_rate_inside`: the lowest rate from 0 to 1 among the parts with a lifetime, so a part without a rate never
 *   hides another's low one; `null` when none has a rate.
 * - `rely_on_checks`: only from the parts whose lifetime is `combined`. Every one of them must carry totals, and all
 *   the same pair, which is then given. `null` when no part is at `combined`, when one of them has no totals (its
 *   counts are unknown, so a pair from the others would claim too much), or when two of them differ.
 */
export function combineEvidence(
	parts: readonly Pick<EvalResult, "rely_on_s" | "hit_rate_inside" | "rely_on_checks">[],
	combined: number | null,
): Evidence {
	if (combined === null) return { hit_rate_inside: null, rely_on_checks: null };
	let rate: number | null = null;
	let totals: CheckTotals | null = null;
	let agree = true;
	for (const part of parts) {
		const partRate = part.hit_rate_inside;
		const readable = typeof partRate === "number" && Number.isFinite(partRate) && partRate >= 0 && partRate <= 1;
		if (part.rely_on_s !== null && readable) rate = rate === null ? partRate : Math.min(rate, partRate);
		if (part.rely_on_s !== combined) continue;
		const partTotals = part.rely_on_checks;
		if (partTotals === null) agree = false;
		else if (totals === null) totals = partTotals;
		else if (totals.hits !== partTotals.hits || totals.checks !== partTotals.checks) agree = false;
	}
	return {
		hit_rate_inside: rate,
		rely_on_checks: agree && totals !== null ? { hits: totals.hits, checks: totals.checks } : null,
	};
}
