/**
 * The billing region a route is read at: stated, carried by the request (Anthropic's `inference_geo`), served by the
 * provider's own API host, or the one region a provider's readings state for its own API.
 */
import * as R from "./readings/index.ts";
import type { Route } from "./shown-routes.ts";

const DEFAULT_GLOBAL_REGION_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai", "google"]);
const GLOBAL_VERTEX_PATH_RE = /\/locations\/global(?:\/|$)/;
const REGIONAL_VERTEX_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-aiplatform\.googleapis\.com$/;
/**
 * The region a provider's own API host serves, in the values providers.dev's readings state for it: the hosts each
 * provider documents (Mistral's regional inference, xAI's regional endpoints).
 */
const HOST_REGIONS: Readonly<Record<string, string>> = Object.freeze({
	"api.anthropic.com": "global",
	"api.openai.com": "global",
	"generativelanguage.googleapis.com": "global",
	"api.mistral.ai": "global",
	"api.eu.mistral.ai": "eu",
	"api.us.mistral.ai": "us",
	"api.x.ai": "global",
	"api.grok.com": "global",
	"us.api.x.ai": "us",
	"us.api.grok.com": "us",
});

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
	if (Object.hasOwn(HOST_REGIONS, host)) return HOST_REGIONS[host];
	if (host === "aiplatform.googleapis.com") return GLOBAL_VERTEX_PATH_RE.test(url.pathname) ? "global" : undefined;
	return REGIONAL_VERTEX_HOST_RE.test(host) ? "regional" : undefined;
}

/**
 * Resolve the billing `region` fact for `route` and `readings` without blanket `"global"` fabrication.
 * Order: explicit `region` -> `payloadRegion` (`payload.inference_geo`, strictly when the route's
 * region-guarded provider set is `{"anthropic"}` and any direct `base_url` is canonical HTTPS
 * `api.anthropic.com`) -> direct HTTPS `base_url` host rules (`HOST_REGIONS`, Vertex's paths and
 * regional hosts) -> `"global"` only when every region-guarded reading (or known reference table) belongs to
 * `anthropic`, `openai` or `google`, whose readings state no other region for their own API.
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
