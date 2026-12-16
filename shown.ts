/**
 * Pure adapter translating `providers.dev` v3 `ReadingsCatalog` + `readings/select.ts` outputs into
 * the values `pi-cache-keeper`'s footer, keep-warm, compaction, dispatch gate, and `models.json` sync read.
 *
 * Delegates all regime, pricing, `through["agent+cliproxyapi"]`, Claude preserved-TTL (`forecastClaudeBlock`),
 * and multi-account route combining to `readings/select.ts`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Cost, CostTier, Written } from "./models-overrides.ts";
import * as R from "./readings/index.ts";
import { longOption, profileValue } from "./shown-controls.ts";
import { fullyPriced, priceSizes } from "./shown-price.ts";
import {
	addsUnknown,
	CLIENT_PATH,
	defaultApiFor,
	reached,
	resolvePiReadings,
	resolveRegion,
	withoutAdds,
	type PriceCard,
	type Route,
	type ShownBilling,
	type ShownValues,
	type Situation,
	type TierLifetimes,
	type TierOptions,
} from "./shown-routes.ts";

export * from "./shown-controls.ts";
export { fullyPriced, implicitWrite, piEstimateOf, priceSizes, savingsPrice } from "./shown-price.ts";
export { describeValues, lowerBounds } from "./shown-text.ts";
export {
	accountsRoute,
	addsUnknown,
	APPROX_BELOW,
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
	type TierOptions,
	type TierState,
	type TierStates,
} from "./shown-routes.ts";

const BASE_AT = new Date(0).toISOString();
const NULL_PRICE: PriceCard = { input: null, output: null, cache_read: null, cache_write: null };
const toPriceCard = (tuple: readonly [number | null, number | null, number | null, number | null]): PriceCard => ({
	input: tuple[0],
	output: tuple[1],
	cache_read: tuple[2],
	cache_write: tuple[3],
});
const hasAnyRate = (price: PriceCard): boolean =>
	price.input !== null || price.output !== null || price.cache_read !== null || price.cache_write !== null;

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
	return route.accounts.map((account, index) => ({
		forecast: {
			gateway_protocol: 3,
			account: account.account ?? `account-${index}`,
			model: route.model,
			answered: account.answered.filter(R.isRef),
			expected: account.expected && R.isRef(account.expected) ? account.expected : null,
			adds: account.adds === null ? null : (account.adds as R.AccountForecast["adds"]),
			billing_mode: account.billing_mode ?? situationBilling ?? null,
		},
	}));
}

function resolveReferenceCard(
	catalog: R.ReadingsCatalog,
	reading: R.Reading,
	facts: Record<string, unknown>,
	generatedAt: string,
	unknownRewrite: boolean,
): PriceCard | null {
	const reference = reading.price.reference;
	if (!reference || reference.status !== "known") return null;
	const rates = R.referenceText(catalog, reference);
	if (!rates || rates.length === 0) return null;
	const profileId = unknownRewrite ? null : R.select(reading.cache.regimes, facts);
	const priceAt = (rateOf: (card: R.Card | null) => number | null) => R.price(rates, facts, generatedAt, rateOf);
	const cacheWriteRate = (card: R.Card | null): number | null => {
		if (profileId === null) return card?.cache_write?.["*"] ?? null;
		return R.writePrice(card, profileId);
	};
	const card: PriceCard = {
		input: priceAt((rateCard) => rateCard?.input ?? null),
		output: priceAt((rateCard) => rateCard?.output ?? null),
		cache_read: priceAt((rateCard) => rateCard?.cache_read ?? null),
		cache_write: unknownRewrite ? null : priceAt(cacheWriteRate),
	};
	return hasAnyRate(card) ? card : null;
}

function mapBilling(
	raw: R.Billing,
	reference: R.Reference | null,
	price: PriceCard,
	referencePrice: PriceCard | null,
): { billing: ShownBilling; price_from: string | null } {
	if (raw === "per_use") return { billing: "per_use", price_from: null };
	if (raw === "included") {
		const referencePriced = referencePrice !== null && hasAnyRate(referencePrice);
		if (reference?.status === "known" && (hasAnyRate(price) || referencePriced)) {
			return { billing: "reference", price_from: reference.ref };
		}
		return { billing: "not_applicable", price_from: null };
	}
	return { billing: null, price_from: null };
}

const emptyValues = (): ShownValues => ({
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
	hit_rate_inside: null,
	lifetime_checks: null,
	rely_on_source: null,
	long_retention: null,
	from_listing: [],
});

/** A Pi route whose readings are all listing-only: the smallest listed window and output limit, nothing else. */
function listingOnlyValues(listingOnly: R.Reading[]): ShownValues {
	const windows = listingOnly.map((reading) => reading.limits.input_window?.value ?? null);
	const outputs = listingOnly.map((reading) => reading.limits.max_output?.value ?? null);
	const window = windows.every((value) => value !== null) ? Math.min(...(windows as number[])) : null;
	const max_output = outputs.every((value) => value !== null) ? Math.min(...(outputs as number[])) : null;
	const from_listing: Array<"window" | "max_output"> = [];
	if (window !== null) from_listing.push("window");
	if (max_output !== null) from_listing.push("max_output");
	return { ...emptyValues(), window, max_output, from_listing };
}

