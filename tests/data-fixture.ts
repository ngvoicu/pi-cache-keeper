// providers.dev as the tests give it: summaries in the API's shape for the values a test needs, and the store
// (cache-keeper-models.json) that holds them as the extension saves them, so that every value the extension shows or
// acts on is read from providers.dev's answers by its rules, as in use. Not a test file itself.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_READING } from "../model-data.ts";

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type TieredCost = Rates & { tiers?: Array<Rates & { inputTokensAbove: number }> };

/** The values of one entry, in Pi's words; anything left out is not published (null). */
export interface EntryValues {
	window?: number | null;
	maxOutput?: number | null;
	/** The safe lifetime of each profile, in seconds. */
	short?: number | null;
	long?: number | null;
	/** The price per million tokens; all zero or absent: no price. A part as 0 is published as 0. */
	cost?: TieredCost | null;
	/** The cache-write price of the long option (3600 s), where it differs from `cost.cacheWrite`. */
	longWrite?: number;
	access?: "api" | "subscription";
	billing?: "per_use" | "reference" | "not_applicable" | "unknown";
	priceFrom?: string | null;
	/** Pi's ref the entry is for (`provider/model`). */
	piRef?: string | null;
	/** The cache-retention control: Anthropic's (5m default, 1h long) by default; null: none stated. */
	retention?: Record<string, unknown> | null;
	/** Measured lifetimes of a client (R6). */
	lifetimes?: Array<{ retention_profile: "short" | "long"; basis: "measured" | "documented"; client: string | null; lifetime_s: number }>;
}

const usd = (meter: string, amount: number, lifetime_s: number | null = null) => ({ meter, lifetime_s, lifetime_value: null, amount, currency: "USD", unit: { name: "token", quantity: 1_000_000 } });
const safe = (value: number | null | undefined) => ({ value: value ?? null, at_least: false, source: value == null ? null : "fixture", date: null, unknown_reason: null });

/** Anthropic's control: 5m by default (300 s, short), 1h (3600 s, long), at `cache_control.ttl`. */
export const ANTHROPIC_RETENTION = {
	id: "cache.retention",
	support: "supported",
	when: null,
	bindings: [{ location: "body", path: "/cache_control/ttl", scope: "content_block" }],
	options: [
		{ value: "5m", attributes: { retention_s: 300, profile: "short" }, settings: null, when: null },
		{ value: "1h", attributes: { retention_s: 3600, profile: "long" }, settings: null, when: null },
	],
	default: { value: "5m" },
	conditions: [],
};

/** OpenAI's control: 30m by default (1800 s, short), 12h (43200 s, long) on the Responses API only. */
export const OPENAI_RETENTION = {
	id: "cache.retention",
	support: "supported",
	when: null,
	bindings: [
		{ location: "body", path: "/prompt_cache_options/ttl", scope: "request" },
		{ location: "body", path: "/prompt_cache_breakpoint/ttl", scope: "content_block" },
	],
	options: [
		{ value: "30m", attributes: { retention_s: 1800, profile: "short" }, settings: [{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: "30m" }], when: null },
		{ value: "12h", attributes: { retention_s: 43200, profile: "long" }, settings: [{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: "12h" }], when: { kind: "predicate", field: "request.endpoint", op: "eq", value: "/v1/responses" } },
	],
	default: { value: "30m" },
	conditions: [],
};

/** Moonshot's control: 5m by default, 1h, set by another field in each format. */
const moonshotOption = (value: string, seconds: number, profile: string, endpoints: string[], settings: unknown[]) => ({ value, attributes: { retention_s: seconds, profile }, settings, when: endpoints.length === 1 ? { kind: "predicate", field: "request.endpoint", op: "eq", value: endpoints[0] } : { kind: "predicate", field: "request.endpoint", op: "in", value: endpoints } });
const openAiFormat = (ttl: string) => [{ location: "body", path: "/prompt_cache_options/mode", scope: "request", value: "implicit" }, { location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: ttl }];
const claudeFormat = (ttl: string) => [{ location: "body", path: "/cache_control/type", scope: "request", value: "ephemeral" }, { location: "body", path: "/cache_control/ttl", scope: "request", value: ttl }];
export const MOONSHOT_RETENTION = {
	id: "cache.retention",
	support: "supported",
	when: null,
	bindings: [
		{ location: "body", path: "/prompt_cache_options/ttl", scope: "request" },
		{ location: "body", path: "/cache_control/ttl", scope: "request" },
	],
	options: [
		moonshotOption("5m", 300, "short", ["/v1/chat/completions", "/v1/responses"], openAiFormat("5m")),
		moonshotOption("1h", 3600, "long", ["/v1/chat/completions", "/v1/responses"], openAiFormat("1h")),
		moonshotOption("5m", 300, "short", ["/anthropic/v1/messages"], claudeFormat("5m")),
		moonshotOption("1h", 3600, "long", ["/anthropic/v1/messages"], claudeFormat("1h")),
	],
	default: { value: "5m" },
	conditions: [],
};

