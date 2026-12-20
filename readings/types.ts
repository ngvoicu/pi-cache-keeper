// The providers.dev v3 contract as types: what the API sends, the readings the catalog decodes from it, and what
// they make of it for one request.

/** An entry: `provider/model`. */
export type Ref = `${string}/${string}`;
export type Instant = string;
export type Access = "api" | "subscription" | null;
export type Billing = "per_use" | "included" | null;
export type ClaudeTtl = "5m" | "1h";
export type RequestOption = "caching:auto" | "caching:other" | "cache:explicit" | "cache:implicit";
export type KnownSource =
	| "measured"
	| "providers.dev"
	| "provider-docs"
	| "models.dev"
	| "pi.dev"
	| "litellm"
	| "listing";
export type Source = KnownSource | (string & {});
/** A known source a cache profile's lifetime may rest on: any known source except `"listing"`, which gives no lifetime. */
export type KnownProfileSource = Exclude<KnownSource, "listing">;
export type ProfileSource = KnownProfileSource;

export type Snapshot = { contract_version: 3; dataset_version: string; generated_at: Instant };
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
/** The facts of one request, matched against a rule's `when`. */
export type Facts = Omit<When, "context_tokens_gt" | "utc_window" | "date_range"> & {
	input_tokens?: number;
	at?: Instant;
};
export type Rule<T> = { when: When; value: T };
export type Table<T> = readonly Rule<T>[];
export type Card = {
	input: number | null;
	output: number | null;
	cache_read: number | null;
	cache_write?: Readonly<Record<string, number | null>>;
};
export type Meter = {
	meter: string;
	currency: string | null;
	unit: string | null;
	per: number | null;
	rates: Table<number | null>;
};
/** Rates as published: a table of text cards and other meters, each left out when empty. */
export type Rates = { text?: Table<Card | null>; other?: readonly Meter[] };
export type Reference =
	| ({ status: "known"; ref: Ref } & Rates)
	| { status: "unknown"; reason: "not_listed" | "no_api_model" | "not_established" | "unpriced" };
/** A single safe token limit: the value (`null` when withheld on purpose) and where it comes from. */
export type Limit = { value: number | null; source: Source; date?: string; at_least?: true };
export type Setting = {
	location: "header" | "body" | "query";
	path: string;
	scope: "request" | "content_block";
	value: unknown;
};
/** How long a cache profile lasts, and what backs it. */
export type Profile = {
	rely_on_s?: number;
	retention_s?: number;
	source?: Source;
	date?: string;
	hit_rate_inside?: number;
	hits?: number;
	checks?: number;
	through?: Readonly<Record<string, { rely_on_s: number; hits?: number; checks?: number }>>;
};
export type RetentionOptionJSON = { profile: string; when?: When; settings: readonly Setting[] };
export type CacheJSON = {
	support: "yes" | "no" | "unknown";
	short_profile?: string;
	long_profile?: string;
	profiles?: Readonly<Record<string, Profile>>;
	regimes?: Table<string | null>;
	retention?: { default?: null; options: readonly RetentionOptionJSON[] };
};
export type PriceJSON = Rates & {
	source?: Source;
	date?: string;
	billing?: Table<Billing>;
	reference?: Reference;
	conditions?: readonly string[];
	promotional?: true;
};
/** A reading as `/readings/{provider}` sends it: everything but its model and name left out when unknown or default. */
export type ReadingJSON = {
	model: string;
	name: string;
	listing_only?: true;
	access?: "api" | "subscription";
	release_date?: string;
	variants?: readonly string[];
	limits?: { input_window?: Limit; max_output?: Limit };
	modalities?: { input?: readonly string[]; output?: readonly string[] };
	effort_levels?: readonly string[];
	effort_default?: string;
	apis?: readonly string[];
	effort_updates?: Readonly<Record<string, true | null>>;
	service_tiers?: readonly string[];
	price?: PriceJSON;
	cache?: CacheJSON;
	/** Per API: what that API accepts in a request for this model. Open: a reader reads the facts it knows. */
	request?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};
export type ProviderReadings = { provider: string; readings: readonly ReadingJSON[] };

