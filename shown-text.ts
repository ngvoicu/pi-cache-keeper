/**
 * The words `/cache-keeper` and `/cache-keeper-refresh` use for a route's shown values: which limits are published
 * as lower bounds, and one line describing the entry, its limits, cache lifetime and price.
 */
import type * as R from "./readings/index.ts";
import { reached, type LowerBounds, type Route, type ShownValues } from "./shown-routes.ts";

const lifetimeWords = (s: number): string =>
	s === 0 ? "0 s (no cache to rely on)" : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`;
const dollars = (amount: number) => `$${Number(amount.toPrecision(4))}`;

/** Whether `window` or `max_output` is published as a lower bound (`limit_notes.<field>.at_least`). */
export function lowerBounds(catalog: R.ReadingsCatalog, route: Route, values: ShownValues): LowerBounds {
	const readings = reached(catalog, route);
	const bound = (field: "window" | "max_output", key: "input_window" | "max_output"): boolean => {
		const value = values[field];
		if (value === null || values.from_listing.includes(field)) return false;
		const giving = readings.filter((r) => r.limits[key] === value);
		return giving.length > 0 && giving.every((r) => r.limit_notes[key].at_least === true);
	};
	return {
		...(bound("window", "input_window") ? { window: true } : {}),
		...(bound("max_output", "max_output") ? { max_output: true } : {}),
	};
}

/** Format `ShownValues` for `/cache-keeper` and `/cache-keeper-refresh`. */
export function describeValues(values: ShownValues, bounds: LowerBounds = {}): string {
	if (values.entries.length === 0) {
		const listed = [
			values.window === null ? undefined : `window ${values.window.toLocaleString("en-US")} (listed)`,
			values.max_output === null ? undefined : `output ${values.max_output.toLocaleString("en-US")} (listed)`,
		].filter(Boolean);
		return `no providers.dev entry for this model: its cache lifetimes and price are unknown${listed.length > 0 ? `; the provider's listing gives ${listed.join(", ")}` : ", and so are its window and output limit"}`;
	}
	const listed = (field: "window" | "max_output") =>
		values.from_listing.includes(field) ? " (the provider's listing)" : "";
	const { price } = values;
	const rates =
		price.input === null || price.output === null
			? undefined
			: `$${price.input}/$${price.output} per million in/out, cache read ${price.cache_read === null ? "unknown" : dollars(price.cache_read)}, cache write ${price.cache_write === null ? "unknown" : dollars(price.cache_write)}`;
	const priceText =
		values.billing === "not_applicable"
			? "no per-token price"
			: !rates
				? "price unknown"
				: values.billing === "reference"
					? `counted at ${rates}, the API list price of ${values.price_from ?? "another entry"} (this account is not billed per token)`
					: values.billing === "unknown" || values.billing === null
						? `${rates}, billing not established`
						: rates;
	const parts = [
		values.access === null
			? "subscription or API unknown"
			: values.access === "subscription"
				? "subscription"
				: "API",
		values.window === null
			? "window unknown"
			: `window ${bounds.window ? "at least " : ""}${values.window.toLocaleString("en-US")}${listed("window")}`,
		values.max_output === null
			? "output limit unknown"
			: `output ${bounds.max_output ? "at least " : ""}${values.max_output.toLocaleString("en-US")}${listed("max_output")}`,
		values.lifetime_s === null ? "cache lifetime unknown" : `cache ${lifetimeWords(values.lifetime_s)}`,
		values.long_retention ? `long option ${values.long_retention.value}` : undefined,
		priceText,
	].filter((part) => part !== undefined);
	return `${values.entries.join(" or ")}${values.entries.length > 1 ? " (one of them, not known which)" : ""}: ${parts.join(", ")}`;
}
