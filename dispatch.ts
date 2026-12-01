/**
 * The one gate every paid action of this extension passes immediately before it is sent: a keep-warm refresh, and a
 * summary request (compacting before expiry, when full, Pi's /compact through the cached path, the fallback compaction
 * model). It is a pure function of what the caller read fresh at that moment: the model-data setting (in memory and on
 * disk, latched), the route that will serve (its entry and the gateway's account marker), what the period rests on, the
 * request's size and the lifetime its answer showed. It returns a priced quote, or why not.
 *
 * The quote is what every text says the request rests on: the entry, the account marker, the price tier for the
 * request's size (R3), the lifetime (R5), the four prices, the size. Any part unknown, no quote: the action is Pi's. What
 * a call cost afterwards is the ledger's (`estimate`), display only, from its own reported usage.
 */
import { askedLifetime, type Dataset, type Route, type Situation } from "./reading.ts";
import { accountsRoute, namesOf, optionValue, priceSizes, shownValues, withoutAdds } from "./shown.ts";

export type PaidKind = "refresh" | "summary";

/** What an answer's write showed of the lifetime its request reached the provider with (lifetime-evidence.ts). */
export type WriteEvidence = "hour" | "five minutes" | "both" | "no breakdown" | "nothing" | undefined;

/** One account a gateway lists for the model, as pi-provimux tells it (model-upstreams `accounts`). */
export interface ListedAccount {
	account?: string;
	/** The gateway's priority of the account: the highest free one is tried first, accounts sharing it take turns. */
	priority?: number;
	subscription?: boolean;
	answered: string[];
	expected: string | null;
	adds: Record<string, string>;
}

/** A model behind a gateway: every account it lists, and the latest real answer's account (its marker) and entry. */
export interface GatewayServing {
	model: string;
	rows: readonly ListedAccount[] | undefined;
	answer: { marker: string | null; entry: string | null } | undefined;
}

export interface DispatchInput {
	kind: PaidKind;
	/** Model data on, as read in memory and on disk now, and not seen off since the session started (the latch). */
	modelDataOn: boolean;
	/** providers.dev's answers, as held now. */
	data: Dataset;
	/** The route that will serve the request, for a model of one of Pi's own providers. */
	route: Route;
	/** The account that will serve, by marker, for a model of Pi's own providers: none. */
	marker: string | null;
	/**
	 * A model behind a gateway: the accounts it lists and the latest answer. Given, the gate decides which account serves
	 * from them (and `route` and `marker` are not read): paid actions only where the answering account is the sole one at
	 * the top priority, and the latest real answer came from it, by its marker.
	 */
	gateway?: GatewayServing;
	/** What the paid action rests on (a refresh: the period's answer): a change of entry or marker since then is a refusal. */
	expected?: { entry: string; marker: string | null };
	/** The request's input tokens, cached ones included: its own size (R3). */
	size: number;
	/** The lifetime value the request carries, as sent (R5); null: none. */
	carried: string | null;
	/** The latest answer's write, all of it in one cache: the lifetime its request was on (R5, evidence first). */
	evidence: WriteEvidence;
	/** The service tier the request names; null: none. */
	serviceTier: string | null;
	/** The instant of the request (R4), ISO 8601. */
	at: string;
	/**
	 * A refresh's limit in its idle period, none of it in money: the refreshes sent so far and how many one cache miss pays
	 * for at the period's start quote (`refreshLimit`), and the cache-write tokens they reported against a tenth of the
	 * context (`writeLimit`).
	 */
	budget?: WarmLimit;
}

/** A refresh's limit in its idle period (see DispatchInput.budget). */
export interface WarmLimit {
	refreshes: number;
	refreshLimit: number;
	written: number;
	writeLimit: number;
}

/**
 * How close under a published price-tier boundary a request's size may be (a share of the boundary): within it, a
 * refresh is refused (the few tokens a re-sent request adds could take it over), and a summary needs a complete price in
 * the next tier too. 1%: 2,720 tokens under 272,000.
 */
export const TIER_MARGIN = 0.01;

