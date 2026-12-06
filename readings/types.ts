type S = string;
type Sn = S | null;
type Nn = number | null;
type Bn = boolean | null;
type Ss = readonly S[];
type Rec<T> = Readonly<Record<S, T>>;

export type Ref = `${S}/${S}`;
export type Instant = S;
export type Access = "api" | "subscription" | null;
export type Billing = "per_use" | "included" | null;
export type ClaudeTtl = "5m" | "1h";
export type RequestOption = "caching:auto" | "caching:other" | "cache:explicit" | "cache:implicit";
export type Source = "measured" | "providers.dev" | "provider-docs" | "models.dev" | "pi.dev" | "listing";

export type Snapshot = { contract_version: 2; dataset_version: S; generated_at: Instant };
export type PiWay = { pi_provider: S; api_key: Ss | null; login: Ss | null };
export type Directory = { providers: Ss; pi_routes: readonly PiWay[] };
export type Meta = Snapshot & { directory: Directory };
export type One<T> = { meta: Snapshot; data: T };
export type DateRange = { from: Sn; until: Sn };
export type UtcWindow = { days: readonly number[]; start: number; end: number };
export type When = {
	billing_mode?: S;
	api?: S;
	service_tier?: S;
	batch?: boolean;
	context_tokens_gt?: number;
	region?: S;
	cache_hint?: S;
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
export type Card = { input: Nn; output: Nn; cache_read: Nn; cache_write: Rec<Nn> };
export type Meter = { meter: S; currency: Sn; unit: Sn; per: Nn; rates: Table<Nn> };
export type Withheld = { meter: S; when: When; reason: "unsupported_condition"; fields: Ss };
export type Rates = { text: Table<Card | null>; other: readonly Meter[]; withheld: readonly Withheld[] };
export type Reference =
	| { status: "known"; ref: Ref; rates?: Rates }
	| { status: "unknown"; ref: null; reason: "not_listed" | "no_api_model" | "not_established" | "unpriced" };
export type Stamp = { source: Source | null; date: Sn };
export type Pricing = {
	rates: Rates;
	billing: Table<Billing>;
	reference: Reference | null;
	stamp: Stamp;
	conditions: Ss;
};
export type CacheProfile = { retention_s: Nn; rely_on_s: Nn; through: Rec<number> };
export type Cache = {
	support: "yes" | "no" | "unknown";
	short_profile: Sn;
	long_profile: Sn;
	profiles: Rec<CacheProfile>;
	regimes: Table<Sn>;
};
export type CacheMode = { supported: Bn; min_tokens: Nn; max_breakpoints: Nn; targets: Ss | null };
export type ApiSpec = {
	effort_default: Sn;
	effort_updates: Bn;
	effort_levels: Ss | null;
	cache: { implicit: CacheMode; explicit: CacheMode };
};
export type ControlSetting = {
	location: "header" | "body" | "query";
	path: S;
	scope: "request" | "content_block";
	value: unknown;
};
export type ControlOption = { value: S; when: When; settings: readonly ControlSetting[]; profile: Sn };
export type Control = {
	support: "supported" | "unsupported" | "unknown";
	default: Table<Sn>;
	options: readonly ControlOption[] | null;
};
export type Offer = {
	id: S;
	entry: { provider: S; model: S } | null;
	position: number;
	name: Sn;
	aliases: Ss;
	variants: Ss;
	input_modalities: Ss | null;
	output_modalities: Ss | null;
	reasoning: { supported: Bn; levels: Ss | null } | null;
};
export type PiPair = { provider: S; sign_in: "api_key" | "login"; model: S };
export type Limits = { context: Nn; input_cap: Nn; input_window: Nn; max_output: Nn };
export type LimitNote = Stamp & { at_least: boolean; reason: Sn };
export type Reading = {
	provider: S;
	model: S;
	name: S;
	access: Access;
	canonical_id: Sn;
	entry: boolean;
	offers: readonly Offer[];
	pi: readonly PiPair[];
	limits: Limits;
	limit_notes: { input_window: LimitNote; max_output: LimitNote };
	modalities: { input: Ss | null; output: Ss | null };
	recommended_api: Sn;
	apis: Rec<ApiSpec>;
	controls: { "cache.retention": Control; service_tier: Control };
	cache: Cache;
	pricing: Pricing;
};
export type ProviderReadings = {
	provider: S;
	listing: { basis: S; listed_at: Sn } | null;
	readings: readonly Reading[];
};
export type WriteTokens = { "5m": Nn; "1h": Nn };
export type AccountForecast = {
	gateway_protocol: 3;
	account: S;
	model: S;
	answered: readonly Ref[];
	expected: Ref | null;
	adds: { "cache.retention"?: ClaudeTtl } | null;
	billing_mode: Sn;
};
export type AnsweredAttempt = {
	gateway_protocol: 3;
	request_id: S;
	attempt_id: S;
	account: S;
	entry: Ref | null;
	api: Sn;
	billing_mode: Sn;
	block_ttls: readonly (ClaudeTtl | null)[] | null;
	write_tokens: WriteTokens | null;
};
export type ClaudeBlock = {
	ttl: ClaudeTtl | null;
	preserved: boolean;
	eligible: Bn;
	client_default: "claude:plan-default" | "claude:subagent-default" | null;
};
export type ClaudeObservation = { body: unknown; credential_attributed: boolean; status: Sn; overage: Sn };
export type Registration = { input_kinds: Ss | null; effort_levels: Ss | null; effort_default: Sn; effort_updates: Bn };
type EvalBase = {
	access: Access;
	billing: Billing;
	reference: Reference | null;
	price: readonly [Nn, Nn, Nn, Nn];
	retention_s: Nn;
	rely_on_s: Nn;
};
export type EvalResult = EvalBase & {
	reference_ref: Ref | null;
	recommended_api: Sn;
	registration: Registration;
	limits: Limits;
	output_kinds: Ss | null;
	withheld: readonly Withheld[];
	conditions: Ss;
};
export type ClaudeSettled = {
	settled_mode: Sn;
	billing: Billing;
	block_ttls: readonly (ClaudeTtl | null)[] | null;
	write_tokens: WriteTokens | null;
	write_usd: Nn;
};
export type RouteAccount = { forecast: AccountForecast | null };
export type RouteEstimate = EvalBase &
	Registration & {
		entries: readonly Ref[];
		input_window: Nn;
		max_output: Nn;
		service_tiers: Ss | null;
		from_listing: readonly ("input_window" | "max_output")[];
		ambiguous: boolean;
	};
export type ReadingsDiskCache = {
	format: 1;
	checked_at: Instant;
	snapshot: Snapshot;
	meta: { etag: Sn; body: Meta };
	providers: Rec<{ etag: Sn; body: One<ProviderReadings> }>;
};
export interface ReadingsCatalog {
	readonly snapshot: Snapshot | null;
	readonly meta: Meta | null;
	readonly latest: boolean;
	hasProvider(provider: S): boolean;
	isListedProvider(provider: S): boolean;
	lookup(ref: Ref): Reading | undefined;
	offers(provider: S): readonly Offer[] | undefined;
	piLookup(piProvider: S, signIn: "api_key" | "login", piModel: S): readonly Reading[];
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
