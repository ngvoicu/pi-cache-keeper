/**
 * Whether Pi's own warmer times its refreshes by the cache this session's requests use: what Pi is told at
 * `cache_warming_decision` where no period of this extension already tells it to stop (warm-period.ts's `answerToPi`).
 *
 * Pi starts its warmer with a session request's options, then calls the model runtime's `streamSimple` (Pi 1.10.0
 * `sdk.js`, the agent's stream function). The warmer refreshes at 90% of the lifetime Pi's model gives the tier those
 * options name (pi-ai's `getPromptCacheTtlMs`): `cacheRetention`, which Pi's session requests never set, else
 * `PI_CACHE_RETENTION` ("long" the long tier, anything else the short one). The tier this extension asks for is set
 * inside `streamSimple` (retention.ts), after the warmer read the options. An answer to Pi can let its refresh go or
 * stop its warming, never move it, so Pi is told to stop where:
 * - the cache in use (the tier the latest answer's write reported, else the tier its request sent) is another tier than
 *   the one Pi times by, and Pi's model does not give both the same lifetime. With `cacheRetention: "long"` here and
 *   `PI_CACHE_RETENTION` unset, Pi would refresh a one-hour cache every 4.5 minutes; the other way round, a five-minute
 *   cache 54 minutes in, long after it expired. Where neither the answers nor the request say, nothing is claimed;
 * - the lifetime Pi times by is one this extension had written into `models.json` when this process loaded it, and no
 *   longer writes (published-override.ts): the model data now has it only from a source nobody checked (models.dev or
 *   pi.dev, `R.isImportedSource`, the rule that keeps it out of `models.json`), or more than one entry may serve the
 *   model, so which one's lifetime applies is not known. Pi keeps it until it reads `models.json` again (its next start),
 *   after a model data refresh took it out. A pi.dev value is not taken to be one Pi's model already has: the readings
 *   decide what is written, never Pi's catalog.
 * Otherwise Pi warms as it would without this extension. Nothing is kept between asks: each reads the current model,
 * its own answers on the branch and its own last request, so a model switched to never inherits another's answer.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheTier } from "./cache-state.ts";
import { formatDuration } from "./format.ts";
import type { KeeperState } from "./profile-state.ts";
import { servedBySeveralEntries } from "./published-override.ts";
import * as R from "./readings/index.ts";
import type { RouteReader } from "./route-reader.ts";
import { reached, tierEvidence } from "./shown.ts";

export type Tier = "short" | "long";
type Lifetimes = { short?: number; long?: number } | undefined;

/** Why Pi's warming is told to stop, and the lifetime in seconds of the cache in use, where Pi's model gives one. */
export interface PiWarmMisfit {
	readonly reason: string;
	readonly lifetimeSeconds?: number;
}

/** The tier Pi's warmer times a session request by. */
export const piWarmerTier = (env: NodeJS.ProcessEnv = process.env): Tier =>
	env.PI_CACHE_RETENTION === "long" ? "long" : "short";

const timedBy = (tier: Tier, seconds: number): string =>
	`Pi times its refreshes by the ${tier} tier, ${formatDuration(seconds * 1000)} (PI_CACHE_RETENTION is${tier === "long" ? "" : " not"} "long")`;

/**
 * Why Pi's warmer, timing by the tier `scheduled`, does not fit the cache in use (`inUse`), else undefined. Where Pi's
 * model gives `scheduled` no lifetime, Pi does not warm at all.
 */
export function tierMisfit(promptCache: Lifetimes, inUse: Tier, scheduled: Tier): PiWarmMisfit | undefined {
	const by = promptCache?.[scheduled];
	const used = promptCache?.[inUse];
	if (by === undefined || inUse === scheduled || used === by) return undefined;
	if (used === undefined)
		return {
			reason: `${timedBy(scheduled, by)}, but this session's cache is the ${inUse} tier, which Pi's model gives no lifetime`,
		};
	const when =
		by < used ? "long before the cache expires" : "after the cache expired, so it would write the cache again";
	return {
		reason: `${timedBy(scheduled, by)}, but this session's cache is the ${inUse} tier, ${formatDuration(used * 1000)}: Pi's refresh would come ${when}`,
		lifetimeSeconds: used,
	};
}

/**
 * Why Pi's warmer times by a lifetime this extension had written into `models.json` when this process loaded it
 * (`owned`, still Pi's `scheduledSeconds`) and no longer writes, else undefined: more than one entry may serve the model
 * now (`severalEntries`), or the model data has that tier only from a source nobody checked (`source`).
 */
export function staleWriteMisfit(
	tier: Tier,
	scheduledSeconds: number | undefined,
	owned: number | undefined,
	source: R.ProfileSource | null,
	severalEntries = false,
): PiWarmMisfit | undefined {
	if (scheduledSeconds === undefined || owned !== scheduledSeconds) return undefined;
	const why = severalEntries
		? "more than one providers.dev entry may serve this model now, and this extension writes no lifetime where it cannot tell which entry's applies"
		: R.isImportedSource(source)
			? `the model data has that tier from ${source} only now, which nobody checked and this extension no longer writes`
			: !R.isCheckedSource(source)
				? "the model data no longer has a checked source for that tier, and this extension writes only checked lifetimes"
				: undefined;
	if (why === undefined) return undefined;
	return {
		reason: `${timedBy(tier, scheduledSeconds)}, a lifetime this extension wrote into models.json; ${why}, so a model data refresh takes it out and Pi drops it at its next start`,
		lifetimeSeconds: scheduledSeconds,
	};
}

/** Why Pi's own warming is told to stop for `model`, from its answers on `entries`, else undefined. */
export function piWarmMisfit(
	state: KeeperState,
	routes: RouteReader,
	model: Model<Api>,
	entries: SessionEntry[],
): PiWarmMisfit | undefined {
	const scheduled = piWarmerTier();
	// Where neither the answers nor the request (forgotten after a switch, /tree or compaction) say, Pi's own tier.
	const inUse = cacheTier(entries, model, routes.shownTier(routes.requestOf(model)), scheduled);
	const mistimed = tierMisfit(model.promptCache, inUse, scheduled);
	if (mistimed || routes.isGatewayProvider(model.provider)) return mistimed;
	const scheduledSeconds = model.promptCache?.[scheduled];
	const owned = state.profile.start.writtenAtLoad?.[model.provider]?.[model.id]?.promptCache?.[scheduled];
	if (scheduledSeconds === undefined || owned !== scheduledSeconds) return undefined;
	// The data as it is now: a refresh since Pi started may have added the entry that makes a route served by two.
	const catalog = routes.liveCatalog(model.provider);
	const route = routes.routeOf(model);
	// Unread data says nothing against what was written.
	if (catalog.snapshot === null || reached(catalog, route).length === 0) return undefined;
	const at = state.profile.start.at;
	const evidence = tierEvidence(catalog, route, at, undefined, { api: model.api })[scheduled];
	const several = servedBySeveralEntries(catalog, route, at, model.api);
	return staleWriteMisfit(scheduled, scheduledSeconds, owned, evidence.rely_on_source, several);
}
