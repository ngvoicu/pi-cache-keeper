import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";

/** Where the model data comes from: a public, read-only API. No key, no account. */
export const DATA_SOURCE = "https://providers.dev";
const DATA_API = `${DATA_SOURCE}/api/v1`;
/** providers.dev is asked again once the saved data is this old. */
export const DATA_MAX_AGE_MS = 24 * 60 * 60_000;
const PAGE_SIZE = 200;
const REQUEST_TIMEOUT_MS = 20_000;
/** A shorter lifetime cannot carry a countdown or a refresh, so it is treated as "no safe lifetime". */
const MIN_LIFETIME_SECONDS = 60;
/**
 * How the saved facts were read from providers.dev's answers. Saved facts of another reading (or of none)
 * are fetched again once, even when the dataset has not changed. 2: the safe values of API 1.4.0, without pi's own.
 * 3: the providers looked up are those of providers.dev's match of Pi's providers (its API 1.11.0).
 * 4: a price without a cache-read rate is marked as such (`readPriceUnknown`), not read as a free read.
 * 5: an entry counted at a reference price (`billing: "reference"`) is read from its own summary's price fields, with
 *    `price_from` kept for the label.
 */
export const DATA_READING = 5;
/** The source providers.dev names for a value that is pi's own catalog's, as of its last import. */
const PI_SOURCE = "pi.dev";

const storePath = () => join(getAgentDir(), "cache-keeper-models.json");
const modelsPath = () => join(getAgentDir(), "models.json");
const label = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
export const modelsPathLabel = () => label(modelsPath());

export interface CostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Prices in USD per million tokens, in the shape of pi's `cost`. */
export interface Cost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: CostTier[];
}

/** What providers.dev says about one model at one provider, reduced to what pi can use. */
export interface Facts {
	/** The largest input, in tokens, the model takes. */
	window?: number;
	/** True when `window` is only the largest input an evaluation saw accepted, so the real limit may be higher. */
	windowAtLeast?: boolean;
	maxOutput?: number;
	/** Seconds a cache entry can be counted on, per retention tier. 0: evaluations found no safe lifetime. */
	short?: number;
	long?: number;
	cost?: Cost;
	/**
	 * The price has no cache-read rate: providers.dev publishes none. `cost.cacheRead` is 0 only because Pi's `cost`
	 * needs a number; the rate is unknown, so keep-warm counts this model as unpriced.
	 */
	readPriceUnknown?: true;
	/**
	 * The price is the reference price a subscription entry is counted at (`billing: "reference"`): the API entry whose
	 * published list price it is (`price_from`), for the label only. The price itself is the entry's own.
	 */
	priceFrom?: string;
}

export type Field = "window" | "short" | "long" | "price";

/** What this extension put into models.json for one model. */
export interface Written {
	contextWindow?: number;
	maxTokens?: number;
	promptCache?: { short?: number; long?: number };
	cost?: Cost;
}

/**
 * Which providers.dev providers one of Pi's providers is (providers.dev's /api/v1/pi-providers): with an API key, and
 * with a subscription login. Several: one of them, not known which. Empty: not on providers.dev. null: Pi has no such way in.
 */
export interface PiProviderMatch {
	apiKey: string[] | null;
	login: string[] | null;
}
/** Pi provider id → its match. */
export type PiProviderMap = Record<string, PiProviderMatch>;

export interface DataStore {
	version: 1;
	/** providers.dev's match of Pi's providers, as last read; absent: never read (the built-in table stands in). */
	piProviders?: PiProviderMap;
	/** When providers.dev was last asked, and the dataset it answered with. */
	checkedAt?: number;
	datasetVersion?: string;
	/** How `providers` was read from the answers (DATA_READING). */
	reading?: number;
	/** providers.dev provider id → model id → facts. */
	providers: Record<string, Record<string, Facts>>;
	/** pi provider id → model id → where the model really comes from, as the extension serving it last said. */
	upstreams: Record<string, Record<string, Route>>;
	/** pi provider id → model id → what this extension wrote into models.json. */
	written: Record<string, Record<string, Written>>;
}

export const emptyStore = (): DataStore => ({ version: 1, providers: {}, upstreams: {}, written: {} });

const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
const atLeastZero = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

interface Predicate {
	field: string;
	op: string;
	value: unknown;
}

/** A rule's condition as a list of predicates that must all hold; undefined when it is any other shape. */
function conjunction(when: unknown): Predicate[] | undefined {
	if (when === null || when === undefined) return [];
	if (!isPlainObject(when)) return undefined;
	if (when.kind === "predicate" && typeof when.field === "string" && typeof when.op === "string") return [{ field: when.field, op: when.op, value: when.value }];
	if (when.kind === "all" && Array.isArray(when.conditions)) {
		const all: Predicate[] = [];
		for (const condition of when.conditions) {
			const inner = conjunction(condition);
			if (!inner) return undefined;
			all.push(...inner);
		}
		return all;
	}
	return undefined;
}

const METERS = { "text.input": "input", "text.output": "output", "text.cache_read": "cacheRead", "text.cache_write": "cacheWrite" } as const;
type Rate = (typeof METERS)[keyof typeof METERS];

/** Whether providers.dev's price states a base cache-read rate (one Pi's `cost` can take). */
function hasReadPrice(pricing: unknown): boolean {
	if (!isPlainObject(pricing) || !Array.isArray(pricing.rules)) return false;
	return pricing.rules.some((rule) => isPlainObject(rule) && rule.operation === "set" && rule.meter === "text.cache_read" && atLeastZero(rule.amount) !== undefined && (conjunction(rule.when)?.length ?? 1) === 0);
}

/**
 * providers.dev prices as pi's `cost`: the base prices, the write price of the shortest cache lifetime (pi's own
 * convention), and one tier per context size a price changes at. Prices that depend on anything pi cannot express
 * (region, service tier, time of day) are left out. Undefined when there is no base input or output price. A cache-read
 * rate it does not state is 0 here, for Pi's shape only: `factsOf` marks the facts `readPriceUnknown`.
 */
