/**
 * Route descriptors, Pi API/endpoint mapping, Claude cache-block inspection, and reading lookups
 * against `providers.dev` v2 `ReadingsCatalog`. Pure: zero side effects.
 */
import { cacheSites } from "./cache-sites.ts";
import type { AccountRow, Upstream } from "./models-overrides.ts";
import * as R from "./readings/index.ts";

/** Proxy client identifier used for measured lifetimes through Pi + `pi-provimux` + Provimux. */
export const CLIENT_PATH = "agent+cliproxyapi" as const;

export type ShownBilling = "per_use" | "reference" | "not_applicable" | "unknown" | null;

export interface PriceCard {
	input: number | null;
	output: number | null;
	cache_read: number | null;
	cache_write: number | null;
}

export interface LongRetentionOption {
	value: string;
	settings: Array<{ path: string; scope: string; value: unknown }>;
}

export interface GatewayRouteAccount {
	access: "login" | "key" | "unknown";
	account?: string;
	answered: string[];
	expected: string | null;
	adds: Record<string, string> | null;
	billing_mode?: string | null;
}

export type Route =
	| { kind: "pi_key" | "pi_login"; pi_provider: string; pi_model: string; base_url?: string }
	| { kind: "provimux"; model: string; accounts: GatewayRouteAccount[] };

export interface Situation {
	input_tokens: number;
	lifetime: string | null;
	service_tier: string | null;
	at: string;
	api?: string;
	billing_mode?: string | null;
	region?: string | null;
	payload_region?: string | null;
	request_option?: R.RequestOption;
	claude_block?: R.ClaudeBlock;
}
/** What a tier's lifetime is read with beside the route and its value. */
export type TierOptions = Pick<Situation, "api" | "billing_mode" | "region" | "payload_region" | "claude_block">;

export interface ShownValues {
	entries: string[];
	access: R.Access;
	billing: ShownBilling;
	raw_billing: R.Billing;
	reference: R.Reference | null;
	price_from: string | null;
	price: PriceCard;
	/** Inherited API reference price on a subscription entry (for compaction/warming savings display). */
	reference_price: PriceCard | null;
	window: number | null;
	max_output: number | null;
	lifetime_s: number | null;
	/** Share of checks that hit inside `lifetime_s`, 0 to 1; `null`: not published. */
	hit_rate_inside: number | null;
	/** The hits and checks `lifetime_s` rests on; `null`: not published, or not the same for every account. */
	lifetime_checks: R.CheckTotals | null;
	/** The source `lifetime_s` rests on, the least trusted of the accounts'; `null`: no lifetime, or no readable source. */
	rely_on_source: R.ProfileSource | null;
	long_retention: LongRetentionOption | null;
	from_listing: Array<"window" | "max_output">;
}

export interface TierLifetimes {
	short: number | null;
	long: number | null;
}

/**
 * What a tier of a route offers: a lifetime (`approx`: best effort, fewer than `APPROX_BELOW` of its checks hit inside
 * it; `imported`: it rests on an imported source, models.dev or pi.dev, that nobody checked), a published lifetime of
 * 0 (no safe lifetime, with the checks it rests on where they are exact), no cache at all, no long tier to ask for, or
 * nothing known.
 */
export type TierState =
	| { kind: "timed"; seconds: number; approx: boolean; imported: boolean }
	| { kind: "unsafe"; hits?: number; checks?: number }
	| { kind: "none" }
	| { kind: "absent" }
	| { kind: "unknown" };
export interface TierStates {
	short: TierState;
	long: TierState;
}
/** A lifetime whose published share of checks that hit inside it is below this is best effort (`~`). */
export const APPROX_BELOW = 0.95;

export interface LowerBounds {
	window?: boolean;
	max_output?: boolean;
}

export interface RouteMember {
	reading: R.Reading;
	adds: Record<string, string> | null;
	billing_mode: string | null;
}

export const EMPTY_CATALOG: R.ReadingsCatalog = R.createReadingsCatalog(null, [], true);

/** Map a Pi adapter API id or HTTP endpoint suffix to its providers.dev v2 reading API name. */
export function piApiToReadingsApi(api: string | undefined): string | undefined {
	if (!api) return undefined;
	if (api === "anthropic-messages" || api === "messages" || api.endsWith("/messages")) return "messages";
	if (
		api === "openai-responses" ||
		api === "provimux-codex-responses" ||
		api === "openai-codex-responses" ||
		api === "azure-openai-responses" ||
		api === "responses" ||
		api.endsWith("/responses")
	) {
		return "responses";
	}
	if (api === "openai-completions" || api === "chat-completions" || api.endsWith("/chat/completions")) {
		return "chat-completions";
	}
	if (api === "openai-decisions" || api === "decisions") return "decisions";
	return api;
}

