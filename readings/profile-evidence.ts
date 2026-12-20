// Profiles may name any non-blank source. Only known lifetime sources contribute to trust.
// Optional hit rates and check totals are read here, with unreadable values treated as unknown.
import { isNonNegInt, isObj } from "./guards.ts";
import type { CheckTotals, EvalResult, Profile, ProfileSource } from "./types.ts";

type Evidence = Pick<EvalResult, "hit_rate_inside" | "rely_on_checks" | "rely_on_source">;
/** One part to combine. A part that gives no `rely_on_source` counts as one whose source is unknown. */
type EvidencePart = Pick<EvalResult, "rely_on_s" | "hit_rate_inside" | "rely_on_checks"> &
	Partial<Pick<EvalResult, "rely_on_source">>;

/**
 * How far a lifetime's source is trusted, by the three tiers of the providers.dev truth standard; higher is trusted
 * more. Tier 1, empirical (3): `measured`, providers.dev ran the measurement. Tier 2, verified (2): `providers.dev` and
 * `provider-docs`, stated with evidence. Tier 3, imported (1): `models.dev`, `pi.dev` and `litellm`, catalog data
 * nobody checked.
 */
export const SOURCE_TRUST_RANK: Readonly<Record<ProfileSource, number>> = Object.freeze({
	measured: 3,
	"providers.dev": 2,
	"provider-docs": 2,
	"models.dev": 1,
	"pi.dev": 1,
	litellm: 1,
});

/** The sources in their published order, the first that states a value giving it. It runs down the tiers. */
const PUBLISHED_ORDER: readonly ProfileSource[] = [
	"measured",
	"providers.dev",
	"provider-docs",
	"models.dev",
	"pi.dev",
	"litellm",
];

/**
 * Whether a lifetime rests on a checked source: empirical (Tier 1: `measured`) or verified with evidence (Tier 2:
 * `providers.dev`, `provider-docs`). Imported (Tier 3) and unknown (`null`) sources return `false`.
 */
export const isCheckedSource = (
	source: ProfileSource | null,
): source is "measured" | "providers.dev" | "provider-docs" =>
	source === "measured" || source === "providers.dev" || source === "provider-docs";

/**
 * Whether a lifetime rests on an imported source (Tier 3: `models.dev`, `pi.dev`, `litellm`) that nobody checked. An
 * unknown source (`null`) is not called imported; callers that require a checked source test `isCheckedSource`.
 */
export const isImportedSource = (source: ProfileSource | null): source is "models.dev" | "pi.dev" | "litellm" =>
	source === "models.dev" || source === "pi.dev" || source === "litellm";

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
export function hitRateInside(profile: Profile | undefined): number | null {
	const rate: unknown = profile?.hit_rate_inside;
	return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : null;
}

/** The profile's known lifetime source, or `null` when missing or unrecognized. */
export const profileSource = (profile: Profile | undefined): ProfileSource | null => asProfileSource(profile?.source);

/**
 * The profile's hits and checks over the qualifying checks (`client`'s own, under `through`, when a client is named).
 * `null` when none is published, there is no check, or the counts are unreadable (not whole numbers, or more hits
 * than checks).
 */
export function checkTotals(profile: Profile | undefined, client: string | null): CheckTotals | null {
	const counted: unknown =
		client === null
			? profile
			: profile?.through && Object.hasOwn(profile.through, client)
				? profile.through[client]
				: null;
	if (!isObj(counted)) return null;
	const { hits, checks } = counted;
	if (!isNonNegInt(hits) || !isNonNegInt(checks) || hits > checks || checks === 0) return null;
	return { hits, checks };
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
 *   then the later in the published order (`provider-docs` below `providers.dev`, `litellm` below `pi.dev` and
 *   `models.dev`). An imported source (Tier 3) is given even beside a part whose source is unknown;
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
