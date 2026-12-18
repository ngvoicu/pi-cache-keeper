/**
 * What the short and long tiers of a route offer, read from the catalog: each tier's lifetime state with its evidence.
 */
import * as R from "./readings/index.ts";
import {
	addsUnknown,
	APPROX_BELOW,
	CLIENT_PATH,
	profileValue,
	reached,
	relyOnEvidence,
	tierSituation,
	withoutAdds,
	type Evidence,
	type Route,
	type TierOptions,
	type TierState,
	type TierStates,
} from "./shown.ts";

/**
 * A tier's state from the evidence of its lifetime: imported where the source it rests on is models.dev or pi.dev, and
 * then never best effort, as no measurement's rate is the rate of an imported lifetime.
 */
function stateOf(evidence: Evidence): TierState {
	if (evidence.seconds === null) return { kind: "unknown" };
	if (evidence.seconds === 0) {
		const counted = evidence.checks;
		return counted ? { kind: "unsafe", hits: counted.hits, checks: counted.checks } : { kind: "unsafe" };
	}
	const rate = evidence.hit_rate_inside;
	const imported = R.isImportedSource(evidence.rely_on_source);
	return {
		kind: "timed",
		seconds: evidence.seconds,
		approx: !imported && rate !== null && rate < APPROX_BELOW,
		imported,
	};
}

/** The seconds a tier's state knows: its lifetime's, 0 where no lifetime is safe. */
const knownSeconds = (state: TierState): number | undefined =>
	state.kind === "timed" ? state.seconds : state.kind === "unsafe" ? 0 : undefined;

/** Whether a reading leaves its cache controls unstated (nothing known asks for a tier) yet publishes a long tier. */
const unstatedLong = (reading: R.Reading): boolean =>
	reading.cache.retention.support === "unknown" && reading.cache.long_profile !== null;

/**
 * The evidence of the long tier the readings publish, for display alone: each reading's long profile as a request
 * reaches it (through a gateway, the gateway's own measured figure where there is one, without a rate, with its own
 * checks and resting on a measurement), combined as a route's estimate is: the shortest lifetime, unknown where any is.
 */
function publishedLongEvidence(readings: readonly R.Reading[], client: string | null): Evidence {
	const parts = readings.map((reading) => {
		const profile = reading.cache.profiles[reading.cache.long_profile as string];
		const through =
			client !== null && profile?.through && Object.hasOwn(profile.through, client) ? profile.through[client] : null;
		const own = through !== null && through !== undefined;
		return {
			rely_on_s: own ? through.rely_on_s : (profile?.rely_on_s ?? null),
			hit_rate_inside: own ? null : R.hitRateInside(profile),
			rely_on_checks: R.checkTotals(profile, own ? client : null),
			rely_on_source: own ? ("measured" as const) : R.profileSource(profile),
		};
	});
	const lifetimes = parts.map((part) => part.rely_on_s);
	const shortest = lifetimes.some((seconds) => seconds === null) ? null : Math.min(...(lifetimes as number[]));
	const { hit_rate_inside, rely_on_checks, rely_on_source } = R.combineEvidence(parts, shortest);
	return { seconds: shortest, hit_rate_inside, checks: rely_on_checks, rely_on_source };
}

/**
 * What the short and long tiers of a route offer (`tierLifetimes` with evidence): unknown when `adds` is null, `none`
 * when every reading says no cache, `timed`/`unsafe`/`unknown` by lifetime, `absent` when no long tier exists or
 * `long < short`, and display-only `publishedLongEvidence` when controls are unstated.
 */
export function tierStates(
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	carried?: { tier: "short" | "long"; value: string | null },
	options: TierOptions = {},
): TierStates {
	if (addsUnknown(route)) return { short: { kind: "unknown" }, long: { kind: "unknown" } };
	const bare = withoutAdds(route);
	const readings = reached(catalog, bare);
	const every = (holds: (reading: R.Reading) => boolean) => readings.length > 0 && readings.every(holds);
	if (every((reading) => reading.cache.support === "no")) return { short: { kind: "none" }, long: { kind: "none" } };
	const valueOf = (tier: "short" | "long"): string | null => {
		const carriedValue = carried?.tier === tier ? carried.value : null;
		return carriedValue !== null ? carriedValue : profileValue(catalog, bare, tier, options.api);
	};
	const stateAt = (value: string | null) => stateOf(relyOnEvidence(catalog, bare, tierSituation(at, value, options)));
	const short = stateAt(valueOf("short"));
	const longValue = valueOf("long");
	let long: TierState = { kind: "unknown" };
	if (longValue !== null) long = stateAt(longValue);
	else if (every((reading) => reading.cache.long_profile === null)) long = { kind: "absent" };
	else if (every(unstatedLong)) {
		long = stateOf(publishedLongEvidence(readings, bare.kind === "provimux" ? CLIENT_PATH : null));
	}
	const shortSeconds = knownSeconds(short);
	const longSeconds = knownSeconds(long);
	const below = shortSeconds !== undefined && longSeconds !== undefined && longSeconds < shortSeconds;
	return { short, long: below ? { kind: "absent" } : long };
}
