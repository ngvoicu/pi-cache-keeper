// providers.dev v3 fixture builders and bridge harness for tests.
// Builds readings as `/api/v3/readings/{provider}` sends them and saves schema-valid `ReadingsDiskCache` objects to
// `<agentDir>/tmp/cache-keeper-readings.json` (`0600`), so every value the extension shows or acts on passes through
// `readings/validate.ts` and `readings/select.ts`. Not a test file itself.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ConfirmedTurnOutcomeEvent,
	type GatewayAccountView,
	type GatewayCapabilities,
	type GatewayProtocolStatus,
	type KeeperFetchMode,
	type KeeperPinFormat,
	type KeeperTurnOutcome,
	type ModelRouteView,
	type ProvimuxBridgeMessage,
	type ProvimuxBridgeV5,
	type TurnOperationKind,
	type UnattributedReason,
} from "../src/bridge-client.ts";
import { saveWrittenOverrides, type Written } from "../src/models-overrides.ts";
import * as R from "../readings/index.ts";
import { getProfileRuntime, resetProfileRuntime } from "../src/runtime.ts";

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type TieredCost = Rates & { tiers?: Array<Rates & { inputTokensAbove: number }> };

/** A Pi model that reaches a reading: the Pi provider, how it signs in, and the model id it sends. */
export type PiName = { provider: string; sign_in: "api_key" | "login"; model: string };
/**
 * A reading as `/readings/{provider}` sends it, with the provider it belongs to and the Pi models that reach it where
 * they are not its own provider and model. `store` turns `pi` into `meta.directory.pi_routes` and variants.
 */
export type FixtureReading = R.ReadingJSON & { provider: string; pi?: readonly PiName[] };
/** A `cache.retention` control as a reading publishes it: the first option names the short profile. */
export type Retention = NonNullable<R.CacheJSON["retention"]>;
/** Published hits and checks (any value, so unreadable ones can be tested). */
export type Counts = { hits?: unknown; checks?: unknown };

/** The values of one reading; anything omitted is unpublished. */
export interface EntryValues {
	window?: number | null;
	maxOutput?: number | null;
	/** Safe rely-on lifetime of each profile, in seconds (`null` = unpublished). */
	short?: number | null;
	long?: number | null;
	/** Price per million tokens; all zero or absent: unpublished. Explicit 0 on a priced entry is kept as 0. */
	cost?: TieredCost | null;
	/** Explicit cache-write price for the long profile, where it differs from `cost.cacheWrite`. */
	longWrite?: number;
	access?: "api" | "subscription" | null;
	billing?: "per_use" | "reference" | "not_applicable" | "unknown";
	priceFrom?: string | null;
	/** Pi ref (`provider/model`) that reaches this reading where it is not the reading's own; `null` = none. */
	piRef?: string | null;
	/** Pi models that reach this reading (overrides `piRef`). */
	pi?: readonly PiName[];
	/** `cache.retention`; `null` = none stated. */
	retention?: Retention | null;
	/** The short and long profile ids, where they are not the retention's (`short` and `long` without one). */
	ids?: { short: string; long: string | null };
	/** Lifetimes by client (`client: "agent+cliproxyapi"` publishes `through`), with the checks a client's rests on. */
	lifetimes?: Array<{
		retention_profile: "short" | "long";
		client: string | null;
		lifetime_s: number;
		hits?: number;
		checks?: number;
	}>;
	/** Published `hit_rate_inside` of each profile (any value, so malformed ones can be tested); omitted: none published. */
	rate?: { short?: unknown; long?: unknown };
	/** Published `hits` and `checks` of each profile; omitted: none published. */
	checks?: { short?: Counts; long?: Counts };
	/** Profile source (defaults to providers.dev for published lifetimes). Explicit undefined omits the field. */
	source?: { short?: unknown; long?: unknown };
	/** `cache.support`; omitted: `"yes"` with a profile, else `"unknown"`. */
	support?: "yes" | "no" | "unknown";
	/** Lower-bound flags for `input_window` / `max_output`. */
	atLeast?: { window?: boolean; maxOutput?: boolean };
	/** Where both limits come from (default `"providers.dev"`). */
	limitSource?: R.Source;
	/** False for a listing-only row (default true: a full providers.dev entry). */
	entry?: boolean;
	/** Optional custom `price.text` table (replaces the generated one). */
	textRates?: R.Table<R.Card | null>;
	/** Optional custom `price.billing` table (replaces the generated one). */
	billingRules?: R.Table<R.Billing>;
	/** Optional custom `cache.regimes` table (replaces the generated one). */
	regimes?: R.Table<string | null>;
	/** The APIs it is served on, the recommended one first. */
	apis?: readonly string[];
	/** The API listed first, where it is not the default's first. */
	recommendedApi?: string;
}

