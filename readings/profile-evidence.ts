// What a cache profile publishes beside its lifetime. None of these keys is part of the validated profile shape, so a
// shard without them, or with a malformed value, still loads; these readers turn anything unreadable into `null`.
import { isNonNegInt, isObj } from "./guards.ts";
import type { CacheProfile, CheckTotals, EvalResult, ProfileSource } from "./types.ts";

type Evidence = Pick<EvalResult, "hit_rate_inside" | "rely_on_checks" | "rely_on_source">;
/** One part to combine. A part that gives no `rely_on_source` counts as one whose source is unknown. */
type EvidencePart = Pick<EvalResult, "rely_on_s" | "hit_rate_inside" | "rely_on_checks"> &
	Partial<Pick<EvalResult, "rely_on_source">>;

/**
 * How far a lifetime's source is trusted, by the three tiers of the providers.dev truth standard; higher is trusted
 * more. Tier 1, empirical (3): `measured`, providers.dev ran the measurement. Tier 2, verified (2): `providers.dev` and
 * `provider-docs`, stated with evidence. Tier 3, imported (1): `models.dev` and `pi.dev`, catalog data nobody checked.
 */
export const SOURCE_TRUST_RANK: Readonly<Record<ProfileSource, number>> = Object.freeze({
	measured: 3,
	"providers.dev": 2,
	"provider-docs": 2,
	"models.dev": 1,
	"pi.dev": 1,
});

/** The sources in their published order, the first that states a value giving it. It runs down the tiers. */
const PUBLISHED_ORDER: readonly ProfileSource[] = [
	"measured",
	"providers.dev",
	"provider-docs",
	"models.dev",
	"pi.dev",
];

/**
 * Whether a lifetime rests on an imported source (Tier 3: `models.dev`, `pi.dev`) that nobody checked. An unknown
 * source (`null`) is not called imported; a caller that must not trust an unknown checks for `null` itself.
 */
export const isImportedSource = (source: ProfileSource | null): boolean =>
	source === "models.dev" || source === "pi.dev";

/** `value` when it names a source a profile may rest on, else `null` (`listing` included: it gives no lifetime). */
const asProfileSource = (value: unknown): ProfileSource | null =>
	typeof value === "string" && Object.hasOwn(SOURCE_TRUST_RANK, value) ? (value as ProfileSource) : null;

/** The less trusted of two sources: the lower tier, and within one tier the later in the published order. */
function lowerSource(left: ProfileSource, right: ProfileSource): ProfileSource {
	const byTier = SOURCE_TRUST_RANK[left] - SOURCE_TRUST_RANK[right];
	if (byTier !== 0) return byTier < 0 ? left : right;
	return PUBLISHED_ORDER.indexOf(left) >= PUBLISHED_ORDER.indexOf(right) ? left : right;
}

/** The profile's published share of checks that hit inside its lifetime: a finite number from 0 to 1, else `null`. */
export function hitRateInside(profile: CacheProfile | undefined): number | null {
	const rate = (profile as { hit_rate_inside?: unknown } | undefined)?.hit_rate_inside;
	return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : null;
}

/**
 * The source the profile's `stamp` names for its lifetime. `null` when there is no profile or no stamp, the stamp is
 * not an object, or its `source` is not one of the five a profile may rest on.
 */
export function profileStampSource(profile: CacheProfile | undefined): ProfileSource | null {
	const stamp = (profile as { stamp?: unknown } | undefined)?.stamp;
	return isObj(stamp) ? asProfileSource(stamp.source) : null;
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
 * - `rely_on_source`: the least trusted source among the parts with a lifetime, the same parts as the rate, since the
 *   combined lifetime holds only if each of theirs does. Least trusted is the lowest tier of `SOURCE_TRUST_RANK`,
 *   then the later in the published order (`provider-docs` is below `providers.dev`, `pi.dev` below `models.dev`). It
 *   fails closed: an imported source (Tier 3) on any part is given even beside a part whose source is unknown;
 *   otherwise one unknown (`null`, or not given) makes it `null`, so an unknown never passes as verified. `null` when
 *   no part has a lifetime.
 */
export function combineEvidence(parts: readonly EvidencePart[], combined: number | null): Evidence {
	if (combined === null) return { hit_rate_inside: null, rely_on_checks: null, rely_on_source: null };
	let rate: number | null = null;
	let totals: CheckTotals | null = null;
	let agree = true;
	let lowest: ProfileSource | null = null;
	let sourceUnknown = false;
	for (const part of parts) {
		const partRate = part.hit_rate_inside;
		const readable = typeof partRate === "number" && Number.isFinite(partRate) && partRate >= 0 && partRate <= 1;
		if (part.rely_on_s !== null && readable) rate = rate === null ? partRate : Math.min(rate, partRate);
		if (part.rely_on_s !== null) {
			const source = asProfileSource(part.rely_on_source);
			if (source === null) sourceUnknown = true;
			else lowest = lowest === null ? source : lowerSource(lowest, source);
		}
		if (part.rely_on_s !== combined) continue;
		const partTotals = part.rely_on_checks;
		if (partTotals === null) agree = false;
		else if (totals === null) totals = partTotals;
		else if (totals.hits !== partTotals.hits || totals.checks !== partTotals.checks) agree = false;
	}
	return {
		hit_rate_inside: rate,
		rely_on_checks: agree && totals !== null ? { hits: totals.hits, checks: totals.checks } : null,
		rely_on_source: isImportedSource(lowest) || !sourceUnknown ? lowest : null,
	};
}
