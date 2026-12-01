/**
 * providers.dev's rules for reading its data, R1 to R8 of "Reading the data as a client"
 * (https://providers.dev/docs/api/#reading), as code, over providers.dev's API answers and nothing else. It is the
 * reference reader of providers.dev (`src/core/reading.ts` of its repository) with the same shapes, so that this
 * extension gives the values providers.dev's own reader gives: the worked examples it publishes
 * (https://providers.dev/reading-examples.json, tests/fixtures/reading-examples.json) are its tests. Every value this
 * extension shows, writes into models.json or acts on is read here (shown.ts), and nowhere else.
 *
 * It looks up and chooses, and does nothing else: it never multiplies a rate, takes a value from another entry or
 * another source, fills a blank or matches a name. Unknown is null. It reads no file and fetches nothing.
 */

/** A request, as far as the rules read it. */
export interface Situation {
  /** The request's input tokens, cached ones included (R3). */
  input_tokens: number;
  /** The cache lifetime the client's request carries, as a value of the entry's cache.retention control ("5m", "1h"); null = none (R5). */
  lifetime: string | null;
  /** The service tier the request names ("priority", "fast"); null = none. */
  service_tier: string | null;
  /** The instant of the request, ISO 8601 in UTC (R4). */
  at: string;
}

/** One account behind a gateway's model, in the order the gateway tries them. */
export interface GatewayAccount {
  access: "login" | "key";
  /** The entries this account's answers named, newest first. */
  answered: string[];
  /** The entry the gateway states it expects for the model on this account, where its routing leaves no doubt (D2); null = none. */
  expected: string | null;
  /**
   * What the gateway adds to a request on this account, by control id: { "cache.retention": "1h" }; {}: nothing.
   * null: unknown, so the lifetime asked for is unknown (R5).
   */
  adds: Record<string, string> | null;
}

/** How a model is reached. */
export type Route =
  | { kind: "pi_key" | "pi_login"; pi_provider: string; pi_model: string }
  | { kind: "provimux"; model: string; accounts: GatewayAccount[] };

/** The answers of providers.dev a client holds: /api/v1/meta's data, every summary of the providers it reads, their listings with models, /api/v1/pi-providers. */
export interface Dataset {
  meta: unknown;
  summaries: unknown[];
  listings: unknown[];
  pi_providers: unknown[];
}

export interface PriceValues {
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
}

/** The values for one route in one situation. null = unknown. */
export interface Values {
  /** The entries the route reaches, as refs: one, several (R8), or none. */
  entries: string[];
  access: "subscription" | "api" | null;
  billing: "per_use" | "reference" | "not_applicable" | "unknown" | null;
  price_from: string | null;
  /** US dollars per million tokens, in effect for the situation: the entry's own price fields; with billing reference, the API list price of price_from. */
  price: PriceValues;
  /** Tokens of input a request can carry. */
  window: number | null;
  max_output: number | null;
  /** Seconds the cache can be relied on, for the lifetime the situation asks for. */
  lifetime_s: number | null;
  /** What a client sends to ask for the long lifetime; null = it asks for none. */
  long_retention: { value: string } | null;
  reasoning_levels: string[] | null;
  input_kinds: string[] | null;
  /** The values taken from the provider's listing, not from a safe value (R7). */
  from_listing: Array<"window" | "max_output">;
}

/** The client id providers.dev's measurements give Pi with pi-provimux, through Provimux (R6). */
export const PROVIMUX_READER_CLIENT = "agent+cliproxyapi";

export interface ReaderOptions {
  /**
   * The reader's own client, as the measured items of cache_lifetime.lifetimes name it, for R6. Default: on a Provimux
   * route Pi with pi-provimux through Provimux; on Pi's own routes none (no proxy, so the safe value).
   */
  client?: string | null;
}

// ---- the answers' shapes, as far as the rules read them

