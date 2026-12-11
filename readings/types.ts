// The providers.dev v2 contract as types: what the API sends, and what the readings make of it for one request.

/** An entry: `provider/model`. */
export type Ref = `${string}/${string}`;
export type Instant = string;
export type Access = "api" | "subscription" | null;
export type Billing = "per_use" | "included" | null;
export type ClaudeTtl = "5m" | "1h";
export type RequestOption = "caching:auto" | "caching:other" | "cache:explicit" | "cache:implicit";
export type Source = "measured" | "providers.dev" | "provider-docs" | "models.dev" | "pi.dev" | "listing";
/** A source a cache profile's stamp may name: any but a provider's listing, which gives no lifetime. */
export type ProfileSource = Exclude<Source, "listing">;

export type Snapshot = { contract_version: 2; dataset_version: string; generated_at: Instant };
export type PiWay = { pi_provider: string; api_key: readonly string[] | null; login: readonly string[] | null };
export type Directory = { providers: readonly string[]; pi_routes: readonly PiWay[] };
export type Meta = Snapshot & { directory: Directory };
export type One<T> = { meta: Snapshot; data: T };
export type DateRange = { from: string | null; until: string | null };
export type UtcWindow = { days: readonly number[]; start: number; end: number };
export type When = {
	billing_mode?: string;
	api?: string;
	service_tier?: string;
	batch?: boolean;
	context_tokens_gt?: number;
	region?: string;
	cache_hint?: string;
	request_option?: RequestOption;
	utc_window?: UtcWindow;
	date_range?: DateRange;
};
export type RequestFacts = Omit<When, "context_tokens_gt" | "utc_window" | "date_range"> & {
	input_tokens?: number;
	at?: Instant;
};
export type Facts = RequestFacts;
export type Rule<T> = { when: When; value: T };
export type Table<T> = readonly Rule<T>[];
export type Card = {
	input: number | null;
	output: number | null;
	cache_read: number | null;
	cache_write: Readonly<Record<string, number | null>>;
};
export type Meter = {
	meter: string;
	currency: string | null;
	unit: string | null;
	per: number | null;
	rates: Table<number | null>;
};
export type Withheld = { meter: string; when: When; reason: "unsupported_condition"; fields: readonly string[] };
export type Rates = { text: Table<Card | null>; other: readonly Meter[]; withheld: readonly Withheld[] };
export type Reference =
	| { status: "known"; ref: Ref; rates?: Rates }
	| { status: "unknown"; ref: null; reason: "not_listed" | "no_api_model" | "not_established" | "unpriced" };