const claudeTtl = (ttl: string): R.Setting[] => [
	{ location: "body", path: "/cache_control/ttl", scope: "content_block", value: ttl },
];
/** Anthropic's `cache.retention`: the 5m (short) and 1h (long) profiles at `/cache_control/ttl`. */
export const ANTHROPIC_RETENTION: Retention = {
	options: [
		{ profile: "5m", settings: claudeTtl("5m") },
		{ profile: "1h", settings: claudeTtl("1h") },
	],
};

const openAiTtl = (ttl: string): R.Setting[] => [
	{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: ttl },
];
/** OpenAI's `cache.retention`: 30m (short) everywhere, 12h (long) on the Responses API only. */
export const OPENAI_RETENTION: Retention = {
	options: [
		{ profile: "30m", settings: openAiTtl("30m") },
		{ profile: "12h", when: { api: "responses" }, settings: openAiTtl("12h") },
	],
};

const openAiFormat = (ttl: string): R.Setting[] => [
	{ location: "body", path: "/prompt_cache_options/mode", scope: "request", value: "implicit" },
	{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: ttl },
];
const claudeFormat = (ttl: string): R.Setting[] => [
	{ location: "body", path: "/cache_control/type", scope: "request", value: "ephemeral" },
	{ location: "body", path: "/cache_control/ttl", scope: "request", value: ttl },
];
/** Moonshot's `cache.retention`: 5m/1h with separate fields per API format. */
export const MOONSHOT_RETENTION: Retention = {
	options: [
		{ profile: "5m", when: { api: "chat-completions" }, settings: openAiFormat("5m") },
		{ profile: "1h", when: { api: "chat-completions" }, settings: openAiFormat("1h") },
		{ profile: "5m", when: { api: "responses" }, settings: openAiFormat("5m") },
		{ profile: "1h", when: { api: "responses" }, settings: openAiFormat("1h") },
		{ profile: "5m", when: { api: "messages" }, settings: claudeFormat("5m") },
		{ profile: "1h", when: { api: "messages" }, settings: claudeFormat("1h") },
	],
};

const isMoonshot = (provider: string) => provider === "moonshotai" || provider === "moonshotai-cn";

export const retentionOf = (provider: string): Retention =>
	provider === "openai" ? OPENAI_RETENTION : isMoonshot(provider) ? MOONSHOT_RETENTION : ANTHROPIC_RETENTION;

/** The short and long profile ids of a retention control: its first option's profile, then the next other one. */
export function profileIds(retention: Retention | null): { short: string; long: string | null } {
	if (!retention) return { short: "short", long: "long" };
	const short = retention.options[0]!.profile;
	return { short, long: retention.options.find((option) => option.profile !== short)?.profile ?? null };
}

const durationSeconds = (id: string): number | undefined => {
	const m = /^(\d+)(s|m|h|d)$/.exec(id);
	return m ? Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86_400 }[m[2] as "s" | "m" | "h" | "d"] : undefined;
};

const defaultRetentionSeconds = (id: string, provider: string, tier: "short" | "long"): number => {
	const parsed = durationSeconds(id);
	if (parsed !== undefined) return parsed;
	if (provider === "openai") return tier === "short" ? 1800 : 43_200;
	return tier === "short" ? 300 : 3600;
};

function makeCard(r: Rates, ids: { short: string; long: string | null }, longWrite?: number): R.Card {
	return {
		input: r.input,
		output: r.output,
		cache_read: r.cacheRead,
		cache_write:
			longWrite !== undefined && ids.long !== null
				? { [ids.short]: r.cacheWrite, [ids.long]: longWrite }
				: { "*": r.cacheWrite },
	};
}

function buildRegimes(
	retention: Retention | null,
	profiles: Record<string, R.Profile>,
	shortId: string,
): R.Table<string | null> {
	const rules: R.Rule<string | null>[] = [];
	const seen = new Set<string>();
	for (const option of retention?.options ?? []) {
		if (!Object.hasOwn(profiles, option.profile)) continue;
		const when: R.When = { ...option.when, cache_hint: option.profile };
		const key = R.structuralKey(when);
		if (seen.has(key)) continue;
		seen.add(key);
		rules.push({ when, value: option.profile });
	}
	const fallback = Object.hasOwn(profiles, shortId) ? shortId : null;
	rules.push(rules.length > 0 ? { when: { cache_hint: "none" }, value: fallback } : { when: {}, value: fallback });
	return rules;
}

const defaultApis = (provider: string): string[] =>
	provider === "openai"
		? ["responses", "chat-completions"]
		: isMoonshot(provider)
			? ["chat-completions", "responses", "messages"]
			: ["messages", "responses", "chat-completions"];