/** One option of the cache-retention request control: the profile it selects, when, and the settings that ask for it. */
export type RetentionOption = { profile: string; when: When; settings: readonly Setting[] };
/** A reading's cache with the shorthands spelled out. */
export type Cache = {
	support: "yes" | "no" | "unknown";
	short_profile: string | null;
	long_profile: string | null;
	profiles: Readonly<Record<string, Profile>>;
	regimes: Table<string | null>;
	retention: {
		support: "supported" | "unsupported" | "unknown";
		/** The profile used when the request asks for none; `null` when none is stated. */
		default: string | null;
		options: readonly RetentionOption[];
	};
};
/**
 * What one API of a provider accepts in a request for a model, as providers.dev states it. A block exists only for a
 * provider and API providers.dev has checked, so its presence says the provider serves the model on that protocol.
 * Each fact is `null` when no source states it or providers.dev withholds it; `false` and empty lists are stated.
 */
export interface RequestFacts {
	/** The provider API version the facts hold for, where it versions by request header (`anthropic-version`). */
	api_version: string | null;
	/** Each `thinking.type` wire value: `true` accepted, `false` refused; a value not named is unknown. */
	thinking_types: Readonly<Record<string, boolean>> | null;
	/** A non-default `temperature` is accepted. */
	temperature: boolean | null;
	/** A tool definition may carry `strict`. */
	tools_strict: boolean | null;
	/** How the tool list may change mid-conversation (`add`, `remove`, `replace`); empty: it may not. */
	tools_updates: readonly string[] | null;
	/** The free-form tool input formats accepted (`text`, `lark`, `regex`). */
	tools_freeform: readonly string[] | null;
	/** The API's tool search is offered. */
	tools_search: boolean | null;
	/** System or developer messages are accepted after the first turn. */
	system_updates: boolean | null;
	/** Where an explicit cache marker may sit (`tools`, `system`, `messages`). */
	cache_targets: readonly string[] | null;
}
export type Price = {
	text: Table<Card | null>;
	other: readonly Meter[];
	source: Source | null;
	date: string | null;
	billing: Table<Billing>;
	reference: Reference | null;
	conditions: readonly string[];
	promotional: boolean;
};
/** A reading as the catalog holds it: one provider's wire reading with every omitted field spelled out. */
export type Reading = {
	provider: string;
	model: string;
	name: string;
	/** A model the provider lists that providers.dev has no entry for. */
	listing_only: boolean;
	access: Access;
	release_date: string | null;
	/** Fixed-effort wire ids that also name this model. */
	variants: readonly string[];
	limits: { input_window: Limit | null; max_output: Limit | null };
	modalities: { input: readonly string[] | null; output: readonly string[] | null };
	effort_levels: readonly string[] | null;
	effort_default: string | null;
	/** The APIs it is served on, the recommended one first. */
	apis: readonly string[];
	/** Whether each API takes an effort change mid-session: `true`, `null` unknown, and any API left out `false`. */
	effort_updates: Readonly<Record<string, true | null>>;
	service_tiers: readonly string[] | null;
	price: Price;
	cache: Cache;
	/** Per API, what it accepts in a request; left out when the wire reading has no `request`. */
	request?: Readonly<Record<string, RequestFacts>>;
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
	/** What the request's API accepts for the model; `null` when providers.dev states no block for it. */
	request: RequestFacts | null;
};
/** Hits and checks of the qualifying cache checks. */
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
	 * Where rely_on_s comes from: the profile's `source`, or `measured` when a client's own figure (`through`) gave
	 * it, since only a measurement proves a client lower. Null: no rely_on_s, or no readable source.
	 */
	rely_on_source: ProfileSource | null;
};
export type EvalResult = EvalBase & {
	reference_ref: Ref | null;
	recommended_api: string | null;
	registration: Registration;
	limits: { input_window: number | null; max_output: number | null };
	output_kinds: readonly string[] | null;
	conditions: readonly string[];
	promotional: boolean;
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
	format: 2;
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
	/**
	 * The readings a Pi model id reaches on one of Pi's routes, in the route's provider order: those whose model or
	 * variant is that id, entries before listing-only rows of the same id.
	 */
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
