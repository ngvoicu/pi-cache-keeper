/**
 * The price helpers of a route's shown values: the card savings are shown at, Pi's own compaction at that card, whether
 * all four token prices are published, whether a cache is implicit, whether an entry's cache may time a paid request,
 * and the input sizes a published price tier starts above. Pure.
 */
import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import * as R from "../readings/index.ts";
import { operationOf, reached, type PriceCard, type Route, type ShownValues } from "./shown-routes.ts";

/** Price card used for compaction/warming savings display (falls back to inherited subscription reference rates). */
export function savingsPrice(values: Pick<ShownValues, "price" | "reference_price">): PriceCard {
	return values.price.input !== null && values.price.output !== null
		? values.price
		: (values.reference_price ?? values.price);
}

/** What Pi's own compaction would have cost: `input` tokens, none from the cache, at the savings card. */
export function piEstimateOf(
	values: Pick<ShownValues, "price" | "reference_price">,
	model: Model<Api>,
	usage: Usage,
	input: number,
): { input: number; cost: number } {
	const price = savingsPrice(values);
	const priced = {
		...model,
		cost: {
			input: price.input ?? 0,
			output: price.output ?? 0,
			cacheRead: price.cache_read ?? 0,
			cacheWrite: price.cache_write ?? 0,
		},
	};
	const piUsage: Usage = { ...usage, input, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: { ...usage.cost } };
	return { input, cost: calculateCost(priced, piUsage).total };
}

/**
 * Whether an entry's cache is implicit: it publishes no cache-write price anywhere, neither in `cards` (the prices of
 * the lifetimes a request can ask for) nor in any card of its table. A write price published anywhere is the entry's,
 * so one missing for a lifetime stays unknown.
 */
export function implicitWrite(
	reading: Pick<R.Reading, "price"> | undefined,
	cards: readonly Pick<PriceCard, "cache_write">[],
): boolean {
	const published = (rates: Readonly<Record<string, number | null>> | undefined) =>
		Object.values(rates ?? {}).some((rate) => rate !== null);
	return (
		reading !== undefined &&
		cards.every((card) => card.cache_write === null) &&
		!reading.price.text.some((rule) => published(rule.value?.cache_write))
	);
}

/**
 * Whether an entry's cache lifetime may time a paid request: a refresh or a compaction before expiry (dispatch.ts), or
 * Pi's own refreshes, through `models.json` (published-override.ts). Every entry's may, except on OpenRouter, where any
 * of several companies may serve a session: there the entry must publish a cache-write price and not be one of Google's
 * (`~google/`: its aliases). Measured there with 100,000-token prompts, three of six models without that price missed
 * their cache before its published lifetime ended. A Gemini model billed each prompt twice when the request carried
 * cache markers, and without them one of two sessions never read its cache.
 */
export const mayTime = (reading: Pick<R.Reading, "provider" | "model" | "price">): boolean =>
	reading.provider !== "openrouter" || (!/^~?google\//.test(reading.model) && !implicitWrite(reading, []));

/** Whether all four token prices are published (`input`, `output`, `cache_read`, `cache_write`). */
export const fullyPriced = (price: PriceCard): boolean =>
	price.input !== null && price.output !== null && price.cache_read !== null && price.cache_write !== null;

/** Published `context_tokens_gt` price-tier thresholds for a route (filtered to `serviceTier ?? "standard"`). */
export function priceSizes(catalog: R.ReadingsCatalog, route: Route, serviceTier: string | null = null): number[] {
	const tier = serviceTier ?? "standard";
	const readings = reached(catalog, route);
	const operation = operationOf(route);
	const rowsOfTier = (reading: R.Reading) =>
		reading.price.text.filter(
			({ when }) =>
				(when.service_tier === undefined || when.service_tier === tier) &&
				(!operation || when.api === undefined || when.api === operation),
		);
	const sizes = new Set<number>();
	for (const reading of readings) {
		for (const row of rowsOfTier(reading)) {
			if (row.when.context_tokens_gt === undefined || row.when.context_tokens_gt <= 0) continue;
			sizes.add(row.when.context_tokens_gt);
		}
	}
	if (sizes.size === 0 && serviceTier === null) {
		const publishedForTier = (threshold: number) =>
			readings.some((reading) => rowsOfTier(reading).some((row) => row.when.context_tokens_gt === threshold));
		return R.priceSizeThresholds(readings).filter((threshold) => threshold > 0 && publishedForTier(threshold));
	}
	return [...sizes].sort((smaller, larger) => smaller - larger);
}
