/**
 * What this extension shows and acts on, for a model: providers.dev's values, read by providers.dev's rules (reading.ts),
 * and nothing else.
 *
 * - **Which entry.** A model on one of Pi's own providers: the entry providers.dev's match of Pi's providers gives for
 *   that provider and the way Pi signed in, by Pi's ref, else by the model's id (R1). A model behind a proxy: the
 *   entries the proxy named for it, each account in the order the proxy tries them (R2); several, not known which:
 *   the smallest window, output limit and lifetime and the dearest whole price (R8). No entry: every value unknown.
 * - **The price** (R3 to R5, rows 6 to 10): the entry's own price in effect, by the request's size, for the cache
 *   lifetime it carries and the service tier it names; on a subscription counted at a reference price, that price, with
 *   `price_from` naming whose it is. A part that is not published is unknown, never 0 and never another entry's.
 * - **The window and the output limit** (rows 12 and 13): the entry's safe values, else the provider's listing (R7).
 * - **The cache lifetime** (rows 14 to 17): the safe value of the profile the request's lifetime selects (R5); through
 *   Provimux the one measured for Pi with pi-provimux through it, where published (R6). 0 is a value: no cache to rely
 *   on. That keep-warm needs a minute is this extension's own limit, not the model's.
 * - **The long option** (row 15): the option of the entry's cache-retention control whose profile is long, sent only
 *   where it holds for every request, or for the request's own endpoint.
 *
 * `shownValues` has no side effect: index.ts reads every value through it, and providers.dev's consistency check
 * (`npm run check:clients`) calls it too. Unknown is null here; where Pi's model object needs a number, 0.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { cacheSites } from "./cache-sites.ts";
import type { AccountRow, Cost, CostTier, DataStore, Upstream, Written } from "./model-data.ts";
import { askedLifetime, read, splitRef, type Dataset, type GatewayAccount, type Route, type Situation, type Values } from "./reading.ts";

export type { Dataset, GatewayAccount, Route, Situation, Values } from "./reading.ts";

/** The values of the rules this extension shows and acts on (reasoning and kinds of input are not its to show). */
export type ShownValues = Pick<Values, "entries" | "access" | "billing" | "price_from" | "price" | "window" | "max_output" | "lifetime_s" | "long_retention" | "from_listing">;

/**
 * The seam: what pi-cache-keeper's footer shows, its keep-warm acts on and its compaction counts with, for one route in
 * one situation, read by providers.dev's rules from its answers and nothing else. No side effect.
 */
export function shownValues(data: Dataset, route: Route, situation: Situation): ShownValues {
	const values = read(data, route, situation);
	return {
		entries: [...values.entries],
		access: values.access,
		billing: values.billing,
		price_from: values.price_from,
		price: { ...values.price },
		window: values.window,
		max_output: values.max_output,
		lifetime_s: values.lifetime_s,
		long_retention: values.long_retention,
		from_listing: [...values.from_listing],
	};
}

// ------------------------------------------------------------------------------------ the answers the store holds

const held = new WeakMap<object, { listings: unknown; pi: unknown; data: Dataset }>();

/**
 * The answers a store holds, as the reader takes them: the summaries and listings of the providers read, and the match
 * of Pi's providers. One object for the same answers, so the reader's index of them is built once.
 */
export function datasetOf(store: Pick<DataStore, "providers" | "listings" | "piProviders" | "datasetVersion" | "generatedAt">): Dataset {
	const kept = held.get(store.providers);
	if (kept && kept.listings === store.listings && kept.pi === store.piProviders) return kept.data;
	const data: Dataset = {
		meta: { dataset_version: store.datasetVersion ?? null, generated_at: store.generatedAt ?? null },
		summaries: Object.values(store.providers).flat(),
		listings: Object.values(store.listings).filter((one) => one !== null && typeof one === "object"),
		pi_providers: Object.entries(store.piProviders ?? {}).map(([pi_provider, match]) => ({
			pi_provider,
			api_key: match.apiKey === null ? null : { providers: match.apiKey },
			login: match.login === null ? null : { providers: match.login },
		})),
	};
	held.set(store.providers, { listings: store.listings, pi: store.piProviders, data });
	return data;
}

// ------------------------------------------------------------------------------------------------------ routes

/** A model on one of Pi's own providers (R1): with a subscription login or an API key, as Pi signed in. */
export function piRoute(model: { provider: string; id: string }, subscription: boolean): Route {
	return { kind: subscription ? "pi_login" : "pi_key", pi_provider: model.provider, pi_model: model.id };
}

