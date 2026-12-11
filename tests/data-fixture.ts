// providers.dev v2 fixture builders and protocol-3 bridge harness for tests.
// Produces schema-valid `ReadingsDiskCache` objects saved to `<agentDir>/tmp/cache-keeper-readings-v2.json`
// (`0600`) so every value the extension shows or acts on passes through `readings/validate.ts` and
// `readings/select.ts`. Not a test file itself.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ConfirmedTurnOutcomeEvent,
	type GatewayCapabilities,
	type KeeperFetchMode,
	type KeeperTurnOutcome,
	type ModelRouteView,
	type ProvimuxBridgeMessage,
	type ProvimuxBridgeV3,
	type TurnOperationKind,
	type UnattributedReason,
} from "../bridge-client.ts";
import { saveWrittenOverrides, type Written } from "../models-overrides.ts";
import * as R from "../readings/index.ts";
import { getProfileRuntime, resetProfileRuntime } from "../runtime.ts";

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type TieredCost = Rates & { tiers?: Array<Rates & { inputTokensAbove: number }> };

/** The values of one v2 reading entry; anything omitted is unpublished (`null`). */
export interface EntryValues {
	window?: number | null;
	maxOutput?: number | null;
	/** Safe rely-on lifetime of each profile, in seconds (`null` = unpublished). */
	short?: number | null;
	long?: number | null;
	/** Price per million tokens; all zero or absent: unpublished (`null`). Explicit 0 on a priced entry is kept as 0. */
	cost?: TieredCost | null;
	/** Explicit cache-write price for the long profile, where it differs from `cost.cacheWrite`. */
	longWrite?: number;
	access?: "api" | "subscription" | null;
	billing?: "per_use" | "reference" | "not_applicable" | "unknown";
	priceFrom?: string | null;
	/** Pi ref (`provider/model`) matched to this entry; `null` = none. */
	piRef?: string | null;
	/** Explicit Pi lookup pairs (overrides `piRef`). */
	pi?: readonly R.PiPair[];
	/** v2 `cache.retention` control; `null` = unsupported/none stated. */
	retention?: R.Control | null;
	/** Optional measured lifetimes (`client: "agent+cliproxyapi"` populates `through`). */
	lifetimes?: Array<{
		retention_profile: "short" | "long";
		basis?: "measured" | "documented";
		client: string | null;
		lifetime_s: number;
	}>;
	/** Published `hit_rate_inside` of each profile (any value, so malformed ones can be tested); omitted: none published. */
	rate?: { short?: unknown; long?: unknown };
	/** Published `checks` rows of each profile (any value); omitted: none published. */
	checks?: { short?: unknown; long?: unknown };
	/** Published `stamp.source` of each profile (any value); omitted: no stamp published. */
	source?: { short?: unknown; long?: unknown };
	/** `cache.support`; omitted: `"yes"` with a profile, else `"unknown"`. */
	support?: "yes" | "no" | "unknown";
	/** Lower-bound flags for `input_window` / `max_output`. */
	atLeast?: { window?: boolean; maxOutput?: boolean };
	/** True for a full providers.dev entry (default); false for a listing-only row. */
	entry?: boolean;
	/** Optional custom `pricing.rates.text` table (replaces generated one). */
	textRates?: R.Table<R.Card | null>;
	/** Optional custom `pricing.billing` table (replaces generated one). */
	billingRules?: R.Table<R.Billing>;
	/** Optional custom `cache.regimes` table (replaces generated one). */
	regimes?: R.Table<string | null>;
	/** Optional extra `apis` map. */
	apis?: Readonly<Record<string, R.ApiSpec>>;
	recommendedApi?: string | null;
	offers?: readonly R.Offer[];
}