export function costOf(pricing: unknown): Cost | undefined {
	if (!isPlainObject(pricing) || !Array.isArray(pricing.rules)) return undefined;
	// Context size a price starts at (0: always) → cache lifetime it is for (0: any) → price.
	const prices = new Map<Rate, Map<number, Map<number, number>>>();
	for (const rule of pricing.rules) {
		if (!isPlainObject(rule) || rule.operation !== "set" || !isPlainObject(rule.unit) || rule.unit.name !== "token") continue;
		const rate = METERS[rule.meter as keyof typeof METERS];
		const amount = atLeastZero(rule.amount);
		const quantity = positive(rule.unit.quantity);
		const conditions = conjunction(rule.when);
		if (!rate || amount === undefined || quantity === undefined || !conditions) continue;
		let above = 0;
		let retention = 0;
		let expressible = true;
		for (const { field, op, value } of conditions) {
			const number = positive(value);
			if (field === "request.context_tokens" && number !== undefined && (op === "gt" || op === "gte") && above === 0) above = op === "gt" ? number : number - 1;
			else if (field === "cache.retention_s" && number !== undefined && op === "eq" && rate === "cacheWrite" && retention === 0) retention = number;
			else expressible = false;
		}
		if (!expressible) continue;
		let bySize = prices.get(rate);
		if (!bySize) prices.set(rate, (bySize = new Map()));
		let byRetention = bySize.get(above);
		if (!byRetention) bySize.set(above, (byRetention = new Map()));
		if (!byRetention.has(retention)) byRetention.set(retention, (amount * 1_000_000) / quantity);
	}
	const retentions = [...(prices.get("cacheWrite")?.values() ?? [])].flatMap((byRetention) => [...byRetention.keys()]).filter((seconds) => seconds > 0);
	const shortest = retentions.length > 0 ? Math.min(...retentions) : 0;
	const price = (rate: Rate, above: number): number | undefined => {
		const byRetention = prices.get(rate)?.get(above);
		return byRetention?.get(0) ?? (rate === "cacheWrite" ? byRetention?.get(shortest) : undefined);
	};
	const input = price("input", 0);
	const output = price("output", 0);
	if (input === undefined || output === undefined) return undefined;
	const cost: Cost = { input, output, cacheRead: price("cacheRead", 0) ?? 0, cacheWrite: price("cacheWrite", 0) ?? 0 };
	const sizes = [...new Set([...prices.values()].flatMap((bySize) => [...bySize.keys()]))].filter((above) => above > 0).sort((a, b) => a - b);
	const tiers: CostTier[] = [];
	let previous: Omit<CostTier, "inputTokensAbove"> = cost;
	for (const above of sizes) {
		const tier: CostTier = {
			inputTokensAbove: above,
			input: price("input", above) ?? previous.input,
			output: price("output", above) ?? previous.output,
			cacheRead: price("cacheRead", above) ?? previous.cacheRead,
			cacheWrite: price("cacheWrite", above) ?? previous.cacheWrite,
		};
		if (tier.input !== previous.input || tier.output !== previous.output || tier.cacheRead !== previous.cacheRead || tier.cacheWrite !== previous.cacheWrite) tiers.push(tier);
		previous = tier;
	}
	if (tiers.length > 0) cost.tiers = tiers;
	return cost;
}

type SafeQuantity = "input_window" | "max_output" | "cache_short" | "cache_long";

/**
 * One safe value of an entry of providers.dev's API 1.4.0 (`safe.<quantity>`): the value and whether it is only a
 * lower bound. Null when the entry's answer has `safe` for it and there is nothing to take: no value, or a value that
 * is pi's own (`source: "pi.dev"`; written into models.json it would pin providers.dev's copy of pi's catalog over the
 * value pi ships). Undefined when the answer has no safe value for it (an API before 1.4.0).
 */
function safeValueOf(entry: Record<string, unknown>, quantity: SafeQuantity): { value: unknown; atLeast: boolean } | null | undefined {
	if (!isPlainObject(entry.safe)) return undefined;
	const safe = entry.safe[quantity];
	if (!isPlainObject(safe)) return undefined;
	if (safe.source === PI_SOURCE) return null;
	return { value: safe.value, atLeast: safe.at_least === true };
}

/**
 * One entry of the providers.dev API (a model at a provider and access method) as facts: its safe values (`safe`,
 * API 1.4.0), except one that is pi's own; from an answer without them, the fields that carried them before.
 */
export function factsOf(entry: unknown): Facts {
	const facts: Facts = {};
	if (!isPlainObject(entry)) return facts;
	// A record of the fields that carried the safe values before 1.4.0, unless its value is pi's.
	const notPi = (record: unknown) => (isPlainObject(record) && record.source !== PI_SOURCE ? record : undefined);

	const safeWindow = safeValueOf(entry, "input_window");
	const windowRecord = notPi(entry.input_window);
	const window = safeWindow !== undefined ? safeWindow : windowRecord && { value: windowRecord.tokens, atLeast: windowRecord.bound === "at_least" };
	const tokens = positive(window?.value);
	if (tokens !== undefined) {
		facts.window = tokens;
		if (window?.atLeast) facts.windowAtLeast = true;
	}

	const output = safeValueOf(entry, "max_output");
	const maxOutput = positive(output === undefined ? entry.max_output : output?.value);
	if (maxOutput !== undefined) facts.maxOutput = maxOutput;

	const lifetime = isPlainObject(entry.cache_lifetime) ? entry.cache_lifetime : {};
	for (const tier of ["short", "long"] as const) {
		const safe = safeValueOf(entry, tier === "short" ? "cache_short" : "cache_long");
		const seconds = atLeastZero(safe === undefined ? notPi(lifetime[tier])?.safe_s : safe?.value);
		if (seconds !== undefined) facts[tier] = seconds;
	}

	// `pricing` is the safe price, whole; `safe.price.source` says whose it is.
	const price = isPlainObject(entry.safe) && isPlainObject(entry.safe.price) ? entry.safe.price : undefined;
	if (price?.source === PI_SOURCE) return facts;
	// A summary with its price fields (every answer of the API since `price_in` and `price_out`): a reference price is read
	// from them; an older answer without them is read from its rules, as before.
	if (isPlainObject(entry.pricing) && entry.pricing.billing === "reference" && Object.hasOwn(entry, "price_in")) {
		const reference = referenceCostOf(entry);
		if (reference) {
			facts.cost = reference.cost;
			if (reference.readPriceUnknown) facts.readPriceUnknown = true;
			if (typeof entry.price_from === "string" && entry.price_from) facts.priceFrom = entry.price_from;
		}
		return facts;
	}
	const cost = costOf(entry.pricing);
	if (cost) {
		facts.cost = cost;
		if (!hasReadPrice(entry.pricing)) facts.readPriceUnknown = true;
	}
	return facts;
}

const isUsdPerMillion = (rate: Record<string, unknown>) => rate.currency === "USD" && isPlainObject(rate.unit) && rate.unit.name === "token" && rate.unit.quantity === 1_000_000;

/** A cache write as Pi's `cost` takes it: the price not keyed by a lifetime, else the shortest lifetime's (pi's convention). */
function defaultWrite(unkeyed: unknown, keyed: Array<{ lifetime: unknown; price: unknown }>): number | undefined {
	const plain = atLeastZero(unkeyed);
	if (plain !== undefined) return plain;
	const timed = keyed.filter((one) => positive(one.lifetime) !== undefined && atLeastZero(one.price) !== undefined).sort((a, b) => (a.lifetime as number) - (b.lifetime as number));
	return timed.length > 0 ? (timed[0].price as number) : undefined;
}

/**
 * The price a subscription entry is counted at, as its own summary publishes it (`billing: "reference"`): `price_in` and
 * `price_out`, the cache read and the cache writes by lifetime of `price_at_publication.rates`, and the size tiers
 * (`price_at_publication.tiers`, else the safe price's statement). Nothing is looked up elsewhere: `price_from` and
 * `reference_ref` name the API entry it is the list price of, and are not followed. Undefined where `price_in` or
 * `price_out` is null; a cache read not stated is unknown (`readPriceUnknown`), never a free read.
 */