/** A priced quote: what the request costs, per million tokens, and what it rests on. */
export interface Quote {
	kind: PaidKind;
	entry: string;
	marker: string | null;
	/** The price tier the size falls in: the size it is above (null: the base price), and the next one (null: none). */
	tier: { above: number | null; below: number | null };
	/** The lifetime the request reached the provider with, and how long it lasts (null: not published; a summary needs none). */
	lifetime: { value: string | null; seconds: number | null };
	price: { input: number; output: number; cache_read: number; cache_write: number };
	size: number;
	window: number;
	max_output: number;
	/** A refresh: what it is expected to cost (the size read from the cache, one output token). */
	expected: number;
}

/** Only mayDispatch makes one: a quote the gate approved. The send wrappers take nothing else. */
declare const APPROVED: unique symbol;
export type Approved = Quote & { readonly [APPROVED]: true };

export type Verdict =
	| { ok: true; quote: Approved }
	/** `halt`: paid actions end until the next real answer (every refusal but the budget, which ends the warming only). */
	| { ok: false; reason: string; halt: boolean };

export const REFUSED = {
	modelDataOff: "model data from providers.dev is off (or was turned off in this session), so this extension takes no paid action; it is left to Pi",
	noEntry: "no providers.dev entry serves the request",
	severalAccounts: "more than one account can serve the request, so its price is not known before it leaves",
	severalEntries: "more than one providers.dev entry may serve the request, so its price is not known before it leaves",
	routeChanged: "the route changed since the answer this rests on",
	lifetime: "providers.dev publishes no cache lifetime for this request",
	window: "the model's context window is unknown (providers.dev publishes none for it)",
	output: "the model's output limit is unknown (providers.dev publishes none for it)",
	price: "providers.dev publishes no complete price for this request (input, output, cache read, and the cache write for its lifetime)",
	budget: "another refresh would pass the idle period's limit: as many refreshes as one cache miss pays for at the period's quote, or a tenth of the context written by refreshes",
	lifetimeZero: "providers.dev publishes a cache lifetime of 0 seconds for this request, so there is no cache to keep warm",
	nearTier: `the request's size is within ${TIER_MARGIN * 100}% under a price tier boundary, so the tier it is billed in is not known before it leaves`,
	nextTier: `the request's size is within ${TIER_MARGIN * 100}% under a price tier boundary, and providers.dev publishes no complete price in the tier above it`,
	noAnswerEntry: "the latest answer named its account but no providers.dev entry, so its price is not known",
	noRows: "the gateway lists no accounts for the model, so which account serves a request is not known",
	priority: "the gateway gives no priority for an account of the model, so which account serves a request is not known",
	noMarker: "the latest answer named no account (no marker), so which account serves a request is not known",
	unlisted: "the account that answered is not among those the gateway lists for the model",
	pool: "more than one account shares the top priority (a pool), so which one serves a request, and its price, is not known before it leaves",
	fallback:
		"through a gateway with a fallback account, at most one refresh or summary can be served by the fallback (for example a paid API key while your subscription is exhausted). It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message",
} as const;

/** The latest answer's account, where paid actions may rest on it (the sole one at the top priority); else why not. */
function topAccount(serving: GatewayServing): { reason: string } | { row: ListedAccount } {
	const rows = serving.rows ?? [];
	if (rows.length === 0) return { reason: REFUSED.noRows };
	if (rows.some((row) => typeof row.priority !== "number" || !Number.isFinite(row.priority))) return { reason: REFUSED.priority };
	const marker = serving.answer?.marker;
	if (!marker) return { reason: REFUSED.noMarker };
	const own = rows.filter((row) => row.account === marker);
	if (own.length !== 1) return { reason: REFUSED.unlisted };
	const top = Math.max(...rows.map((row) => row.priority as number));
	const atTop = rows.filter((row) => row.priority === top);
	if (atTop.length > 1) return { reason: REFUSED.pool };
	if (atTop[0] !== own[0]) return { reason: `the latest answer came from a fallback account (${marker}), not the one at the top priority; ${REFUSED.fallback}` };
	return { row: own[0] as ListedAccount };
}