/** One stand-in account per reading of a direct Pi route, each answering with exactly that reading. */
function piRouteAccounts(
	route: Extract<Route, { kind: "pi_key" | "pi_login" }>,
	readings: R.Reading[],
	billingMode: string | null | undefined,
): R.RouteAccount[] {
	return readings.map((reading, index) => ({
		forecast: {
			gateway_protocol: 3,
			account: `pi-${index}`,
			model: route.pi_model,
			answered: [`${reading.provider}/${reading.model}` as R.Ref],
			expected: null,
			adds: {},
			billing_mode: billingMode ?? null,
		},
	}));
}

/**
 * The reading a route's reference valuation may rest on: the one candidate, named and evaluated, billed as included
 * and with no text table of its own (a missing or withheld row there stays missing), and the request's tier standard
 * or one that reading's own controls offer it (its API and other conditions included). Candidates are counted before
 * entries are de-duplicated, so one entry on two accounts is two and gets none.
 */
function valuedReading(estimate: R.RouteEstimate, readings: R.Reading[], tier: unknown): R.Reading | null {
	if (estimate.ambiguous || estimate.entries.length !== 1 || readings.length !== 1) return null;
	if (estimate.billing !== "included" || readings[0]!.price.text.length > 0) return null;
	const offered = tier === "standard" || (typeof tier === "string" && estimate.service_tiers?.includes(tier) === true);
	return offered ? readings[0]! : null;
}

