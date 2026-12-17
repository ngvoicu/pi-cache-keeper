/**
 * The `models.json` override for a direct Pi model, built from providers.dev's readings: the window, the output limit,
 * the prices with their size tiers, and the cache lifetime of each tier whose evidence rests on a checked source.
 *
 * Pi's own warmer refreshes any model whose `promptCache` gives a lifetime for the tier it times by (pi-ai's
 * `getPromptCacheTtlMs`). A lifetime imported from models.dev or pi.dev that nobody checked is not written: this
 * extension does not pay to keep it warm (dispatch.ts, paid-gate.ts), and writing it would start Pi's warmer on it
 * where Pi alone has none. Nor is any lifetime written for a route more than one entry may serve (a Pi provider whose
 * route providers.dev maps to two providers, as Pi's `openai` with Sign in with ChatGPT): which entry's lifetime applies
 * is not known, which is why the gate refuses such a route (dispatch.ts's `severalEntries`), and a lifetime written from
 * either would start Pi's warmer on a lifetime nobody can tell applies. Pi then keeps its own value for that tier, if it
 * has one (Pi merges `promptCache` per tier).
 * The footer, the clock and `/cache-keeper` read every lifetime from the readings (shown.ts's `valuedModel`), imported
 * ones labelled, never from `models.json`.
 */
import type { Cost, CostTier, Written } from "./models-overrides.ts";
import * as R from "./readings/index.ts";
import {
	fullyPriced,
	longGains,
	priceSizes,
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
	R.isImportedSource(evidence.rely_on_source) ? null : evidence.seconds;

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
): ShownValues =>
	shownValues(catalog, route, {
		input_tokens: inputTokens,
		lifetime: null,
		service_tier: null,
		at: at || BASE_AT,
		...(api ? { api } : {}),
	});

const severalEntries = (values: ShownValues): boolean => values.entries.length > 1;

/** Whether more than one providers.dev entry may serve a direct route, so that `models.json` gets no lifetime for it. */
export const servedBySeveralEntries = (catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): boolean =>
	severalEntries(valuesAt(catalog, route, at, 0, api));

/** Build the `models.json` override object for a direct Pi model from `providers.dev` readings. */
export function publishedOverride(catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): Written {
	const baseValues = valuesAt(catalog, route, at, 0, api);
	if (baseValues.entries.length === 0 && baseValues.window === null && baseValues.max_output === null) return {};
	const override: Written = {};
	if (baseValues.window !== null) override.contextWindow = baseValues.window;
	if (baseValues.max_output !== null) override.maxTokens = baseValues.max_output;
	if (!severalEntries(baseValues)) {
		const lifetimes = writtenLifetimes(catalog, route, at, api);
		if (lifetimes.short !== null) (override.promptCache ??= {}).short = lifetimes.short;
		if (lifetimes.long !== null) (override.promptCache ??= {}).long = lifetimes.long;
	}
	if (fullyPriced(baseValues.price)) {
		const cost: Cost = piCostOf(baseValues.price);
		const tiers: CostTier[] = priceSizes(catalog, route).flatMap((above) => {
			const tierPrice = valuesAt(catalog, route, at, above + 1, api).price;
			return fullyPriced(tierPrice) ? [{ inputTokensAbove: above, ...piCostOf(tierPrice) }] : [];
		});
		if (tiers.length > 0) cost.tiers = tiers;
		override.cost = cost;
	}
	return override;
}