interface Rate { meter: string; lifetime_s: number | null; lifetime_value: string | null; amount: number; currency: string | null; unit: { name: string; quantity: number | null } | null }
interface WriteLifetime { lifetime_s: number | null; lifetime_value: string | null; price: number }
interface Tier { input_tokens_above: number; input: number | null; output: number | null; cache_read: number | null; cache_write: number | null; cache_write_lifetimes?: WriteLifetime[] }
interface Change { at: string; rates: Rate[]; tiers?: Tier[] }
interface ServiceTierPrice { value: string; rates: Rate[]; tiers: Tier[]; next_change: Change | null }
interface PriceAtPublication { rates: Rate[]; next_change: Change | null; tiers?: Tier[]; service_tiers?: ServiceTierPrice[] }
interface Option { value: unknown; attributes: Record<string, unknown> | null; when: unknown }
interface Control { id: string; support: string; options: Option[] | null; default: { value: unknown } | null; conditions: string[] }
interface LifetimeItem { retention_profile: "short" | "long"; basis: "measured" | "documented"; client: string | null; lifetime_s: number }
interface Statement { source: string; withheld?: boolean; input?: number | null; output?: number | null; cache_read?: number | null; cache_write?: number | null; cache_write_lifetimes?: WriteLifetime[]; tiers: Tier[] | null }
interface SafePrice { source: string | null; sources: Statement[] }
/** pricing.introductory (1.21.0): the rates are the list price from list_from; before it the introductory text price applies (R4). */
interface Introductory { list_from: string; until: string; price_in: number | null; price_out: number | null }
interface Summary {
  ref: string;
  provider: string;
  model: string;
  access: string;
  price_from: string | null;
  /** introductory is absent from a copy older than 1.21.0: read as null. */
  pricing: { billing: Values["billing"]; introductory?: Introductory | null };
  price_at_publication: PriceAtPublication;
  safe: {
    input_window: { value: number | null };
    max_output: { value: number | null };
    cache_short: { value: number | null };
    cache_long: { value: number | null };
    price: SafePrice;
  };
  cache_lifetime: { lifetimes: LifetimeItem[] };
  request_controls: { items: Control[] };
  pi: { ref: string } | null;
}
interface ListingRow {
  id: string;
  entry: { provider: string; model: string } | null;
  context_window: number | null;
  max_input: number | null;
  max_output: number | null;
  input_modalities: string[] | null;
  reasoning: { supported: boolean | null; levels: string[] | null } | null;
}
interface Listing { provider: string; models: ListingRow[] | null }
interface PiWay { providers: string[] }
interface PiProvider { pi_provider: string; api_key: PiWay | null; login: PiWay | null }

interface Index {
  byRef: Map<string, Summary>;
  byProvider: Map<string, Summary[]>;
  listings: Map<string, Listing>;
  pi: Map<string, PiProvider>;
}

const indexes = new WeakMap<Dataset, Index>();

function indexOf(data: Dataset): Index {
  const held = indexes.get(data);
  if (held) return held;
  const ix: Index = { byRef: new Map(), byProvider: new Map(), listings: new Map(), pi: new Map() };
  for (const one of data.summaries as Summary[]) {
    ix.byRef.set(one.ref, one);
    const list = ix.byProvider.get(one.provider) ?? [];
    list.push(one);
    ix.byProvider.set(one.provider, list);
  }
  for (const one of data.listings as Listing[]) ix.listings.set(one.provider, one);
  for (const one of data.pi_providers as PiProvider[]) ix.pi.set(one.pi_provider, one);
  indexes.set(data, ix);
  return ix;
}

/** A ref split at its first slash: provider ids never hold one. */
export function splitRef(ref: string): { provider: string; model: string } | null {
  const slash = ref.indexOf("/");
  return slash > 0 && slash < ref.length - 1 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : null;
}

/** A candidate entry of a route: its ref, its summary where there is one, and its listing row (R7, rows 19 and 20). */
interface Member { ref: string; summary: Summary | null; row: ListingRow | null; adds: Record<string, string> | null }

function listingRow(ix: Index, provider: string, model: string): ListingRow | null {
  const rows = ix.listings.get(provider)?.models ?? [];
  return rows.find((row) => row.entry?.provider === provider && row.entry.model === model) ?? rows.find((row) => row.id === model) ?? null;
}

