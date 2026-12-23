/** Paid-action gate (`mayDispatch`): pure function of `ReadingsCatalog` + protocol-3 route facts. */
import { adapterOf, FETCH_APIS } from "./adapters.ts";
import type { Payload } from "./cached-request.ts";
import { CHAT_PIN_REFUSED, chatPinOf, MOONSHOT_PIN } from "./chat-pin.ts";
import { ACCOUNT_REFUSED, servingOf, type GatewayServing } from "./dispatch-account.ts";
import { sameAdds } from "./lifetime-evidence.ts";
import * as R from "./readings/index.ts";
import { isAzureRegion, parseAzureBindingKey } from "./route-region.ts";
import {
	addsUnknown,
	askedLifetimeFor,
	entrySupportsApi,
	fullyPriced,
	implicitWrite,
	mayTime,
	optionValue,
	operationOf,
	piApiToReadingsApi,
	priceSizes,
	retentionValues,
	routeAdds,
	shownValues,
	withoutAdds,
	type PriceCard,
	type Route,
	type ShownValues,
	type Situation,
} from "./shown.ts";
import type { RetentionTier } from "./retention.ts";
import type { TranslatedOperation } from "./shown-routes.ts";

export { servingOf, type GatewayServing, type ListedAccount } from "./dispatch-account.ts";

export type PaidKind = "refresh" | "summary";

/** What an answer's write showed of the lifetime its request reached the provider with. */
export type WriteEvidence = "five" | "hour" | "both" | "no breakdown" | "nothing" | undefined;

export interface DispatchInput {
	kind: PaidKind;
	/** A compaction before expiry: timed by the cache's lifetime, as every refresh is. */
	timed?: true;
	modelDataOn: boolean;
	data: R.ReadingsCatalog;
	route: Route;
	marker: string | null;
	gateway?: GatewayServing;
	expected?: Pick<Quote, "entry" | "marker" | "region" | "azureBindingKey"> & { adds?: Record<string, string> | null };
	size: number;
	registeredHandler?: boolean;
	carried: string | null;
	payload?: Payload;
	retention?: RetentionTier;
	evidence: WriteEvidence;
	serviceTier: string | null;
	at: string;
	api?: string;
	billingMode?: string | null;
	claudeBlock?: R.ClaudeBlock;
	requestOption?: R.RequestOption;
	region?: string | null;
	azureBindingKey?: string;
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
	region?: string | null;
	azureBindingKey?: string;
	operation?: TranslatedOperation;
	kind: PaidKind;
	entry: string;
	marker: string | null;
	serviceTier: string | null;
	api?: string;
	billingMode?: string | null;
	/** How the request is billed as of the answer it rests on: per use, included in a plan, or not known. */
	billing?: R.Billing;
	lifetime: { value: string | null; seconds: number | null };
	writeAsInput?: true;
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
	...ACCOUNT_REFUSED,
	...CHAT_PIN_REFUSED,
	modelDataOff:
		"model data from providers.dev is off (or was turned off in this session), so this extension takes no paid action; it is left to Pi",
	noEntry: "no providers.dev entry serves the request",
	operationMismatch: "the providers.dev entry does not list the required API",
	noCacheData: "providers.dev publishes no cache data for the entry that serves the request",
	severalLifetimes: "the request carries more than one cache lifetime",
	severalAccounts: "more than one account can serve the request, so its price is not known before it leaves",
	severalEntries:
		"more than one providers.dev entry may serve the request, so its price is not known before it leaves",
	regionChanged: "the Azure deployment or its billing region changed since the quote",
	azureUnbound: "the Azure deployment needs a billing region in cacheKeeper.azureRegions",
	routeChanged: "the route changed since the answer this rests on",
	gatewayUnconfirmed:
		"the Provimux gateway is rebinding or has not confirmed protocol 3, so nothing paid is sent through it until it has",
	openRouterTimed:
		"on OpenRouter this extension refreshes a cache or compacts before it expires only for models with a published cache-write price, and never for Google's",
	lifetime: "providers.dev publishes no cache lifetime for this request",
	window: "the model's context window is unknown (providers.dev publishes none for it)",
	output: "the model's output limit is unknown (providers.dev publishes none for it)",
	price: "providers.dev publishes no complete price for this request (input, output, cache read, and the cache write for its lifetime)",
	budget:
		"another refresh would pass the idle period's limit: as many refreshes as one cache miss pays for at the period's quote, or a tenth of the context written by refreshes",
	lifetimeZero:
		"providers.dev publishes a cache lifetime of 0 seconds for this request, so there is no cache to keep warm",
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
	addsUnknown:
		"the gateway says a payload rule set up for the account that serves this model can change a request's cache settings, so how long the cache lasts and what writing it costs are not known",
	accountUnpinned:
		"the gateway does not pin a request of this format to the account that serves the model at its send, so no refresh or summary is sent there",
	streamUnpinned:
		"the gateway does not pin OpenAI Responses at send, and a refresh or summary through pi-provimux's own stream leaves only pinned",
} as const;

