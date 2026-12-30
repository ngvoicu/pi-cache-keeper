/**
 * The `models.json` override for a direct Pi model, built from providers.dev's readings: the window, the output limit,
 * the prices with their size tiers, and the cache lifetime of each tier whose evidence rests on a checked source.
 *
 * Pi's own warmer refreshes any model whose `promptCache` gives a lifetime for the tier it times by (pi-ai's
 * `getPromptCacheTtlMs`). Writing an unchecked lifetime would start Pi's warmer on it
 * where Pi alone has none. Nor is any lifetime written for a route more than one entry may serve (a Pi provider whose
 * route providers.dev maps to two providers, as Pi's `openai` with Sign in with ChatGPT): which entry's lifetime applies
 * is not known, which is why the gate refuses such a route (dispatch.ts's `severalEntries`), and a lifetime written from
 * either would start Pi's warmer on a lifetime nobody can tell applies. Nor for an OpenRouter model whose cache may not
 * time this extension's own refreshes (`mayTime`): Pi's warmer never checks whether a refresh hit. Pi then keeps its own
 * value for that tier, if it has one (Pi merges `promptCache` per tier).
 * The footer, the clock and `/cache-keeper` read every lifetime from the readings (shown.ts's `valuedModel`), imported
 * ones labelled, never from `models.json`.
 *
 * On Pi's Messages and Responses formats a route one entry serves also gets Pi's two cache switches, which decide the
 * lifetime its requests ask for (`cacheSwitches`). No other `compat` key is written: the thinking and tool switches
 * shape requests this extension only observes on a direct route, and stay Pi's.
 */
import type { CacheSwitches, Cost, CostTier, Written } from "./models-overrides.ts";
import * as R from "../readings/index.ts";
import {
	fullyPriced,
	longGains,
	mayTime,
	priceSizes,
	reached,
	shownValues,
	tierEvidence,
	type Evidence,
	type PriceCard,
	type Route,
	type ShownValues,
	type TierLifetimes,
} from "./shown.ts";

const BASE_AT = new Date(0).toISOString();

/** A tier's lifetime where its evidence rests on a checked source; null where it is unknown or imported. */
const checked = (evidence: Evidence): number | null =>
	R.isCheckedSource(evidence.rely_on_source) ? evidence.seconds : null;

/**
 * The tier lifetimes `models.json` gets for a route: the short tier's and, where it gains over the short one, the long
 * tier's (`longGains`, judged on both whatever their source), each only where it rests on a checked source.
 */
function writtenLifetimes(catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): TierLifetimes {
	const evidence = tierEvidence(catalog, route, at || BASE_AT, undefined, api ? { api } : {});
	const all = { short: evidence.short.seconds, long: evidence.long.seconds };
	return { short: checked(evidence.short), long: longGains(all) ? checked(evidence.long) : null };
}

const piCostOf = (price: PriceCard) => ({
	input: price.input as number,
	output: price.output as number,
	cacheRead: price.cache_read as number,
	cacheWrite: price.cache_write as number,
});

/** A direct route's values for a request of `inputTokens` tokens: what its override is built from. */
const valuesAt = (
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	inputTokens: number,
	api?: string,
	region?: string | null,
): ShownValues =>
	shownValues(catalog, route, {
		input_tokens: inputTokens,
		region,
		lifetime: null,
		service_tier: null,
		at: at || BASE_AT,
		...(api ? { api } : {}),
	});

const severalEntries = (values: ShownValues): boolean => values.entries.length > 1;

/** The setting Pi's adapter sends for its long tier, fixed in its code: by format, and on Responses by cache mode. */
const LONG_TIER = {
	messages: { path: "/cache_control/ttl", value: "1h" },
	explicitMode: { path: "/prompt_cache_options/ttl", value: "30m" },
	retention: { path: "/prompt_cache_retention", value: "24h" },
} as const;
type LongTierSetting = (typeof LONG_TIER)[keyof typeof LONG_TIER];

/** A reading's retention options for an API. */
const optionsFor = (reading: R.Reading, api: string) =>
	reading.cache.retention.options.filter((option) => R.match(option.when, { api }) === true);

