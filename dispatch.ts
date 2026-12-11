/**
 * The one gate every paid action of this extension passes immediately before it is sent: a keep-warm refresh
 * and a cached summary request. Pure function of `providers.dev` v2 `ReadingsCatalog` + protocol-3 route facts.
 * Returns a priced `Approved` quote or a refusal reason.
 */
import * as R from "./readings/index.ts";
import {
	accountsRoute,
	addsUnknown,
	askedLifetimeFor,
	namesOf,
	optionValue,
	piApiToReadingsApi,
	priceSizes,
	retentionValues,
	shownValues,
	withoutAdds,
	type PriceCard,
	type Route,
	type Situation,
} from "./shown.ts";

export type PaidKind = "refresh" | "summary";

/** What an answer's write showed of the lifetime its request reached the provider with. */
export type WriteEvidence = "five" | "hour" | "both" | "no breakdown" | "nothing" | undefined;

/** One account a gateway lists for the model (from `provimux:bridge:v3`). */
export interface ListedAccount {
	account?: string;
	/** The gateway's priority of the account: the highest free one is tried first; ties share a pool. */
	priority?: number;
	subscription?: boolean;
	answered: string[];
	expected: string | null;
	/** What the gateway adds there; `null` = unknown rewrite (refused unless explicit preserved Claude TTL). */
	adds: Record<string, string> | null;
	/** Forecast billing mode (`"included"`, `"usage_credits"`, or null). */
	billingMode?: string | null;
}

/** A model behind a gateway: listed accounts and the latest confirmed ordinary answer's account & entry. */
export interface GatewayServing {
	model: string;
	rows: readonly ListedAccount[] | undefined;
	answer: { marker: string | null; entry: string | null; billingMode?: string | null } | undefined;
	/** True when Provimux guarded Claude Messages (`keeper-pin`) enforces single-account admission at the gateway. */
	pinned?: boolean;
}

export interface DispatchInput {
	kind: PaidKind;
	modelDataOn: boolean;
	data: R.ReadingsCatalog;
	route: Route;
	marker: string | null;
	gateway?: GatewayServing;
	expected?: { entry: string; marker: string | null };
	size: number;
	registeredHandler?: boolean;
	carried: string | null;
	evidence: WriteEvidence;
	serviceTier: string | null;
	at: string;
	api?: string;
	billingMode?: string | null;
	claudeBlock?: R.ClaudeBlock;
	requestOption?: R.RequestOption;
	region?: string | null;
	payloadRegion?: string | null;
	receipt?: R.AnsweredAttempt;
	budget?: WarmLimit;
}

export interface WarmLimit {
	refreshes: number;
	refreshLimit: number;
	written: number;
	writeLimit: number;
}

export const TIER_MARGIN = 0.01;
export const SUMMARY_SPAN = { below: 0.8, above: 1.25 } as const;

export interface Quote {
	kind: PaidKind;
	entry: string;
	marker: string | null;
	serviceTier: string | null;
	api?: string;
	billingMode?: string | null;
	lifetime: { value: string | null; seconds: number | null };
	price: { input: number; output: number; cache_read: number; cache_write: number };
	size: number;
	window: number;
	max_output: number;
	expected: number;
}

declare const APPROVED: unique symbol;
export type Approved = Quote & { readonly [APPROVED]: true };

export type Verdict = { ok: true; quote: Approved } | { ok: false; reason: string; halt: boolean };