const ENDPOINTS: Record<string, string> = {
	"anthropic-messages": "/messages",
	"openai-completions": "/chat/completions",
	"openai-responses": "/responses",
	"azure-openai-responses": "/responses",
	"openai-codex-responses": "/responses",
	"provimux-codex-responses": "/responses",
};

/** The request's endpoint path, if derivable from `{ api, baseUrl }`. */
export function endpointOf(model: { api: string; baseUrl?: string }): string | undefined {
	const suffix = ENDPOINTS[model.api];
	if (!suffix) return undefined;
	if (!model.baseUrl) return suffix;
	try {
		const base = new URL(model.baseUrl).pathname.replace(/\/+$/, "");
		return model.api === "anthropic-messages" && !/\/v\d+$/.test(base) ? `${base}/v1${suffix}` : `${base}${suffix}`;
	} catch {
		return suffix;
	}
}

/**
 * Derive a `ClaudeBlock` from an outgoing Anthropic Messages payload so `readings/select.ts`'s
 * `forecastClaudeBlock` preserves explicit `5m`/`1h` TTLs even when gateway `adds` is `null`.
 * Blocks without an explicit `ttl` yield `ttl: null` (so `adds: null` remains unknown).
 */
export function claudeBlockFromPayload(
	api: string | undefined,
	payload: Record<string, unknown> | undefined,
	preserved = true,
): R.ClaudeBlock | undefined {
	if (piApiToReadingsApi(api) !== "messages" || !payload) return undefined;
	const explicit = new Set<R.ClaudeTtl>();
	let sawImplicit = false;
	let sawUnreadable = false;
	for (const { node } of cacheSites(payload)) {
		if (!Object.hasOwn(node, "cache_control")) continue;
		const cc = node.cache_control;
		if (!R.isObj(cc) || cc.type !== "ephemeral") {
			sawUnreadable = true;
			continue;
		}
		if (!Object.hasOwn(cc, "ttl") || cc.ttl === undefined) sawImplicit = true;
		else if (R.isClaudeTtl(cc.ttl)) explicit.add(cc.ttl);
		else sawUnreadable = true;
	}
	if (sawUnreadable) return { ttl: null, preserved: false, eligible: null, client_default: null };
	if (explicit.size === 1 && !sawImplicit) {
		const [ttl] = explicit;
		return { ttl: ttl ?? null, preserved, eligible: true, client_default: null };
	}
	if (explicit.size === 0 && sawImplicit) {
		return { ttl: null, preserved, eligible: true, client_default: null };
	}
	return undefined;
}

const DEFAULT_GLOBAL_REGION_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai"]);
const GLOBAL_VERTEX_PATH_RE = /\/locations\/global(?:\/|$)/;
const REGIONAL_VERTEX_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-aiplatform\.googleapis\.com$/;

const hasRegionGuard = (rows: R.Table<R.Card | null> | undefined): boolean =>
	rows !== undefined && rows.some((row) => Object.hasOwn(row.when, "region") && row.when.region !== undefined);

function normalizeRegion(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim().toLowerCase();
	return trimmed.length > 0 ? trimmed : undefined;
}

function strictHttpsUrl(baseUrl: string): URL | undefined {
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return undefined;
	}
	return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" ? url : undefined;
}

/**
 * Extract `inference_geo` from a request payload: `undefined` when absent/`undefined`/`null`,
 * a trimmed lowercase string when non-empty, or `null` when empty/blank/non-string (fail closed).
 */
export function regionFromPayload(payload: Readonly<Record<string, unknown>> | undefined): string | null | undefined {
	if (!payload || !Object.hasOwn(payload, "inference_geo")) return undefined;
	const raw = payload.inference_geo;
	if (raw === undefined || raw === null) return undefined;
	return normalizeRegion(raw) ?? null;
}

function regionFromBaseUrl(baseUrl: string): string | undefined {
	const url = strictHttpsUrl(baseUrl);
	if (!url) return undefined;
	const host = url.hostname;
	if (host === "api.anthropic.com" || host === "api.openai.com") return "global";
	if (host === "aiplatform.googleapis.com") return GLOBAL_VERTEX_PATH_RE.test(url.pathname) ? "global" : undefined;
	return REGIONAL_VERTEX_HOST_RE.test(host) ? "regional" : undefined;
}

