/**
 * A request's cache markers read against its route: keep-warm.ts's `requestCache`, with the route's published options.
 * A marker that states a retention option the extension writes on this route (one set on the whole request,
 * cached-request.ts's `withRetentionSettings`, as `prompt_cache_options.ttl: "30m"`) is timed on the lifetime
 * providers.dev publishes for that option where it is no longer than the value stated (25 min where 30 is stated and 25
 * measured). It keeps the value it states (`ms`) for what is shown. Anything else is timed on what it states, so the use
 * rule still holds it against the data: a lifetime no option of the route publishes, another option than the one the
 * period is timed on, a published lifetime above the stated one, and Claude's blocks (Pi's own, never written here).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { type Payload, setsRequest } from "./cached-request.ts";
import { requestCache, ttlMs } from "./keep-warm.ts";
import type { RouteReader } from "./route-reader.ts";
import { carriedLifetime } from "./shown.ts";

export function routedRequestCache(routes: RouteReader, model: Model<Api>, payload: Payload) {
	const cache = requestCache(payload, routes.longFor(model)?.value);
	const option = carriedLifetime(routes.catalog(model.provider), routes.routeOf(model), payload, model.api);
	const optionMs = ttlMs(option);
	const written = (["short", "long"] as const).some((tier) => {
		const wire = routes.wireFor(model, tier);
		return wire !== null && wire.profile === option && setsRequest(wire);
	});
	if (optionMs === null || !written) return cache;
	const seconds = routes.readFor(model, undefined, { request: { payload, tier: cache.tier } }).values.lifetime_s;
	if (seconds === null || seconds * 1000 > optionMs) return cache;
	const markers = cache.markers.map((marker) =>
		!marker.implied && marker.ms === optionMs ? { ...marker, published: seconds * 1000 } : marker,
	);
	return { ...cache, markers };
}
