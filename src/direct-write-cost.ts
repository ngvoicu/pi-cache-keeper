/** Direct OpenAI Responses writes, priced from the lifetime split Pi drops when normalizing usage. */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import { cacheInstructions } from "./cache-sites.ts";
import { isNonNegInt, isObj, type ReadingsCatalog } from "../readings/index.ts";
import { resolvePiReadings } from "./shown-routes.ts";
import { retentionWire, shownValues, type Route } from "./shown.ts";
import type { CapturedRequest } from "./state-types.ts";

export const isDirectOpenAI = (model: CapturedRequest["model"]) =>
	model.provider === "openai" && model.api === "openai-responses" && model.baseUrl === "https://api.openai.com/v1";

export function directWriteRequest(catalog: ReadingsCatalog, route: Route, request: CapturedRequest) {
	const { model, payload, at, sentSeq } = request;
	if (
		route.kind !== "pi_key" ||
		!isDirectOpenAI(model) ||
		route.pi_model !== model.id ||
		model.provider !== route.pi_provider ||
		route.base_url !== model.baseUrl ||
		!payload ||
		payload.model !== model.id ||
		sentSeq === undefined
	)
		return;
	const options = payload.prompt_cache_options;
	if (
		!isObj(options) ||
		(options.ttl !== "12h" && options.ttl !== "30m") ||
		payload.prompt_cache_retention !== undefined
	)
		return;
	const { entries, listingOnly, incomplete } = resolvePiReadings(catalog, route);
	if (
		incomplete ||
		listingOnly.length ||
		entries.length !== 1 ||
		entries[0].provider !== "openai" ||
		entries[0].model !== model.id ||
		entries[0].access !== "api"
	)
		return;

	// Match the actual wire field. Profile names and prices are catalog data.
	const profile = (tier: "short" | "long", ttl: string) => {
		const wire = retentionWire(catalog, route, model.api, tier);
		const setting = wire?.settings[0];
		return wire?.settings.length === 1 &&
			setting?.scope === "request" &&
			setting.path === "/prompt_cache_options/ttl" &&
			setting.value === ttl
			? wire.profile
			: undefined;
	};
	const short = profile("short", "30m");
	const long = profile("long", "12h");
	if (!short || !long || short === long) return;
	let asksLong = options.ttl === "12h";
	for (const { key, value } of cacheInstructions(payload)) {
		if (key === "prompt_cache_options") continue;
		if (key !== "prompt_cache_breakpoint" || !isObj(value)) return;
		if (value.ttl === "12h") asksLong = true;
		else if (value.ttl !== undefined && value.ttl !== "30m") return;
	}
	if (!asksLong) return;
	return { catalog, route, short, long, at: new Date(at).toISOString(), sentSeq };
}

type WriteRequest = NonNullable<ReturnType<typeof directWriteRequest>>;