export const REFUSED = {
	modelDataOff:
		"model data from providers.dev is off (or was turned off in this session), so this extension takes no paid action; it is left to Pi",
	noEntry: "no providers.dev entry serves the request",
	severalAccounts: "more than one account can serve the request, so its price is not known before it leaves",
	severalEntries:
		"more than one providers.dev entry may serve the request, so its price is not known before it leaves",
	routeChanged: "the route changed since the answer this rests on",
	lifetime: "providers.dev publishes no cache lifetime for this request",
	window: "the model's context window is unknown (providers.dev publishes none for it)",
	output: "the model's output limit is unknown (providers.dev publishes none for it)",
	price: "providers.dev publishes no complete price for this request (input, output, cache read, and the cache write for its lifetime)",
	budget:
		"another refresh would pass the idle period's limit: as many refreshes as one cache miss pays for at the period's quote, or a tenth of the context written by refreshes",
	lifetimeZero:
		"providers.dev publishes a cache lifetime of 0 seconds for this request, so there is no cache to keep warm",
	importedLifetime:
		"the cache lifetime providers.dev publishes for this request is imported from models.dev or pi.dev and nobody checked it (no measurement, no provider documentation), so this extension does not pay to keep it warm",
	nearTier: `the request's size is within ${TIER_MARGIN * 100}% under a published price tier boundary, so the price it is billed at is not known before it leaves`,
	summaryTier: `a published price tier boundary lies between ${SUMMARY_SPAN.below} and ${SUMMARY_SPAN.above} times the summary's estimated size, so the price it is billed at is not known before it leaves`,
	registeredHandler:
		"an extension registered this model's provider with a stream handler of its own for its API, so the request may not go through the transport this extension checks at its send",
	retentionPrices:
		"providers.dev publishes no cache-write price for every option of this entry's cache-retention control, so a change of retention before the request leaves would send it at an unknown price",
	hourOption:
		"the latest answer wrote all of it to the 1-hour cache, and providers.dev publishes no 1-hour option for this entry, so the write price of the lifetime the request reached the provider with is not known",
	sentLifetime:
		"the request as built carries another cache lifetime than the one it was quoted at (the retention changed before it left)",
	noAnswerEntry: "the latest answer named its account but no providers.dev entry, so its price is not known",
	addsUnknown:
		"the gateway says a payload rule set up for the account that serves this model can change a request's cache settings, so how long the cache lasts and what writing it costs are not known",
	noRows: "the gateway lists no accounts for the model, so which account serves a request is not known",
	priority:
		"the gateway gives no priority for an account of the model, so which account serves a request is not known",
	noMarker: "the latest answer named no account (no marker), so which account serves a request is not known",
	unlisted: "the account that answered is not among those the gateway lists for the model",
	pool: "more than one account shares the top priority (a pool), so which one serves a request, and its price, is not known before it leaves",
	fallback:
		"through a gateway with a fallback account, at most one refresh or summary can be served by the fallback (for example a paid API key while your subscription is exhausted). It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message",
} as const;

function topAccount(serving: GatewayServing): { reason: string } | { row: ListedAccount } {
	const rows = serving.rows ?? [];
	if (rows.length === 0) return { reason: REFUSED.noRows };
	if (rows.some((row) => typeof row.priority !== "number" || !Number.isFinite(row.priority))) {
		return { reason: REFUSED.priority };
	}
	const marker = serving.answer?.marker;
	if (!marker) return { reason: REFUSED.noMarker };
	const own = rows.filter((row) => row.account === marker);
	if (own.length !== 1) return { reason: REFUSED.unlisted };
	if (serving.pinned) return { row: own[0] as ListedAccount };
	const top = Math.max(...rows.map((row) => row.priority as number));
	const atTop = rows.filter((row) => row.priority === top);
	if (atTop.length > 1) return { reason: REFUSED.pool };
	if (atTop[0] !== own[0]) {
		return {
			reason: `the latest answer came from a fallback account (${marker}), not the one at the top priority; ${REFUSED.fallback}`,
		};
	}
	return { row: own[0] as ListedAccount };
}

function accountRoute(serving: GatewayServing, row: ListedAccount): Route {
	const entry = serving.answer?.entry;
	const billingMode = serving.answer?.billingMode !== undefined ? serving.answer.billingMode : row.billingMode;
	return accountsRoute({ id: serving.model }, [
		{ ...row, answered: entry ? [entry] : namesOf(row), ...(billingMode !== undefined ? { billingMode } : {}) },
	]);
}

export const PER_MILLION = 1_000_000;