/**
 * A model behind a proxy (R2): each upstream the proxy said may serve it is an account, in its order, naming the entry
 * the proxy named for it. An upstream without an entry names none; a route of none of them reaches no entry (D3).
 */
export function gatewayRoute(model: { id: string }, upstreams: readonly Upstream[]): Route {
	return {
		kind: "provimux",
		model: model.id,
		accounts: upstreams.map((upstream): GatewayAccount => ({ access: upstream.subscription === true ? "login" : "key", answered: upstream.entry ? [upstream.entry] : [], expected: null, adds: {} })),
	};
}

/**
 * A model behind a proxy whose gateway lists its accounts (R2): each account as it states itself: the entries its
 * answers named, else the entry it expects (D2), and what the gateway adds to a request there.
 */
export function accountsRoute(model: { id: string }, rows: readonly AccountRow[]): Route {
	return {
		kind: "provimux",
		model: model.id,
		accounts: rows.map((row): GatewayAccount => ({ access: row.subscription === false ? "key" : "login", answered: [...row.answered], expected: row.expected, adds: row.adds === null ? null : { ...row.adds } })),
	};
}

/**
 * Whether the gateway states, on an account of the route, that what it adds to a request is unknown (`adds` null: a
 * payload rule it is configured with can reach the request's cache fields): the lifetime a request gets there is
 * unknown (R5), and so is its cache-write price.
 */
export const addsUnknown = (route: Route): boolean => route.kind === "provimux" && route.accounts.some((one) => one.adds === null);

/** The same route with nothing added by the gateway: what each tier lasts, whatever a request carries. */
export function withoutAdds(route: Route): Route {
	return route.kind === "provimux" ? { ...route, accounts: route.accounts.map((one) => ({ ...one, adds: {} })) } : route;
}

/** The entries an account names (R2): its answers', else the one the gateway expects there. */
export const namesOf = (account: Pick<GatewayAccount, "answered" | "expected">): string[] => (account.answered.length > 0 ? account.answered : account.expected ? [account.expected] : []);

/**
 * Every candidate a route may be answered by (R8), each entry with what the gateway adds on its account: none at all
 * where one account names no entry, or names one providers.dev's answers held do not have (a candidate whose values
 * are unknown makes every combined value unknown, the defaults and long options included).
 */
function members(data: Dataset, route: Route): Array<{ summary: Summary; adds: Record<string, string> | null }> {
	const held = data.summaries as Summary[];
	if (route.kind !== "provimux") {
		const refs = new Set(read(data, route, BASE).entries);
		return held.filter((one) => refs.has(one.ref)).map((summary) => ({ summary, adds: {} }));
	}
	const out: Array<{ summary: Summary; adds: Record<string, string> | null }> = [];
	for (const account of route.accounts) {
		const refs = namesOf(account);
		if (refs.length === 0) return [];
		for (const ref of refs) {
			const summary = held.find((one) => one.ref === ref);
			if (!summary) return [];
			out.push({ summary, adds: account.adds });
		}
	}
	return out;
}

/** The summaries a route reaches, as the dataset holds them. */
function reached(data: Dataset, route: Route): Summary[] {
	return [...new Set(members(data, route).map((one) => one.summary))];
}

const BASE: Situation = { input_tokens: 0, lifetime: null, service_tier: null, at: new Date(0).toISOString() };

interface Option {
	value: unknown;
	attributes?: { retention_s?: unknown; profile?: unknown } | null;
	settings?: Array<{ location?: unknown; path?: unknown; scope?: unknown; value?: unknown }> | null;
	when?: unknown;
}
interface Control {
	id: string;
	support?: string;
	options?: Option[] | null;
	default?: { value: unknown } | null;
	conditions?: string[];
	bindings?: Array<{ location?: unknown; path?: unknown; scope?: unknown }> | null;
}
interface Summary {
	ref: string;
	request_controls?: { items?: Control[] };
}
const retentionOf = (summary: Summary): Control | undefined => summary.request_controls?.items?.find((item) => item.id === "cache.retention");

// ----------------------------------------------------------------------------------------- the request's lifetime

/**
 * The value of the entries' cache-retention option of a profile, as a request carries it: the one every entry the
 * route reaches states alike for that profile (the first option of it), else null. For the short profile, null: a
 * request that asks for nothing carries none, and the entry's default stands (R5).
 */
