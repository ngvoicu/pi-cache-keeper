/**
 * The words `/cache-keeper` and `/cache-keeper-refresh` use for a route's shown values: which limits are published
 * as lower bounds, and one line describing the entry, its limits, cache lifetime and price.
 */
import * as R from "../readings/index.ts";
import { savingsPrice } from "./shown-price.ts";
import { reached, type LowerBounds, type PriceCard, type Route, type ShownValues } from "./shown-routes.ts";

type LimitField = "window" | "max_output";

function lifetimeWords(seconds: number): string {
	if (seconds === 0) return "0 s (no cache to rely on)";
	if (seconds % 3600 === 0) return `${seconds / 3600} h`;
	if (seconds % 60 === 0) return `${seconds / 60} min`;
	return `${seconds} s`;
}

const dollars = (amount: number) => `$${Number(amount.toPrecision(4))}`;

/** Whether `window` or `max_output` is published as a lower bound (`limits.<field>.at_least`). */
export function lowerBounds(catalog: R.ReadingsCatalog, route: Route, values: ShownValues): LowerBounds {
	const readings = reached(catalog, route);
	const isLowerBound = (field: LimitField, limit: "input_window" | "max_output"): boolean => {
		const value = values[field];
		if (value === null || values.from_listing.includes(field)) return false;
		const readingsGivingValue = readings.filter((reading) => reading.limits[limit]?.value === value);
		return (
			readingsGivingValue.length > 0 &&
			readingsGivingValue.every((reading) => reading.limits[limit]?.at_least === true)
		);
	};
	return {
		...(isLowerBound("window", "input_window") ? { window: true } : {}),
		...(isLowerBound("max_output", "max_output") ? { max_output: true } : {}),
	};
}

/** The line for a model with no `providers.dev` entry: what the provider's own listing gives, if anything. */
function noEntryWords(values: ShownValues): string {
	const listedLimits: string[] = [];
	if (values.window !== null) listedLimits.push(`window ${values.window.toLocaleString("en-US")} (listed)`);
	if (values.max_output !== null) listedLimits.push(`output ${values.max_output.toLocaleString("en-US")} (listed)`);
	const unknown = "no providers.dev entry for this model: its cache lifetimes and price are unknown";
	if (listedLimits.length === 0) return `${unknown}, and so are its window and output limit`;
	return `${unknown}; the provider's listing gives ${listedLimits.join(", ")}`;
}

function accessWords(access: ShownValues["access"]): string {
	if (access === null) return "subscription or API unknown";
	if (access === "subscription") return "subscription";
	return "API";
}

const listingNote = (values: ShownValues, field: LimitField): string =>
	values.from_listing.includes(field) ? " (the provider's listing)" : "";

function windowWords(values: ShownValues, bounds: LowerBounds): string {
	if (values.window === null) return "window unknown";
	const atLeast = bounds.window ? "at least " : "";
	return `window ${atLeast}${values.window.toLocaleString("en-US")}${listingNote(values, "window")}`;
}

function outputWords(values: ShownValues, bounds: LowerBounds): string {
	if (values.max_output === null) return "output limit unknown";
	const atLeast = bounds.max_output ? "at least " : "";
	return `output ${atLeast}${values.max_output.toLocaleString("en-US")}${listingNote(values, "max_output")}`;
}

/** A lifetime above 0 that rests on an imported source nobody checked (models.dev, pi.dev, litellm): said, with the source. */
function lifetimeSourceWords(values: ShownValues): string {
	const source = values.rely_on_source;
	const imported = values.lifetime_s !== null && values.lifetime_s > 0 && R.isImportedSource(source);
	return imported ? ` (imported from ${source}, not checked)` : "";
}

const cacheRateWords = (rate: number | null): string => (rate === null ? "unknown" : dollars(rate));

/** The per-million rates, or `undefined` when the input or output price is unknown. */
function rateWords(price: PriceCard): string | undefined {
	if (price.input === null || price.output === null) return undefined;
	const cacheRates = `cache read ${cacheRateWords(price.cache_read)}, cache write ${cacheRateWords(price.cache_write)}`;
	return `$${price.input}/$${price.output} per million in/out, ${cacheRates}`;
}

function priceWords(values: ShownValues): string {
	if (values.billing === "not_applicable") return "no per-token price";
	// A reference price is counted at the card the footer shows: the route's own, else the valuation beside it.
	const rates = rateWords(values.billing === "reference" ? savingsPrice(values) : values.price);
	if (!rates) return "price unknown";
	if (values.billing === "reference") {
		const listPriceOf = values.price_from ?? "another entry";
		return `counted at ${rates}, the API list price of ${listPriceOf} (this account is not billed per token)`;
	}
	if (values.billing === "unknown" || values.billing === null) return `${rates}, billing not established`;
	return rates;
}

/** Format `ShownValues` for `/cache-keeper` and `/cache-keeper-refresh`. */
export function describeValues(values: ShownValues, bounds: LowerBounds = {}): string {
	if (values.entries.length === 0) return noEntryWords(values);
	const parts = [accessWords(values.access), windowWords(values, bounds), outputWords(values, bounds)];
	const lifetime = values.lifetime_s === null ? undefined : lifetimeWords(values.lifetime_s);
	parts.push(lifetime === undefined ? "cache lifetime unknown" : `cache ${lifetime}${lifetimeSourceWords(values)}`);
	if (values.long_retention) parts.push(`long option ${values.long_retention.value}`);
	parts.push(priceWords(values));
	const oneOfThem = values.entries.length > 1 ? " (one of them, not known which)" : "";
	return `${values.entries.join(" or ")}${oneOfThem}: ${parts.join(", ")}`;
}
