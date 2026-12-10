/**
 * Pure adapter translating `providers.dev` v2 `ReadingsCatalog` + `readings/select.ts` outputs into
 * the values `pi-cache-keeper`'s footer, keep-warm, compaction, dispatch gate, and `models.json` sync read.
 *
 * Delegates all regime, pricing, `through["agent+cliproxyapi"]`, Claude preserved-TTL (`forecastClaudeBlock`),
 * and multi-account route combining to `readings/select.ts`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Cost, CostTier, Written } from "./models-overrides.ts";
import * as R from "./readings/index.ts";
import { longOption, profileValue } from "./shown-controls.ts";
import {
	addsUnknown,
	CLIENT_PATH,
	defaultApiFor,
	reached,
	resolvePiReadings,
	resolveRegion,
	withoutAdds,
	type LowerBounds,
	type PriceCard,
	type Route,
	type ShownBilling,
	type ShownValues,
	type Situation,
	type TierLifetimes,
} from "./shown-routes.ts";

export * from "./shown-controls.ts";
export {
	accountsRoute,
	addsUnknown,
	claudeBlockFromPayload,
	CLIENT_PATH,
	EMPTY_CATALOG,
	endpointOf,
	gatewayRoute,
	namesOf,
	piApiToReadingsApi,
	piRoute,
	piRouteProviders,
	providersOfRefs,
	reached,
	regionFromPayload,
	resolveRegion,
	withoutAdds,
	type GatewayRouteAccount,
	type LongRetentionOption,
	type LowerBounds,
	type PriceCard,
	type Route,
	type ShownBilling,
	type ShownValues,
	type Situation,
	type TierLifetimes,
} from "./shown-routes.ts";

const BASE_AT = new Date(0).toISOString();
const NULL_PRICE: PriceCard = { input: null, output: null, cache_read: null, cache_write: null };
const toPriceCard = (tuple: readonly [number | null, number | null, number | null, number | null]): PriceCard => ({
	input: tuple[0],
	output: tuple[1],
	cache_read: tuple[2],
	cache_write: tuple[3],
});
const hasAnyRate = (p: PriceCard): boolean =>
	p.input !== null || p.output !== null || p.cache_read !== null || p.cache_write !== null;

function buildFacts(
	situation: Situation,
	api: string | undefined,
	region: string | undefined,
): Record<string, unknown> {
	return {
		at: situation.at,
		batch: false,
		input_tokens: Math.max(0, Math.trunc(situation.input_tokens)),
		service_tier: situation.service_tier ?? "standard",
		...(region ? { region } : {}),
		cache_hint: situation.lifetime ?? "none",
		...(api ? { api } : {}),
		...(situation.billing_mode ? { billing_mode: situation.billing_mode } : {}),
		...(situation.request_option ? { request_option: situation.request_option } : {}),
	};
}

function toRouteAccounts(
	route: Extract<Route, { kind: "provimux" }>,
	situationBilling?: string | null,
): R.RouteAccount[] {
	return route.accounts.map((a, idx) => ({
		forecast: {
			gateway_protocol: 3,
			account: a.account ?? `account-${idx}`,
			model: route.model,
			answered: a.answered.filter(R.isRef),
			expected: a.expected && R.isRef(a.expected) ? a.expected : null,
			adds: a.adds === null ? null : (a.adds as R.AccountForecast["adds"]),
			billing_mode: a.billing_mode ?? situationBilling ?? null,
		},
	}));
}

function resolveReferenceCard(
	catalog: R.ReadingsCatalog,
	reading: R.Reading,
	facts: Record<string, unknown>,
	genAt: string,
	unknownRewrite: boolean,
): PriceCard | null {
	const ref = reading.pricing.reference;
	if (!ref || ref.status !== "known") return null;
	const rates = ref.rates?.text ?? catalog.lookup(ref.ref)?.pricing.rates.text;
	if (!rates || rates.length === 0) return null;
	const pid = unknownRewrite ? null : R.select(reading.cache.regimes, facts);
	const pAt = (fn: (c: R.Card | null) => number | null) => R.price(rates, facts, genAt, fn);
	const card: PriceCard = {
		input: pAt((c) => c?.input ?? null),
		output: pAt((c) => c?.output ?? null),
		cache_read: pAt((c) => c?.cache_read ?? null),
		cache_write: unknownRewrite
			? null
			: pAt((c) => (pid === null ? (c?.cache_write["*"] ?? null) : R.writePrice(c, pid))),
	};
	return hasAnyRate(card) ? card : null;
}

function mapBilling(
	raw: R.Billing,
	reference: R.Reference | null,
	price: PriceCard,
	refPrice: PriceCard | null,
): { billing: ShownBilling; price_from: string | null } {
	if (raw === "per_use") return { billing: "per_use", price_from: null };
	if (raw === "included") {
		if (reference?.status === "known" && (hasAnyRate(price) || (refPrice !== null && hasAnyRate(refPrice)))) {
			return { billing: "reference", price_from: reference.ref };
		}
		return { billing: "not_applicable", price_from: null };
	}
	return { billing: null, price_from: null };
}

/** Evaluate one route in one situation against `providers.dev` v2 `ReadingsCatalog`. Pure. */
export function shownValues(catalog: R.ReadingsCatalog, route: Route, situation: Situation): ShownValues {
	const genAt = catalog.snapshot?.generated_at ?? null;
	const empty = (): ShownValues => ({
		entries: [],
		access: null,
		billing: null,
		raw_billing: null,
		reference: null,
		price_from: null,
		price: { ...NULL_PRICE },
		reference_price: null,
		window: null,
		max_output: null,
		lifetime_s: null,
		long_retention: null,
		from_listing: [],
	});
	if (!genAt) return empty();

	let est: R.RouteEstimate;
	let readings: R.Reading[];
	let resolvedApi: string | undefined;
	let resolvedRegion: string | undefined;

	if (route.kind === "provimux") {
		if (route.accounts.length === 0) return empty();
		readings = reached(catalog, route);
		resolvedApi = defaultApiFor(readings, situation.api);
		resolvedRegion = resolveRegion(catalog, route, readings, situation.region, situation.payload_region);
		est = R.combineRoute(catalog, toRouteAccounts(route, situation.billing_mode), {
			facts: buildFacts(situation, resolvedApi, resolvedRegion),
			client: CLIENT_PATH,
			...(resolvedApi === "messages" && situation.claude_block ? { claudeBlock: situation.claude_block } : {}),
		});
	} else {
		const resolved = resolvePiReadings(catalog, route);
		if (resolved.entries.length === 0) {
			if (resolved.incomplete || resolved.listingOnly.length === 0) return empty();
			const windows = resolved.listingOnly.map((r) => r.limits.input_window);
			const outputs = resolved.listingOnly.map((r) => r.limits.max_output);
			const window = windows.every((w) => w !== null) ? Math.min(...(windows as number[])) : null;
			const max_output = outputs.every((o) => o !== null) ? Math.min(...(outputs as number[])) : null;
			const from_listing: Array<"window" | "max_output"> = [];
			if (window !== null) from_listing.push("window");
			if (max_output !== null) from_listing.push("max_output");
			return { ...empty(), window, max_output, from_listing };
		}
		if (resolved.incomplete) return empty();
		readings = resolved.entries;
		resolvedApi = defaultApiFor(readings, situation.api);
		resolvedRegion = resolveRegion(catalog, route, readings, situation.region, situation.payload_region);
		const fakeAccounts: R.RouteAccount[] = readings.map((r, i) => ({
			forecast: {
				gateway_protocol: 3,
				account: `pi-${i}`,
				model: route.pi_model,
				answered: [`${r.provider}/${r.model}` as R.Ref],
				expected: null,
				adds: {},
				billing_mode: situation.billing_mode ?? null,
			},
		}));
		est = R.combineRoute(catalog, fakeAccounts, {
			facts: buildFacts(situation, resolvedApi, resolvedRegion),
			client: null,
		});
	}

	const price = toPriceCard(est.price);
	const effectiveRef =
		est.reference ??
		(readings.length === 1 && readings[0]!.pricing.reference?.status === "known"
			? readings[0]!.pricing.reference
			: null);
	let refPrice: PriceCard | null = null;
	if (effectiveRef?.status === "known") {
		if (hasAnyRate(price)) refPrice = { ...price };
		else if (readings.length === 1) {
			const unk = addsUnknown(route, situation.claude_block);
			const f = buildFacts(situation, resolvedApi, resolvedRegion);
			if (
				route.kind === "provimux" &&
				route.accounts.length === 1 &&
				route.accounts[0]!.adds?.["cache.retention"] &&
				(f.cache_hint === null || f.cache_hint === "none")
			) {
				f.cache_hint = route.accounts[0]!.adds["cache.retention"];
			}
			refPrice = resolveReferenceCard(catalog, readings[0]!, f, genAt, unk);
		}
	}
	const effectivePrice = !hasAnyRate(price) && est.billing === "included" && refPrice ? refPrice : price;
	const { billing, price_from } = mapBilling(est.billing, effectiveRef, effectivePrice, refPrice);
	return {
		entries: [...est.entries],
		access: est.access,
		billing,
		raw_billing: est.billing,
		reference: effectiveRef,
		price_from,
		price: effectivePrice,
		reference_price: refPrice,
		window: est.input_window,
		max_output: est.max_output,
		lifetime_s: est.rely_on_s,
		long_retention: longOption(catalog, route, resolvedApi),
		from_listing: est.from_listing.map((item) => (item === "input_window" ? "window" : "max_output")),
	};
}