export type Stamp = { source: Source | null; date: string | null };
export type Pricing = {
	rates: Rates;
	billing: Table<Billing>;
	reference: Reference | null;
	stamp: Stamp;
	conditions: readonly string[];
};
export type CacheProfile = {
	retention_s: number | null;
	rely_on_s: number | null;
	through: Readonly<Record<string, number>>;
};
export type Cache = {
	support: "yes" | "no" | "unknown";
	short_profile: string | null;
	long_profile: string | null;
	profiles: Readonly<Record<string, CacheProfile>>;
	regimes: Table<string | null>;
};
export type CacheMode = {
	supported: boolean | null;
	min_tokens: number | null;
	max_breakpoints: number | null;
	targets: readonly string[] | null;
};
export type ApiSpec = {
	effort_default: string | null;
	effort_updates: boolean | null;
	effort_levels: readonly string[] | null;
	cache: { implicit: CacheMode; explicit: CacheMode };
};
export type ControlSetting = {
	location: "header" | "body" | "query";
	path: string;
	scope: "request" | "content_block";
	value: unknown;
};
export type ControlOption = { value: string; when: When; settings: readonly ControlSetting[]; profile: string | null };
export type Control = {
	support: "supported" | "unsupported" | "unknown";
	default: Table<string | null>;
	options: readonly ControlOption[] | null;
};
export type Offer = {
	id: string;
	entry: { provider: string; model: string } | null;
	position: number;
	name: string | null;
	aliases: readonly string[];
	variants: readonly string[];
	input_modalities: readonly string[] | null;
	output_modalities: readonly string[] | null;
	reasoning: { supported: boolean | null; levels: readonly string[] | null } | null;
};
export type PiPair = { provider: string; sign_in: "api_key" | "login"; model: string };
export type Limits = {
	context: number | null;
	input_cap: number | null;
	input_window: number | null;
	max_output: number | null;
};
export type LimitNote = Stamp & { at_least: boolean; reason: string | null };
export type Reading = {
	provider: string;
	model: string;
	name: string;
	access: Access;
	canonical_id: string | null;
	entry: boolean;
	offers: readonly Offer[];
	pi: readonly PiPair[];
	limits: Limits;
	limit_notes: { input_window: LimitNote; max_output: LimitNote };
	modalities: { input: readonly string[] | null; output: readonly string[] | null };
	recommended_api: string | null;
	apis: Readonly<Record<string, ApiSpec>>;
	controls: { "cache.retention": Control; service_tier: Control };
	cache: Cache;
	pricing: Pricing;
};
export type ProviderReadings = {
	provider: string;
	listing: { basis: string; listed_at: string | null } | null;
	readings: readonly Reading[];
};
export type WriteTokens = { "5m": number | null; "1h": number | null };
export type AccountForecast = {
	gateway_protocol: 3;
	account: string;
	model: string;
	answered: readonly Ref[];
	expected: Ref | null;
	adds: { "cache.retention"?: ClaudeTtl } | null;
	billing_mode: string | null;
};
export type AnsweredAttempt = {
	gateway_protocol: 3;
	request_id: string;
	attempt_id: string;
	account: string;
	entry: Ref | null;
	api: string | null;
	billing_mode: string | null;
	block_ttls: readonly (ClaudeTtl | null)[] | null;
	write_tokens: WriteTokens | null;
};
export type ClaudeBlock = {
	ttl: ClaudeTtl | null;
	preserved: boolean;
	eligible: boolean | null;
	client_default: "claude:plan-default" | "claude:subagent-default" | null;
};
export type ClaudeObservation = {
	body: unknown;
	credential_attributed: boolean;
	status: string | null;
	overage: string | null;
};
export type Registration = {
	input_kinds: readonly string[] | null;
	effort_levels: readonly string[] | null;
	effort_default: string | null;
	effort_updates: boolean | null;
};
/** Hits and checks summed over published check rows. */
export type CheckTotals = { hits: number; checks: number };
type EvalBase = {
	access: Access;
	billing: Billing;
	reference: Reference | null;
	price: readonly [number | null, number | null, number | null, number | null];
	retention_s: number | null;
	rely_on_s: number | null;
	/**
	 * Share of checks that hit inside rely_on_s, 0..1. Null: not published, not measured, or a client's own figure
	 * (`through`) gave rely_on_s.
	 */
	hit_rate_inside: number | null;
	/** Hits and checks of the runs rely_on_s rests on. Null: none published, or unreadable. */
	rely_on_checks: CheckTotals | null;
	/**
	 * Where rely_on_s comes from: the profile's `stamp.source`, or `measured` when a client's own figure (`through`)
	 * gave it, since only a measurement proves a client lower. Null: no rely_on_s, or no readable source.
	 */
	rely_on_source: ProfileSource | null;
};
export type EvalResult = EvalBase & {
	reference_ref: Ref | null;
	recommended_api: string | null;
	registration: Registration;
	limits: Limits;
	output_kinds: readonly string[] | null;
	withheld: readonly Withheld[];
	conditions: readonly string[];
};
export type ClaudeSettled = {
	settled_mode: string | null;
	billing: Billing;
	block_ttls: readonly (ClaudeTtl | null)[] | null;
	write_tokens: WriteTokens | null;
	write_usd: number | null;
};
export type RouteAccount = { forecast: AccountForecast | null };
export type RouteEstimate = EvalBase &
	Registration & {
		entries: readonly Ref[];
		input_window: number | null;
		max_output: number | null;
		service_tiers: readonly string[] | null;
		from_listing: readonly ("input_window" | "max_output")[];
		ambiguous: boolean;
	};
export type ReadingsDiskCache = {
	format: 1;
	checked_at: Instant;
	snapshot: Snapshot;
	meta: { etag: string | null; body: Meta };
	providers: Readonly<Record<string, { etag: string | null; body: One<ProviderReadings> }>>;
};
export interface ReadingsCatalog {
	readonly snapshot: Snapshot | null;
	readonly meta: Meta | null;
	readonly latest: boolean;
	hasProvider(provider: string): boolean;
	isListedProvider(provider: string): boolean;
	lookup(ref: Ref): Reading | undefined;
	offers(provider: string): readonly Offer[] | undefined;
	piLookup(piProvider: string, signIn: "api_key" | "login", piModel: string): readonly Reading[];
}

export const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const REQUEST_OPTIONS = ["caching:auto", "caching:other", "cache:explicit", "cache:implicit"] as const;
export const CLAUDE_TTLS = ["5m", "1h"] as const;
export const FACT_KEYS = [
	"billing_mode",
	"api",
	"service_tier",
	"batch",
	"region",
	"cache_hint",
	"request_option",
	"input_tokens",
	"at",
] as const;