/** Resolve the effective lifetime route/hint given write evidence, carried hint, and optional preserved Claude block. */
export function requestLifetime(
	data: R.ReadingsCatalog,
	route: Route,
	evidence: WriteEvidence,
	carried: string | null,
	options: { api?: string; claudeBlock?: R.ClaudeBlock } = {},
): { route: Route; lifetime: string | null; unknown?: true } {
	if (addsUnknown(route, options.claudeBlock)) return { route, lifetime: carried, unknown: true };
	if (options.claudeBlock?.ttl && options.claudeBlock.preserved && addsUnknown(route)) {
		return { route: withoutAdds(route), lifetime: options.claudeBlock.ttl };
	}
	if (evidence === "hour") {
		const shown = optionValue(data, route, "long", options.api);
		return shown ? { route: withoutAdds(route), lifetime: shown } : { route, lifetime: carried, unknown: true };
	}
	return { route, lifetime: carried };
}

/** The lifetime value an outgoing body reaches the provider with, or `undefined` when unknown. */
export function bodyLifetime(input: DispatchInput, entry: string): string | null | undefined {
	const serving = servingOf(input, false);
	if ("reason" in serving) return undefined;
	const route = serving.route;
	if (addsUnknown(route, input.claudeBlock)) return undefined;
	if (!R.isRef(entry)) return undefined;
	const reading = input.data.lookup(entry);
	if (!reading) return undefined;
	const adds = route.kind === "provimux" && route.accounts.length === 1 ? route.accounts[0]!.adds : {};
	const billingMode =
		route.kind === "provimux" && route.accounts.length === 1
			? (route.accounts[0]!.billing_mode ?? input.billingMode ?? null)
			: (input.billingMode ?? null);
	const asked = askedLifetimeFor(reading, input.carried, adds, {
		api: input.api,
		billing_mode: billingMode,
		claude_block: input.claudeBlock,
	});
	return asked.unknown ? undefined : asked.value;
}

/** Whether Pi sends a model's requests through an extension's custom `streamSimple` handler. */
export const registeredHandlerServes = (
	config: { api?: string; streamSimple?: unknown } | undefined,
	api: string,
): boolean => typeof config?.streamSimple === "function" && config.api === api;

const completePrice = (price: PriceCard): price is Quote["price"] =>
	price.input !== null && price.output !== null && price.cache_read !== null && price.cache_write !== null;
const samePrice = (one: PriceCard, other: PriceCard): boolean =>
	one.input === other.input &&
	one.output === other.output &&
	one.cache_read === other.cache_read &&
	one.cache_write === other.cache_write;

/** The single pure gate for all paid actions. */
export function mayDispatch(input: DispatchInput): Verdict {
	return gate(input);
}

/** The row of the account that answered, among all the listed ones, or why it is not listed exactly once. */
function answeringAccount(
	rows: readonly ListedAccount[],
	marker: string | null | undefined,
): { reason: string } | { row: ListedAccount } {
	const own = rows.filter((row) => row.account !== undefined && row.account === marker);
	return own.length === 1 ? { row: own[0] as ListedAccount } : { reason: REFUSED.unlisted };
}

export function servingOf(
	input: DispatchInput,
	anyAccount: boolean,
): { reason: string } | { route: Route; marker: string | null; billingMode: string | null } {
	if (input.gateway) {
		const rows = input.gateway.rows ?? [];
		const answer = input.gateway.answer;
		const found = anyAccount ? answeringAccount(rows, answer?.marker) : topAccount(input.gateway);
		if ("reason" in found) return found;
		if (!answer?.entry) return { reason: REFUSED.noAnswerEntry };
		const billingMode =
			answer.billingMode !== undefined ? answer.billingMode : (found.row.billingMode ?? input.billingMode ?? null);
		return { route: accountRoute(input.gateway, found.row), marker: found.row.account ?? null, billingMode };
	}
	if (input.route.kind === "provimux") return { reason: REFUSED.noRows };
	return { route: input.route, marker: input.marker, billingMode: input.billingMode ?? null };
}

export function buildSituation(
	input: DispatchInput,
	size: number,
	lifetime: string | null,
	billingMode: string | null,
	includeBlock = true,
): Situation {
	return {
		input_tokens: size,
		lifetime,
		service_tier: input.serviceTier,
		at: input.at,
		...(input.api ? { api: input.api } : {}),
		...(billingMode !== null ? { billing_mode: billingMode } : {}),
		...(input.region !== undefined ? { region: input.region } : {}),
		...(input.payloadRegion !== undefined ? { payload_region: input.payloadRegion } : {}),
		...(input.requestOption ? { request_option: input.requestOption } : {}),
		...(includeBlock && input.claudeBlock ? { claude_block: input.claudeBlock } : {}),
	};
}

