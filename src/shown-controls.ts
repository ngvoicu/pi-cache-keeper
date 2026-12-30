/**
 * Pure cache-retention control inspection (`askedLifetimeFor`, `carriedLifetime`, `retentionWire`, `longOption`,
 * `profileOf`, `defaultLifetimeMs`) over a `providers.dev` `ReadingsCatalog`.
 */
import { cacheSites } from "./cache-sites.ts";
import { type RetentionWire, valueAt } from "./cached-request.ts";
import * as R from "../readings/index.ts";
import {
	CLIENT_PATH,
	defaultApiFor,
	members,
	operationOf,
	piApiToReadingsApi,
	profileBucket,
	reached,
	type LongRetentionOption,
	type Route,
} from "./shown-routes.ts";

export interface AskedLifetime {
	value: string | null;
	profile: "short" | "long" | null;
	retention_s: number | null;
	unknown?: boolean;
}

/** Resolve the cache-retention value, bucket (`"short"`/`"long"`), and `retention_s` a request asks for on one reading. */
export function askedLifetimeFor(
	reading: R.Reading,
	carried: string | null,
	adds: Record<string, string> | null,
	opts: { api?: string; billing_mode?: string | null; claude_block?: R.ClaudeBlock } = {},
): AskedLifetime {
	const api = defaultApiFor([reading], opts.api);
	const baseFacts: Record<string, unknown> = {
		...(api ? { api } : {}),
		...(opts.billing_mode ? { billing_mode: opts.billing_mode } : {}),
	};
	let hint: string | null;
	if (adds === null) return { value: null, profile: null, retention_s: null, unknown: true };
	if (api === "messages" && opts.claude_block) {
		const fc: R.AccountForecast = {
			gateway_protocol: 3,
			account: "a",
			model: reading.model,
			answered: [],
			expected: null,
			adds: adds as R.AccountForecast["adds"],
			billing_mode: opts.billing_mode ?? null,
		};
		const res = R.forecastClaudeBlock(fc, opts.claude_block);
		if (res.unknown_rewrite) return { value: null, profile: null, retention_s: null, unknown: true };
		hint = res.cache_hint && res.cache_hint !== "none" ? res.cache_hint : null;
	} else {
		const added = adds["cache.retention"];
		hint = carried !== null && carried !== "none" ? carried : (added ?? null);
	}
	const value = hint ?? reading.cache.retention.default;
	const pid = R.select(reading.cache.regimes, { ...baseFacts, cache_hint: hint ?? "none" });
	const prof = pid === null ? undefined : reading.cache.profiles[pid];
	return { value, profile: profileBucket(reading, pid), retention_s: prof?.retention_s ?? null };
}

/** Neither translated Moonshot turns nor native ChatGPT sign-ins can carry published retention controls. */
function canSetRetention(route: Route, api: string | undefined): boolean {
	if (operationOf(route) === "chat-completions") return false;
	return !(
		route.kind === "pi_login" &&
		route.pi_provider === "openai" &&
		route.base_url === "https://api.openai.com/v1" &&
		piApiToReadingsApi(api) === "responses"
	);
}

function matchingOptions(reading: R.Reading, api: string | undefined): R.RetentionOption[] {
	const opts = reading.cache.retention.options;
	if (!api) return [...opts];
	const norm = R.normalizeFacts({ api });
	const exact = opts.filter((o) => R.match(o.when, norm) === true);
	return exact.length > 0 ? exact : opts.filter((o) => R.match(o.when, norm) !== false);
}

/** Value of the long option across every reading the route reaches (for `"short"`, returns `null` so the entry default applies). */
export function profileValue(
	catalog: R.ReadingsCatalog,
	route: Route,
	profile: "short" | "long",
	api?: string,
): string | null {
	return profile === "short" ? null : optionValue(catalog, route, profile, api);
}

/** Value of the short or long `cache.retention` option when every reached reading agrees; else `null`. */
export function optionValue(
	catalog: R.ReadingsCatalog,
	route: Route,
	profile: "short" | "long",
	api?: string,
): string | null {
	if (!canSetRetention(route, api)) return null;
	const readings = reached(catalog, route);
	const resolvedApi = defaultApiFor(readings, operationOf(route) ?? api);
	const values = readings.map((reading) => {
		const target = profile === "long" ? reading.cache.long_profile : reading.cache.short_profile;
		if (!target) return null;
		return matchingOptions(reading, resolvedApi).some((o) => o.profile === target) ? target : null;
	});
	const [first] = values;
	return first !== undefined && first !== null && values.every((v) => v === first) ? first : null;
}