export const EMPTY_CACHE_MODE: R.CacheMode = {
	supported: null,
	min_tokens: null,
	max_breakpoints: null,
	targets: null,
};
export const EMPTY_API_SPEC: R.ApiSpec = {
	effort_default: null,
	effort_updates: null,
	effort_levels: null,
	cache: { implicit: EMPTY_CACHE_MODE, explicit: EMPTY_CACHE_MODE },
};
const EMPTY_NOTE: R.LimitNote = { source: null, date: null, at_least: false, reason: null };
const FIXTURE_NOTE = (atLeast = false): R.LimitNote => ({
	source: "providers.dev",
	date: null,
	at_least: atLeast,
	reason: null,
});
export const EMPTY_CONTROL: R.Control = { support: "unknown", default: [], options: null };
export const EMPTY_RATES: R.Rates = { text: [], other: [], withheld: [] };

/** Anthropic's v2 `cache.retention` control: 5m default (short), 1h (long) at `/cache_control/ttl`. */
export const ANTHROPIC_RETENTION: R.Control = {
	support: "supported",
	default: [{ when: {}, value: "5m" }],
	options: [
		{
			value: "5m",
			when: {},
			settings: [{ location: "body", path: "/cache_control/ttl", scope: "content_block", value: "5m" }],
			profile: "short",
		},
		{
			value: "1h",
			when: {},
			settings: [{ location: "body", path: "/cache_control/ttl", scope: "content_block", value: "1h" }],
			profile: "long",
		},
	],
};

/** OpenAI's v2 `cache.retention` control: 30m default (short), 12h (long) on Responses API only. */
export const OPENAI_RETENTION: R.Control = {
	support: "supported",
	default: [{ when: {}, value: "30m" }],
	options: [
		{
			value: "30m",
			when: {},
			settings: [{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: "30m" }],
			profile: "short",
		},
		{
			value: "12h",
			when: { api: "responses" },
			settings: [{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: "12h" }],
			profile: "long",
		},
	],
};

/** Moonshot's v2 `cache.retention` control: 5m/1h with separate fields per API format. */
const openAiFormat = (ttl: string): R.ControlSetting[] => [
	{ location: "body", path: "/prompt_cache_options/mode", scope: "request", value: "implicit" },
	{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value: ttl },
];
const claudeFormat = (ttl: string): R.ControlSetting[] => [
	{ location: "body", path: "/cache_control/type", scope: "request", value: "ephemeral" },
	{ location: "body", path: "/cache_control/ttl", scope: "request", value: ttl },
];
export const MOONSHOT_RETENTION: R.Control = {
	support: "supported",
	default: [{ when: {}, value: "5m" }],
	options: [
		{ value: "5m", when: { api: "chat-completions" }, settings: openAiFormat("5m"), profile: "short" },
		{ value: "1h", when: { api: "chat-completions" }, settings: openAiFormat("1h"), profile: "long" },
		{ value: "5m", when: { api: "responses" }, settings: openAiFormat("5m"), profile: "short" },
		{ value: "1h", when: { api: "responses" }, settings: openAiFormat("1h"), profile: "long" },
		{ value: "5m", when: { api: "messages" }, settings: claudeFormat("5m"), profile: "short" },
		{ value: "1h", when: { api: "messages" }, settings: claudeFormat("1h"), profile: "long" },
	],
};

export const retentionOf = (provider: string): R.Control =>
	provider === "openai"
		? OPENAI_RETENTION
		: provider === "moonshotai" || provider === "moonshotai-cn"
			? MOONSHOT_RETENTION
			: ANTHROPIC_RETENTION;

const parseDurationSeconds = (value: string | undefined): number | undefined => {
	if (!value) return undefined;
	const m = /^(\d+)(s|m|h|d)$/.exec(value);
	if (!m) return undefined;
	return Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86_400 }[m[2] as "s" | "m" | "h" | "d"] ?? 0);
};