function gate(input: DispatchInput): Verdict {
	const refuse = (reason: string, halt = true): Verdict => ({ ok: false, reason, halt });
	if (!input.modelDataOn) return refuse(REFUSED.modelDataOff);
	if (input.registeredHandler) return refuse(REFUSED.registeredHandler);
	const serving = servingOf(input, false);
	if ("reason" in serving) return refuse(serving.reason);
	const { marker, billingMode } = serving;
	if (addsUnknown(serving.route, input.claudeBlock)) return refuse(REFUSED.addsUnknown);
	const { route, lifetime, unknown } = requestLifetime(input.data, serving.route, input.evidence, input.carried, {
		api: input.api,
		claudeBlock: input.claudeBlock,
	});
	const blockActive = route === serving.route && lifetime === input.carried;
	const situation = (size: number, hint: string | null = lifetime, useBlock = blockActive && hint === lifetime) =>
		buildSituation(input, size, hint, billingMode, useBlock);
	const values = shownValues(input.data, route, situation(input.size));
	if (values.entries.length === 0) return refuse(REFUSED.noEntry);
	if (values.entries.length > 1) return refuse(REFUSED.severalEntries);
	if (unknown) return refuse(REFUSED.hourOption);
	const entry = values.entries[0] as string;
	if (input.expected && (input.expected.entry !== entry || input.expected.marker !== marker)) {
		const was = `${input.expected.entry}${input.expected.marker ? ` (account ${input.expected.marker})` : ""}`;
		const now = `${entry}${marker ? ` (account ${marker})` : ""}`;
		return refuse(`${REFUSED.routeChanged}: ${was}, now ${now}`);
	}
	const seconds = values.lifetime_s ?? (input.evidence === "hour" ? 3600 : null);
	if (input.kind === "refresh" && seconds === null) return refuse(REFUSED.lifetime);
	if (input.kind === "refresh" && !((seconds as number) > 0)) return refuse(REFUSED.lifetimeZero);
	// Paid unless a subscription includes it; not halting, as a summary relies on no lifetime and stays allowed.
	if (input.kind === "refresh" && values.raw_billing !== "included" && R.isImportedSource(values.rely_on_source))
		return refuse(REFUSED.importedLifetime, false);
	if (values.window === null || !(values.window > 0)) return refuse(REFUSED.window);
	if (values.max_output === null || !(values.max_output > 0)) return refuse(REFUSED.output);
	const price = values.price;
	if (!completePrice(price)) return refuse(REFUSED.price);
	for (const value of retentionValues(input.data, route, input.api)) {
		const optionSituation: Situation = {
			...situation(input.size, value),
			...(piApiToReadingsApi(input.api) === "messages" && R.isClaudeTtl(value)
				? { claude_block: { ttl: value, preserved: true, eligible: true, client_default: null } }
				: {}),
		};
		const option = shownValues(input.data, withoutAdds(route), optionSituation);
		if (option.price.cache_write === null) return refuse(REFUSED.retentionPrices);
	}
	const boundaries = priceSizes(input.data, route, input.serviceTier);
	if (
		input.kind === "refresh" &&
		boundaries.some((boundary) => boundary >= input.size && input.size > boundary * (1 - TIER_MARGIN))
	) {
		return refuse(REFUSED.nearTier);
	}
	if (
		input.kind === "summary" &&
		boundaries.some(
			(boundary) => boundary >= input.size * SUMMARY_SPAN.below && boundary <= input.size * SUMMARY_SPAN.above,
		)
	) {
		return refuse(REFUSED.summaryTier);
	}
	const expected = (input.size * price.cache_read + price.output) / PER_MILLION;
	const reading = R.isRef(entry) ? input.data.lookup(entry) : undefined;
	const adds = route.kind === "provimux" && route.accounts.length === 1 ? route.accounts[0]!.adds : {};
	const asked = reading
		? askedLifetimeFor(reading, lifetime, adds, {
				api: input.api,
				billing_mode: billingMode,
				...(blockActive ? { claude_block: input.claudeBlock } : {}),
			})
		: { value: lifetime };
	const quote: Quote = {
		kind: input.kind,
		entry,
		marker,
		serviceTier: input.serviceTier,
		...(input.api ? { api: input.api } : {}),
		...(billingMode !== null ? { billingMode } : {}),
		lifetime: { value: asked.value, seconds },
		price: { ...price },
		size: input.size,
		window: values.window,
		max_output: values.max_output,
		expected,
	};
	if (input.kind === "refresh" && input.budget) {
		const { refreshes, refreshLimit, written, writeLimit } = input.budget;
		if (refreshes >= refreshLimit || written >= writeLimit) return refuse(REFUSED.budget, false);
	}
	return { ok: true, quote: quote as Approved };
}