/** Build a schema-valid wire reading for `ref` (`"provider/model"`). */
export function summary(ref: string, values: EntryValues = {}): FixtureReading {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const retention = values.retention === null ? null : (values.retention ?? retentionOf(provider));
	const ids = values.ids ?? profileIds(retention);
	const hasOption = (id: string | null) => id !== null && (retention?.options ?? []).some((o) => o.profile === id);
	const rely = { short: values.short ?? null, long: values.long ?? null };
	const through: Record<"short" | "long", Record<string, { rely_on_s: number; hits?: number; checks?: number }>> = {
		short: {},
		long: {},
	};
	for (const lifetime of values.lifetimes ?? []) {
		const tier = lifetime.retention_profile;
		if (lifetime.client === null) rely[tier] = lifetime.lifetime_s;
		else {
			through[tier][lifetime.client] = {
				rely_on_s: lifetime.lifetime_s,
				...(lifetime.hits !== undefined ? { hits: lifetime.hits } : {}),
				...(lifetime.checks !== undefined ? { checks: lifetime.checks } : {}),
			};
		}
	}
	const profiles: Record<string, R.Profile> = {};
	for (const tier of ["short", "long"] as const) {
		const id = ids[tier];
		if (id === null) continue;
		const clients = Object.keys(through[tier]).length > 0;
		if (!hasOption(id) && rely[tier] === null && !clients) continue;
		const retentionSeconds = hasOption(id) ? defaultRetentionSeconds(id, provider, tier) : rely[tier];
		// A fixture lifetime is checked unless the caller supplies a source (including explicit omission).
		const published: Record<string, unknown> = {
			...(rely[tier] !== null ? { rely_on_s: rely[tier] } : {}),
			...(retentionSeconds !== null ? { retention_s: retentionSeconds } : {}),
			...(clients ? { through: through[tier] } : {}),
		};
		if (values.rate && Object.hasOwn(values.rate, tier)) published.hit_rate_inside = values.rate[tier];
		const counts = values.checks?.[tier];
		if (counts) Object.assign(published, counts);
		if (values.source && Object.hasOwn(values.source, tier)) {
			if (values.source[tier] !== undefined) published.source = values.source[tier];
			published.date = "2026-12-08";
		} else if (rely[tier] !== null) published.source = "providers.dev";
		profiles[id] = published as R.Profile;
	}
	// Every profile a retention option names is published.
	for (const option of retention?.options ?? []) profiles[option.profile] ??= {};

	const cost = values.cost;
	const priced = Boolean(
		cost &&
			(cost.input > 0 ||
				cost.output > 0 ||
				cost.cacheRead > 0 ||
				cost.cacheWrite > 0 ||
				(cost.tiers ?? []).length > 0),
	);
	let text: R.Rule<R.Card | null>[] = [];
	if (values.textRates) {
		text = [...values.textRates];
	} else if (priced && cost) {
		const sortedTiers = [...(cost.tiers ?? [])].sort((a, b) => b.inputTokensAbove - a.inputTokensAbove);
		for (const tier of sortedTiers) {
			text.push({
				when: { context_tokens_gt: tier.inputTokensAbove },
				value: makeCard(tier, ids, values.longWrite),
			});
		}
		text.push({ when: {}, value: makeCard(cost, ids, values.longWrite) });
	}
	const billingKind = values.billing ?? "per_use";
	const referenceTo = (target: R.Ref): R.Reference => ({
		status: "known",
		ref: target,
		...(text.length > 0 ? { text } : {}),
	});
	let billing: R.Table<R.Billing>;
	let reference: R.Reference | undefined;
	let ownText = text;
	if (values.billingRules) {
		billing = values.billingRules;
		if (values.priceFrom && R.isRef(values.priceFrom)) reference = referenceTo(values.priceFrom);
	} else if (billingKind === "per_use") {
		billing = [{ when: {}, value: "per_use" }];
	} else if (billingKind === "reference") {
		// As subscription readings publish it: their own text table beside the reference's.
		billing = [{ when: {}, value: "included" }];
		reference = referenceTo((values.priceFrom && R.isRef(values.priceFrom) ? values.priceFrom : ref) as R.Ref);
	} else if (billingKind === "not_applicable") {
		billing = [{ when: {}, value: "included" }];
		ownText = [];
	} else {
		billing = [{ when: {}, value: null }];
	}

	const access = values.access === undefined ? "api" : values.access;
	let pi: PiName[] = [];
	if (values.pi) {
		pi = [...values.pi];
	} else if (values.piRef !== null && values.piRef !== undefined && values.piRef !== ref) {
		const s = values.piRef.indexOf("/");
		if (s > 0) {
			const sign_in = access === "subscription" ? "login" : "api_key";
			pi = [{ provider: values.piRef.slice(0, s), sign_in, model: values.piRef.slice(s + 1) }];
		}
	}

	const apis = values.apis ? [...values.apis] : defaultApis(provider);
	if (values.recommendedApi !== undefined) {
		apis.splice(apis.indexOf(values.recommendedApi) >>> 0, 1);
		apis.unshift(values.recommendedApi);
	}
	const limitSource = values.limitSource ?? "providers.dev";
	const limit = (value: number | null | undefined, atLeast: boolean | undefined): R.Limit | undefined =>
		value === null || value === undefined
			? undefined
			: { value, source: limitSource, ...(atLeast ? { at_least: true as const } : {}) };
	const input_window = limit(values.window, values.atLeast?.window);
	const max_output = limit(values.maxOutput, values.atLeast?.maxOutput);
	const hasProfiles = Object.keys(profiles).length > 0;
	const support = values.support ?? (hasProfiles ? "yes" : "unknown");
	let cache: R.CacheJSON;
	if (support === "no" || !hasProfiles) cache = { support };
	else {
		cache = {
			support,
			short_profile: ids.short,
			...(ids.long !== null && Object.hasOwn(profiles, ids.long) ? { long_profile: ids.long } : {}),
			profiles,
			regimes: values.regimes ?? buildRegimes(retention, profiles, ids.short),
			...(retention ? { retention } : {}),
		};
	}

	return {
		provider,
		model,
		name: model,
		...(values.entry === false ? { listing_only: true as const } : {}),
		...(access ? { access } : {}),
		...(input_window || max_output
			? { limits: { ...(input_window ? { input_window } : {}), ...(max_output ? { max_output } : {}) } }
			: {}),
		modalities: { input: ["text"], output: ["text"] },
		apis,
		price: {
			...(ownText.length > 0 ? { text: ownText, source: "providers.dev" as const } : {}),
			billing,
			...(reference ? { reference } : {}),
		},
		cache,
		...(pi.length > 0 ? { pi } : {}),
	};
}