export function referenceCostOf(entry: Record<string, unknown>): { cost: Cost; readPriceUnknown: boolean } | undefined {
	const input = atLeastZero(entry.price_in);
	const output = atLeastZero(entry.price_out);
	if (input === undefined || output === undefined) return undefined;
	const publication = isPlainObject(entry.price_at_publication) ? entry.price_at_publication : {};
	const rates = (Array.isArray(publication.rates) ? publication.rates : []).filter(isPlainObject).filter(isUsdPerMillion);
	const keyed = (rate: Record<string, unknown>) => (rate.lifetime_s !== null && rate.lifetime_s !== undefined) || (rate.lifetime_value !== null && rate.lifetime_value !== undefined);
	const base = (meter: string) => atLeastZero(rates.find((rate) => rate.meter === meter && !keyed(rate))?.amount);
	const writes = rates.filter((rate) => rate.meter === "text.cache_write" && keyed(rate)).map((rate) => ({ lifetime: rate.lifetime_s, price: rate.amount }));
	const cacheRead = base("text.cache_read");
	const cost: Cost = { input, output, cacheRead: cacheRead ?? 0, cacheWrite: defaultWrite(base("text.cache_write"), writes) ?? 0 };
	// The tiers by size: price_at_publication's where it carries them, else those of the safe price's statement.
	const safe = isPlainObject(entry.safe) && isPlainObject(entry.safe.price) ? entry.safe.price : undefined;
	const statement = safe && Array.isArray(safe.sources) ? safe.sources.filter(isPlainObject).find((one) => one.source === safe.source) : undefined;
	const listed = Array.isArray(publication.tiers) ? publication.tiers : Array.isArray(statement?.tiers) ? statement.tiers : [];
	const items = listed.filter(isPlainObject).filter((tier) => Number.isSafeInteger(tier.input_tokens_above) && (tier.input_tokens_above as number) > 0).sort((a, b) => (a.input_tokens_above as number) - (b.input_tokens_above as number));
	const tiers: CostTier[] = [];
	let previous: Omit<CostTier, "inputTokensAbove"> = cost;
	for (const tier of items) {
		const lifetimes = (Array.isArray(tier.cache_write_lifetimes) ? tier.cache_write_lifetimes : []).filter(isPlainObject).map((one) => ({ lifetime: one.lifetime_s, price: one.price }));
		const next = {
			input: atLeastZero(tier.input) ?? previous.input,
			output: atLeastZero(tier.output) ?? previous.output,
			cacheRead: atLeastZero(tier.cache_read) ?? previous.cacheRead,
			cacheWrite: defaultWrite(tier.cache_write, lifetimes) ?? previous.cacheWrite,
		};
		tiers.push({ inputTokensAbove: tier.input_tokens_above as number, ...next });
		previous = next;
	}
	if (tiers.length > 0) cost.tiers = tiers;
	return { cost, readPriceUnknown: cacheRead === undefined };
}

/** A lifetime pi can use, or undefined when there is none or evaluations found no safe one. */
export const usableLifetime = (seconds: number | undefined): number | undefined => (seconds !== undefined && seconds >= MIN_LIFETIME_SECONDS ? seconds : undefined);

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Facts for a model that one of several providers.dev entries describes, without knowing which (a proxy that does not
 * say whether a login or an API key serves a model). Where every entry has a value, the smallest is taken: a shorter
 * cache lifetime only costs an early refresh or compaction, a longer one a cache that expires unnoticed. `assumed`
 * names the fields where the entries differ, so the value is that guess. A field some entries lack is left out and
 * named in `unsure`; so are prices that differ.
 */
export function mergeFacts(found: Facts[]): { facts: Facts; unsure: Field[]; assumed: Field[] } {
	if (found.length === 0) return { facts: {}, unsure: [], assumed: [] };
	if (found.length === 1) return { facts: found[0], unsure: [], assumed: [] };
	const facts: Facts = {};
	const unsure: Field[] = [];
	const assumed: Field[] = [];
	const smallest = (field: Field, values: Array<number | undefined>): number | undefined => {
		if (!values.every((value) => value !== undefined)) {
			if (values.some((value) => value !== undefined)) unsure.push(field);
			return undefined;
		}
		const numbers = values as number[];
		if (numbers.some((value) => value !== numbers[0])) assumed.push(field);
		return Math.min(...numbers);
	};
	const window = smallest("window", found.map((one) => one.window));
	if (window !== undefined) {
		facts.window = window;
		if (found.some((one) => one.window === window && one.windowAtLeast)) facts.windowAtLeast = true;
	}
	const outputs = found.map((one) => one.maxOutput);
	if (outputs.every((tokens) => tokens !== undefined)) facts.maxOutput = Math.min(...(outputs as number[]));
	for (const tier of ["short", "long"] as const) {
		const seconds = smallest(tier, found.map((one) => one[tier]));
		if (seconds !== undefined) facts[tier] = seconds;
	}
	const costs = found.map((one) => one.cost);
	if (costs.every((cost) => cost !== undefined && same(cost, costs[0]))) {
		facts.cost = costs[0];
		if (found.some((one) => one.readPriceUnknown)) facts.readPriceUnknown = true;
	}
	else if (costs.some((cost) => cost !== undefined)) unsure.push("price");
	return { facts, unsure, assumed };
}

export interface Lookup {
	provider: string;
	model: string;
	/** An entry the gateway named: its values are the gateway's figures (null: none). Absent: providers.dev's data. */
	entry?: string | null;
}

/** One entry of a gateway's figures, as this extension reads it: its values, and what they rest on. */
export interface GatewayEntry {
	facts: Facts;
	/** Per cache profile: what the lifetime rests on (`measured_through_provimux`, `measured`, `documented`) and its date. */
	basis: { short?: { basis: string; date?: string }; long?: { basis: string; date?: string } };
	/** Whose price, and of what date. */
	price?: { source?: string; date?: string; billing: string };
}

/** A gateway's figures (Provimux's `figures`, contract 1): its state and dataset, and its entries. */
export interface GatewayFigures {
	state: string;
	datasetVersion?: string;
	generatedAt?: string;
	entries: Record<string, GatewayEntry>;
}

 /**
 * Where a model reached through a proxy really comes from. An extension that serves models through a proxy says it with
 * the UPSTREAMS_EVENT event (see docs/proxies.md); this extension knows no proxy itself.
 */
export interface Upstream {
	/**
	 * The pi provider the model would come from if used directly (anthropic, openai-codex, openai, meta, openrouter …),
	 * or a providers.dev provider pi has none for (devin, antigravity).
	 */
	provider: string;
	/** The model's id there, when it differs from the proxy's. */
	model?: string;
	/** Reached with a subscription login (true) or an API key (false); absent when not known. */
	subscription?: boolean;
	/**
	 * Only on what answered, as shown (never in a route or a report as read): the providers.dev entry the gateway named
	 * (ENTRY_EVENT). Its values are the gateway's figures; null: the gateway named no entry, so there are no values.
	 */
	entry?: string | null;
}

/** What may serve a proxy model: one of `upstreams` (several: not known which), else, when they fail, one of `fallbacks`. */
export interface Route {
	upstreams: Upstream[];
	fallbacks?: Upstream[];
}

/** The events: this extension asks proxy extensions where their models come from; they answer with the routes, and say what answered a request. */
export const REQUEST_EVENT = "model-upstreams:request";
export const UPSTREAMS_EVENT = "model-upstreams";
export const ANSWERED_EVENT = "model-upstreams:answered";
/** What answered, named further, just before ANSWERED_EVENT: `{ provider, model, entry, account? }` (pi-provimux). */
export const ENTRY_EVENT = "model-upstreams:answered-entry";

export interface Access {
	/** The login in use is a subscription (pi marks its own OAuth logins as one or not). */
	subscription?: boolean;
	/** For a proxy model: what may serve it, as the proxy's extension said. Empty: not known. */
	upstreams?: Upstream[];
}

/**
 * The providers.dev provider that holds a pi provider's subscription login, where providers.dev's match of Pi's
 * providers has not been read (it was never reachable): the table this extension carried before that match existed.
 */
const SUBSCRIPTION_PROVIDERS: Record<string, string[]> = {
	anthropic: ["claude-subscription"],
	meta: ["meta-subscription"],
	// pi's ChatGPT login on the OpenAI API: providers.dev has no entry of its own for it, so both stay possible.
	openai: ["openai-codex", "openai"],
};

/** Where the providers.dev providers of a Pi provider come from. */
export type ProvidersFrom = "match" | "table" | "unlisted";