/** Every distinct option value of `cache.retention` on the readings the route reaches. */
export function retentionValues(catalog: R.ReadingsCatalog, route: Route, api?: string): string[] {
	if (!canSetRetention(route, api)) return [];
	const readings = reached(catalog, route);
	const resolvedApi = defaultApiFor(readings, operationOf(route) ?? api);
	const values = new Set<string>();
	for (const reading of readings) {
		for (const option of matchingOptions(reading, resolvedApi)) values.add(option.profile);
	}
	return [...values];
}

/** The profile (`"short"` | `"long"`) that a carried value selects across every member of the route. */
export function profileOf(
	catalog: R.ReadingsCatalog,
	route: Route,
	value: string | null,
	opts: { api?: string; billing_mode?: string | null; claude_block?: R.ClaudeBlock } = {},
): "short" | "long" | undefined {
	const profiles = members(catalog, route).map(
		({ reading, adds, billing_mode }) =>
			askedLifetimeFor(reading, value, adds, {
				...opts,
				api: operationOf(route) ?? opts.api,
				billing_mode: billing_mode ?? opts.billing_mode ?? null,
			}).profile,
	);
	const [first] = profiles;
	return first !== undefined && first !== null && profiles.every((p) => p === first) ? first : undefined;
}

/** The default lifetime (ms) of a request carrying no lifetime across every member of the route. */
export function defaultLifetimeMs(
	catalog: R.ReadingsCatalog,
	route: Route,
	opts: { api?: string; billing_mode?: string | null; claude_block?: R.ClaudeBlock } = {},
): number | undefined {
	const all = members(catalog, route).map(({ reading, adds, billing_mode }) =>
		askedLifetimeFor(reading, null, adds, {
			...opts,
			api: operationOf(route) ?? opts.api,
			billing_mode: billing_mode ?? opts.billing_mode ?? null,
		}),
	);
	if (all.length === 0 || all.some((one) => one.unknown || one.value === null || one.retention_s === null)) {
		return undefined;
	}
	return Math.min(...all.map((one) => one.retention_s as number)) * 1000;
}

/**
 * The `cache.retention` value carried by a request payload at its reading's cache instruction sites:
 * single string value, `null` when none carried, `undefined` when multiple conflicting values or no reading.
 *
 * Where the reading publishes options for the API, each lifetime field of an option is read: a setting whose value is
 * the option's own profile (`/prompt_cache_options/ttl`, `/prompt_cache_retention`, Claude's `/cache_control/ttl`,
 * Vercel's `/cache_ttl`), in the request or in its cache blocks by the setting's scope. A setting beside it that only
 * switches the cache on (`mode: "implicit"`, `type: "ephemeral"`, `caching: "auto"`) states no lifetime. So a request
 * written with an option's settings (cached-request.ts's `withRetentionSettings`) reads back as that option's profile.
 */
export function carriedLifetime(
	catalog: R.ReadingsCatalog,
	route: Route,
	payload: Record<string, unknown> | undefined,
	api?: string,
): string | null | undefined {
	if (!payload) return undefined;
	const readings = reached(catalog, route);
	if (readings.length === 0) return undefined;
	const resolvedApi = defaultApiFor(readings, operationOf(route) ?? api);
	const found = new Set<string>();
	const add = (value: unknown) => typeof value === "string" && found.add(value);
	for (const reading of readings) {
		const lifetimeFields = matchingOptions(reading, resolvedApi).flatMap((option) =>
			option.settings.filter((s) => s.location === "body" && s.value === option.profile),
		);
		const openaiResponses = reading.provider === "openai" && resolvedApi === "responses";
		if (lifetimeFields.length === 0 && openaiResponses) add(valueAt(payload, "/prompt_cache_options/ttl"));
		const seenPaths = new Set<string>();
		for (const s of lifetimeFields) {
			const key = `${s.scope}:${s.path}`;
			if (seenPaths.has(key)) continue;
			seenPaths.add(key);
			if (s.scope === "request") add(valueAt(payload, s.path));
			else for (const { node } of cacheSites(payload)) add(valueAt(node, s.path));
		}
		if (openaiResponses)
			for (const { node } of cacheSites(payload)) add(valueAt(node, "/prompt_cache_breakpoint/ttl"));
	}
	if (found.size > 1) return undefined;
	return found.size === 1 ? ([...found][0] as string) : null;
}