const defaultRetentionSeconds = (ctrl: R.Control, provider: string, profile: "short" | "long"): number => {
	const opt = (ctrl.options ?? []).find((o) => o.profile === profile);
	const parsed = parseDurationSeconds(opt?.value);
	if (parsed !== undefined) return parsed;
	if (provider === "openai") return profile === "short" ? 1800 : 43_200;
	return profile === "short" ? 300 : 3600;
};

function makeCard(r: Rates, longWrite?: number): R.Card {
	return {
		input: r.input,
		output: r.output,
		cache_read: r.cacheRead,
		cache_write: longWrite !== undefined ? { short: r.cacheWrite, long: longWrite } : { "*": r.cacheWrite },
	};
}

function buildRegimes(ctrl: R.Control, profiles: Record<string, R.CacheProfile>): R.Table<string | null> {
	const rules: R.Rule<string | null>[] = [];
	const seen = new Set<string>();
	for (const opt of ctrl.options ?? []) {
		if (!opt.profile || !Object.hasOwn(profiles, opt.profile)) continue;
		const when: R.When = { ...opt.when, cache_hint: opt.value };
		const k = R.structuralKey(when);
		if (seen.has(k)) continue;
		seen.add(k);
		rules.push({ when, value: opt.profile });
	}
	const defVal = ctrl.default.find((r) => Object.keys(r.when).length === 0)?.value;
	const defProf =
		(ctrl.options ?? []).find((o) => o.value === defVal)?.profile ??
		(Object.hasOwn(profiles, "short") ? "short" : null);
	if (rules.length > 0) {
		rules.push({ when: { cache_hint: "none" }, value: defProf });
	} else {
		rules.push({ when: {}, value: defProf });
	}
	return rules;
}