/** The route of one listed account, priced at the entry the answer named on it (else the entries it names). */
function accountRoute(serving: GatewayServing, row: ListedAccount): Route {
	const entry = serving.answer?.entry;
	return accountsRoute({ id: serving.model }, [{ ...row, answered: entry ? [entry] : namesOf(row) }]);
}

const PER_MILLION = 1_000_000;

/**
 * The lifetime a request reached the provider with (R5), one function for warming, compaction and booking: the
 * answer's whole write in one cache first (its option's value, the gateway's additions then known to be in it), else
 * the request's own value with what the gateway adds (the reader's R5), else the entry's default.
 */
export function requestLifetime(data: Dataset, route: Route, evidence: WriteEvidence, carried: string | null): { route: Route; lifetime: string | null } {
	const profile = evidence === "hour" ? "long" : evidence === "five minutes" ? "short" : undefined;
	const shown = profile ? optionValue(data, route, profile) : null;
	if (profile && shown) return { route: withoutAdds(route), lifetime: shown };
	return { route, lifetime: carried };
}

/** The price tier a size falls in, among the sizes a route's entries publish a price at. */
export function tierOf(sizes: readonly number[], size: number): Quote["tier"] {
	let above: number | null = null;
	let below: number | null = null;
	for (const one of [...sizes].sort((a, b) => a - b)) {
		if (size > one) above = one;
		else if (below === null) below = one;
	}
	return { above, below };
}

/** Whether a size falls in a quote's tier. */
export const inTier = (tier: Quote["tier"], size: number): boolean => (tier.above === null || size > tier.above) && (tier.below === null || size <= tier.below);

/** The gate. Pure: the same input, the same verdict. */
export function mayDispatch(input: DispatchInput): Verdict {
	return gate(input);
}

/**
 * The route that serves a request and its account marker, as the gate decides it, else why not. Through a gateway, which
 * account serves is decided from the listed rows and the latest answer, never from a route narrowed beforehand; a
 * gateway's route without its listing (before pi-provimux sent it, or on a resume before it came) is refused.
 * `anyAccount`: the answering account, whichever it is (pricing what was answered, not deciding what may be sent).
 */
function servingOf(input: DispatchInput, anyAccount: boolean): { reason: string } | { route: Route; marker: string | null } {
	if (input.gateway) {
		const rows = input.gateway.rows ?? [];
		const answer = input.gateway.answer;
		const own = rows.filter((row) => row.account !== undefined && row.account === answer?.marker);
		const found = anyAccount ? (own.length === 1 ? { row: own[0] as ListedAccount } : { reason: REFUSED.unlisted }) : topAccount(input.gateway);
		if ("reason" in found) return found;
		// The answer named its account but no entry: never priced at the entry the row expects.
		if (!answer?.entry) return { reason: REFUSED.noAnswerEntry };
		return { route: accountRoute(input.gateway, found.row), marker: found.row.account ?? null };
	}
	// A gateway's route is priced only from its listing.
	if (input.route.kind === "provimux") return { reason: REFUSED.noRows };
	return { route: input.route, marker: input.marker };
}