export function profileValue(data: Dataset, route: Route, profile: "short" | "long"): string | null {
	if (profile === "short") return null;
	const values = reached(data, route).map((summary) => {
		const option = (retentionOf(summary)?.options ?? []).find((one) => one.value !== null && one.attributes?.profile === profile);
		return option ? String(option.value) : null;
	});
	const [first] = values;
	return first !== undefined && first !== null && values.every((value) => value === first) ? first : null;
}

/**
 * The value of the cache-retention option of a profile ("5m" for short, "1h" for long), as every entry the route reaches
 * states it; null where none names one or they differ. Unlike profileValue, the short profile's own value too: what a
 * request on that profile carried, where an answer's write shows it was on it.
 */
export function optionValue(data: Dataset, route: Route, profile: "short" | "long"): string | null {
	const values = reached(data, route).map((summary) => {
		const option = (retentionOf(summary)?.options ?? []).find((one) => one.value !== null && one.attributes?.profile === profile);
		return option ? String(option.value) : null;
	});
	const [first] = values;
	return first !== undefined && first !== null && values.every((value) => value === first) ? first : null;
}

/** Every value the cache-retention control of the entries a route reaches offers (its options'), once each. */
export function retentionValues(data: Dataset, route: Route): string[] {
	const values = new Set<string>();
	for (const summary of reached(data, route)) for (const option of retentionOf(summary)?.options ?? []) if (option.value !== null && option.value !== undefined) values.add(String(option.value));
	return [...values];
}

/**
 * The profile a value of the cache-retention control selects (row 17), as every entry the route reaches states it;
 * undefined where no option names it or they differ. null: the request carries none, the entries' default.
 */
export function profileOf(data: Dataset, route: Route, value: string | null): "short" | "long" | undefined {
	// What the gateway adds comes first: it is the last to touch the request (R5).
	const profiles = members(data, route).map(({ summary, adds }) => askedLifetime(summary, { lifetime: value }, adds).profile);
	const [first] = profiles;
	return first !== undefined && first !== null && profiles.every((one) => one === first) ? first : undefined;
}

/**
 * The lifetime of a request that carries none (row 16): what the gateway adds to it, else the default of the entries'
 * control (R5), then that option's retention_s, in milliseconds; the smallest where several entries may answer, unknown
 * where one states none (R8).
 */
export function defaultLifetimeMs(data: Dataset, route: Route): number | undefined {
	const all = members(data, route).map(({ summary, adds }) => askedLifetime(summary, { lifetime: null }, adds));
	if (all.length === 0 || all.some((one) => one.value === null || one.retention_s === null)) return undefined;
	return Math.min(...all.map((one) => one.retention_s as number)) * 1000;
}

/**
 * The value of the cache-retention control a request carries (R5), read from the request as sent at the places the
 * entries' control names (`bindings`: a field of the request, or of each content block): one value, as sent; null where
 * it carries none; undefined where it carries several, or no entry names where to look.
 */