/** Retain counts and billing facts only. A warmer can use the same event hook with a different response ID. */
export function writeEvidence(event: ProviderStreamEvent, request: WriteRequest) {
	const { data } = event;
	if (
		event.provider !== "openai" ||
		event.api !== "openai-responses" ||
		event.model !== request.route.pi_model ||
		!isObj(data) ||
		!isObj(data.response)
	)
		return;
	const response = data.response;
	const { id, usage, status, service_tier, incomplete_details } = response;
	if (
		typeof id !== "string" ||
		!id.trim() ||
		(response.model !== undefined && response.model !== event.model) ||
		response.error != null
	)
		return;
	const truncated =
		data.type === "response.incomplete" &&
		status === "incomplete" &&
		isObj(incomplete_details) &&
		incomplete_details.reason === "max_output_tokens";
	if (!truncated && !(data.type === "response.completed" && status === "completed" && incomplete_details == null))
		return;
	if (service_tier !== "default" && service_tier !== "priority" && service_tier !== "flex") return;
	if (!isObj(usage) || !isObj(usage.input_tokens_details)) return;
	const { input_tokens: prompt, output_tokens: output, total_tokens: total, output_tokens_details } = usage;
	const {
		cached_tokens: read,
		cache_write_tokens: write,
		cache_write_tokens_details: split,
	} = usage.input_tokens_details;
	if (!isObj(split)) return;
	const { ttl_30m_tokens: short, ttl_12h_tokens: long, ...other } = split;
	const reasoning = isObj(output_tokens_details) ? (output_tokens_details.reasoning_tokens ?? 0) : 0;
	if (
		!isNonNegInt(prompt) ||
		!isNonNegInt(output) ||
		!isNonNegInt(read) ||
		!isNonNegInt(write) ||
		!isNonNegInt(short) ||
		!isNonNegInt(long) ||
		!isNonNegInt(reasoning) ||
		reasoning > output ||
		read + write > prompt ||
		short + long !== write ||
		long === 0 ||
		Object.values(other).some((n) => n !== 0) ||
		(total !== undefined && (!isNonNegInt(total) || total !== prompt + output))
	)
		return;
	return {
		id,
		truncated,
		serviceTier: service_tier === "default" ? "standard" : service_tier,
		prompt,
		output,
		read,
		write,
		short,
		long,
		reasoning,
		total: total ?? 0,
	};
}

type Evidence = NonNullable<ReturnType<typeof writeEvidence>>;
const validPrice = (price: number | null): price is number => price !== null && Number.isFinite(price) && price >= 0;
const close = (a: number, b: number) => Number.isFinite(b) && Math.abs(a - b) <= 1e-12 * Math.max(1, a, b);

/** Only replace a reconciling default estimate, leaving every token and other cost component intact. */
export function correctWriteCost(
	request: WriteRequest,
	evidence: Evidence,
	message: AssistantMessage,
): AssistantMessage | undefined {
	const { catalog, route, at } = request;
	const { truncated, id, serviceTier, prompt, read, write, output, short, long, total, reasoning } = evidence;
	const { usage, api, model, stopReason } = message;
	if (
		message.provider !== "openai" ||
		api !== "openai-responses" ||
		model !== route.pi_model ||
		(message.responseModel !== undefined && message.responseModel !== model) ||
		message.responseId !== id ||
		(truncated ? stopReason !== "length" : stopReason !== "stop" && stopReason !== "toolUse")
	)
		return;
	if (
		usage.input !== prompt - read - write ||
		usage.cacheRead !== read ||
		usage.cacheWrite !== write ||
		usage.output !== output ||
		usage.totalTokens !== total ||
		(usage.reasoning ?? 0) !== reasoning ||
		usage.cacheWrite1h !== undefined
	)
		return;
	const { cost } = usage;
	if (
		!cost ||
		cost.totalFromProvider ||
		![cost.input, cost.cacheRead, cost.cacheWrite, cost.output, cost.total].every(validPrice)
	)
		return;
	const rest = cost.input + cost.output + cost.cacheRead;
	if (!close(cost.total, rest + cost.cacheWrite)) return;
	const rate = (lifetime: string | null) => {
		const values = shownValues(catalog, route, {
			api,
			at,
			input_tokens: prompt,
			service_tier: serviceTier,
			lifetime,
		});
		return values.billing === "per_use" &&
			values.access === "api" &&
			values.entries.length === 1 &&
			values.entries[0] === `openai/${model}`
			? values.price.cache_write
			: null;
	};
	const baseline = rate(null);
	if (!validPrice(baseline) || !close(cost.cacheWrite, (write * baseline) / 1_000_000)) return;
	const shortRate = rate(request.short);
	const longRate = rate(request.long);
	if (shortRate !== baseline || !validPrice(longRate)) return;
	const cacheWrite = (short * shortRate + long * longRate) / 1_000_000;
	if (!validPrice(rest + cacheWrite) || close(cacheWrite, cost.cacheWrite)) return;
	return {
		...message,
		usage: { ...usage, cost: { ...cost, cacheWrite, total: rest + cacheWrite, totalFromProvider: false } },
	};
}