/** R1: the entries of a Pi model on one of Pi's own providers. */
function piMembers(ix: Index, route: Extract<Route, { kind: "pi_key" | "pi_login" }>): Member[] {
  const provider = ix.pi.get(route.pi_provider);
  const way = route.kind === "pi_key" ? provider?.api_key : provider?.login;
  if (!way) return [];
  const piRef = `${route.pi_provider}/${route.pi_model}`;
  const members: Member[] = [];
  for (const id of way.providers) {
    const at = ix.byProvider.get(id) ?? [];
    const summary = at.find((one) => one.pi?.ref === piRef) ?? at.find((one) => one.model === route.pi_model);
    if (summary) members.push({ ref: summary.ref, summary, row: listingRow(ix, id, summary.model), adds: {} });
  }
  // No entry: the listing's row of the model gives its limits (R7), on each provider that lists it.
  if (members.length > 0) return members;
  return way.providers.flatMap((id) => {
    const row = listingRow(ix, id, route.pi_model);
    return row ? [{ ref: `${id}/${route.pi_model}`, summary: null, row, adds: {} }] : [];
  });
}

/**
 * R2: the entries of a model behind a gateway, exactly as the gateway names them: for each account it may try, the
 * entries its answers named, else the entry it expects (D2). A gateway that names none: no entry (D3). An account that
 * names none, beside one that names an entry, is a candidate of which nothing is known: R8 then knows no smallest limit
 * and no dearest price, so every value is unknown (it may be the account that answers). One member per account and
 * entry: an entry two accounts name is a candidate on each, with that account's adds, since what the gateway adds
 * there changes the lifetime asked and its write price (R5), and R8 combines over every account.
 */
function gatewayMembers(ix: Index, route: Extract<Route, { kind: "provimux" }>): Member[] {
  const members: Member[] = [];
  for (const account of route.accounts) {
    const named = account.answered.length > 0 ? account.answered : account.expected ? [account.expected] : [];
    if (named.length === 0) {
      members.push({ ref: "", summary: null, row: null, adds: account.adds });
      continue;
    }
    for (const ref of new Set(named)) {
      const summary = ix.byRef.get(ref) ?? null;
      const split = splitRef(ref);
      const row = split ? listingRow(ix, split.provider, split.model) : null;
      members.push({ ref, summary, row, adds: account.adds });
    }
  }
  return members;
}

const isUsdPerMillion = (rate: Rate) => rate.currency === "USD" && rate.unit?.name === "token" && rate.unit.quantity === 1_000_000;
const keyed = (rate: { lifetime_s: number | null; lifetime_value: string | null }) => rate.lifetime_s !== null || rate.lifetime_value !== null;

/** The lifetime a request asks for (R5): its value, and what the entry's control says it is. */
interface Asked {
  /** The value; null = none known. */
  value: string | null;
  /** False where a value is known and no option of the control names it: it selects nothing. */
  selected: boolean;
  retention_s: number | null;
  profile: "short" | "long" | null;
}

function retentionControl(summary: Summary | undefined): Control | undefined {
  return summary?.request_controls?.items.find((item) => item.id === "cache.retention");
}

/**
 * R5. The value a request carries when it reaches the provider: the one the gateway states it adds, else the client's;
 * else the default of the entry's control. The option with that value gives retention_s and profile. No value: the
 * short profile, with no lifetime in seconds. Where the gateway states that what it adds is unknown (`adds` null), the
 * value the request carries is unknown: no lifetime and no write price, whatever the client sent. `summary` is an
 * entry's summary as the API gives it; with none, no control names a value.
 */
export function askedLifetime(summary: unknown, situation: Pick<Situation, "lifetime">, adds: Record<string, string> | null = {}): Asked {
  if (adds === null) return { value: null, selected: false, retention_s: null, profile: null };
  const control = retentionControl(summary as Summary | undefined);
  const fromDefault = control?.default && control.default.value !== null && control.default.value !== undefined ? String(control.default.value) : null;
  const value = adds["cache.retention"] ?? situation.lifetime ?? fromDefault;
  if (value === null) return { value: null, selected: true, retention_s: null, profile: "short" };
  // An option whose value is null is what a request sends when it names none: no value selects it.
  const option = (control?.options ?? []).find((one) => one.value !== null && String(one.value) === value);
  if (!option) return { value, selected: false, retention_s: null, profile: null };
  const seconds = option.attributes?.retention_s;
  const profile = option.attributes?.profile;
  return {
    value,
    selected: true,
    retention_s: typeof seconds === "number" ? seconds : null,
    profile: profile === "short" || profile === "long" ? profile : null,
  };
}