/** Build a schema-valid v2 `Reading` for `ref` (`"provider/model"`). */
export function summary(ref: string, values: EntryValues = {}): R.Reading {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const ctrl: R.Control = values.retention === null ? EMPTY_CONTROL : (values.retention ?? retentionOf(provider));
	const hasLongOpt = (ctrl.options ?? []).some((o) => o.profile === "long");
	const hasShortOpt = (ctrl.options ?? []).some((o) => o.profile === "short");
	const shortThrough: Record<string, number> = {};
	const longThrough: Record<string, number> = {};
	let shortRely = values.short ?? null;
	let longRely = values.long ?? null;
	for (const lt of values.lifetimes ?? []) {
		if (lt.client === null) {
			if (lt.retention_profile === "short") shortRely = lt.lifetime_s;
			else longRely = lt.lifetime_s;
		} else if (lt.retention_profile === "short") {
			shortThrough[lt.client] = lt.lifetime_s;
		} else {
			longThrough[lt.client] = lt.lifetime_s;
		}
	}
	const profiles: Record<string, R.CacheProfile> = {};
	if (hasShortOpt || shortRely !== null || Object.keys(shortThrough).length > 0) {
		profiles.short = {
			retention_s: hasShortOpt ? defaultRetentionSeconds(ctrl, provider, "short") : shortRely,
			rely_on_s: shortRely,
			through: shortThrough,
		};
	}
	if (hasLongOpt || longRely !== null || Object.keys(longThrough).length > 0) {
		profiles.long = {
			retention_s: hasLongOpt ? defaultRetentionSeconds(ctrl, provider, "long") : longRely,
			rely_on_s: longRely,
			through: longThrough,
		};
	}
	// What a profile publishes beside its lifetime: keys outside the validated shape, read by readings/profile-evidence.ts.
	for (const profile of ["short", "long"] as const) {
		const published = profiles[profile] as (R.CacheProfile & Record<string, unknown>) | undefined;
		if (!published) continue;
		if (values.rate && Object.hasOwn(values.rate, profile)) published.hit_rate_inside = values.rate[profile];
		if (values.checks && Object.hasOwn(values.checks, profile)) published.checks = values.checks[profile];
		if (values.source && Object.hasOwn(values.source, profile)) {
			published.stamp = { source: values.source[profile], date: "2026-12-08" };
		}
	}
	// Ensure any custom profile referenced in ctrl.options exists in cache.profiles.
	for (const opt of ctrl.options ?? []) {
		if (opt.profile && !Object.hasOwn(profiles, opt.profile)) {
			profiles[opt.profile] = { retention_s: null, rely_on_s: null, through: {} };
		}
	}

	const cost = values.cost;
	const priced = Boolean(
		cost &&
			(cost.input > 0 ||
				cost.output > 0 ||
				cost.cacheRead > 0 ||
				cost.cacheWrite > 0 ||
				(cost.tiers ?? []).length > 0),
	);
	let textRates: R.Rule<R.Card | null>[] = [];
	if (values.textRates) {
		textRates = [...values.textRates];
	} else if (priced && cost) {
		const sortedTiers = [...(cost.tiers ?? [])].sort((a, b) => b.inputTokensAbove - a.inputTokensAbove);
		for (const tier of sortedTiers) {
			textRates.push({
				when: { context_tokens_gt: tier.inputTokensAbove },
				value: makeCard(tier, values.longWrite),
			});
		}
		textRates.push({ when: {}, value: makeCard(cost, values.longWrite) });
	}
	const ratesObj: R.Rates = { text: textRates, other: [], withheld: [] };
	const billingKind = values.billing ?? "per_use";
	let billingRules: R.Table<R.Billing>;
	let reference: R.Reference | null = null;
	let ownRates: R.Rates = ratesObj;
	if (values.billingRules) {
		billingRules = values.billingRules;
		if (values.priceFrom && R.isRef(values.priceFrom)) {
			reference = { status: "known", ref: values.priceFrom, ...(textRates.length > 0 ? { rates: ratesObj } : {}) };
		}
	} else if (billingKind === "per_use") {
		billingRules = [{ when: {}, value: "per_use" }];
	} else if (billingKind === "reference") {
		billingRules = [{ when: {}, value: "included" }];
		const targetRef = (values.priceFrom && R.isRef(values.priceFrom) ? values.priceFrom : ref) as R.Ref;
		reference = { status: "known", ref: targetRef, ...(textRates.length > 0 ? { rates: ratesObj } : {}) };
		// Mirror real providers.dev v2 subscription readings (examples.json): own `pricing.rates.text`
		// carries the inherited reference table alongside `pricing.reference.rates` so `combineRoute` compares prices.
		ownRates = ratesObj;
	} else if (billingKind === "not_applicable") {
		billingRules = [{ when: {}, value: "included" }];
		ownRates = EMPTY_RATES;
	} else {
		billingRules = [{ when: {}, value: null }];
	}

	const access: R.Access = values.access === undefined ? "api" : values.access;
	let pi: R.PiPair[] = [];
	if (values.pi) {
		pi = [...values.pi];
	} else if (values.piRef !== null && values.piRef !== undefined && values.piRef !== ref) {
		const s = values.piRef.indexOf("/");
		if (s > 0) {
			pi = [
				{
					provider: values.piRef.slice(0, s),
					sign_in: access === "subscription" ? "login" : "api_key",
					model: values.piRef.slice(s + 1),
				},
			];
		}
	}
	// Note: when piRef is omitted or equals `ref`, `pi: []` lets `resolvePiReadings` match by `${prov}/${pi_model}` for
	// whichever sign_in mode `directory.pi_routes` routes to `provider`.

	const apis: Record<string, R.ApiSpec> = values.apis
		? { ...values.apis }
		: provider === "openai"
			? { responses: EMPTY_API_SPEC, "chat-completions": EMPTY_API_SPEC }
			: provider === "moonshotai" || provider === "moonshotai-cn"
				? { "chat-completions": EMPTY_API_SPEC, responses: EMPTY_API_SPEC, messages: EMPTY_API_SPEC }
				: { messages: EMPTY_API_SPEC, responses: EMPTY_API_SPEC, "chat-completions": EMPTY_API_SPEC };
	const recommended_api =
		values.recommendedApi !== undefined
			? values.recommendedApi
			: provider === "openai"
				? "responses"
				: provider === "moonshotai" || provider === "moonshotai-cn"
					? null
					: "messages";

	const isEntry = values.entry ?? true;
	const win = values.window ?? null;
	const out = values.maxOutput ?? null;
	const regimes = values.regimes ?? (Object.keys(profiles).length > 0 ? buildRegimes(ctrl, profiles) : []);

	return {
		provider,
		model,
		name: model,
		access,
		canonical_id: null,
		entry: isEntry,
		offers: values.offers ? [...values.offers] : [],
		pi,
		limits: { context: win, input_cap: null, input_window: win, max_output: out },
		limit_notes: {
			input_window: win === null ? EMPTY_NOTE : FIXTURE_NOTE(Boolean(values.atLeast?.window)),
			max_output: out === null ? EMPTY_NOTE : FIXTURE_NOTE(Boolean(values.atLeast?.maxOutput)),
		},
		modalities: { input: ["text"], output: ["text"] },
		recommended_api,
		apis,
		controls: { "cache.retention": ctrl, service_tier: EMPTY_CONTROL },
		cache: {
			support: values.support ?? (Object.keys(profiles).length > 0 ? "yes" : "unknown"),
			short_profile: Object.hasOwn(profiles, "short") ? "short" : null,
			long_profile: Object.hasOwn(profiles, "long") ? "long" : null,
			profiles,
			regimes,
		},
		pricing: {
			rates: ownRates,
			billing: billingRules,
			reference,
			stamp: { source: textRates.length > 0 ? "providers.dev" : null, date: null },
			conditions: [],
		},
	};
}