/**
 * The providers.dev providers a Pi provider is, reached with a subscription login (true) or an API key (false), and
 * where that comes from: providers.dev's match (`match`); the built-in table, where the match was never read
 * (`table`); or, where the match does not list the provider or that way in (`unlisted`: a provider of models.json, a
 * providers.dev provider a proxy names, a way in Pi itself does not offer), the built-in table too. Empty: not on
 * providers.dev.
 */
export function providersOf(provider: string, subscription: boolean, match: PiProviderMap | undefined): { providers: string[]; from: ProvidersFrom } {
	const table = subscription ? (SUBSCRIPTION_PROVIDERS[provider] ?? [provider]) : [provider];
	if (!match) return { providers: table, from: "table" };
	const listed = Object.hasOwn(match, provider) ? match[provider] : undefined;
	const providers = listed ? (subscription ? listed.login : listed.apiKey) : null;
	return providers === null ? { providers: table, from: "unlisted" } : { providers, from: "match" };
}

/**
 * Which providers.dev provider `/cache-keeper` looked a model up at, and why, for a model Pi uses directly:
 * "Pi's zai with an API key is zai-coding-plan on providers.dev".
 */
export function providerNote(provider: string, subscription: boolean, match: PiProviderMap | undefined): string {
	const { providers, from } = providersOf(provider, subscription, match);
	const way = subscription ? "with a subscription login" : "with an API key";
	const named = providers.join(" or ");
	if (from === "table") return `Pi's ${provider} ${way} is looked up as ${named} (this extension's own table: providers.dev's match of Pi's providers has not been read yet)`;
	if (from === "unlisted") return `Pi's ${provider} ${way} is looked up as ${named}: providers.dev's match of Pi's providers does not list it${match && Object.hasOwn(match, provider) ? " that way" : ""}`;
	if (providers.length === 0) return `Pi's ${provider} ${way} is not on providers.dev`;
	return `Pi's ${provider} ${way} is ${named} on providers.dev${providers.length > 1 ? " (one of them; which one is not known, so the values they share, or the smaller, are used)" : ""}`;
}

/** The providers.dev entries for a model used directly: by subscription login, by API key, or (not known) both. */
function directLookups(provider: string, model: string, subscription: boolean | undefined, match: PiProviderMap | undefined): Lookup[] {
	const login = providersOf(provider, true, match).providers;
	const key = providersOf(provider, false, match).providers;
	const providers = subscription === true ? login : subscription === false ? key : [...new Set([...login, ...key])];
	return providers.map((one) => ({ provider: one, model }));
}

/**
 * The providers.dev entries that can describe a pi model. One entry means the access method is known; several mean
 * it is one of them (see mergeFacts). A proxy model is looked up where its extension says it comes from; a proxy model
 * whose source is not known has none.
 */
export function lookupsFor(model: { provider: string; id: string }, access: Access = {}, match?: PiProviderMap): Lookup[] {
	if (!access.upstreams) return directLookups(model.provider, model.id, access.subscription === true, match);
	const seen = new Set<string>();
	return access.upstreams
		.flatMap((upstream) => (upstream.entry !== undefined ? [entryLookup(upstream.entry)] : directLookups(upstream.provider, upstream.model ?? model.id, upstream.subscription, match)))
		.filter((lookup) => {
			const key = lookup.entry !== undefined ? `entry\n${lookup.entry ?? ""}` : `${lookup.provider}\n${lookup.model}`;
			return !seen.has(key) && seen.add(key);
		});
}

/** The lookup of an entry the gateway named: its provider ends at the first slash. None: a lookup that finds nothing. */
function entryLookup(entry: string | null): Lookup {
	const slash = entry ? entry.indexOf("/") : -1;
	if (!entry || slash < 0) return { provider: "", model: entry ?? "", entry };
	return { provider: entry.slice(0, slash), model: entry.slice(slash + 1), entry };
}

/** How a model is reached: a subscription login ("sub"), an API key ("api"), or either (a proxy that does not say). */
export type Via = "sub" | "api" | "sub or api";

/** Subscription login, API key, or either (a proxy model whose sources mix them or are not known). */
export function accessVia(access: Access = {}): Via {
	if (!access.upstreams) return access.subscription ? "sub" : "api";
	const kinds = new Set(access.upstreams.map((upstream) => upstream.subscription));
	if (kinds.size !== 1 || kinds.has(undefined)) return "sub or api";
	return kinds.has(true) ? "sub" : "api";
}

export interface Found {
	facts: Facts;
	/** Fields some possible entries have and others lack, or prices that differ: left out. */
	unsure: Field[];
	/** Fields where the possible entries differ, so the smallest value is used. */
	assumed: Field[];
	/** The entries that were found, as `provider/model`. */
	refs: string[];
	/**
	 * Where the gateway named the entries (Provimux with figures): each named entry (null: it named none), and the
	 * figures they were read from. Absent: providers.dev's data was looked up.
	 */
	named?: { entries: Array<string | null>; figures?: GatewayFigures };
}

export function findFacts(lookups: Lookup[], providers: DataStore["providers"], figures?: GatewayFigures): Found {
	const refs: string[] = [];
	const found: Facts[] = [];
	const named: Array<string | null> = [];
	for (const lookup of lookups) {
		if (lookup.entry !== undefined) named.push(lookup.entry);
		const held = lookup.entry && figures && Object.hasOwn(figures.entries, lookup.entry) ? figures.entries[lookup.entry] : undefined;
		const facts = lookup.entry !== undefined ? (held ? withReferencePrice(held, providers[lookup.provider]?.[lookup.model]) : undefined) : providers[lookup.provider]?.[lookup.model];
		if (!facts) continue;
		found.push(facts);
		refs.push(lookup.entry ?? `${lookup.provider}/${lookup.model}`);
	}
	// One of the possible entries is not in the data: what the others say may not hold for it, so nothing is sure.
	if (found.length > 0 && found.length < lookups.length) found.push({});
	return { ...mergeFacts(found), refs, ...(named.length > 0 ? { named: { entries: named, ...(figures ? { figures } : {}) } } : {}) };
}

/**
 * A named entry's facts as the gateway holds them; where they carry no price, the reference price providers.dev's data
 * publishes for that same entry (`billing: "reference"`, see referenceCostOf), if any. Never another entry's.
 */
function withReferencePrice(held: GatewayEntry, own: Facts | undefined): Facts {
	if (held.facts.cost || held.price || !own?.cost || own.priceFrom === undefined) return held.facts;
	return { ...held.facts, cost: own.cost, priceFrom: own.priceFrom, ...(own.readPriceUnknown ? { readPriceUnknown: true as const } : {}) };
}

export type FieldState = "found" | "assumed" | "unsure" | "missing";

/** What providers.dev has for each field: a value, a guess (the smallest of values that differ), values that cannot be combined, or nothing. */
export function fieldStates(found: Found): Record<Field, FieldState> {
	const { facts, unsure, assumed } = found;
	const state = (field: Field, has: boolean): FieldState => (has ? (assumed.includes(field) ? "assumed" : "found") : unsure.includes(field) ? "unsure" : "missing");
	return {
		window: state("window", facts.window !== undefined),
		short: state("short", usableLifetime(facts.short) !== undefined),
		long: state("long", usableLifetime(facts.long) !== undefined),
		price: state("price", facts.cost !== undefined),
	};
}

const FIELD_LABELS: Record<Field, string> = { window: "window", short: "cache short", long: "long", price: "price" };

/** The fields of a pi model this extension looks at. */
export interface PiModel {
	provider: string;
	id: string;
	contextWindow: number;
	maxTokens: number;
	promptCache?: { short?: number; long?: number };
	cost: { input: number; output: number };
}