export function carriedLifetime(data: Dataset, route: Route, payload: Record<string, unknown> | undefined): string | null | undefined {
	if (!payload) return undefined;
	const bindings = reached(data, route).flatMap((summary) => retentionOf(summary)?.bindings ?? []);
	if (bindings.length === 0) return reached(data, route).length > 0 ? null : undefined;
	const found = new Set<string>();
	for (const binding of bindings) {
		if (binding.location !== "body" || typeof binding.path !== "string") continue;
		const path = binding.path.split("/").slice(1);
		if (binding.scope === "request") {
			const value = at(payload, path);
			if (value !== undefined && value !== null) found.add(String(value));
		} else for (const value of everywhere(payload, path)) found.add(String(value));
	}
	if (found.size > 1) return undefined;
	return found.size === 1 ? ([...found][0] as string) : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function at(value: unknown, path: readonly string[]): unknown {
	let here = value;
	for (const key of path) {
		if (!isRecord(here)) return undefined;
		here = here[key];
	}
	return here;
}
/**
 * The values at `path` at every place of a request where its provider reads cache instructions and that holds its first
 * key (a content block's field: cache-sites.ts), never inside a tool's schema or a tool call's arguments.
 */
function everywhere(payload: Record<string, unknown>, path: readonly string[]): unknown[] {
	const out: unknown[] = [];
	for (const { node } of cacheSites(payload)) {
		if (path[0] !== undefined && Object.hasOwn(node, path[0])) {
			const found = at(node, path);
			if (found !== undefined && found !== null) out.push(found);
		}
	}
	return out;
}

// -------------------------------------------------------------------------------------------------- long option

/** The request's endpoint as a `when` of a control reads it (`request.endpoint`): the path the request is sent to. */
export function endpointOf(model: { api: string; baseUrl: string }): string | undefined {
	const suffix = ENDPOINTS[model.api];
	if (!suffix) return undefined;
	let base: string;
	try {
		base = new URL(model.baseUrl).pathname.replace(/\/+$/, "");
	} catch {
		return undefined;
	}
	// Pi's Anthropic adapter adds the version to a base URL without one.
	return model.api === "anthropic-messages" && !/\/v\d+$/.test(base) ? `${base}/v1${suffix}` : `${base}${suffix}`;
}
/** The path each of Pi's request formats adds to its base URL. */
const ENDPOINTS: Record<string, string> = { "anthropic-messages": "/messages", "openai-completions": "/chat/completions", "openai-responses": "/responses" };

/** Whether an option's `when` holds for a request to `endpoint`: none holds for every request; one this reads, for its endpoint. */
function holds(when: unknown, endpoint: string | undefined): boolean {
	if (when === null || when === undefined) return true;
	if (!isRecord(when) || endpoint === undefined) return false;
	if (when.kind === "all" && Array.isArray(when.conditions)) return when.conditions.every((one) => holds(one, endpoint));
	if (when.kind !== "predicate" || when.field !== "request.endpoint") return false;
	if (when.op === "eq") return when.value === endpoint;
	if (when.op === "in") return Array.isArray(when.value) && when.value.includes(endpoint);
	return false;
}

/**
 * The long option a request may carry (row 15): the option of the control whose profile is long, where the control is
 * supported with no restriction stated in words only, and the option holds for the request (its `when`, for the
 * request's endpoint; with no endpoint, only an option for every request). Several entries: the one they all state.
 * With no endpoint it is the reader's `long_retention` exactly.
 */
export function longOption(data: Dataset, route: Route, endpoint?: string): { value: string; settings: Array<{ path: string; scope: string; value: unknown }> } | null {
	const summaries = reached(data, route);
	if (summaries.length === 0) return null;
	const options = summaries.map((summary) => {
		const control = retentionOf(summary);
		if (!control || control.support !== "supported" || (control.conditions ?? []).length > 0) return null;
		const option = (control.options ?? []).find((one) => one.attributes?.profile === "long" && holds(one.when, endpoint));
		if (!option) return null;
		const settings = (option.settings ?? []).flatMap((one) => (one.location === "body" && typeof one.path === "string" && typeof one.scope === "string" ? [{ path: one.path, scope: one.scope, value: one.value }] : []));
		return { value: String(option.value), settings };
	});
	const [first] = options;
	return first && options.every((one) => JSON.stringify(one) === JSON.stringify(first)) ? first : null;
}

// ------------------------------------------------------------------------------------------- Pi's model object

/** The lifetimes of the two tiers, in seconds: the short one for a request that carries no lifetime, the long one for the long option. */
export interface TierLifetimes {
	short: number | null;
	long: number | null;
}

/**
 * The lifetime of each tier for a route (R5, R6, R8): `carried` stands for the tier a request seen asked for (the value
 * it carried; undefined: none seen). What the gateway adds is left out here: each tier is the entry's own; the tier a
 * request is on, with the gateway's addition, is profileOf's. Where the gateway states that what it adds on an account
 * of the route is unknown (`adds` null), the lifetime a request gets there is unknown (R5), whatever tier it asks for:
 * neither tier has one, so nothing is timed on it.
 */
export function tierLifetimes(data: Dataset, gatewayRoute: Route, at: string, carried?: { tier: "short" | "long"; value: string | null }): TierLifetimes {
	if (addsUnknown(gatewayRoute)) return { short: null, long: null };
	const route = withoutAdds(gatewayRoute);
	const lifetime = (tier: "short" | "long"): number | null => {
		// The value the request carried for its tier; where it carried none (the gateway may add one), the tier's option.
		const value = carried?.tier === tier && carried.value !== null ? carried.value : profileValue(data, route, tier);
		if (tier === "long" && value === null) return null;
		return shownValues(data, route, { ...BASE, lifetime: value, at }).lifetime_s;
	};
	return { short: lifetime("short"), long: lifetime("long") };
}

/**
 * Pi's model with providers.dev's values in place of its own, for everything this extension shows, counts or decides
 * with: the window, the output limit, the price for the situation read, and the cache lifetime of each tier. Unknown
 * is 0 (Pi's model needs a number) and a tier with no lifetime has none. Nothing of it is sent: requests are Pi's own.
 */
export function valuedModel<M extends Pick<Model<Api>, "contextWindow" | "maxTokens" | "cost" | "promptCache">>(model: M, values: ShownValues, lifetimes: TierLifetimes): M {
	const { price } = values;
	const promptCache = { ...(lifetimes.short === null ? {} : { short: lifetimes.short }), ...(lifetimes.long === null ? {} : { long: lifetimes.long }) };
	const { promptCache: _pi, ...rest } = model;
	return {
		...rest,
		contextWindow: values.window ?? 0,
		maxTokens: values.max_output ?? 0,
		cost: { input: price.input ?? 0, output: price.output ?? 0, cacheRead: price.cache_read ?? 0, cacheWrite: price.cache_write ?? 0 },
		...(Object.keys(promptCache).length > 0 ? { promptCache } : {}),
	} as M;
}

/** Whether every part of the price is published: input, output, cache read and cache write. */
export const fullyPriced = (price: ShownValues["price"]): boolean => price.input !== null && price.output !== null && price.cache_read !== null && price.cache_write !== null;

// --------------------------------------------------------------------------------------------- what models.json gets

/**
 * The sizes of request at which a route's entries publish a price by size (R3), now and at their next change; with a
 * service tier named, that tier's schedules too.
 */
export function priceSizes(data: Dataset, route: Route, serviceTier: string | null = null): number[] {
	const sizes = new Set<number>();
	const add = (tiers: unknown) => {
		for (const tier of Array.isArray(tiers) ? tiers : []) if (isRecord(tier) && typeof tier.input_tokens_above === "number" && tier.input_tokens_above > 0) sizes.add(tier.input_tokens_above);
	};
	for (const summary of reached(data, route) as Array<Summary & Record<string, unknown>>) {
		const pap = isRecord(summary.price_at_publication) ? summary.price_at_publication : {};
		add(pap.tiers);
		add(isRecord(pap.next_change) ? pap.next_change.tiers : undefined);
		if (serviceTier !== null && Array.isArray(pap.service_tiers)) {
			for (const tier of pap.service_tiers) {
				if (!isRecord(tier) || tier.value !== serviceTier) continue;
				add(tier.tiers);
				add(isRecord(tier.next_change) ? tier.next_change.tiers : undefined);
			}
		}
		const safe = isRecord(summary.safe) && isRecord(summary.safe.price) ? summary.safe.price : {};
		const statement = Array.isArray(safe.sources) ? safe.sources.find((one) => isRecord(one) && one.source === safe.source) : undefined;
		if (!Array.isArray(pap.tiers)) add(isRecord(statement) ? statement.tiers : undefined);
	}
	return [...sizes].sort((a, b) => a - b);
}

/**
 * What models.json holds for a model on Pi's own provider: what providers.dev publishes for its route, and nothing
 * else. The window and the output limit (rows 12 and 13); the price of a request that carries no lifetime, with one
 * price tier per size providers.dev publishes one at (Pi's `cost` has one cache-write price; Pi counts a 1-hour write
 * itself), where its input and output prices are published, a part not published as 0; and the lifetime of each tier
 * (row 14). A value not published is not written, so an earlier write of it is taken back.
 */
export function publishedOverride(data: Dataset, route: Route, at: string): Written {
	const base = shownValues(data, route, { ...BASE, at });
	if (base.entries.length === 0 && base.window === null && base.max_output === null) return {};
	const want: Written = {};
	if (base.window !== null) want.contextWindow = base.window;
	if (base.max_output !== null) want.maxTokens = base.max_output;
	const lifetimes = tierLifetimes(data, route, at);
	if (lifetimes.short !== null) (want.promptCache ??= {}).short = lifetimes.short;
	if (lifetimes.long !== null) (want.promptCache ??= {}).long = lifetimes.long;
	const piCost = (price: ShownValues["price"]) => ({ input: price.input ?? 0, output: price.output ?? 0, cacheRead: price.cache_read ?? 0, cacheWrite: price.cache_write ?? 0 });
	if (base.price.input !== null && base.price.output !== null) {
		const cost: Cost = piCost(base.price);
		const tiers: CostTier[] = priceSizes(data, route).flatMap((above) => {
			const price = shownValues(data, route, { ...BASE, at, input_tokens: above + 1 }).price;
			return price.input === null || price.output === null ? [] : [{ inputTokensAbove: above, ...piCost(price) }];
		});
		if (tiers.length > 0) cost.tiers = tiers;
		want.cost = cost;
	}
	return want;
}

/** The providers.dev providers a route's entries are at, or may be at (a Pi route: those of its provider's match). */
export function providersOfRefs(refs: Iterable<string | null | undefined>): string[] {
	const out = new Set<string>();
	for (const ref of refs) {
		const split = ref ? splitRef(ref) : null;
		if (split) out.add(split.provider);
	}
	return [...out];
}

// ---------------------------------------------------------------------------------------------------- in words

const lifetimeWords = (seconds: number): string => (seconds === 0 ? "0 s (no cache to rely on)" : seconds % 3600 === 0 ? `${seconds / 3600} h` : seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`);
const dollars = (amount: number) => `$${Number(amount.toPrecision(4))}`;

/**
 * What providers.dev publishes for a route, as `/cache-keeper` says it: the entries, the access, the window and output
 * limit (marked where the provider's listing gave them, R7), the lifetime of a request that carries none, and the price
 * and what it is (row 10). Every value not published is said to be unknown.
 */
/** The values shown that providers.dev publishes as lower bounds ("at least"), as lowerBounds gives them. */
export interface LowerBounds {
	window?: boolean;
	max_output?: boolean;
}

/**
 * Which of the shown window and output limit providers.dev publishes as a lower bound (`safe.<field>.at_least`): the
 * value shown is an entry's safe value, and every entry the route reaches with that value states it as "at least" (where
 * several may answer, the smallest of lower bounds is a lower bound too). A value from the provider's listing is not.
 */
export function lowerBounds(data: Dataset, route: Route, values: ShownValues): LowerBounds {
	const bound = (field: "window" | "max_output", key: "input_window" | "max_output"): boolean => {
		const value = values[field];
		if (value === null || values.from_listing.includes(field)) return false;
		const giving = reached(data, route)
			.map((summary) => (summary as unknown as { safe?: Record<string, { value?: unknown; at_least?: unknown } | undefined> }).safe?.[key])
			.filter((safe) => safe?.value === value);
		return giving.length > 0 && giving.every((safe) => safe?.at_least === true);
	};
	return { ...(bound("window", "input_window") ? { window: true } : {}), ...(bound("max_output", "max_output") ? { max_output: true } : {}) };
}

export function describeValues(values: ShownValues, bounds: LowerBounds = {}): string {
	if (values.entries.length === 0) {
		const listed = [values.window === null ? undefined : `window ${values.window.toLocaleString("en-US")} (listed)`, values.max_output === null ? undefined : `output ${values.max_output.toLocaleString("en-US")} (listed)`].filter(Boolean);
		return `no providers.dev entry for this model: its cache lifetimes and price are unknown${listed.length > 0 ? `; the provider's listing gives ${listed.join(", ")}` : ", and so are its window and output limit"}`;
	}
	const listed = (field: "window" | "max_output") => (values.from_listing.includes(field) ? " (the provider's listing)" : "");
	const { price } = values;
	const rates = price.input === null || price.output === null ? undefined : `$${price.input}/$${price.output} per million in/out, cache read ${price.cache_read === null ? "unknown" : dollars(price.cache_read)}, cache write ${price.cache_write === null ? "unknown" : dollars(price.cache_write)}`;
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
		values.access === null ? "subscription or API unknown" : values.access === "subscription" ? "subscription" : "API",
		values.window === null ? "window unknown" : `window ${bounds.window ? "at least " : ""}${values.window.toLocaleString("en-US")}${listed("window")}`,
		values.max_output === null ? "output limit unknown" : `output ${bounds.max_output ? "at least " : ""}${values.max_output.toLocaleString("en-US")}${listed("max_output")}`,
		values.lifetime_s === null ? "cache lifetime unknown" : `cache ${lifetimeWords(values.lifetime_s)}`,
		values.long_retention ? `long option ${values.long_retention.value}` : undefined,
		priceText,
	].filter((part) => part !== undefined);
	return `${values.entries.join(" or ")}${values.entries.length > 1 ? " (one of them, not known which)" : ""}: ${parts.join(", ")}`;
}