/** Alias of `summary` with clearer v2 name. */
export const reading = summary;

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
	listings?: Record<string, { basis: string; listed_at: string | null } | null>;
	extraListedProviders?: readonly string[];
}

/**
 * Build a validated v2 `ReadingsDiskCache` (plus optional `written` overrides map) from readings.
 * Defaults `generated_at` to `"1970-01-01T00:00:00.000Z"` so tests using mocked `Date.now() = 100_000_000`
 * satisfy `instantKey(at) >= instantKey(generated_at)` in `readings/select.ts`.
 */
export function store(
	readings: readonly R.Reading[],
	extra: StoreExtra = {},
): R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> } {
	const byProvider = new Map<string, R.Reading[]>();
	for (const r of readings) {
		const list = byProvider.get(r.provider) ?? [];
		list.push(r);
		byProvider.set(r.provider, list);
	}
	const piProviders: PiProviderMatch = {};
	for (const r of readings) {
		if (r.pi.length > 0) {
			for (const p of r.pi) {
				const held = (piProviders[p.provider] ??= { apiKey: [], login: [] });
				const way = p.sign_in === "login" ? held.login : held.apiKey;
				if (way && !way.includes(r.provider)) way.push(r.provider);
			}
		} else {
			const held = (piProviders[r.provider] ??= { apiKey: [], login: [] });
			const way = r.access === "subscription" ? held.login : held.apiKey;
			if (way && !way.includes(r.provider)) way.push(r.provider);
		}
	}
	for (const held of Object.values(piProviders)) {
		if (held.login?.length === 0) held.login = [...(held.apiKey ?? [])];
		if (held.apiKey?.length === 0) held.apiKey = [...(held.login ?? [])];
	}
	const mergedMatch: PiProviderMatch = { ...piProviders, ...extra.piProviders };
	const listedSet = new Set<string>([...byProvider.keys(), ...(extra.extraListedProviders ?? [])]);
	for (const m of Object.values(mergedMatch)) {
		for (const p of m.apiKey ?? []) listedSet.add(p);
		for (const p of m.login ?? []) listedSet.add(p);
	}
	const snapshot: R.Snapshot = {
		contract_version: 2,
		dataset_version: extra.datasetVersion ?? "fixture",
		generated_at: extra.generatedAt ?? "1970-01-01T00:00:00.000Z",
	};
	const pi_routes: R.PiWay[] = Object.entries(mergedMatch).map(([pi_provider, m]) => ({
		pi_provider,
		api_key: m.apiKey,
		login: m.login,
	}));
	const meta: R.Meta = {
		...snapshot,
		directory: { providers: [...listedSet].sort(), pi_routes },
	};
	const providers: Record<string, { etag: string | null; body: R.One<R.ProviderReadings> }> = {};
	for (const [prov, list] of byProvider) {
		const hasOffers = list.some((r) => r.offers.length > 0);
		const listing =
			extra.listings && Object.hasOwn(extra.listings, prov)
				? (extra.listings[prov] ?? null)
				: hasOffers
					? { basis: "fixture", listed_at: null }
					: null;
		providers[prov] = {
			etag: null,
			body: { meta: snapshot, data: { provider: prov, listing, readings: list } },
		};
	}
	const disk: R.ReadingsDiskCache = {
		format: 1,
		checked_at: new Date(extra.checkedAt ?? Date.now()).toISOString(),
		snapshot,
		meta: { etag: null, body: meta },
		providers,
	};
	const parsed = R.parseDiskCache(disk);
	if (!parsed) throw new Error("data-fixture.store() built an invalid v2 ReadingsDiskCache");
	if (extra.written) {
		Object.defineProperty(disk, "__written", { value: extra.written, enumerable: false, configurable: true });
	}
	return disk as R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> };
}