/**
 * Resolve the billing `region` fact for `route` and `readings` without blanket `"global"` fabrication.
 * Order: explicit `region` -> `payloadRegion` (`payload.inference_geo`, strictly when the route's
 * region-guarded provider set is `{"anthropic"}` and any direct `base_url` is canonical HTTPS
 * `api.anthropic.com`) -> direct HTTPS `base_url` host rules -> `"global"` only when every
 * region-guarded reading (or known reference table) belongs to `anthropic` or `openai`.
 */
export function resolveRegion(
	catalog: R.ReadingsCatalog,
	route: Route,
	readings: readonly R.Reading[],
	explicit?: string | null,
	payloadRegion?: string | null,
): string | undefined {
	if (explicit !== undefined) return normalizeRegion(explicit);
	const guarded = new Set<string>();
	for (const reading of readings) {
		if (hasRegionGuard(reading.price.text)) guarded.add(reading.provider);
		const ref = reading.price.reference;
		if (ref?.status === "known") {
			const refRates = R.referenceText(catalog, ref);
			if (hasRegionGuard(refRates)) guarded.add(R.splitRef(ref.ref)?.provider ?? reading.provider);
		}
	}
	const firstPartyAnthropic =
		guarded.size === 1 &&
		guarded.has("anthropic") &&
		(route.kind === "provimux" ||
			route.base_url === undefined ||
			strictHttpsUrl(route.base_url)?.hostname === "api.anthropic.com");
	if (firstPartyAnthropic && payloadRegion !== undefined) return normalizeRegion(payloadRegion);
	if (route.kind !== "provimux" && route.base_url !== undefined) return regionFromBaseUrl(route.base_url);
	return guarded.size > 0 && [...guarded].every((provider) => DEFAULT_GLOBAL_REGION_PROVIDERS.has(provider))
		? "global"
		: undefined;
}

/** A model on one of Pi's own direct providers: subscription login or API key. */
export function piRoute(model: { provider: string; id: string; baseUrl?: string }, subscription: boolean): Route {
	return {
		kind: subscription ? "pi_login" : "pi_key",
		pi_provider: model.provider,
		pi_model: model.id,
		...(model.baseUrl !== undefined ? { base_url: model.baseUrl } : {}),
	};
}

/** A gateway model described by its upstreams (e.g. a confirmed receipt or top-priority upstream list). */
export function gatewayRoute(model: { id: string }, upstreams: readonly Upstream[]): Route {
	return {
		kind: "provimux",
		model: model.id,
		accounts: upstreams.map(
			(upstream): GatewayRouteAccount => ({
				access: upstream.subscription === true ? "login" : upstream.subscription === false ? "key" : "unknown",
				...(upstream.account ? { account: upstream.account } : {}),
				answered: upstream.entry ? [upstream.entry] : [],
				expected: null,
				adds: {},
				...(upstream.billingMode !== undefined ? { billing_mode: upstream.billingMode } : {}),
			}),
		),
	};
}

/** A gateway model described by its listed protocol-3 accounts. */
export function accountsRoute(model: { id: string }, rows: readonly AccountRow[]): Route {
	return {
		kind: "provimux",
		model: model.id,
		accounts: rows.map(
			(row): GatewayRouteAccount => ({
				access: row.subscription === false ? "key" : row.subscription === true ? "login" : "unknown",
				...(row.account ? { account: row.account } : {}),
				answered: [...row.answered],
				expected: row.expected,
				adds: row.adds === null ? null : { ...row.adds },
				...(row.billingMode !== undefined ? { billing_mode: row.billingMode } : {}),
			}),
		),
	};
}

/**
 * Whether any account on a gateway route has `adds: null` (unknown payload rewrite) that is NOT
 * bypassed by an explicitly preserved Claude Messages TTL (`forecastClaudeBlock`).
 */
export function addsUnknown(route: Route, claudeBlock?: R.ClaudeBlock): boolean {
	if (route.kind !== "provimux") return false;
	if (claudeBlock?.ttl && claudeBlock.preserved) return false;
	return route.accounts.some((one) => one.adds === null);
}

/** The same route with nothing added by the gateway. */
export function withoutAdds(route: Route): Route {
	return route.kind === "provimux"
		? { ...route, accounts: route.accounts.map((one) => ({ ...one, adds: {} })) }
		: route;
}