/** Alias of `summary`. */
export const reading = summary;

/** The wire reading of a fixture reading: its Pi models' ids other than its own become variants. */
export function wireOf(fixture: FixtureReading): R.ReadingJSON {
	const { provider: _provider, pi, ...wire } = fixture;
	const variants = [...(wire.variants ?? [])];
	for (const name of pi ?? []) {
		if (name.model !== wire.model && !variants.includes(name.model)) variants.push(name.model);
	}
	return variants.length > 0 ? { ...wire, variants } : wire;
}

/** A fixture reading as the catalog holds it. */
export const decoded = (fixture: FixtureReading): R.Reading => R.decodeReading(fixture.provider, wireOf(fixture));

/** Extract `EntryValues` from a Pi `Model`-like object. */
export function valuesOfModel(model: {
	contextWindow?: number;
	maxTokens?: number;
	promptCache?: { short?: number; long?: number };
	cost?: TieredCost;
}): EntryValues {
	return {
		...(model.contextWindow ? { window: model.contextWindow } : {}),
		...(model.maxTokens ? { maxOutput: model.maxTokens } : {}),
		...(model.promptCache?.short !== undefined ? { short: model.promptCache.short } : {}),
		...(model.promptCache?.long !== undefined ? { long: model.promptCache.long } : {}),
		...(model.cost ? { cost: model.cost } : {}),
	};
}

export type PiProviderMatch = Record<string, { apiKey: string[] | null; login: string[] | null }>;

export interface StoredFixture {
	cache: R.ReadingsDiskCache;
	written?: Record<string, Record<string, Written>>;
}

export interface StoreExtra {
	piProviders?: PiProviderMatch;
	written?: Record<string, Record<string, Written>>;
	checkedAt?: number;
	generatedAt?: string;
	datasetVersion?: string;
}

/**
 * Build a validated `ReadingsDiskCache` (plus optional `written` overrides map) from fixture readings. Each reading's
 * own provider is a Pi provider routed to it (by its access), unless Pi models name it (`pi`).
 * Defaults `generated_at` to `"1970-01-01T00:00:00.000Z"` so tests using mocked `Date.now() = 100_000_000`
 * satisfy `instantKey(at) >= instantKey(generated_at)` in `readings/select.ts`.
 */