/** The control a provider's entries publish, as providers.dev has it: OpenAI's, Moonshot's, else Anthropic's. */
export const retentionOf = (provider: string) => (provider === "openai" ? OPENAI_RETENTION : provider === "moonshotai" || provider === "moonshotai-cn" ? MOONSHOT_RETENTION : ANTHROPIC_RETENTION);

/** A summary of `/api/v1/entries` for `ref` with these values. */
export function summary(ref: string, values: EntryValues = {}): Record<string, unknown> {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const cost = values.cost;
	const priced = cost && (cost.input > 0 || cost.output > 0 || cost.cacheRead > 0 || cost.cacheWrite > 0 || (cost.tiers ?? []).length > 0);
	const writes = (rates: Rates) => (values.longWrite !== undefined ? [usd("text.cache_write", rates.cacheWrite, 300), usd("text.cache_write", values.longWrite, 3600)] : [usd("text.cache_write", rates.cacheWrite)]);
	const rates = priced ? [usd("text.input", cost.input), usd("text.output", cost.output), usd("text.cache_read", cost.cacheRead), ...writes(cost)] : [];
	const tiers = priced
		? (cost.tiers ?? []).map((tier) => ({
				input_tokens_above: tier.inputTokensAbove,
				input: tier.input,
				output: tier.output,
				cache_read: tier.cacheRead,
				cache_write: values.longWrite !== undefined ? null : tier.cacheWrite,
				cache_write_lifetimes: values.longWrite !== undefined ? [{ lifetime_s: 300, lifetime_value: null, price: tier.cacheWrite }, { lifetime_s: 3600, lifetime_value: null, price: values.longWrite }] : [],
			}))
		: [];
	return {
		ref,
		provider,
		model,
		name: model,
		access: values.access ?? "api",
		price_from: values.priceFrom ?? null,
		pricing: { billing: values.billing ?? "per_use" },
		price_in: priced ? cost.input : null,
		price_out: priced ? cost.output : null,
		price_at_publication: { rates, next_change: null, tiers, service_tiers: [] },
		safe: {
			input_window: safe(values.window),
			max_output: safe(values.maxOutput),
			cache_short: safe(values.short),
			cache_long: safe(values.long),
			price: { source: priced ? "fixture" : null, date: null, sources: [] },
		},
		cache_lifetime: { lifetimes: values.lifetimes ?? [] },
		request_controls: { items: values.retention === null ? [] : [values.retention ?? retentionOf(provider)] },
		pi: values.piRef === null ? null : { ref: values.piRef ?? ref },
	};
}

/** The values of a Pi model as one entry gives them (its window, output limit, lifetimes and price). */
export function valuesOfModel(model: { contextWindow?: number; maxTokens?: number; promptCache?: { short?: number; long?: number }; cost?: TieredCost }): EntryValues {
	return {
		...(model.contextWindow ? { window: model.contextWindow } : {}),
		...(model.maxTokens ? { maxOutput: model.maxTokens } : {}),
		...(model.promptCache?.short !== undefined ? { short: model.promptCache.short } : {}),
		...(model.promptCache?.long !== undefined ? { long: model.promptCache.long } : {}),
		...(model.cost ? { cost: model.cost } : {}),
	};
}

type Match = Record<string, { apiKey: string[] | null; login: string[] | null }>;