function gate(input: DispatchInput): Verdict {
	const no = (reason: string, halt = true): Verdict => ({ ok: false, reason, halt });
	if (!input.modelDataOn) return no(REFUSED.modelDataOff);
	const serving = servingOf(input, false);
	if ("reason" in serving) return no(serving.reason);
	const { marker } = serving;
	const { route, lifetime } = requestLifetime(input.data, serving.route, input.evidence, input.carried);
	const situation = (size: number) => ({ input_tokens: size, lifetime, service_tier: input.serviceTier, at: input.at });
	const values = shownValues(input.data, route, situation(input.size));
	if (values.entries.length === 0) return no(REFUSED.noEntry);
	if (values.entries.length > 1) return no(REFUSED.severalEntries);
	const entry = values.entries[0] as string;
	if (input.expected && (input.expected.entry !== entry || input.expected.marker !== marker)) {
		const was = `${input.expected.entry}${input.expected.marker ? ` (account ${input.expected.marker})` : ""}`;
		const now = `${entry}${marker ? ` (account ${marker})` : ""}`;
		return no(`${REFUSED.routeChanged}: ${was}, now ${now}`);
	}
	// A refresh keeps a cache alive: its lifetime must be known, from providers.dev or from the answer's whole write in one
	// cache (R5, evidence first), and longer than nothing. A summary asks no lifetime of its own.
	const seconds = values.lifetime_s ?? (input.evidence === "hour" ? 3600 : input.evidence === "five minutes" ? 300 : null);
	if (input.kind === "refresh" && seconds === null) return no(REFUSED.lifetime);
	if (input.kind === "refresh" && !((seconds as number) > 0)) return no(REFUSED.lifetimeZero);
	if (values.window === null || !(values.window > 0)) return no(REFUSED.window);
	if (values.max_output === null || !(values.max_output > 0)) return no(REFUSED.output);
	const { input: pin, output, cache_read, cache_write } = values.price;
	if (pin === null || output === null || cache_read === null || cache_write === null) return no(REFUSED.price);
	const price = { input: pin, output, cache_read, cache_write };
	const tier = tierOf(priceSizes(input.data, route), input.size);
	// Just under a published tier boundary (TIER_MARGIN): a refresh is refused; a summary, whose request is a little larger
	// than the size it is quoted at, needs a complete price in the tier above too.
	if (tier.below !== null && input.size > tier.below * (1 - TIER_MARGIN)) {
		if (input.kind === "refresh") return no(REFUSED.nearTier);
		const next = shownValues(input.data, route, situation(tier.below + 1));
		const p = next.price;
		if (next.entries.length !== 1 || next.entries[0] !== entry || p.input === null || p.output === null || p.cache_read === null || p.cache_write === null) return no(REFUSED.nextTier);
	}
	const expected = (input.size * cache_read + output) / PER_MILLION;
	const quote: Quote = {
		kind: input.kind,
		entry,
		marker,
		tier,
		// The value the request reaches the provider with (R5): what the account's gateway adds, else its own, else the default.
		lifetime: { value: askedLifetime((input.data.summaries as Array<{ ref?: string }>).find((one) => one.ref === entry), { lifetime }, route.kind === "provimux" && route.accounts.length === 1 ? route.accounts[0]?.adds : {}).value, seconds },
		price,
		size: input.size,
		window: values.window,
		max_output: values.max_output,
		expected,
	};
	if (input.kind === "refresh" && input.budget) {
		const { refreshes, refreshLimit, written, writeLimit } = input.budget;
		if (refreshes >= refreshLimit || written >= writeLimit) return no(REFUSED.budget, false);
	}
	return { ok: true, quote: quote as Approved };
}

/** How many refreshes one cache miss pays for at a quote (miss cost ÷ expected refresh cost); 0 where none does. */
export function refreshLimitOf(quote: Pick<Quote, "price" | "size" | "expected">): number {
	const miss = missCostOf(quote);
	return quote.expected > 0 && miss > quote.expected ? Math.floor(miss / quote.expected) : 0;
}

/** The cache-write tokens an idle period's refreshes may report together: a tenth of the context. */
export const writeLimitOf = (size: number): number => size / 10;

/** A call's reported usage: Anthropic's `cacheWrite1h` is the part of the write in the 1-hour cache; none, no breakdown. */
export interface ReportedUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
}