export function store(
	readings: readonly FixtureReading[],
	extra: StoreExtra = {},
): R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> } {
	const byProvider = new Map<string, R.ReadingJSON[]>();
	for (const r of readings) {
		const list = byProvider.get(r.provider) ?? [];
		list.push(wireOf(r));
		byProvider.set(r.provider, list);
	}
	const piProviders: PiProviderMatch = {};
	const route = (piProvider: string, signIn: "api_key" | "login", provider: string) => {
		piProviders[piProvider] ??= { apiKey: [], login: [] };
		const held = piProviders[piProvider];
		const way = signIn === "login" ? held.login : held.apiKey;
		if (way && !way.includes(provider)) way.push(provider);
	};
	for (const r of readings) {
		if (r.pi?.length) for (const name of r.pi) route(name.provider, name.sign_in, r.provider);
		else route(r.provider, r.access === "subscription" ? "login" : "api_key", r.provider);
	}
	for (const held of Object.values(piProviders)) {
		if (held.login?.length === 0) held.login = [...(held.apiKey ?? [])];
		if (held.apiKey?.length === 0) held.apiKey = [...(held.login ?? [])];
	}
	const mergedMatch: PiProviderMatch = { ...piProviders, ...extra.piProviders };
	const listed = new Set<string>(byProvider.keys());
	for (const m of Object.values(mergedMatch)) {
		for (const p of m.apiKey ?? []) listed.add(p);
		for (const p of m.login ?? []) listed.add(p);
	}
	const snapshot: R.Snapshot = {
		contract_version: 3,
		dataset_version: extra.datasetVersion ?? "fixture",
		generated_at: extra.generatedAt ?? "1970-01-01T00:00:00.000Z",
	};
	const pi_routes: R.PiWay[] = Object.entries(mergedMatch).map(([pi_provider, m]) => ({
		pi_provider,
		api_key: m.apiKey,
		login: m.login,
	}));
	const meta: R.Meta = { ...snapshot, directory: { providers: [...listed].sort(), pi_routes } };
	const providers: Record<string, { etag: string | null; body: R.One<R.ProviderReadings> }> = {};
	for (const [provider, list] of byProvider) {
		providers[provider] = { etag: null, body: { meta: snapshot, data: { provider, readings: list } } };
	}
	const disk: R.ReadingsDiskCache = {
		format: R.READINGS_CACHE_FORMAT,
		checked_at: new Date(extra.checkedAt ?? Date.now()).toISOString(),
		snapshot,
		meta: { etag: null, body: meta },
		providers,
	};
	if (!R.parseDiskCache(disk)) throw new Error("data-fixture.store() built an invalid ReadingsDiskCache");
	if (extra.written) {
		Object.defineProperty(disk, "__written", { value: extra.written, enumerable: false, configurable: true });
	}
	return disk as R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> };
}

/** Build an in-memory `ReadingsCatalog` from fixture readings. */
export function catalogOf(readings: readonly FixtureReading[], extra: StoreExtra = {}): R.ReadingsCatalog {
	const disk = store(readings, extra);
	return R.createReadingsCatalog(
		disk.meta.body,
		Object.values(disk.providers).map((p) => p.body.data),
		true,
	);
}

function clearStartState(p: ReturnType<typeof getProfileRuntime>): void {
	p.start.at = new Date().toISOString();
	p.start.directClient = undefined;
	p.start.heldCatalog = undefined;
	p.start.checkedAt = undefined;
	p.start.lastWarning = undefined;
}

/** Clear only the startup catalog state (preserving `warmMisses` and `stopSeen`, mirroring legacy `start-data` reset). */
export function resetProcessModelData(agentDir?: string, instanceScope?: string): void {
	if (agentDir === undefined) {
		const envDir = process.env.PI_CODING_AGENT_DIR;
		if (envDir) {
			clearStartState(getProfileRuntime(envDir, instanceScope));
			return;
		}
		resetProfileRuntime();
		return;
	}
	clearStartState(getProfileRuntime(agentDir, instanceScope));
}

/** Write a `ReadingsDiskCache` into `<dir>/tmp/cache-keeper-readings.json` (`0600`) (and optional overrides file). */
export function writeStore(
	dir: string,
	held: R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> },
): string {
	const target = R.readingsCachePath(dir);
	mkdirSync(join(R.canonicalDir(dir), "tmp"), { recursive: true });
	writeFileSync(target, JSON.stringify(held), { mode: 0o600 });
	if (held.__written) saveWrittenOverrides(dir, held.__written);
	return target;
}

const fixtureApiName = (api: string | undefined): string | undefined => {
	if (!api) return undefined;
	if (api === "anthropic-messages") return "messages";
	if (
		api === "openai-responses" ||
		api === "azure-openai-responses" ||
		api === "openai-codex-responses" ||
		api === "provimux-codex-responses"
	)
		return "responses";
	if (api === "openai-completions" || api === "mistral-conversations") return "chat-completions";
	if (api === "google-generative-ai" || api === "google-vertex") return "generate-content";
	if (api === "google-interactions") return "interactions";
	if (api === "bedrock-converse-stream") return "converse";
	return api;
};

/** Build a disk cache for Pi models: `<provider>/<id>` (API) and `<provider>-login/<id>` (subscription). */
export function storeForModels(
	models: Array<{
		provider: string;
		id: string;
		api?: string;
		contextWindow?: number;
		maxTokens?: number;
		promptCache?: { short?: number; long?: number };
		cost?: TieredCost;
		retention?: Retention | null;
	}>,
	extra: StoreExtra = {},
): R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> } {
	const readings = models.flatMap((model) => {
		const values = valuesOfModel(model);
		const mapped = fixtureApiName(model.api);
		const apis = mapped ? [...new Set([mapped, ...defaultApis(model.provider)])] : undefined;
		const apiReading = summary(`${model.provider}/${model.id}`, {
			...values,
			...(apis ? { apis } : {}),
			retention: model.retention === undefined ? retentionOf(model.provider) : model.retention,
		});
		const priced = (apiReading.price?.text?.length ?? 0) > 0;
		const loginReading = summary(`${model.provider}-login/${model.id}`, {
			...values,
			...(apis ? { apis } : {}),
			retention: model.retention === undefined ? retentionOf(model.provider) : model.retention,
			access: "subscription",
			billing: priced ? "reference" : "not_applicable",
			priceFrom: priced ? `${model.provider}/${model.id}` : null,
		});
		return [apiReading, loginReading];
	});
	const piProviders: PiProviderMatch = Object.fromEntries(
		models.map((model) => [model.provider, { apiKey: [model.provider], login: [`${model.provider}-login`] }]),
	);
	return store(readings, { ...extra, piProviders: { ...piProviders, ...extra.piProviders } });
}