/** Price card used for compaction/warming savings display (falls back to inherited subscription reference rates). */
export function savingsPrice(values: Pick<ShownValues, "price" | "reference_price">): PriceCard {
	return values.price.input !== null && values.price.output !== null
		? values.price
		: (values.reference_price ?? values.price);
}

function relyOnForRoute(catalog: R.ReadingsCatalog, route: Route, situation: Situation): number | null {
	if (route.kind === "provimux") {
		return shownValues(catalog, route, situation).lifetime_s;
	}
	const resolved = resolvePiReadings(catalog, route);
	if (resolved.incomplete || resolved.entries.length === 0) return null;
	const api = defaultApiFor(resolved.entries, situation.api);
	const region = resolveRegion(catalog, route, resolved.entries, situation.region, situation.payload_region);
	const facts = R.normalizeFacts(buildFacts(situation, api, region));
	let min: number | null = null;
	for (const r of resolved.entries) {
		const pid = R.select(r.cache.regimes, facts);
		const s = pid === null ? null : (r.cache.profiles[pid]?.rely_on_s ?? null);
		if (s === null) return null;
		min = min === null ? s : Math.min(min, s);
	}
	return min;
}

/** The safe lifetime (seconds) of the short and long tiers for a route. */
export function tierLifetimes(
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	carried?: { tier: "short" | "long"; value: string | null },
	opts: {
		api?: string;
		billing_mode?: string | null;
		region?: string | null;
		payload_region?: string | null;
		claude_block?: R.ClaudeBlock;
	} = {},
): TierLifetimes {
	if (addsUnknown(route, opts.claude_block)) return { short: null, long: null };
	const clean = withoutAdds(route);
	const lifetime = (tier: "short" | "long"): number | null => {
		const value =
			carried?.tier === tier && carried.value !== null
				? carried.value
				: profileValue(catalog, clean, tier, opts.api);
		if (tier === "long" && value === null) return null;
		return relyOnForRoute(catalog, clean, {
			input_tokens: 0,
			lifetime: value,
			service_tier: null,
			at,
			...(opts.api ? { api: opts.api } : {}),
			...(opts.billing_mode !== undefined ? { billing_mode: opts.billing_mode } : {}),
			...(opts.region !== undefined ? { region: opts.region } : {}),
			...(opts.payload_region !== undefined ? { payload_region: opts.payload_region } : {}),
		});
	};
	return { short: lifetime("short"), long: lifetime("long") };
}