/**
 * What models.json should hold for a model. `model` is the model as pi has it now, which includes what `owned` (this
 * extension's earlier values, still in place) put there.
 *
 * - Window: providers.dev's value replaces pi's. A value that is only "at least this much" can raise it, never lower it.
 * - Cache lifetimes: fill a tier pi has no lifetime for. A lifetime pi's own catalog declares matches the request pi
 *   sends, so it stays.
 * - Output limit and prices: fill them when pi has none.
 */
export function desiredOverride(model: PiModel, facts: Facts, owned: Written = {}): Written {
	const want: Written = {};
	if (facts.window !== undefined) {
		const tokens = facts.windowAtLeast ? Math.max(facts.window, owned.contextWindow ?? 0) : facts.window;
		const changes = facts.windowAtLeast ? tokens > model.contextWindow : tokens !== model.contextWindow;
		if (changes || owned.contextWindow !== undefined) want.contextWindow = tokens;
	}
	if (facts.maxOutput !== undefined && (owned.maxTokens !== undefined || !(model.maxTokens > 0))) want.maxTokens = facts.maxOutput;
	for (const tier of ["short", "long"] as const) {
		const seconds = usableLifetime(facts[tier]);
		if (seconds !== undefined && (owned.promptCache?.[tier] !== undefined || model.promptCache?.[tier] === undefined)) (want.promptCache ??= {})[tier] = seconds;
	}
	if (facts.cost && (owned.cost !== undefined || (model.cost.input === 0 && model.cost.output === 0))) want.cost = facts.cost;
	return want;
}

type Json = Record<string, unknown>;

/** The override fields of models.json this extension manages, with the parts of `promptCache` handled one by one. */
const SLOTS: Array<{ get: (o: Written) => unknown; set: (o: Json, value: unknown) => void; remove: (o: Json) => void; read: (o: Json) => unknown }> = [
	...(["contextWindow", "maxTokens", "cost"] as const).map((key) => ({
		get: (o: Written) => o[key],
		read: (o: Json) => o[key],
		set: (o: Json, value: unknown) => void (o[key] = value),
		remove: (o: Json) => void delete o[key],
	})),
	...(["short", "long"] as const).map((tier) => ({
		get: (o: Written) => o.promptCache?.[tier],
		read: (o: Json) => (isPlainObject(o.promptCache) ? o.promptCache[tier] : undefined),
		set: (o: Json, value: unknown) => {
			if (!isPlainObject(o.promptCache)) o.promptCache = {};
			(o.promptCache as Json)[tier] = value;
		},
		remove: (o: Json) => {
			if (!isPlainObject(o.promptCache)) return;
			delete o.promptCache[tier];
			if (Object.keys(o.promptCache).length === 0) delete o.promptCache;
		},
	})),
];

/** The values of `written` that are still in models.json as this extension wrote them. A changed one is the user's. */
export function ownedIn(override: unknown, written: Written | undefined): Written {
	const owned: Json = {};
	if (!written || !isPlainObject(override)) return owned;
	for (const slot of SLOTS) {
		const mine = slot.get(written);
		if (mine !== undefined && same(slot.read(override), mine)) slot.set(owned, mine);
	}
	return owned;
}

export interface OverridePlan {
	/** The new content of models.json; the object passed in is not changed. */
	file: Json;
	written: DataStore["written"];
	/** The models whose overrides changed. */
	changed: Array<{ provider: string; id: string }>;
}

/**
 * Puts the wanted values into the `modelOverrides` of models.json. `want` gives, for each of `models`, what this
 * extension should hold there; it is told which of its earlier values are still in place. A field the user set is
 * never touched. A value this extension wrote earlier and no longer wants, or wrote for a model that is not in
 * `models` any more, is removed, which brings pi's own value back.
 */
export function planOverrides(
	file: Json,
	written: DataStore["written"],
	models: Array<{ provider: string; id: string }>,
	want: (provider: string, id: string, owned: Written) => Written,
): OverridePlan {
	const next: Json = structuredClone(file);
	if (!isPlainObject(next.providers)) next.providers = {};
	const providers = next.providers as Json;
	const nextWritten: DataStore["written"] = {};
	const changed: OverridePlan["changed"] = [];
	const visit = (provider: string, id: string, wanted: ((owned: Written) => Written) | undefined) => {
		const providerNode = isPlainObject(providers[provider]) ? providers[provider] : undefined;
		const overrides = providerNode && isPlainObject(providerNode.modelOverrides) ? providerNode.modelOverrides : undefined;
		const existing = overrides && isPlainObject(overrides[id]) ? overrides[id] : undefined;
		const owned = ownedIn(existing, written[provider]?.[id]);
		const desired = wanted ? wanted(owned) : {};
		const target: Json = existing ?? {};
		const kept: Json = {};
		let touched = false;
		for (const slot of SLOTS) {
			const value = slot.get(desired);
			const current = slot.read(target);
			const mine = slot.get(owned) !== undefined;
			// Set by the user: theirs to keep.
			if (current !== undefined && !mine) continue;
			if (value === undefined) {
				if (mine) {
					slot.remove(target);
					touched = true;
				}
				continue;
			}
			if (!same(current, value)) {
				slot.set(target, value);
				touched = true;
			}
			slot.set(kept, value);
		}
		if (touched) {
			changed.push({ provider, id });
			if (!isPlainObject(providers[provider])) providers[provider] = {};
			const node = providers[provider] as Json;
			if (!isPlainObject(node.modelOverrides)) node.modelOverrides = {};
			const all = node.modelOverrides as Json;
			if (Object.keys(target).length > 0) all[id] = target;
			else delete all[id];
			if (Object.keys(all).length === 0) delete node.modelOverrides;
			if (Object.keys(node).length === 0) delete providers[provider];
		}
		if (Object.keys(kept).length > 0) (nextWritten[provider] ??= {})[id] = kept as Written;
	};
	const seen = new Set<string>();
	for (const { provider, id } of models) {
		seen.add(`${provider}\n${id}`);
		visit(provider, id, (owned) => want(provider, id, owned));
	}
	for (const [provider, ids] of Object.entries(written)) {
		for (const id of Object.keys(ids)) if (!seen.has(`${provider}\n${id}`)) visit(provider, id, undefined);
	}
	if (Object.keys(providers).length === 0 && !isPlainObject(file.providers)) delete next.providers;
	return { file: next, written: nextWritten, changed };
}

export function loadStore(): DataStore {
	try {
		const parsed: unknown = JSON.parse(readFileSync(storePath(), "utf8"));
		if (!isPlainObject(parsed) || parsed.version !== 1) return emptyStore();
		const part = (key: string) => (isPlainObject(parsed[key]) ? parsed[key] : {});
		return {
			version: 1,
			checkedAt: positive(parsed.checkedAt),
			datasetVersion: typeof parsed.datasetVersion === "string" ? parsed.datasetVersion : undefined,
			reading: positive(parsed.reading),
			...(isPlainObject(parsed.piProviders) ? { piProviders: readMatchMap(parsed.piProviders) } : {}),
			providers: part("providers") as DataStore["providers"],
			upstreams: loadRoutes(parsed.upstreams),
			written: part("written") as DataStore["written"],
		};
	} catch {
		// Missing, cut short or from another version: start again; the next refresh fills it.
		return emptyStore();
	}
}

/** Writes a file whole: a temporary file beside it, then a rename, so a reader sees the old file or the new one. */
export function writeAtomic(path: string, text: string, mode?: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text, mode === undefined ? undefined : { mode });
	if (mode !== undefined) chmodSync(temporary, mode);
	renameSync(temporary, path);
}

export function saveStore(store: DataStore): void {
	writeAtomic(storePath(), `${JSON.stringify(store)}\n`);
}