/** A route as a test lists it: an account without its own `keeperPin` pins what the gateway pins. */
export type FixtureRoute = Omit<ModelRouteView, "accounts"> & {
	readonly accounts: readonly (Omit<GatewayAccountView, "keeperPin"> &
		Partial<Pick<GatewayAccountView, "keeperPin">>)[];
};

/** Helper to mount a fake `provimux:bridge:v5` host over a Pi `EventBus`. */
export interface FakeBridgeOptions {
	agentDir: string;
	instanceScope?: string;
	providerId?: string;
	catalog?: R.ReadingsCatalog;
	client?: R.ReadingsClient;
	routes?: Record<string, FixtureRoute>;
	rebindPending?: boolean;
	/**
	 * The formats the gateway pins; Claude Messages where not given. An account a route lists without its own
	 * `keeperPin` is listed as pinning these.
	 */
	keeperPinFormats?: readonly KeeperPinFormat[];
	/** The APIs pi-provimux's own stream sends a Keeper request through the fetch passed; none where not given. */
	keeperFetchSupportedApis?: readonly string[];
	keeperOutcomesSupported?: boolean;
	sessionRouteSupported?: boolean;
	rootOrigin?: string;
	authHeader?: string | null;
}

export interface FakeBridgeController {
	readonly bridge: ProvimuxBridgeV5;
	readonly registeredFetches: Array<{
		fetchFn: typeof fetch;
		mode: KeeperFetchMode;
		active: boolean;
		onOutcome?: (outcome: KeeperTurnOutcome) => void;
	}>;
	readonly ensureCalls: string[][];
	setCatalog(catalog: R.ReadingsCatalog): void;
	setRoutes(routes: Record<string, FixtureRoute>): void;
	setRebindPending(pending: boolean): void;
	/** The gateway's protocol status, as pi-provimux reports it: without protocol 3 it lists no routes and pins nothing. */
	setProtocol(protocol: GatewayProtocolStatus): void;
	setAuthHeader(header: string | null): void;
	emitReady(): void;
	emitStartupUpdate(): void;
	emitAttributed(opts: {
		modelId: string;
		account: string;
		entry: R.Ref | null;
		billingMode?: string | null;
		operation?: TurnOperationKind;
		sessionId?: string;
		api?: string;
		registeredApi?: string;
		blockTtls?: readonly (R.ClaudeTtl | null)[] | null;
		writeTokens?: R.WriteTokens | null;
		requestId?: string;
		attemptId?: string;
		completedAt?: string;
		usage?: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
	}): void;
	emitUnattributed(opts: {
		modelId: string;
		reason?: UnattributedReason;
		sessionId?: string;
		registeredApi?: string;
		completedAt?: string;
	}): void;
	emitKeeperOutcome(
		opts:
			| {
					kind?: "attributed";
					modelId: string;
					account: string;
					entry: R.Ref | null;
					billingMode?: string | null;
					sessionId?: string;
					api?: string;
					registeredApi?: string;
					requestId?: string;
					attemptId?: string;
					completedAt?: string;
					usage?: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
			  }
			| {
					kind: "unattributed";
					modelId: string;
					reason: UnattributedReason;
					sessionId?: string;
					registeredApi?: string;
					completedAt?: string;
					usage?: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
			  },
	): number;
	dispose(): void;
}