const profileRelyOnSeconds = (reading: R.Reading, profileId: string | null, throughProxy: boolean): number | null => {
	if (!profileId) return null;
	const prof = reading.cache.profiles[profileId];
	if (!prof) return null;
	const through =
		throughProxy && prof.through && Object.hasOwn(prof.through, CLIENT_PATH) ? prof.through[CLIENT_PATH] : null;
	return through ? through.rely_on_s : (prof.rely_on_s ?? null);
};

/** The request lifetime fields Pi's adapters write (its long tier's `24h`, its explicit mode's `ttl`), whatever an entry publishes. */
const PI_LIFETIME_PATHS = ["/prompt_cache_retention", "/prompt_cache_options/ttl"];

const bodySettings = (option: R.RetentionOption) =>
	option.settings.filter((s) => s.location === "body").map((s) => ({ path: s.path, scope: s.scope, value: s.value }));

/**
 * The retention option a request in `tier` states on the route for `apiOrEndpoint`: on every reading the route
 * reaches, the option of the tier's profile (`short_profile` or `long_profile`) published for the API, with its body
 * settings and the request lifetime fields it clears (the entry's other options' and Pi's, less its own). Null where a
 * reading publishes no such option, or the readings disagree. Nothing in it reads a model id or Pi's catalog.
 */
export function retentionWire(
	catalog: R.ReadingsCatalog,
	route: Route,
	apiOrEndpoint: string | undefined,
	tier: "short" | "long",
): RetentionWire | null {
	if (!canSetRetention(route, apiOrEndpoint)) return null;
	const readings = reached(catalog, route);
	if (readings.length === 0) return null;
	const api = operationOf(route) ?? piApiToReadingsApi(apiOrEndpoint);
	const norm = R.normalizeFacts(api ? { api } : {});
	const wires = readings.map((reading) => {
		const retention = reading.cache.retention;
		const profile = tier === "long" ? reading.cache.long_profile : reading.cache.short_profile;
		if (retention.support !== "supported" || !profile) return null;
		const options = retention.options.filter((o) => R.match(o.when, norm) === true);
		const option = options.find((o) => o.profile === profile);
		if (!option) return null;
		const settings = bodySettings(option);
		const own = new Set(settings.map((s) => s.path));
		const others = options.flatMap(bodySettings).flatMap((s) => (s.scope === "request" ? [s.path] : []));
		const clears = [...new Set([...others, ...PI_LIFETIME_PATHS])].filter((path) => !own.has(path));
		return { profile, settings, clears };
	});
	const [first] = wires;
	return first && wires.every((one) => R.structuralKey(one) === R.structuralKey(first)) ? first : null;
}

/** The long `cache.retention` option supported across every reading the route reaches for `apiOrEndpoint`, when `long > short`. */
export function longOption(
	catalog: R.ReadingsCatalog,
	route: Route,
	apiOrEndpoint?: string,
): LongRetentionOption | null {
	const readings = reached(catalog, route);
	const throughProxy = route.kind === "provimux";
	const gains = (reading: R.Reading) => {
		const shortS = profileRelyOnSeconds(reading, reading.cache.short_profile, throughProxy);
		const longS = profileRelyOnSeconds(reading, reading.cache.long_profile, throughProxy);
		return shortS !== null && longS !== null && longS > shortS;
	};
	const wire =
		readings.length > 0 && readings.every(gains) ? retentionWire(catalog, route, apiOrEndpoint, "long") : null;
	return wire && { value: wire.profile, settings: [...wire.settings] };
}

/**
 * Live gateway `adds` of `route`: `{}` on direct Pi routes, `null` if any account has `adds: null` or accounts disagree,
 * else a copy of the agreed account `adds`.
 */
export function routeAdds(route: Route): Record<string, string> | null {
	if (route.kind !== "provimux") return {};
	if (route.accounts.length === 0) return {};
	if (route.accounts.some((account) => account.adds === null)) return null;
	const first = route.accounts[0]!.adds!;
	const firstKey = R.structuralKey(first);
	return route.accounts.every((account) => R.structuralKey(account.adds) === firstKey) ? { ...first } : null;
}