/** models.json as an object; `{}` when there is none. Throws when it is not plain JSON (pi allows comments in it). */
export function readModelsFile(): Json {
	const path = modelsPath();
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf8");
	const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	if (!isPlainObject(parsed)) throw new Error("it does not hold an object");
	return parsed;
}

/** Keeps the file's permissions: models.json can hold API keys. */
export function writeModelsFile(file: Json): void {
	const path = modelsPath();
	const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
	writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`, mode);
}

export interface FetchResponse {
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
}
export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponse>;

async function getJson(fetchImpl: Fetch, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": "pi-cache-keeper", ...headers }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
	if (!response.ok) throw new Error(`${url} answered ${response.status}`);
	return response.json();
}

const datasetVersionOf = (body: unknown): string | undefined => {
	const meta = isPlainObject(body) && isPlainObject(body.meta) ? body.meta : undefined;
	return typeof meta?.dataset_version === "string" ? meta.dataset_version : undefined;
};

/** A provider id as providers.dev writes them; anything else in its match is not read. */
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const idList = (value: unknown): string[] | null | undefined => {
	if (value === null) return null;
	if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && PROVIDER_ID.test(id))) return undefined;
	return [...new Set(value as string[])];
};

/** The saved match: each Pi provider whose two lists read, as saved. */
function readMatchMap(value: Record<string, unknown>): PiProviderMap {
	const map: PiProviderMap = {};
	for (const [id, one] of Object.entries(value)) {
		if (!PROVIDER_ID.test(id) || !isPlainObject(one)) continue;
		const apiKey = idList(one.apiKey);
		const login = idList(one.login);
		if (apiKey !== undefined && login !== undefined) map[id] = { apiKey, login };
	}
	return map;
}

/** One way in of /api/v1/pi-providers (`{ providers, … }` or null) as a list of ids; undefined when it can't be read. */
const wayIn = (value: unknown): string[] | null | undefined => (value === null ? null : isPlainObject(value) ? idList(value.providers) : undefined);

/**
 * providers.dev's match of Pi's providers (/api/v1/pi-providers, since its API 1.11.0), page by page. An item that
 * can't be read is left out, so its provider is looked up by Pi's id. Throws when the list can't be read.
 */
export async function fetchPiProviders(fetchImpl: Fetch, signal?: AbortSignal): Promise<PiProviderMap> {
	const map: PiProviderMap = {};
	for (let offset: number | undefined = 0, pages = 0; offset !== undefined && pages < 20; pages += 1) {
		const body = await getJson(fetchImpl, `${DATA_API}/pi-providers?limit=${PAGE_SIZE}&offset=${offset}`, {}, signal);
		if (!isPlainObject(body) || !Array.isArray(body.data)) throw new Error("providers.dev answered without a list of Pi's providers");
		for (const item of body.data) {
			if (!isPlainObject(item) || typeof item.pi_provider !== "string" || !PROVIDER_ID.test(item.pi_provider)) continue;
			const apiKey = wayIn(item.api_key);
			const login = wayIn(item.login);
			if (apiKey !== undefined && login !== undefined) map[item.pi_provider] = { apiKey, login };
		}
		offset = positive(body.next_offset);
	}
	// A list without one of Pi's providers is not the match (an answer of something else): the saved one stays.
	if (Object.keys(map).length === 0) throw new Error("providers.dev listed none of Pi's providers");
	return map;
}

export interface Dataset {
	datasetVersion?: string;
	/** providers.dev's match of Pi's providers, as read now; undefined when it could not be read (the saved one stays). */
	piProviders?: PiProviderMap;
	/** Why the match could not be read, when it could not. */
	piProvidersError?: string;
	providers: DataStore["providers"];
	/** False when the saved data was already this dataset, so nothing was downloaded. */
	downloaded: boolean;
}

/**
 * The facts for the providers `providerIds` names, from providers.dev. One small request tells whether the dataset
 * changed, and one more reads providers.dev's match of Pi's providers, which says which providers that are (a function
 * `providerIds` is given the match: the one just read, else the saved one, else none). When the dataset did not change
 * and every provider is already saved, as this version reads it (DATA_READING), nothing else is fetched. Throws when
 * providers.dev cannot be read, so the caller keeps what it has; a match that can't be read only leaves the saved one
 * in use. What it returns is read as DATA_READING.
 */
export async function fetchDataset(
	providerIds: string[] | ((match: PiProviderMap | undefined) => string[]),
	saved: DataStore,
	fetchImpl: Fetch,
	options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<Dataset> {
	const datasetVersion = datasetVersionOf(await getJson(fetchImpl, `${DATA_API}/meta`, {}, options.signal));
	let piProviders: PiProviderMap | undefined;
	let piProvidersError: string | undefined;
	try {
		piProviders = await fetchPiProviders(fetchImpl, options.signal);
	} catch (error) {
		// An older providers.dev, or a failure of this one request: the saved match, else the built-in table.
		if (options.signal?.aborted) throw error;
		piProvidersError = error instanceof Error ? error.message : String(error);
	}
	const matched = piProviders ? { piProviders } : piProvidersError ? { piProvidersError } : {};
	const ids = typeof providerIds === "function" ? providerIds(piProviders ?? saved.piProviders) : providerIds;
	const complete = saved.reading === DATA_READING && ids.every((id) => saved.providers[id] !== undefined);
	if (!options.force && complete && datasetVersion !== undefined && datasetVersion === saved.datasetVersion) {
		return { datasetVersion, ...matched, providers: Object.fromEntries(ids.map((id) => [id, saved.providers[id]])), downloaded: false };
	}
	const providers: DataStore["providers"] = {};
	const one = async (id: string) => {
		const models: Record<string, Facts> = {};
		for (let offset: number | undefined = 0; offset !== undefined; ) {
			const body = await getJson(fetchImpl, `${DATA_API}/entries?provider=${encodeURIComponent(id)}&limit=${PAGE_SIZE}&offset=${offset}`, {}, options.signal);
			if (!isPlainObject(body) || !Array.isArray(body.data)) throw new Error(`providers.dev answered without a list for ${id}`);
			for (const entry of body.data) if (isPlainObject(entry) && typeof entry.model === "string") models[entry.model] = factsOf(entry);
			offset = positive(body.next_offset);
		}
		providers[id] = models;
	};
	// A few at a time: the list is short, and a public API deserves a light touch.
	const queue = [...ids];
	await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
		for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
	}));
	return { datasetVersion, ...matched, providers, downloaded: true };
}


/** The most grapheme clusters a reported id keeps: what a terminal shows of it. */
export const REPORTED_ID_CLUSTERS = 64;
/** The most code points one cluster of a reported id keeps (a base character and a few marks). */
const REPORTED_ID_CLUSTER_POINTS = 4;
/** A hard cap in UTF-16 code units, whatever the clusters are made of. */
export const REPORTED_ID_CODE_UNITS = 256;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * An id a proxy reported (an upstream's provider or model), cleaned once, where the report is read, so that no later use
 * can print it raw: control and format characters (an escape sequence's ESC, a line break, a bidi override) and other
 * blanks become one space, the ends are trimmed, each grapheme cluster keeps at most a few code points, and the id at most
 * {@link REPORTED_ID_CLUSTERS} clusters and {@link REPORTED_ID_CODE_UNITS} code units (cut at its end with "…").
 * Undefined for what is not a string, or nothing once cleaned: that upstream can't be read.
 */
export function cleanReportedId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	// A string far beyond the caps is looked at only as far as they reach.
	const limit = REPORTED_ID_CODE_UNITS * REPORTED_ID_CLUSTER_POINTS * 2;
	const plain = value
		.slice(0, limit)
		.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ")
		.trim();
	const kept: string[] = [];
	let units = 0;
	let cut = value.length > limit;
	for (const { segment } of graphemes.segment(plain)) {
		const cluster = Array.from(segment).slice(0, REPORTED_ID_CLUSTER_POINTS).join("");
		if (kept.length >= REPORTED_ID_CLUSTERS || units + cluster.length > REPORTED_ID_CODE_UNITS) {
			cut = true;
			break;
		}
		kept.push(cluster);
		units += cluster.length;
	}
	// Room for the "…": one cluster and one code unit.
	if (cut) {
		while (kept.length > 0 && (kept.length > REPORTED_ID_CLUSTERS - 1 || units + 1 > REPORTED_ID_CODE_UNITS)) units -= (kept.pop() as string).length;
	}
	const out = kept.join("").trim();
	if (!out) return undefined;
	return cut ? `${out}…` : out;
}

const parseUpstream = (value: unknown): Upstream | undefined => {
	if (!isPlainObject(value)) return undefined;
	const provider = cleanReportedId(value.provider);
	if (!provider) return undefined;
	// A model id given but unreadable (an empty one included) makes the upstream unreadable too; none given, the
	// upstream's own model.
	const model = value.model === undefined ? undefined : cleanReportedId(value.model);
	if (value.model !== undefined && !model) return undefined;
	// Only what an upstream was before entries: an entry a route or a report carries is never part of what decides
	// anything here (see ENTRY_EVENT for what answered, which is shown only).
	return {
		provider,
		...(model ? { model } : {}),
		...(typeof value.subscription === "boolean" ? { subscription: value.subscription } : {}),
	};
};

/** The most code units an entry keeps; a longer one can't be read. Entries are keys: never cut, only refused. */
const ENTRY_ID_CODE_UNITS = 512;

/**
 * An entry a gateway named (`<provider>/<model>`), as a key: whole, with control and format characters (which no
 * entry has) as a space. Undefined for what is not a string, nothing once cleaned, or longer than any entry. It is cut
 * only where it is shown.
 */
export function cleanEntryId(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > ENTRY_ID_CODE_UNITS) return undefined;
	const plain = value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
	return plain || undefined;
}

/** An entry as `/cache-keeper` shows it: whole up to a line's width, else its start and its end. */
export function shownEntry(entry: string, columns = 120): string {
	if (entry.length <= columns) return entry;
	const half = Math.floor((columns - 1) / 2);
	return `${entry.slice(0, half)}…${entry.slice(-half)}`;
}

/** ENTRY_EVENT's payload: the entry an answer named (null: none) and its account. */
export function parseEntryEvent(value: unknown): { provider: string; model: string; entry: string | null; account?: string } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
	const entry = value.entry === null ? null : cleanEntryId(value.entry);
	if (entry === undefined && value.entry !== null) return { provider: value.provider, model: value.model, entry: null };
	const account = cleanReportedId(value.account);
	return { provider: value.provider, model: value.model, entry: entry ?? null, ...(account ? { account } : {}) };
}

const parseUpstreams = (value: unknown): Upstream[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const list = value.map(parseUpstream);
	// One that cannot be read may still serve the model: the whole list is not known.
	return list.every((one) => one !== undefined) ? (list as Upstream[]) : [];
};

/** A proxy model's route as an event gives it; undefined when it is not one. */
export function parseRoute(value: unknown): Route | undefined {
	if (!isPlainObject(value)) return undefined;
	const upstreams = parseUpstreams(value.upstreams);
	if (!upstreams) return undefined;
	const fallbacks = parseUpstreams(value.fallbacks);
	return { upstreams, ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}) };
}

/**
 * The UPSTREAMS_EVENT payload: `{ provider, models: { [modelId]: Route }, figures? }`, every model of that provider, and
 * from a gateway that gives them (Provimux), its figures.
 */
export function parseUpstreamsEvent(value: unknown): { provider: string; models: Record<string, Route>; figures?: GatewayFigures } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || !value.provider || !isPlainObject(value.models)) return undefined;
	const models: Record<string, Route> = {};
	for (const [id, route] of Object.entries(value.models)) {
		const parsed = parseRoute(route);
		if (parsed) models[id] = parsed;
	}
	const figures = parseGatewayFigures(value.figures);
	return { provider: value.provider, models, ...(figures ? { figures } : {}) };
}

const tokensOf = (limit: unknown): { tokens?: number; atLeast?: boolean } => {
	if (!isPlainObject(limit)) return {};
	const tokens = positive(limit.tokens);
	return tokens === undefined || !Number.isSafeInteger(tokens) ? {} : { tokens, atLeast: limit.at_least === true };
};
const day = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);
const BASES = new Set(["measured_through_provimux", "measured", "documented"]);

/**
 * One entry of a gateway's figures (Provimux's contract 1, `Entry`) as facts: the input window and output limit, the
 * cache lifetime to rely on per profile (`rely_on_s`; null or an unknown basis: none), and the price, where it is
 * charged per token or given for comparison (`per_use`, `reference`) and states its input, output and cache read
 * prices, as Pi's `cost`. A value not known is left out.
 */
export function gatewayEntryOf(value: unknown): GatewayEntry | undefined {
	if (!isPlainObject(value)) return undefined;
	const facts: Facts = {};
	const basis: GatewayEntry["basis"] = {};
	const window = tokensOf(value.input_window);
	if (window.tokens !== undefined) {
		facts.window = window.tokens;
		if (window.atLeast) facts.windowAtLeast = true;
	}
	const output = tokensOf(value.max_output).tokens;
	if (output !== undefined) facts.maxOutput = output;
	const cache = isPlainObject(value.cache) ? value.cache : {};
	for (const tier of ["short", "long"] as const) {
		const lifetime = isPlainObject(cache[tier]) ? cache[tier] : undefined;
		const seconds = atLeastZero(lifetime?.rely_on_s);
		if (!lifetime || seconds === undefined || !BASES.has(lifetime.basis as string)) continue;
		facts[tier] = seconds;
		const date = day(lifetime.date);
		basis[tier] = { basis: lifetime.basis as string, ...(date ? { date } : {}) };
	}
	const price = isPlainObject(value.price) ? value.price : undefined;
	let priced: GatewayEntry["price"];
	if (price && (price.billing === "per_use" || price.billing === "reference")) {
		const input = atLeastZero(price.input);
		const out = atLeastZero(price.output);
		const cacheRead = atLeastZero(price.cache_read);
		// A cache read price not stated is not known, and a refresh is mostly a cache read: no price rather than a free read.
		if (input !== undefined && out !== undefined && cacheRead !== undefined) {
			const writes = (Array.isArray(price.cache_write) ? price.cache_write : []).filter(isPlainObject).filter((item) => atLeastZero(item.price) !== undefined);
			const unstated = writes.find((item) => item.lifetime_s === null || item.lifetime_s === undefined);
			const timed = writes.filter((item) => positive(item.lifetime_s) !== undefined).sort((a, b) => (a.lifetime_s as number) - (b.lifetime_s as number));
			const cost: Cost = { input, output: out, cacheRead, cacheWrite: atLeastZero((unstated ?? timed[0])?.price) ?? 0 };
			const tiers: CostTier[] = [];
			let previous: Omit<CostTier, "inputTokensAbove"> = cost;
			const items = (Array.isArray(price.tiers) ? price.tiers : []).filter(isPlainObject).filter((tier) => Number.isSafeInteger(tier.input_tokens_above)).sort((a, b) => (a.input_tokens_above as number) - (b.input_tokens_above as number));
			for (const tier of items) {
				const next = {
					input: atLeastZero(tier.input) ?? previous.input,
					output: atLeastZero(tier.output) ?? previous.output,
					cacheRead: atLeastZero(tier.cache_read) ?? previous.cacheRead,
					cacheWrite: atLeastZero(tier.cache_write) ?? previous.cacheWrite,
				};
				tiers.push({ inputTokensAbove: tier.input_tokens_above as number, ...next });
				previous = next;
			}
			if (tiers.length > 0) cost.tiers = tiers;
			facts.cost = cost;
			const date = day(price.date);
			priced = { billing: price.billing, ...(typeof price.source === "string" ? { source: price.source } : {}), ...(date ? { date } : {}) };
		}
	}
	return { facts, basis, ...(priced ? { price: priced } : {}) };
}

/**
 * A gateway's figures as its extension tells them (`figures` of UPSTREAMS_EVENT: Provimux's object as it gave it).
 * Entries are keyed by their cleaned id, as the entries upstreams name are. With the state other than `held`, none is
 * used. Undefined when there is none.
 */
export function parseGatewayFigures(value: unknown): GatewayFigures | undefined {
	if (!isPlainObject(value)) return undefined;
	const state = typeof value.state === "string" ? value.state : "unknown";
	const entries: Record<string, GatewayEntry> = {};
	if (state === "held" && isPlainObject(value.entries)) {
		for (const [ref, entry] of Object.entries(value.entries)) {
			const id = cleanEntryId(ref);
			const read = gatewayEntryOf(entry);
			if (id && read) entries[id] = read;
		}
	}
	const version = cleanReportedId(value.dataset_version);
	const generated = typeof value.generated_at === "string" ? day(value.generated_at.slice(0, 10)) : undefined;
	return { state, ...(version ? { datasetVersion: version } : {}), ...(generated ? { generatedAt: generated } : {}), entries };
}

/**
 * The routes saved in cache-keeper-models.json, by this version or an earlier one (0.10.7 saved them as the proxy said
 * them, uncleaned): each pi provider's routes go through the same parser as an UPSTREAMS_EVENT, so what is loaded is
 * cleaned the same way, and a route the parser refuses is not loaded.
 */
function loadRoutes(value: unknown): DataStore["upstreams"] {
	const routes: DataStore["upstreams"] = {};
	if (!isPlainObject(value)) return routes;
	for (const [provider, models] of Object.entries(value)) {
		const parsed = parseUpstreamsEvent({ provider, models });
		if (parsed && Object.keys(parsed.models).length > 0) routes[provider] = parsed.models;
	}
	return routes;
}

/**
 * The ANSWERED_EVENT payload: `{ provider, model, upstreams }`, what served the last request to a proxy model. An empty
 * list (`upstreams: []`, or one with an upstream that can't be read) is kept: it says this answer's route is unknown.
 */
export function parseAnsweredEvent(value: unknown): { provider: string; model: string; upstreams: Upstream[] } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
	const upstreams = parseUpstreams(value.upstreams);
	return upstreams ? { provider: value.provider, model: value.model, upstreams } : undefined;
}

const lifetimeLabel = (seconds: number): string => (seconds % 3600 === 0 ? `${seconds / 3600} h` : seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`);