export function createFakeProvimuxBridge(
	events: { on: (ch: string, fn: (data: unknown) => void) => () => void; emit: (ch: string, data: unknown) => void },
	opts: FakeBridgeOptions,
): FakeBridgeController {
	const providerId = opts.providerId ?? "provimux";
	const canonical = R.canonicalDir(opts.agentDir);
	let currentCatalog: R.ReadingsCatalog = opts.catalog ?? R.createReadingsCatalog(null, [], true);
	// Read at each call: a test may change `opts` after the start.
	const pinFormats = () => opts.keeperPinFormats ?? ["messages"];
	const listed = (route: FixtureRoute): ModelRouteView => ({
		...route,
		accounts: route.accounts.map((account) => ({ keeperPin: pinFormats(), ...account })),
	});
	let routesMap = new Map<string, FixtureRoute>(Object.entries(opts.routes ?? {}));
	let rebindPending = opts.rebindPending ?? false;
	let protocol: GatewayProtocolStatus = { supported: true, version: 3 };
	/** Unconfirmed: rebinding, or without protocol 3. */
	const unconfirmed = () => rebindPending || !protocol.supported;
	let authHeader = opts.authHeader === undefined ? "Bearer fixture-key" : opts.authHeader;
	const rootOrigin = opts.rootOrigin ?? "http://127.0.0.1:8787";
	const startupListeners = new Set<() => void>();
	const outcomeListeners = new Set<(e: ConfirmedTurnOutcomeEvent) => void>();
	const registeredFetches: FakeBridgeController["registeredFetches"] = [];
	const ensureCalls: string[][] = [];
	let seq = 0;

	const sameTarget = (msg: { agentDir: string; instanceScope?: string }) =>
		R.canonicalDir(msg.agentDir) === canonical &&
		(msg.instanceScope ?? undefined) === (opts.instanceScope ?? undefined);

	const bridge: ProvimuxBridgeV5 = {
		version: PROVIMUX_BRIDGE_VERSION,
		providerId,
		agentDir: canonical,
		...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
		getReadingsCatalog: () => (opts.client ? opts.client.getCatalog() : currentCatalog),
		ensureReadingsProviders: async (providers, ensureOpts) => {
			ensureCalls.push([...providers]);
			if (opts.client) return opts.client.ensureProviders(providers, ensureOpts);
			return currentCatalog;
		},
		getCapabilities: (): GatewayCapabilities => ({
			protocol: rebindPending ? { supported: false, reason: "rebind_pending" } : protocol,
			rebindPending,
			keeperPinFormats: unconfirmed() ? [] : pinFormats(),
			keeperResponsesUrl: rebindPending ? null : `${rootOrigin}/v1/provimux/keeper/responses`,
			keeperFetchSupportedApis: unconfirmed() ? [] : (opts.keeperFetchSupportedApis ?? []),
			keeperOutcomesSupported: !rebindPending && (opts.keeperOutcomesSupported ?? false),
			sessionRouteSupported: !unconfirmed() && (opts.sessionRouteSupported ?? true),
			keeperMessagesUrl: rebindPending ? null : `${rootOrigin}/v1/provimux/keeper/messages`,
			endpoints: rebindPending
				? null
				: {
						rootOrigin,
						messagesBaseUrl: rootOrigin,
						responsesBaseUrl: `${rootOrigin}/v1`,
						inferenceBaseUrl: `${rootOrigin}/v1`,
						keeperMessagesUrl: `${rootOrigin}/v1/provimux/keeper/messages`,
						keeperResponsesUrl: `${rootOrigin}/v1/provimux/keeper/responses`,
					},
			getAuthHeaders: () => (rebindPending || !authHeader ? null : { Authorization: authHeader }),
		}),
		getModelRoute: (modelId) => {
			const route = unconfirmed() ? undefined : routesMap.get(modelId);
			return route && listed(route);
		},
		getAllModelRoutes: () =>
			new Map(unconfirmed() ? [] : [...routesMap].map(([id, route]) => [id, listed(route)] as const)),
		registerKeeperFetch: (fetchFn, mode, onOutcome) => {
			const rec = { fetchFn, mode, active: true, ...(onOutcome ? { onOutcome } : {}) };
			registeredFetches.push(rec);
			return () => {
				rec.active = false;
			};
		},
		onStartupUpdate: (listener) => {
			startupListeners.add(listener);
			return () => {
				startupListeners.delete(listener);
			};
		},
		onConfirmedTurnOutcome: (listener) => {
			outcomeListeners.add(listener);
			return () => {
				outcomeListeners.delete(listener);
			};
		},
		warmGuard: {
			isAccountMarkedAgainst: () => false,
			getDeclaredLifetimes: () => undefined,
		},
	};

	const unsub = events.on(PROVIMUX_BRIDGE_CHANNEL, (raw) => {
		const msg = raw as ProvimuxBridgeMessage;
		if (!msg || msg.version !== PROVIMUX_BRIDGE_VERSION || msg.kind !== "discover") return;
		if (sameTarget(msg)) msg.reply(bridge);
	});

	const emitReady = () => {
		events.emit(PROVIMUX_BRIDGE_CHANNEL, {
			kind: "ready",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: canonical,
			...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
			bridge,
		} satisfies ProvimuxBridgeMessage);
	};

	return {
		bridge,
		registeredFetches,
		ensureCalls,
		setCatalog: (c) => {
			currentCatalog = c;
		},
		setRoutes: (r) => {
			routesMap = new Map(Object.entries(r));
		},
		setRebindPending: (pending) => {
			rebindPending = pending;
		},
		setProtocol: (status) => {
			protocol = status;
		},
		setAuthHeader: (h) => {
			authHeader = h;
		},
		emitReady,
		emitStartupUpdate: () => {
			for (const fn of [...startupListeners]) fn();
		},
		emitAttributed: (a) => {
			const id = ++seq;
			const now = a.completedAt ?? new Date(Date.now()).toISOString();
			const event: ConfirmedTurnOutcomeEvent = {
				version: PROVIMUX_BRIDGE_VERSION,
				kind: "attributed",
				agentDir: canonical,
				...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
				sessionId: a.sessionId,
				providerId,
				modelId: a.modelId,
				registeredApi: a.registeredApi ?? routesMap.get(a.modelId)?.registeredApi ?? "anthropic-messages",
				operation: a.operation ?? "ordinary",
				dispatchAt: now,
				completedAt: now,
				sentFacts: {},
				usage: {
					input: a.usage?.input ?? 10,
					output: a.usage?.output ?? 1,
					cacheRead: a.usage?.cacheRead ?? 0,
					cacheWrite: a.usage?.cacheWrite ?? 0,
				},
				receipt: {
					gateway_protocol: 3,
					request_id: a.requestId ?? `req-${id}`,
					attempt_id: a.attemptId ?? `att-${id}`,
					account: a.account,
					entry: a.entry,
					api: a.api ?? "messages",
					billing_mode: a.billingMode ?? null,
					block_ttls: a.blockTtls ?? null,
					write_tokens: a.writeTokens ?? null,
				},
				settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
			};
			for (const fn of [...outcomeListeners]) fn(event);
		},
		emitUnattributed: (u) => {
			const now = u.completedAt ?? new Date(Date.now()).toISOString();
			const event: ConfirmedTurnOutcomeEvent = {
				version: PROVIMUX_BRIDGE_VERSION,
				kind: "unattributed_ordinary",
				operation: "ordinary",
				agentDir: canonical,
				...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
				sessionId: u.sessionId,
				providerId,
				modelId: u.modelId,
				registeredApi: u.registeredApi ?? routesMap.get(u.modelId)?.registeredApi ?? "anthropic-messages",
				dispatchAt: now,
				completedAt: now,
				sentFacts: {},
				usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
				reason: u.reason ?? "no_receipt",
			};
			for (const fn of [...outcomeListeners]) fn(event);
		},
		emitKeeperOutcome: (k) => {
			const id = ++seq;
			const now = k.completedAt ?? new Date(Date.now()).toISOString();
			const base = {
				version: PROVIMUX_BRIDGE_VERSION,
				agentDir: canonical,
				...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
				sessionId: k.sessionId,
				providerId,
				modelId: k.modelId,
				registeredApi: k.registeredApi ?? routesMap.get(k.modelId)?.registeredApi ?? "openai-responses",
				operation: "keeper_paid" as const,
				dispatchAt: now,
				completedAt: now,
				sentFacts: {},
				usage: {
					input: k.usage?.input ?? 10,
					output: k.usage?.output ?? 1,
					cacheRead: k.usage?.cacheRead ?? 0,
					cacheWrite: k.usage?.cacheWrite ?? 0,
				},
			};
			const event: KeeperTurnOutcome =
				k.kind === "unattributed"
					? Object.freeze({ ...base, kind: "unattributed", reason: k.reason })
					: Object.freeze({
							...base,
							kind: "attributed" as const,
							receipt: {
								gateway_protocol: 3 as const,
								request_id: k.requestId ?? `req-k-${id}`,
								attempt_id: k.attemptId ?? `att-k-${id}`,
								account: k.account,
								entry: k.entry,
								api: k.api ?? "responses",
								billing_mode: k.billingMode ?? null,
								block_ttls: null,
								write_tokens: null,
							},
							settlement: {
								billing: null,
								reference: null,
								writeUsd: null,
								totalUsd: null,
								priceUnknown: false,
							},
						});
			let delivered = 0;
			for (const rec of [...registeredFetches]) {
				// pi-provimux tracks both Responses modes as `keeper_paid` and reports each to its own fetch.
				if (rec.active && rec.mode !== "guarded_messages" && rec.onOutcome) {
					rec.onOutcome(event);
					delivered += 1;
				}
			}
			return delivered;
		},
		dispose: () => unsub(),
	};
}

/** Adapter send simulation through `options.fetch` without hitting the network. */
export async function sendThrough(options: { fetch?: typeof fetch } | undefined, payload?: unknown): Promise<void> {
	if (!options?.fetch) return;
	const real = globalThis.fetch;
	globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
	try {
		await options.fetch("https://fixture.invalid/v1/messages", { method: "POST", body: JSON.stringify(payload) });
	} finally {
		globalThis.fetch = real;
	}
}

/** Wrap a fixture transport behind the caller's checked `options.fetch`. */
export function viaCaller(
	caller: typeof fetch | undefined,
	fake: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
): typeof fetch {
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