/** Whether `long` retention has a known lifetime strictly greater than a known `short` lifetime (`long-must-gain`). */
export const longGains = (lifetimes: TierLifetimes): boolean =>
	lifetimes.long !== null && lifetimes.short !== null && lifetimes.long > lifetimes.short;

/** Return a copy of Pi's model carrying `providers.dev`'s evaluated values (never mutated in place). */
export function valuedModel<M extends Pick<Model<Api>, "contextWindow" | "maxTokens" | "cost" | "promptCache">>(
	model: M,
	values: ShownValues,
	lifetimes: TierLifetimes,
): M {
	const { price } = values;
	const showLong = lifetimes.long !== null && (lifetimes.short === null || lifetimes.long >= lifetimes.short);
	const promptCache = {
		...(lifetimes.short === null ? {} : { short: lifetimes.short }),
		...(showLong ? { long: lifetimes.long } : {}),
	};
	const { promptCache: _pi, ...rest } = model;
	return {
		...rest,
		contextWindow: values.window ?? 0,
		maxTokens: values.max_output ?? 0,
		cost: {
			input: price.input ?? 0,
			output: price.output ?? 0,
			cacheRead: price.cache_read ?? 0,
			cacheWrite: price.cache_write ?? 0,
		},
		...(Object.keys(promptCache).length > 0 ? { promptCache } : {}),
	} as M;
}