/** One part of `/cache-keeper`'s `model data from providers.dev:` line: which entry describes the model and what it gave. */
/** What a lifetime from the gateway rests on, in words: "measured through Provimux with a coding agent, 2026-11-07". */
const BASIS_WORDS: Record<string, string> = {
	measured_through_provimux: "measured through Provimux with a coding agent",
	measured: "measured",
	documented: "documented, not measured",
};

/** "no data for openrouter/anthropic/claude-fable-5.2": what the gateway named, where it has no values for it. */
export function namedText(entries: Array<string | null>): string {
	if (entries.every((entry) => entry === null)) return "no data: Provimux has not named a providers.dev entry for it";
	return `no data for ${entries.map((entry) => (entry === null ? "an answer without an entry" : shownEntry(entry))).join(" or ")}`;
}

/** A token count as the footer writes it: "272k", "1.5M". */
export const tokenCount = (count: number) => (count >= 1_000_000 ? `${Number((count / 1_000_000).toFixed(1))}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count));

/** `rates`: for entries the gateway named, the price at the current context, as the footer states it (its tier included). */
export function describeFound(found: Found, rates?: { input: number; output: number; above?: number }): string {
	// Entries the gateway named and has no values for: said, with nothing guessed.
	if (found.named && found.refs.length === 0) return `${namedText(found.named.entries)}${found.named.entries.some((entry) => entry !== null) ? " (Provimux holds no providers.dev figures for it)" : ""}`;
	// The line's label names providers.dev: "none" is its.
	if (found.refs.length === 0) return "none for this model";
	const { facts } = found;
	// From the gateway: what each lifetime rests on, where there is one entry.
	const one = found.named && found.refs.length === 1 ? found.named.figures?.entries[found.refs[0]] : undefined;
	const rests = (tier: "short" | "long") => {
		const said = one?.basis[tier];
		return said ? ` (${BASIS_WORDS[said.basis] ?? said.basis}${said.date ? `, ${said.date}` : ""})` : "";
	};
	const parts = [
		facts.window === undefined ? undefined : `window ${facts.windowAtLeast ? "at least " : ""}${facts.window.toLocaleString("en-US")}`,
		...(["short", "long"] as const).map((tier) => (facts[tier] === undefined ? undefined : facts[tier] === 0 ? `no safe ${tier} cache lifetime${rests(tier)}` : `${tier} cache ${lifetimeLabel(facts[tier])}${rests(tier)}`)),
		facts.cost ? `price ${found.named && rates ? `$${rates.input}/$${rates.output} per million${rates.above === undefined ? "" : ` above ${tokenCount(rates.above)}`}` : `$${facts.cost.input}/$${facts.cost.output} per million`}${facts.priceFrom !== undefined && !one?.price ? ` (the API list price of ${shownEntry(facts.priceFrom)}, from providers.dev's data; this account is not billed per token)` : one?.price?.billing === "reference" ? " (the API list price; this account is not billed per token)" : ""}` : undefined,
	].filter((part) => part !== undefined);
	if (found.named) {
		const dataset = found.named.figures?.datasetVersion;
		const from = `Provimux's copy of providers.dev's data${dataset ? `, dataset ${dataset.slice(0, 8)}${found.named.figures?.generatedAt ? ` of ${found.named.figures.generatedAt}` : ""}` : ""}`;
		const unsure = found.unsure.length > 0 ? `; not used: ${found.unsure.map((field) => FIELD_LABELS[field]).join(", ")} (the entries that may answer differ)` : "";
		const assumed = found.assumed.length > 0 ? `; ${found.assumed.map((field) => FIELD_LABELS[field]).join(", ")}: the smallest of the entries that may answer` : "";
		return `${found.refs.map((ref) => shownEntry(ref)).join(" or ")} (${from}): ${parts.length > 0 ? parts.join(", ") : "nothing sure"}${assumed}${unsure}`;
	}
	const unsure = found.unsure.length > 0 ? `; not used: ${found.unsure.map((field) => FIELD_LABELS[field]).join(", ")} (it depends on whether a subscription login or an API key serves the model, which is not known)` : "";
	const assumed = found.assumed.length > 0 ? `; ${found.assumed.map((field) => FIELD_LABELS[field]).join(", ")}: the smaller of the login's and the API key's, because which one serves the model is not known` : "";
	return `${found.refs.join(" or ")}: ${parts.length > 0 ? parts.join(", ") : "nothing sure"}${assumed}${unsure}`;
}