/** Build an in-memory `ReadingsCatalog` directly from v2 `Reading`s (replacement for v1 `datasetOf(store(...))`). */
export function catalogOf(readings: readonly R.Reading[], extra: StoreExtra = {}): R.ReadingsCatalog {
	const disk = store(readings, extra);
	return R.createReadingsCatalog(
		disk.meta.body,
		Object.values(disk.providers).map((p) => p.body.data),
		true,
	);
}

function clearStartState(p: ReturnType<typeof getProfileRuntime>): void {
	p.start.at = new Date().toISOString();
	p.start.standaloneClient = undefined;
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

/** Write a v2 `ReadingsDiskCache` into `<dir>/tmp/cache-keeper-readings-v2.json` (`0600`) (and optional overrides file). */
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

/** Build a v2 disk cache for Pi models: `<provider>/<id>` (API) and `<provider>-login/<id>` (subscription). */
export function storeForModels(
	models: Array<{
		provider: string;
		id: string;
		contextWindow?: number;
		maxTokens?: number;
		promptCache?: { short?: number; long?: number };
		cost?: TieredCost;
		retention?: R.Control | null;
	}>,
	extra: StoreExtra = {},
): R.ReadingsDiskCache & { __written?: Record<string, Record<string, Written>> } {
	const readings = models.flatMap((model) => {
		const values = valuesOfModel(model);
		const apiReading = summary(`${model.provider}/${model.id}`, {
			...values,
			retention: model.retention === undefined ? retentionOf(model.provider) : model.retention,
		});
		const priced = apiReading.pricing.rates.text.length > 0;
		const loginReading = summary(`${model.provider}-login/${model.id}`, {
			...values,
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

/** Helper to mount a fake `provimux:bridge:v3` host over a Pi `EventBus`. */
export interface FakeBridgeOptions {
	agentDir: string;
	instanceScope?: string;
	providerId?: string;
	catalog?: R.ReadingsCatalog;
	client?: R.ReadingsClient;
	routes?: Record<string, ModelRouteView>;
	rebindPending?: boolean;
	keeperPinSupported?: boolean;
	keeperOutcomesSupported?: boolean;
	sessionRouteSupported?: boolean;
	rootOrigin?: string;
	authHeader?: string | null;
}

export interface FakeBridgeController {
	readonly bridge: ProvimuxBridgeV3;
	readonly registeredFetches: Array<{
		fetchFn: typeof fetch;
		mode: KeeperFetchMode;
		active: boolean;
		onOutcome?: (outcome: KeeperTurnOutcome) => void;
	}>;
	readonly ensureCalls: string[][];
	readonly keeperActiveHistory: boolean[];
	setCatalog(catalog: R.ReadingsCatalog): void;
	setRoutes(routes: Record<string, ModelRouteView>): void;
	setRebindPending(pending: boolean): void;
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
	let routesMap = new Map<string, ModelRouteView>(Object.entries(opts.routes ?? {}));
	let rebindPending = opts.rebindPending ?? false;
	let authHeader = opts.authHeader === undefined ? "Bearer fixture-key" : opts.authHeader;
	const rootOrigin = opts.rootOrigin ?? "http://127.0.0.1:8787";
	const startupListeners = new Set<() => void>();
	const outcomeListeners = new Set<(e: ConfirmedTurnOutcomeEvent) => void>();
	const registeredFetches: FakeBridgeController["registeredFetches"] = [];
	const ensureCalls: string[][] = [];
	const keeperActiveHistory: boolean[] = [];
	let seq = 0;

	const sameTarget = (msg: { agentDir: string; instanceScope?: string }) =>
		R.canonicalDir(msg.agentDir) === canonical &&
		(msg.instanceScope ?? undefined) === (opts.instanceScope ?? undefined);

	const bridge: ProvimuxBridgeV3 = {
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
			protocol: rebindPending ? { supported: false, reason: "rebind_pending" } : { supported: true, version: 3 },
			rebindPending,
			keeperPinSupported: !rebindPending && (opts.keeperPinSupported ?? true),
			...(opts.keeperOutcomesSupported !== undefined
				? { keeperOutcomesSupported: !rebindPending && opts.keeperOutcomesSupported }
				: {}),
			sessionRouteSupported: !rebindPending && (opts.sessionRouteSupported ?? true),
			keeperMessagesUrl: rebindPending ? null : `${rootOrigin}/v1/provimux/keeper/messages`,
			endpoints: rebindPending
				? null
				: {
						rootOrigin,
						messagesBaseUrl: rootOrigin,
						responsesBaseUrl: `${rootOrigin}/v1`,
						inferenceBaseUrl: `${rootOrigin}/v1`,
						keeperMessagesUrl: `${rootOrigin}/v1/provimux/keeper/messages`,
					},
			getAuthHeaders: () => (rebindPending || !authHeader ? null : { Authorization: authHeader }),
		}),
		getModelRoute: (modelId) => (rebindPending ? undefined : routesMap.get(modelId)),
		getAllModelRoutes: () => (rebindPending ? new Map() : new Map(routesMap)),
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
			setKeeperActive: (active) => {
				keeperActiveHistory.push(active);
			},
		},
	};

	const unsub = events.on(PROVIMUX_BRIDGE_CHANNEL, (raw) => {
		const msg = raw as ProvimuxBridgeMessage;
		if (!msg || msg.version !== 3 || msg.kind !== "discover") return;
		if (sameTarget(msg)) msg.reply(bridge);
	});

	const emitReady = () => {
		events.emit(PROVIMUX_BRIDGE_CHANNEL, {
			kind: "ready",
			version: 3,
			agentDir: canonical,
			...(opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {}),
			bridge,
		} satisfies ProvimuxBridgeMessage);
	};

	return {
		bridge,
		registeredFetches,
		ensureCalls,
		keeperActiveHistory,
		setCatalog: (c) => {
			currentCatalog = c;
		},
		setRoutes: (r) => {
			routesMap = new Map(Object.entries(r));
		},
		setRebindPending: (pending) => {
			rebindPending = pending;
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
				version: 3,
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
				version: 3,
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
				version: 3 as const,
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
				if (rec.active && rec.mode === "unpinned_responses" && rec.onOutcome) {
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