/** The cache-write price among rates keyed by lifetime and one not keyed, for the lifetime asked (R5). */
function writePrice(asked: Asked, keyedRates: WriteLifetime[], unkeyed: number | null): number | null {
  if (!asked.selected) return null;
  if (asked.value === null) {
    if (unkeyed !== null) return unkeyed;
    const timed = keyedRates.filter((one) => one.lifetime_s !== null).sort((a, b) => (a.lifetime_s as number) - (b.lifetime_s as number));
    return timed[0]?.price ?? null;
  }
  const hit = keyedRates.find((one) => (asked.retention_s !== null && one.lifetime_s === asked.retention_s) || one.lifetime_value === asked.value);
  if (hit) return hit.price;
  // A write not keyed by any lifetime is the price of every lifetime; keyed by others only, this one has none.
  return keyedRates.length === 0 ? unkeyed : null;
}

const NO_PRICE: PriceValues = { input: null, output: null, cache_read: null, cache_write: null };

/** The tiers by size in effect: price_at_publication's where it carries them, else those of the safe price's statement. */
function tiersOf(summary: Summary, held: Tier[] | undefined): { tiers: Tier[]; filled: boolean } {
  if (Array.isArray(held)) return { tiers: held, filled: true };
  const statement = summary.safe.price.sources.find((one) => one.source === summary.safe.price.source);
  return { tiers: statement?.tiers ?? [], filled: false };
}

/** R3: the tier with the largest input_tokens_above the request is above; a part a tier leaves null keeps the rate below it. */
function tiered(price: PriceValues, tiers: Tier[], situation: Situation, asked: Asked): PriceValues {
  const out = { ...price };
  for (const tier of [...tiers].sort((a, b) => a.input_tokens_above - b.input_tokens_above)) {
    if (!(situation.input_tokens > tier.input_tokens_above)) break;
    out.input = tier.input ?? out.input;
    out.output = tier.output ?? out.output;
    out.cache_read = tier.cache_read ?? out.cache_read;
    const lifetimes = tier.cache_write_lifetimes ?? [];
    if (lifetimes.length > 0 || tier.cache_write !== null) out.cache_write = writePrice(asked, lifetimes, tier.cache_write);
  }
  return out;
}

/**
 * R4, before an introductory price's list_from: pricing.introductory states the text input and output price only, so
 * those are its price_in and price_out, and the cache-read and cache-write prices are unknown (the published ones are
 * the list price's). A request above a tier's size, or that names a service tier, has no introductory price stated:
 * its whole price is unknown. Null where the situation is on or after list_from, or there is no introductory price.
 */
function introductoryOf(summary: Summary, situation: Situation): PriceValues | null {
  const intro = summary.pricing.introductory ?? null;
  if (!intro || !(Date.parse(situation.at) < Date.parse(`${intro.list_from}T00:00:00Z`))) return null;
  if (situation.service_tier !== null) return NO_PRICE;
  const tiers = tiersOf(summary, summary.price_at_publication.tiers).tiers;
  if (tiers.some((tier) => situation.input_tokens > tier.input_tokens_above)) return NO_PRICE;
  return { input: intro.price_in, output: intro.price_out, cache_read: null, cache_write: null };
}

/**
 * R3, R4, R5 and rows 9 and 10: the price of one entry for the situation, from its own price fields. On a subscription
 * entry with billing reference they hold the API list price of price_from (row 10); billing not_applicable: no price.
 */