export function refreshLimitOf(
	quote: Pick<Quote, "price" | "size" | "expected">,
	fit = Number.POSITIVE_INFINITY,
): number {
	const miss = missCostOf(quote);
	if (!(miss > 0)) return 0;
	let paid = Number.POSITIVE_INFINITY;
	if (quote.expected > 0) paid = miss > quote.expected ? Math.floor(miss / quote.expected) : 0;
	return quote.price.cache_read > 0 ? paid : Math.min(paid, fit);
}

export const refreshesThatFit = (minutes: number, intervalSeconds: number): number =>
	intervalSeconds > 0 ? Math.ceil((minutes * 60) / intervalSeconds) + 1 : 0;

/** Whether the published price at `size` still matches the approved quote. */
export function samePriceAt(input: DispatchInput, quote: Pick<Quote, "price" | "entry">, size: number): boolean {
	if (!input.modelDataOn) return false;
	const serving = servingOf(input, true);
	if ("reason" in serving) return false;
	const { route, lifetime, unknown } = requestLifetime(input.data, serving.route, input.evidence, input.carried, {
		api: input.api,
		claudeBlock: input.claudeBlock,
	});
	if (unknown) return false;
	const blockActive = route === serving.route && lifetime === input.carried;
	const there = shownValues(
		input.data,
		route,
		buildSituation(input, size, lifetime, serving.billingMode, blockActive),
	);
	return there.entries.length === 1 && there.entries[0] === quote.entry && samePrice(there.price, quote.price);
}

export const writeLimitOf = (size: number): number => size / 10;

export function missCostOf(quote: Pick<Quote, "price" | "size">): number {
	return Math.max(0, (quote.size * quote.price.cache_write - quote.size * quote.price.cache_read) / PER_MILLION);
}

export function quoteText(quote: Quote): string {
	const dollars = (amount: number) => `$${Number(amount.toPrecision(4))}`;
	const account = quote.marker ? ` via account ${quote.marker}` : "";
	const tier = quote.serviceTier ? `, ${quote.serviceTier} service tier` : "";
	return `${quote.entry}${account}: ${dollars(quote.price.input)}/${dollars(quote.price.output)} per M in/out at ${quote.size.toLocaleString("en-US")} tokens${tier}, cache read ${dollars(quote.price.cache_read)}, cache write ${dollars(quote.price.cache_write)} (${quote.lifetime.value ?? "default"} cache)`;
}

export const situationOf = (quote: Quote, at: string): Situation => ({
	input_tokens: quote.size,
	lifetime: quote.lifetime.value,
	service_tier: quote.serviceTier,
	at,
	...(quote.api ? { api: quote.api } : {}),
	...(quote.billingMode !== undefined ? { billing_mode: quote.billingMode } : {}),
});

export const FETCH_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-completions",
	"openai-responses",
	"azure-openai-responses",
	"google-generative-ai",
	"google-vertex",
	"mistral-conversations",
	"pi-messages",
]);

export const WEBSOCKET_APIS: ReadonlySet<string> = new Set(["openai-codex-responses", "provimux-codex-responses"]);

export const unsentApi = (api: string): string =>
	api === "claude-bridge"
		? "a summary through pi-claude-bridge can't be checked by the gate at the moment it is sent, so this extension doesn't send one"
		: `its requests (${api}) can't be checked by the gate at the moment they are sent, so this extension sends none`;