/** Evaluate one route in one situation against `providers.dev` v3 `ReadingsCatalog`. Pure. */
export function shownValues(catalog: R.ReadingsCatalog, route: Route, situation: Situation): ShownValues {
	const generatedAt = catalog.snapshot?.generated_at ?? null;
	if (!generatedAt) return emptyValues();

	let estimate: R.RouteEstimate;
	let readings: R.Reading[];
	let resolvedApi: string | undefined;
	let resolvedRegion: string | undefined;

	if (route.kind === "provimux") {
		if (route.accounts.length === 0) return emptyValues();
		readings = reached(catalog, route);
		resolvedApi = defaultApiFor(readings, situation.api);
		resolvedRegion = resolveRegion(catalog, route, readings, situation.region, situation.payload_region);
		const claudeBlock = resolvedApi === "messages" && !addsUnknown(route) ? situation.claude_block : undefined;
		estimate = R.combineRoute(catalog, toRouteAccounts(route, situation.billing_mode), {
			facts: buildFacts(situation, resolvedApi, resolvedRegion),
			client: CLIENT_PATH,
			...(claudeBlock ? { claudeBlock } : {}),
		});
	} else {
		const resolved = resolvePiReadings(catalog, route);
		if (resolved.entries.length === 0) {
			if (resolved.incomplete || resolved.listingOnly.length === 0) return emptyValues();
			return listingOnlyValues(resolved.listingOnly);
		}
		if (resolved.incomplete) return emptyValues();
		readings = resolved.entries;
		resolvedApi = defaultApiFor(readings, situation.api);
		resolvedRegion = resolveRegion(catalog, route, readings, situation.region, situation.payload_region);
		estimate = R.combineRoute(catalog, piRouteAccounts(route, readings, situation.billing_mode), {
			facts: buildFacts(situation, resolvedApi, resolvedRegion),
			client: null,
		});
	}

	// The price is the route's own card. A reference stands beside it as a valuation, never as its price: the card
	// itself where it states a rate, else, for one identified included entry with no table of its own at a tier it
	// offers, the reference's own rates.
	const price = toPriceCard(estimate.price);
	const reference = estimate.reference;
	let referencePrice: PriceCard | null = null;
	if (reference?.status === "known" && hasAnyRate(price)) referencePrice = { ...price };
	else if (reference?.status === "known") {
		const referenceFacts = buildFacts(situation, resolvedApi, resolvedRegion);
		const valued = valuedReading(estimate, readings, referenceFacts.service_tier);
		if (valued) {
			// The request the one account sends, as `R.combineRoute` read it: its billing mode (the account's, else the
			// situation's), and its cache hint: a Messages block's effective hint, its write unknown when the rewrite
			// cannot be told, else the account's added retention in place of none.
			const one = route.kind === "provimux" && route.accounts.length === 1;
			const forecast = one ? toRouteAccounts(route, situation.billing_mode)[0]!.forecast : null;
			if (forecast) referenceFacts.billing_mode = forecast.billing_mode ?? undefined;
			const block =
				forecast && resolvedApi === "messages" && !addsUnknown(route) ? situation.claude_block : undefined;
			const effective = forecast && block ? R.forecastClaudeBlock(forecast, block) : null;
			const added = forecast?.adds?.["cache.retention"];
			if (effective?.cache_hint !== undefined) referenceFacts.cache_hint = effective.cache_hint;
			else if (!effective && added && referenceFacts.cache_hint === "none") referenceFacts.cache_hint = added;
			const unknownRewrite = effective ? effective.unknown_rewrite : addsUnknown(route);
			referencePrice = resolveReferenceCard(catalog, valued, referenceFacts, generatedAt, unknownRewrite);
		}
	}
	const { billing, price_from } = mapBilling(estimate.billing, reference, price, referencePrice);
	return {
		entries: [...estimate.entries],
		access: estimate.access,
		billing,
		raw_billing: estimate.billing,
		reference,
		price_from,
		price,
		reference_price: referencePrice,
		window: estimate.input_window,
		max_output: estimate.max_output,
		lifetime_s: estimate.rely_on_s,
		hit_rate_inside: estimate.hit_rate_inside,
		lifetime_checks: estimate.rely_on_checks,
		rely_on_source: estimate.rely_on_source,
		long_retention: longOption(catalog, route, resolvedApi),
		from_listing: estimate.from_listing.map((item) => (item === "input_window" ? "window" : "max_output")),
	};
}

/**
 * A lifetime a route may rely on, the share of checks that hit inside it, the checks it rests on, and the source it
 * rests on (the least trusted of its parts', `R.combineEvidence`).
 */
export type Evidence = {
	seconds: number | null;
	hit_rate_inside: number | null;
	checks: R.CheckTotals | null;
	rely_on_source: R.ProfileSource | null;
};
const NO_EVIDENCE: Evidence = { seconds: null, hit_rate_inside: null, checks: null, rely_on_source: null };

/**
 * The lifetime a route may rely on in one situation, with the evidence it rests on: a gateway's combined estimate, else
 * the shortest of a direct route's readings.
 */