/** The entries an account names: its answered entries, else its expected entry. */
export const namesOf = (account: Pick<GatewayRouteAccount, "answered" | "expected">): string[] =>
	account.answered.length > 0 ? account.answered : account.expected ? [account.expected] : [];

/** Providers configured for a direct Pi route in `catalog.meta.directory.pi_routes`. */
export function piRouteProviders(
	catalog: R.ReadingsCatalog,
	piProvider: string,
	subscription: boolean,
): readonly string[] | null | undefined {
	const way = catalog.meta?.directory.pi_routes.find((w) => w.pi_provider === piProvider);
	if (!way) return undefined;
	return subscription ? way.login : way.api_key;
}

export function resolvePiReadings(
	catalog: R.ReadingsCatalog,
	route: Extract<Route, { kind: "pi_key" | "pi_login" }>,
): {
	entries: R.Reading[];
	listingOnly: R.Reading[];
	incomplete: boolean;
} {
	const signIn = route.kind === "pi_login" ? "login" : "api_key";
	const allowed = piRouteProviders(catalog, route.pi_provider, signIn === "login");
	if (!allowed || allowed.length === 0) return { entries: [], listingOnly: [], incomplete: false };
	const allowedSet = new Set(allowed);
	const indexed = catalog
		.piLookup(route.pi_provider, signIn, route.pi_model)
		.filter((r) => allowedSet.has(r.provider));
	const byProvider = new Map<string, R.Reading[]>();
	for (const r of indexed) {
		const list = byProvider.get(r.provider) ?? [];
		list.push(r);
		byProvider.set(r.provider, list);
	}
	const entries: R.Reading[] = [];
	const listingOnly: R.Reading[] = [];
	let incomplete = false;
	for (const prov of allowed) {
		if (!catalog.hasProvider(prov)) {
			incomplete = true;
			continue;
		}
		const hits = byProvider.get(prov);
		if (hits && hits.length > 0) {
			for (const r of hits) (r.listing_only ? listingOnly : entries).push(r);
			continue;
		}
		const direct = R.isRef(`${prov}/${route.pi_model}`)
			? catalog.lookup(`${prov}/${route.pi_model}` as R.Ref)
			: undefined;
		// An entry of the route's provider is always among `hits`; a listing-only row is not when an entry elsewhere on
		// the route has its id.
		if (direct?.listing_only) listingOnly.push(direct);
	}
	return { entries, listingOnly, incomplete };
}

export function members(catalog: R.ReadingsCatalog, route: Route): RouteMember[] {
	if (route.kind !== "provimux") {
		const resolved = resolvePiReadings(catalog, route);
		return resolved.incomplete ? [] : resolved.entries.map((reading) => ({ reading, adds: {}, billing_mode: null }));
	}
	const out: RouteMember[] = [];
	for (const account of route.accounts) {
		const refs = namesOf(account);
		if (refs.length === 0) return [];
		for (const ref of refs) {
			if (!R.isRef(ref)) return [];
			const reading = catalog.lookup(ref);
			if (!reading || reading.listing_only) return [];
			out.push({ reading, adds: account.adds, billing_mode: account.billing_mode ?? null });
		}
	}
	return out;
}

export function reached(catalog: R.ReadingsCatalog, route: Route): R.Reading[] {
	return [...new Set(members(catalog, route).map((m) => m.reading))];
}

export function defaultApiFor(readings: readonly R.Reading[], explicitApi?: string): string | undefined {
	const mapped = piApiToReadingsApi(explicitApi);
	if (mapped) return mapped;
	const recs = readings.map((r) => r.apis[0] ?? null);
	const first = recs[0];
	return first && recs.every((x) => x === first) ? first : undefined;
}

export function profileBucket(reading: R.Reading, profileId: string | null): "short" | "long" | null {
	if (profileId === null) return null;
	if (reading.cache.long_profile !== null && profileId === reading.cache.long_profile) return "long";
	if (reading.cache.short_profile !== null && profileId === reading.cache.short_profile) return "short";
	if (profileId === "long" || profileId === "short") return profileId;
	return null;
}

/** Distinct `providers.dev` provider ids extracted from `provider/model` refs. */
export function providersOfRefs(refs: Iterable<string | null | undefined>): string[] {
	const out = new Set<string>();
	for (const ref of refs) {
		const split = ref ? R.splitRef(ref) : null;
		if (split) out.add(split.provider);
	}
	return [...out];
}