/** What a call cost, estimated at providers.dev's published prices, by part. */
export interface Estimate {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/**
 * The ledger (display only): what one call cost, estimated at providers.dev's published prices from its own reported
 * usage: at the entry that answered it (through a gateway, the answering account's), in the price tier of its own size,
 * its writes by the bucket they were reported in (5 minutes and 1 hour; a write without a breakdown at the lifetime
 * the request reached the provider with). Null (unknown) where any part with tokens has no published price, the entry
 * that answered is not known, or model data is off. Nothing here decides what is sent.
 */
export function estimate(input: DispatchInput, usage: ReportedUsage): Estimate | null {
	if (!input.modelDataOn) return null;
	const serving = servingOf(input, true);
	if ("reason" in serving) return null;
	const size = usage.input + usage.cacheRead + usage.cacheWrite;
	const at = (route: Route, lifetime: string | null) => shownValues(input.data, route, { input_tokens: size, lifetime, service_tier: input.serviceTier, at: input.at });
	const { route, lifetime } = requestLifetime(input.data, serving.route, input.evidence, input.carried);
	const values = at(route, lifetime);
	if (values.entries.length !== 1) return null;
	const entry = values.entries[0];
	const part = (tokens: number, price: number | null): number | null => (tokens > 0 ? (price === null ? null : (tokens * price) / PER_MILLION) : 0);
	// The write price of one bucket: the long or the short option's value, read without what a gateway adds.
	const bucket = (tokens: number, profile: "short" | "long"): number | null => {
		if (!(tokens > 0)) return 0;
		const value = optionValue(input.data, serving.route, profile);
		if (!value) return null;
		const shown = at(withoutAdds(serving.route), value);
		return shown.entries.length === 1 && shown.entries[0] === entry ? part(tokens, shown.price.cache_write) : null;
	};
	const hour = usage.cacheWrite1h === undefined ? undefined : Math.min(usage.cacheWrite, Math.max(0, usage.cacheWrite1h));
	const write = hour === undefined ? part(usage.cacheWrite, values.price.cache_write) : sum([bucket(usage.cacheWrite - hour, "short"), bucket(hour, "long")]);
	const parts = [part(usage.input, values.price.input), part(usage.output, values.price.output), part(usage.cacheRead, values.price.cache_read), write];
	const total = sum(parts);
	if (total === null) return null;
	const [i, o, r, w] = parts as number[];
	return { input: i as number, output: o as number, cacheRead: r as number, cacheWrite: w as number, total };
}

const sum = (parts: Array<number | null>): number | null => (parts.some((one) => one === null) ? null : (parts as number[]).reduce((a, b) => a + b, 0));

/** What a cache miss costs at a quote: the size written again (the input price where there is no write price), less its cached read. */
export function missCostOf(quote: Pick<Quote, "price" | "size">): number {
	const write = quote.price.cache_write > 0 ? quote.price.cache_write : quote.price.input;
	return Math.max(0, (quote.size * write - quote.size * quote.price.cache_read) / PER_MILLION);
}

/** A quote in words, for the log and the texts: "anthropic/claude-opus-5-5, $4/$20 per M, cache read $0.2, write $5 (5 min)". */
export function quoteText(quote: Quote): string {
	const dollars = (n: number) => `$${Number(n.toPrecision(4))}`;
	const account = quote.marker ? ` via account ${quote.marker}` : "";
	const tier = quote.tier.above === null ? "" : `, above ${quote.tier.above.toLocaleString("en-US")} tokens`;
	return `${quote.entry}${account}: ${dollars(quote.price.input)}/${dollars(quote.price.output)} per M in/out${tier}, cache read ${dollars(quote.price.cache_read)}, cache write ${dollars(quote.price.cache_write)} (${quote.lifetime.value ?? "default"} cache)`;
}

/** The situation the reader reads a quote's prices at (for a text that names them). */
export const situationOf = (quote: Quote, at: string): Situation => ({ input_tokens: quote.size, lifetime: quote.lifetime.value, service_tier: null, at });

/**
 * The Pi APIs whose adapters hand their HTTP request to the `fetch` a caller passes (pi-ai's StreamOptions.fetch), so the
 * gate can quote a request again at the moment it is sent. A paid request on any other API (Bedrock's SDK, Claude through
 * pi-claude-bridge, an extension's own stream) can't be checked at its send, so this extension does not send one.
 */
export const FETCH_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
	"google-generative-ai",
	"google-vertex",
	"mistral-conversations",
	"pi-messages",
]);
/** Why a summary request can't be sent on a model's API: it can't be quoted again at its send. */
export const unsentApi = (api: string): string =>
	api === "claude-bridge"
		? "a summary through pi-claude-bridge can't be checked by the gate at the moment it is sent, so this extension doesn't send one"
		: `its requests (${api}) can't be checked by the gate at the moment they are sent, so this extension sends none`;