/** Whether all four token prices are published (`input`, `output`, `cache_read`, `cache_write`). */
export const fullyPriced = (price: PriceCard): boolean =>
	price.input !== null && price.output !== null && price.cache_read !== null && price.cache_write !== null;

/** Published `context_tokens_gt` price-tier thresholds for a route (filtered to `serviceTier ?? "standard"`). */
export function priceSizes(catalog: R.ReadingsCatalog, route: Route, serviceTier: string | null = null): number[] {
	const tier = serviceTier ?? "standard";
	const readings = reached(catalog, route);
	const sizes = new Set<number>();
	for (const r of readings) {
		for (const row of r.pricing.rates.text) {
			if (row.when.context_tokens_gt === undefined || row.when.context_tokens_gt <= 0) continue;
			if (row.when.service_tier !== undefined && row.when.service_tier !== tier) continue;
			sizes.add(row.when.context_tokens_gt);
		}
	}
	if (sizes.size === 0 && serviceTier === null) {
		return R.priceSizeThresholds(readings).filter(
			(n) =>
				n > 0 &&
				readings.some((r) =>
					r.pricing.rates.text.some(
						(row) =>
							row.when.context_tokens_gt === n &&
							(row.when.service_tier === undefined || row.when.service_tier === tier),
					),
				),
		);
	}
	return [...sizes].sort((a, b) => a - b);
}

/** Build the `models.json` override object for a direct Pi model from `providers.dev` v2 readings. */
export function publishedOverride(catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): Written {
	const when = at || BASE_AT;
	const base = shownValues(catalog, route, {
		input_tokens: 0,
		lifetime: null,
		service_tier: null,
		at: when,
		...(api ? { api } : {}),
	});
	if (base.entries.length === 0 && base.window === null && base.max_output === null) return {};
	const want: Written = {};
	if (base.window !== null) want.contextWindow = base.window;
	if (base.max_output !== null) want.maxTokens = base.max_output;
	const lifetimes = tierLifetimes(catalog, route, when, undefined, api ? { api } : {});
	if (lifetimes.short !== null) (want.promptCache ??= {}).short = lifetimes.short;
	if (longGains(lifetimes)) (want.promptCache ??= {}).long = lifetimes.long as number;
	const piCost = (p: PriceCard) => ({
		input: p.input as number,
		output: p.output as number,
		cacheRead: p.cache_read as number,
		cacheWrite: p.cache_write as number,
	});
	if (fullyPriced(base.price)) {
		const cost: Cost = piCost(base.price);
		const tiers: CostTier[] = priceSizes(catalog, route).flatMap((above) => {
			const p = shownValues(catalog, route, {
				input_tokens: above + 1,
				lifetime: null,
				service_tier: null,
				at: when,
				...(api ? { api } : {}),
			}).price;
			return fullyPriced(p) ? [{ inputTokensAbove: above, ...piCost(p) }] : [];
		});
		if (tiers.length > 0) cost.tiers = tiers;
		want.cost = cost;
	}
	return want;
}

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
