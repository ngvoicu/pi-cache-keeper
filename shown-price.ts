/**
 * The price helpers of a route's shown values: the card savings are shown at, whether all four token prices are
 * published, and the input sizes a published price tier starts above. Pure.
 */
import * as R from "./readings/index.ts";
import { reached, type PriceCard, type Route, type ShownValues } from "./shown-routes.ts";

/** Price card used for compaction/warming savings display (falls back to inherited subscription reference rates). */
export function savingsPrice(values: Pick<ShownValues, "price" | "reference_price">): PriceCard {
	return values.price.input !== null && values.price.output !== null
		? values.price
		: (values.reference_price ?? values.price);
}

/** Whether all four token prices are published (`input`, `output`, `cache_read`, `cache_write`). */
export const fullyPriced = (price: PriceCard): boolean =>
	price.input !== null && price.output !== null && price.cache_read !== null && price.cache_write !== null;

/** Published `context_tokens_gt` price-tier thresholds for a route (filtered to `serviceTier ?? "standard"`). */
export function priceSizes(catalog: R.ReadingsCatalog, route: Route, serviceTier: string | null = null): number[] {
	const tier = serviceTier ?? "standard";
	const readings = reached(catalog, route);
	const rowsOfTier = (reading: R.Reading) =>
		reading.pricing.rates.text.filter((row) => row.when.service_tier === undefined || row.when.service_tier === tier);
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