export const PER_MILLION = 1_000_000;

/** Resolve the effective lifetime route/hint without stripping `adds` or bypassing `adds: null`. */
export function requestLifetime(
	data: R.ReadingsCatalog,
	route: Route,
	evidence: WriteEvidence,
	carried: string | null,
	options: { api?: string } = {},
): { route: Route; lifetime: string | null; unknown?: true } {
	if (addsUnknown(route) || (evidence === "hour" && !optionValue(data, route, "long", options.api))) {
		return { route, lifetime: carried, unknown: true };
	}
	return { route, lifetime: carried };
}

/** The lifetime value an outgoing body reaches the provider with, or `undefined` when unknown. */
export function bodyLifetime(input: DispatchInput, entry: string): string | null | undefined {
	const serving = servingOf(input, false);
	if ("reason" in serving) return undefined;
	const route = serving.route;
	if (addsUnknown(route)) return undefined;
	if (!R.isRef(entry)) return undefined;
	const reading = input.data.lookup(entry);
	if (!reading) return undefined;
	const adds = route.kind === "provimux" && route.accounts.length === 1 ? route.accounts[0]!.adds : {};
	const billingMode =
		route.kind === "provimux" && route.accounts.length === 1
			? (route.accounts[0]!.billing_mode ?? input.billingMode ?? null)
			: (input.billingMode ?? null);
	const asked = askedLifetimeFor(reading, input.carried, adds, {
		api: operationOf(route) ?? input.api,
		billing_mode: billingMode,
		claude_block: input.claudeBlock,
	});
	return asked.unknown ? undefined : asked.value;
}

/** Whether Pi sends a model's requests through a custom `streamSimple` handler the gate can't check at send. */
export const registeredHandlerServes = (
	config: { api?: string; streamSimple?: unknown } | undefined,
	api: string,
	sendsKeeperFetch = false,
): boolean => !sendsKeeperFetch && typeof config?.streamSimple === "function" && config.api === api;

const completePrice = (price: PriceCard): price is Quote["price"] => fullyPriced(price);
const samePrice = (one: PriceCard, other: PriceCard): boolean =>
	one.input === other.input &&
	one.output === other.output &&
	one.cache_read === other.cache_read &&
	one.cache_write === other.cache_write;

/** On formats that report only cache use, a write costs plain input if the entry lists no write rate. */
function effectivePrice(
	reading: R.Reading | undefined,
	api: string | undefined,
	price: PriceCard,
	optionPrices: PriceCard[] = [],
) {
	const asInput = { ...price, cache_write: price.input };
	return adapterOf(api ?? "")?.wire === "use" &&
		completePrice(asInput) &&
		implicitWrite(reading, [price, ...optionPrices])
		? { price: asInput, implicit: true }
		: { price, implicit: false };
}

export function pricedForWarm(
	data: R.ReadingsCatalog,
	api: string | undefined,
	{ entries, price }: ShownValues,
): boolean {
	if (completePrice(price)) return true;
	const entry = entries.length === 1 ? entries[0] : undefined;
	return R.isRef(entry) && effectivePrice(data.lookup(entry), api, price).implicit;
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
		api: operationOf(input.route) ?? input.api,
		...(billingMode !== null ? { billing_mode: billingMode } : {}),
		...(input.region !== undefined ? { region: input.region } : {}),
		...(input.payloadRegion !== undefined ? { payload_region: input.payloadRegion } : {}),
		...(input.requestOption ? { request_option: input.requestOption } : {}),
		...(includeBlock && input.claudeBlock ? { claude_block: input.claudeBlock } : {}),
	};
}