export function relyOnEvidence(catalog: R.ReadingsCatalog, route: Route, situation: Situation): Evidence {
	if (route.kind === "provimux") {
		const { lifetime_s, hit_rate_inside, lifetime_checks, rely_on_source } = shownValues(catalog, route, situation);
		return { seconds: lifetime_s, hit_rate_inside, checks: lifetime_checks, rely_on_source };
	}
	const resolved = resolvePiReadings(catalog, route);
	if (resolved.incomplete || resolved.entries.length === 0) return NO_EVIDENCE;
	const api = defaultApiFor(resolved.entries, situation.api);
	const region = resolveRegion(catalog, route, resolved.entries, situation.region, situation.payload_region);
	const facts = R.normalizeFacts(buildFacts(situation, api, region));
	const parts: Array<
		Pick<R.EvalResult, "hit_rate_inside" | "rely_on_checks" | "rely_on_source"> & { rely_on_s: number }
	> = [];
	for (const reading of resolved.entries) {
		const profileId = R.select(reading.cache.regimes, facts);
		const profile = profileId === null ? undefined : reading.cache.profiles[profileId];
		const relyOnSeconds = profile?.rely_on_s ?? null;
		if (relyOnSeconds === null) return NO_EVIDENCE;
		parts.push({
			rely_on_s: relyOnSeconds,
			hit_rate_inside: R.hitRateInside(profile),
			rely_on_checks: R.checkTotals(profile, null),
			rely_on_source: R.profileSource(profile),
		});
	}
	const shortest = Math.min(...parts.map((part) => part.rely_on_s));
	const { hit_rate_inside, rely_on_checks, rely_on_source } = R.combineEvidence(parts, shortest);
	return { seconds: shortest, hit_rate_inside, checks: rely_on_checks, rely_on_source };
}

/** The situation a tier's lifetime is read in: requests carrying `lifetime` (the tier's value), with no input, at `at`. */
export const tierSituation = (at: string, lifetime: string | null, options: TierOptions): Situation => ({
	input_tokens: 0,
	lifetime,
	service_tier: null,
	at,
	...(options.api ? { api: options.api } : {}),
	...(options.billing_mode !== undefined ? { billing_mode: options.billing_mode } : {}),
	...(options.region !== undefined ? { region: options.region } : {}),
	...(options.payload_region !== undefined ? { payload_region: options.payload_region } : {}),
});

/** The safe lifetime (seconds) of the short and long tiers for a route. */
export function tierLifetimes(
	catalog: R.ReadingsCatalog,
	route: Route,
	at: string,
	carried?: { tier: "short" | "long"; value: string | null },
	options: TierOptions = {},
): TierLifetimes {
	if (addsUnknown(route)) return { short: null, long: null };
	const routeWithoutAdds = withoutAdds(route);
	const lifetime = (tier: "short" | "long"): number | null => {
		const carriedValue = carried?.tier === tier ? carried.value : null;
		const value = carriedValue !== null ? carriedValue : profileValue(catalog, routeWithoutAdds, tier, options.api);
		if (tier === "long" && value === null) return null;
		return relyOnEvidence(catalog, routeWithoutAdds, tierSituation(at, value, options)).seconds;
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
	const { promptCache: _piPromptCache, ...rest } = model;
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

/** Build the `models.json` override object for a direct Pi model from `providers.dev` readings. */
export function publishedOverride(catalog: R.ReadingsCatalog, route: Route, at: string, api?: string): Written {
	const when = at || BASE_AT;
	const valuesAt = (inputTokens: number): ShownValues =>
		shownValues(catalog, route, {
			input_tokens: inputTokens,
			lifetime: null,
			service_tier: null,
			at: when,
			...(api ? { api } : {}),
		});
	const baseValues = valuesAt(0);
	if (baseValues.entries.length === 0 && baseValues.window === null && baseValues.max_output === null) return {};
	const override: Written = {};
	if (baseValues.window !== null) override.contextWindow = baseValues.window;
	if (baseValues.max_output !== null) override.maxTokens = baseValues.max_output;
	const lifetimes = tierLifetimes(catalog, route, when, undefined, api ? { api } : {});
	if (lifetimes.short !== null) (override.promptCache ??= {}).short = lifetimes.short;
	if (longGains(lifetimes)) (override.promptCache ??= {}).long = lifetimes.long as number;
	const piCostOf = (price: PriceCard) => ({
		input: price.input as number,
		output: price.output as number,
		cacheRead: price.cache_read as number,
		cacheWrite: price.cache_write as number,
	});
	if (fullyPriced(baseValues.price)) {
		const cost: Cost = piCostOf(baseValues.price);
		const tiers: CostTier[] = priceSizes(catalog, route).flatMap((above) => {
			const tierPrice = valuesAt(above + 1).price;
			return fullyPriced(tierPrice) ? [{ inputTokensAbove: above, ...piCostOf(tierPrice) }] : [];
		});
		if (tiers.length > 0) cost.tiers = tiers;
		override.cost = cost;
	}
	return override;
}