function priceOf(summary: Summary, situation: Situation, asked: Asked): PriceValues {
  if (summary.pricing.billing === "not_applicable") return NO_PRICE;
  // R4: before list_from the introductory price applies, not the list price the fields hold.
  const introductory = introductoryOf(summary, situation);
  if (introductory) return introductory;
  const pap = summary.price_at_publication;
  let rates: Rate[];
  let tierList: Tier[] | undefined;
  let change: Change | null;
  if (situation.service_tier !== null) {
    // Row 9: a service tier's own price, never the base price or another tier's. Where none is published, unknown.
    const tier = (pap.service_tiers ?? []).find((one) => one.value === situation.service_tier);
    if (!tier) return NO_PRICE;
    ({ rates, tiers: tierList, next_change: change } = tier);
  } else {
    ({ rates, tiers: tierList, next_change: change } = pap);
  }
  // R4: a copy held at or after the next change reads the rates from then.
  if (change && Date.parse(situation.at) >= Date.parse(change.at)) {
    rates = change.rates;
    if (Array.isArray(change.tiers)) tierList = change.tiers;
  }
  const text = rates.filter(isUsdPerMillion);
  const base = (meter: string) => text.find((rate) => rate.meter === meter && !keyed(rate))?.amount ?? null;
  const writes = text.filter((rate) => rate.meter === "text.cache_write" && keyed(rate)).map((rate) => ({ lifetime_s: rate.lifetime_s, lifetime_value: rate.lifetime_value, price: rate.amount }));
  const price: PriceValues = {
    input: base("text.input"),
    output: base("text.output"),
    cache_read: base("text.cache_read"),
    cache_write: writePrice(asked, writes, base("text.cache_write")),
  };
  // R3: where price_at_publication carries tiers every part is filled; the statement's leave a part null.
  return tiered(price, tiersOf(summary, tierList).tiers, situation, asked);
}

/** R5 and R6: the seconds to rely on for the profile asked. */
function lifetimeOf(summary: Summary, asked: Asked, client: string | null): number | null {
  if (!asked.selected || asked.profile === null) return null;
  if (client) {
    const own = summary.cache_lifetime.lifetimes.filter((item) => item.basis === "measured" && item.retention_profile === asked.profile && item.client === client);
    if (own.length > 0) return Math.min(...own.map((item) => item.lifetime_s));
  }
  return (asked.profile === "short" ? summary.safe.cache_short : summary.safe.cache_long).value;
}

/** Row 15: the long option a client sends, where the control states it for every request. */
function longRetention(summary: Summary): { value: string } | null {
  const control = retentionControl(summary);
  if (!control || control.support !== "supported" || control.conditions.length > 0) return null;
  const option = (control.options ?? []).find((one) => one.attributes?.profile === "long" && (one.when === null || one.when === undefined));
  return option ? { value: String(option.value) } : null;
}

const ACCESS = new Set(["subscription", "api"]);