/** Hold both the deployment and region fixed, even where two regions publish identical rates. */
function regionChanged(input: DispatchInput, want?: Pick<Quote, "region" | "azureBindingKey">): boolean {
	return (
		(want?.region !== undefined || want?.azureBindingKey !== undefined) &&
		(want.region !== input.region || want.azureBindingKey !== input.azureBindingKey)
	);
}

/** The single pure gate for all paid actions. */
export function mayDispatch(input: DispatchInput): Verdict {
	const refuse = (reason: string, halt = true): Verdict => ({ ok: false, reason, halt });
	if (!input.modelDataOn) return refuse(REFUSED.modelDataOff);
	if (input.registeredHandler) return refuse(REFUSED.registeredHandler);
	const chatPin =
		operationOf(input.route) === "chat-completions" ? chatPinOf(input.gateway?.answer?.entry) : undefined;
	if (
		chatPin &&
		((chatPin === MOONSHOT_PIN && input.retention === "long") || (input.payload && !chatPin.pinnable(input.payload)))
	)
		return refuse(chatPin.refused, false);
	const serving = servingOf(input, false);
	if ("reason" in serving) return refuse(serving.reason);
	const { marker, billingMode } = serving;
	if (addsUnknown(serving.route)) return refuse(REFUSED.addsUnknown);
	const { route, lifetime, unknown } = requestLifetime(input.data, serving.route, input.evidence, input.carried, {
		api: input.api,
	});
	const blockActive = route === serving.route && lifetime === input.carried;
	const situation = (size: number, hint: string | null = lifetime, useBlock = blockActive && hint === lifetime) =>
		buildSituation(input, size, hint, billingMode, useBlock);
	const values = shownValues(input.data, route, situation(input.size));
	if (values.entries.length === 0) return refuse(REFUSED.noEntry);
	if (values.entries.length > 1) return refuse(REFUSED.severalEntries);
	if (unknown) return refuse(REFUSED.hourOption);
	const entry = values.entries[0] as string;
	const liveAdds = routeAdds(serving.route);
	const want = input.expected;
	if (regionChanged(input, want)) return refuse(REFUSED.regionChanged, false);
	if (
		input.api === "azure-openai-responses" &&
		(route.kind === "provimux" ||
			!input.azureBindingKey ||
			parseAzureBindingKey(input.azureBindingKey) !== input.azureBindingKey ||
			!isAzureRegion(input.region))
	)
		return refuse(REFUSED.azureUnbound, false);
	if (
		want &&
		(want.entry !== entry || want.marker !== marker || (want.adds !== undefined && !sameAdds(liveAdds, want.adds)))
	) {
		const was = `${want.entry}${want.marker ? ` (account ${want.marker})` : ""}`;
		const now = `${entry}${marker ? ` (account ${marker})` : ""}`;
		return refuse(`${REFUSED.routeChanged}: ${was}, now ${now}`);
	}
	const reading = R.isRef(entry) ? input.data.lookup(entry) : undefined;
	const operation = operationOf(route);
	const api = operation ?? piApiToReadingsApi(input.api);
	if (reading && api && !entrySupportsApi(reading, api))
		return refuse(`${REFUSED.operationMismatch} ${api} for ${entry}`);
	// Not a halt: `/compact` and compacting a full context stay allowed on the same route.
	if ((input.kind === "refresh" || input.timed) && reading && !mayTime(reading))
		return refuse(REFUSED.openRouterTimed, false);
	const seconds = values.lifetime_s;
	if (input.kind === "refresh" && seconds === null) return refuse(REFUSED.lifetime);
	if (input.kind === "refresh" && !((seconds as number) > 0)) return refuse(REFUSED.lifetimeZero);
	if (values.window === null || !(values.window > 0)) return refuse(REFUSED.window);
	if (values.max_output === null || !(values.max_output > 0)) return refuse(REFUSED.output);
	const optionPrices = retentionValues(input.data, route, input.api).map((value) => {
		const optionSituation: Situation = {
			...situation(input.size, value),
			...(api === "messages" && R.isClaudeTtl(value)
				? { claude_block: { ttl: value, preserved: true, eligible: true, client_default: null } }
				: {}),
		};
		return shownValues(input.data, withoutAdds(route), optionSituation).price;
	});
	const { price, implicit: writeAsInput } = effectivePrice(reading, input.api, values.price, optionPrices);
	if (!completePrice(price)) return refuse(REFUSED.price);
	if (!writeAsInput && optionPrices.some((card) => card.cache_write === null)) return refuse(REFUSED.retentionPrices);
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
	const adds = route.kind === "provimux" && route.accounts.length === 1 ? route.accounts[0]!.adds : {};
	const asked = reading
		? askedLifetimeFor(reading, lifetime, adds, {
				api,
				billing_mode: billingMode,
				...(blockActive ? { claude_block: input.claudeBlock } : {}),
			})
		: { value: lifetime, profile: null, retention_s: null };
	if (
		chatPin &&
		(input.carried !== null ||
			input.serviceTier !== null ||
			billingMode !== null ||
			values.raw_billing !== "per_use" ||
			(chatPin === MOONSHOT_PIN &&
				(input.kind !== "refresh" ||
					asked.value !== "5m" ||
					asked.profile !== "short" ||
					asked.retention_s !== 300)))
	)
		return refuse(chatPin.refused, false);
	const quote: Quote = {
		kind: input.kind,
		...(input.region !== undefined ? { region: input.region } : {}),
		...(input.azureBindingKey ? { azureBindingKey: input.azureBindingKey } : {}),
		...(operation ? { operation } : {}),
		entry,
		marker,
		serviceTier: input.serviceTier,
		...(input.api ? { api: input.api } : {}),
		...(billingMode !== null ? { billingMode } : {}),
		billing: values.raw_billing,
		lifetime: { value: asked.value, seconds },
		...(writeAsInput ? { writeAsInput: true } : {}),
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
export function samePriceAt(
	input: DispatchInput,
	quote: Pick<Quote, "writeAsInput" | "price" | "entry" | "region" | "azureBindingKey">,
	size: number,
): boolean {
	if (!input.modelDataOn || regionChanged(input, quote)) return false;
	const serving = servingOf(input, true);
	if ("reason" in serving) return false;
	const { route, lifetime, unknown } = requestLifetime(input.data, serving.route, input.evidence, input.carried, {
		api: input.api,
	});
	if (unknown) return false;
	const blockActive = route === serving.route && lifetime === input.carried;
	const there = shownValues(
		input.data,
		route,
		buildSituation(input, size, lifetime, serving.billingMode, blockActive),
	);
	if (there.entries.length !== 1 || there.entries[0] !== quote.entry || !R.isRef(quote.entry)) return false;
	const { price, implicit } = effectivePrice(input.data.lookup(quote.entry), input.api, there.price);
	// A newly published write rate supersedes the assumption, even when it equals the input rate.
	return implicit === !!quote.writeAsInput && samePrice(price, quote.price);
}

export const writeLimitOf = (size: number): number => size / 10;

export function missCostOf(quote: Pick<Quote, "price" | "size">): number {
	return Math.max(0, (quote.size * quote.price.cache_write - quote.size * quote.price.cache_read) / PER_MILLION);
}

export const situationOf = (quote: Quote, at: string): Situation => ({
	input_tokens: quote.size,
	lifetime: quote.lifetime.value,
	service_tier: quote.serviceTier,
	at,
	...(quote.region !== undefined ? { region: quote.region } : {}),
	...(quote.api ? { api: quote.operation ?? quote.api } : {}),
	...(quote.billingMode !== undefined ? { billing_mode: quote.billingMode } : {}),
});

export { FETCH_APIS };
export const WEBSOCKET_APIS: ReadonlySet<string> = new Set(["openai-codex-responses"]);