/** The store as the extension saves it: these summaries, and Pi's providers each matched to the providers.dev provider of its entries. */
export function store(summaries: Array<Record<string, unknown>>, extra: { piProviders?: Match; upstreams?: unknown; written?: unknown; checkedAt?: number; listings?: Record<string, unknown> } = {}): Record<string, unknown> {
	const providers: Record<string, unknown[]> = {};
	for (const one of summaries) (providers[one.provider as string] ??= []).push(one);
	const piProviders: Match = {};
	for (const one of summaries) {
		const piRef = (one.pi as { ref?: string } | null)?.ref;
		const piProvider = piRef ? piRef.slice(0, piRef.indexOf("/")) : (one.provider as string);
		const held = (piProviders[piProvider] ??= { apiKey: [], login: [] });
		const way = one.access === "subscription" ? held.login : held.apiKey;
		if (!way?.includes(one.provider as string)) way?.push(one.provider as string);
	}
	// A provider with entries of one access only: its other way in is the same provider.
	for (const held of Object.values(piProviders)) {
		if (held.login?.length === 0) held.login = [...(held.apiKey ?? [])];
		if (held.apiKey?.length === 0) held.apiKey = [...(held.login ?? [])];
	}
	return {
		version: 1,
		reading: DATA_READING,
		checkedAt: extra.checkedAt ?? Date.now(),
		datasetVersion: "fixture",
		piProviders: { ...piProviders, ...extra.piProviders },
		providers,
		listings: extra.listings ?? Object.fromEntries(Object.keys(providers).map((id) => [id, null])),
		upstreams: extra.upstreams ?? {},
		written: extra.written ?? {},
	};
}

/** A harness that starts another Pi process leaves the previous process's catalog behind. */
export function resetProcessModelData(): void {
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-cache-keeper.start-data")];
}

/** Writes the store into the agent directory, for the extension to load when it starts. */
export function writeStore(dir: string, held: Record<string, unknown>): void {
	writeFileSync(join(dir, "cache-keeper-models.json"), JSON.stringify(held));
}

/**
 * The store for some Pi models: each one an entry at its own provider, by its ref, with the model's own values (its
 * cache-retention control `retention` where given, else its provider's), and,
 * for Pi's subscription login of that provider, a subscription entry at `<provider>-login` with the same values,
 * counted at the API entry's price where it has one (billing reference), else with no per-token price.
 */
export function storeForModels(
	models: Array<{ provider: string; id: string; contextWindow?: number; maxTokens?: number; promptCache?: { short?: number; long?: number }; cost?: TieredCost; retention?: Record<string, unknown> }>,
	extra: Parameters<typeof store>[1] = {},
): Record<string, unknown> {
	const summaries = models.flatMap((model) => {
		const values = valuesOfModel(model);
		const priced = summary(`${model.provider}/${model.id}`, values).price_in !== null;
		return [
			summary(`${model.provider}/${model.id}`, { ...values, retention: model.retention ?? retentionOf(model.provider) }),
			summary(`${model.provider}-login/${model.id}`, { ...values, retention: model.retention ?? retentionOf(model.provider), access: "subscription", billing: priced ? "reference" : "not_applicable", priceFrom: priced ? `${model.provider}/${model.id}` : null }),
		];
	});
	const piProviders = Object.fromEntries(models.map((model) => [model.provider, { apiKey: [model.provider], login: [`${model.provider}-login`] }]));
	return store(summaries, { ...extra, piProviders: { ...piProviders, ...extra.piProviders } });
}

/**
 * The adapter's send, as Pi's adapters make it: the request goes out through the transport its caller passed (pi-ai's
 * StreamOptions.fetch), which answers here without a network. A transport that refuses (the gate at the send) throws,
 * as the adapter's request would.
 */
export async function sendThrough(options: { fetch?: typeof fetch } | undefined): Promise<void> {
	if (!options?.fetch) return;
	const real = globalThis.fetch;
	globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
	try {
		await options.fetch("https://fixture.invalid/v1/messages", { method: "POST" });
	} finally {
		globalThis.fetch = real;
	}
}

/** A fixture transport behind the caller's own (`options.fetch`, where it passed one): the request goes through the caller's check at its send first. */
export function viaCaller(caller: typeof fetch | undefined, fake: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>): typeof fetch {
	if (!caller) return fake as typeof fetch;
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const real = globalThis.fetch;
		globalThis.fetch = fake as typeof fetch;
		try {
			return await caller(input, init);
		} finally {
			globalThis.fetch = real;
		}
	}) as typeof fetch;
}