/** The values of one candidate entry. */
function memberValues(member: Member, situation: Situation, client: string | null): Values {
  const { summary, row } = member;
  const fromListing: Values["from_listing"] = [];
  const listedWindow = row ? (row.max_input ?? row.context_window) : null;
  let window = summary?.safe.input_window.value ?? null;
  if (window === null && listedWindow !== null) {
    window = listedWindow;
    fromListing.push("window");
  }
  let maxOutput = summary?.safe.max_output.value ?? null;
  if (maxOutput === null && row?.max_output != null) {
    maxOutput = row.max_output;
    fromListing.push("max_output");
  }
  const reasoning = row?.reasoning ?? null;
  const values: Values = {
    // A ref with no summary is no entry: only its listing row can give a limit.
    entries: summary ? [member.ref] : [],
    access: null,
    billing: null,
    price_from: null,
    price: NO_PRICE,
    window,
    max_output: maxOutput,
    lifetime_s: null,
    long_retention: null,
    reasoning_levels: reasoning === null ? null : reasoning.supported === false ? [] : (reasoning.levels ?? null),
    input_kinds: row?.input_modalities ?? null,
    from_listing: fromListing,
  };
  if (!summary) return values;
  const asked = askedLifetime(summary, situation, member.adds);
  return {
    ...values,
    access: ACCESS.has(summary.access) ? (summary.access as Values["access"]) : null,
    billing: summary.pricing.billing,
    price_from: summary.price_from,
    price: priceOf(summary, situation, asked),
    lifetime_s: lifetimeOf(summary, asked, client),
    long_retention: longRetention(summary),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Plain character order. */
const byRef = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The smallest number any states; unknown where one states none. */
function smallest(values: Array<number | null>): number | null {
  return values.some((value) => value === null) ? null : Math.min(...(values as number[]));
}

/** What every candidate states alike; unknown where two differ. */
function agreed<T>(values: T[]): T | null {
  const [first] = values;
  return first !== undefined && values.every((value) => same(value, first)) ? first : null;
}

/**
 * R8: several entries, and it is not known which serves. A limit or a lifetime is the smallest any states, unknown
 * where one states none. The price is the whole price of the one entry with the highest input price in effect (then
 * the highest output price, then the first ref in character order, then, for one entry two accounts name, the highest
 * cache-write price, an unknown one first: what one account adds may ask a dearer lifetime), unknown where one has
 * none; its billing and price_from go with it. Anything else is what they all state, unknown where two differ.
 */
function combine(all: Values[]): Values {
  const priced = all.every((one) => one.price.input !== null);
  const dearest = priced
    ? [...all].sort((a, b) => (b.price.input as number) - (a.price.input as number) || (b.price.output ?? -1) - (a.price.output ?? -1) || byRef(a.entries[0] ?? "", b.entries[0] ?? "") || dearerWrite(a.price.cache_write, b.price.cache_write))[0]
    : undefined;
  return {
    // An entry two accounts name is listed once.
    entries: [...new Set(all.flatMap((one) => one.entries))],
    access: agreed(all.map((one) => one.access)),
    billing: dearest ? dearest.billing : null,
    price_from: dearest ? dearest.price_from : null,
    price: dearest ? dearest.price : NO_PRICE,
    window: smallest(all.map((one) => one.window)),
    max_output: smallest(all.map((one) => one.max_output)),
    lifetime_s: smallest(all.map((one) => one.lifetime_s)),
    long_retention: agreed(all.map((one) => one.long_retention)),
    reasoning_levels: agreed(all.map((one) => one.reasoning_levels)),
    input_kinds: agreed(all.map((one) => one.input_kinds)),
    from_listing: [...new Set(all.flatMap((one) => one.from_listing))].sort() as Values["from_listing"],
  };
}

/**
 * R8's last tie-break, for one entry two accounts name: the higher cache-write price first, and an unknown one before
 * any (what the gateway adds there is unknown, so the write could cost any price).
 */
function dearerWrite(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return b - a;
}

/** The values for nothing known: no entry, every value unknown. */
export const UNKNOWN: Values = {
  entries: [],
  access: null,
  billing: null,
  price_from: null,
  price: NO_PRICE,
  window: null,
  max_output: null,
  lifetime_s: null,
  long_retention: null,
  reasoning_levels: null,
  input_kinds: null,
  from_listing: [],
};

/** The entries a route reaches (R1, R2), as refs: an account that names none adds none. */
export function entriesOf(data: Dataset, route: Route): string[] {
  const ix = indexOf(data);
  return (route.kind === "provimux" ? gatewayMembers(ix, route) : piMembers(ix, route))
    .map((one) => one.ref)
    .filter((ref, at, refs) => ref !== "" && refs.indexOf(ref) === at);
}

/** The values of section 1 for one route in one situation, by R1 to R8. */
export function read(data: Dataset, route: Route, situation: Situation, options: ReaderOptions = {}): Values {
  const ix = indexOf(data);
  const members = route.kind === "provimux" ? gatewayMembers(ix, route) : piMembers(ix, route);
  if (members.length === 0) return { ...UNKNOWN, price: { ...NO_PRICE } };
  const client = options.client !== undefined ? options.client : route.kind === "provimux" ? PROVIMUX_READER_CLIENT : null;
  const all = members.map((member) => memberValues(member, situation, client));
  const [one] = all;
  return all.length === 1 && one ? one : combine(all);
}