/** Whether retention options send exactly this setting. */
const publishes = (options: readonly R.RetentionOption[], setting: LongTierSetting): boolean =>
	options.some((option) =>
		option.settings.some(
			(sent) => sent.location === "body" && sent.path === setting.path && sent.value === setting.value,
		),
	);

/**
 * Pi's two cache switches for a direct route on Pi's Messages or Responses format, by pi-provimux's rule
 * (`lifetimes.ts`'s `cacheSwitchesOf`): a switch is on only when the setting Pi's adapter then sends for its long tier
 * is one the route's entry publishes for that API in `cache.retention`; on Responses the explicit mode (`ttl: "30m"`) is
 * tried before `prompt_cache_retention: "24h"`, and with neither Pi asks no long cache. Pi's catalog may say otherwise
 * (a GPT-6 id it lists without the explicit mode asks `24h` where the entry publishes `30m` and `12h`): the entry
 * decides. Undefined on any other format, unless exactly one entry serves the route (none: a listing-only model, one
 * providers.dev does not hold; two: the request may reach either), and where the entry states no retention option for
 * the format's API (no retention control at all, or one for another API only): Pi's switches are then left as Pi has
 * them, where pi-provimux turns them off.
 */
function cacheSwitches(catalog: R.ReadingsCatalog, route: Route, api?: string): CacheSwitches | undefined {
	if (api !== "anthropic-messages" && api !== "openai-responses") return undefined;
	const readings = reached(catalog, route);
	if (readings.length !== 1) return undefined;
	const options = optionsFor(readings[0]!, api === "anthropic-messages" ? "messages" : "responses");
	if (options.length === 0) return undefined;
	if (api === "anthropic-messages") return { supportsLongCacheRetention: publishes(options, LONG_TIER.messages) };
	if (publishes(options, LONG_TIER.explicitMode))
		return { supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: true };
	return {
		supportsExplicitPromptCacheMode: false,
		supportsLongCacheRetention: publishes(options, LONG_TIER.retention),
	};
}

/** Why `models.json` gets no lifetime at all for a direct route, whatever its source, or undefined where it may. */
export function whyNoLifetime(catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): string | undefined {
	if (severalEntries(valuesAt(catalog, route, at, 0, api)))
		return "more than one providers.dev entry may serve this model now, and this extension writes no lifetime where it cannot tell which entry's applies";
	if (!reached(catalog, route).every(mayTime))
		return "on OpenRouter this extension writes one only for models with a published cache-write price, and never for Google's";
	return undefined;
}

/** Build the `models.json` override object for a direct Pi model from `providers.dev` readings. */
export function publishedOverride(
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	api?: string,
	region?: string | null,
): Written {
	const baseValues = valuesAt(catalog, route, at, 0, api, region);
	if (baseValues.entries.length === 0 && baseValues.window === null && baseValues.max_output === null) return {};
	const override: Written = {};
	if (baseValues.window !== null) override.contextWindow = baseValues.window;
	if (baseValues.max_output !== null) override.maxTokens = baseValues.max_output;
	if (!whyNoLifetime(catalog, route, at, api)) {
		const lifetimes = writtenLifetimes(catalog, route, at, api);
		if (lifetimes.short !== null) {
			override.promptCache ??= {};
			override.promptCache.short = lifetimes.short;
		}
		if (lifetimes.long !== null) {
			override.promptCache ??= {};
			override.promptCache.long = lifetimes.long;
		}
	}
	const switches = severalEntries(baseValues) ? undefined : cacheSwitches(catalog, route, api);
	if (switches) override.compat = switches;
	if ((api !== "azure-openai-responses" || region) && fullyPriced(baseValues.price)) {
		const cost: Cost = piCostOf(baseValues.price);
		const tiers: CostTier[] = priceSizes(catalog, route).flatMap((above) => {
			const tierPrice = valuesAt(catalog, route, at, above + 1, api, region).price;
			return fullyPriced(tierPrice) ? [{ inputTokensAbove: above, ...piCostOf(tierPrice) }] : [];
		});
		if (tiers.length > 0) cost.tiers = tiers;
		override.cost = cost;
	}
	return override;
}
