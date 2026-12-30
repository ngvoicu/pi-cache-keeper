/**
 * The retention option each request states: the published option of the tier in force, written onto every request Pi's
 * runtime sends (retention.ts's `bindRuntimeRetention`), and the words for what each option costs.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainObject, type Payload, type RetentionWire, withRetentionSettings } from "./cached-request.ts";
import { sourceWords } from "./compact-policy.ts";
import type { KeeperState } from "./profile-state.ts";
import { bindRuntimeRetention } from "./retention.ts";
import { formatUsd, requestCache } from "./keep-warm.ts";
import type { RouteReader } from "./route-reader.ts";

/**
 * Binds this instance's tier and request writing onto `ctx`'s runtime: a `short` or `long` request states the option
 * providers.dev publishes for that tier on the model's route.
 */
export function bindRequestRetention(
	ctx: ExtensionContext,
	instanceId: string,
	state: KeeperState,
	routes: RouteReader,
): () => void {
	const modelOf = (model: unknown) =>
		isPlainObject(model) && typeof model.provider === "string" && typeof model.id === "string"
			? (model as unknown as Model<Api>)
			: ctx.model;
	return bindRuntimeRetention(
		ctx.modelRegistry,
		instanceId,
		() => state.sessionId,
		(model) => routes.tierFor(modelOf(model)),
		(model, tier, payload) => {
			const m = modelOf(model);
			return m ? withOneLifetime(payload, routes.wireFor(m, tier)) : payload;
		},
		(model, options) =>
			state.codexSse.observeOrdinaryCall(ctx, model, options, state.sessionId, routes.isGatewayProvider),
	);
}

/**
 * The request written with `wire`, never with a lifetime beside another: where its settings would sit beside a lifetime
 * Pi's adapter stated in its own markers (a request-level `cache_control` beside Messages content blocks that state
 * another), the request goes as Pi built it.
 */
export function withOneLifetime(payload: Payload, wire: RetentionWire | null): Payload {
	if (!wire) return payload;
	const written = withRetentionSettings(payload, wire);
	return written !== payload && requestCache(written).mixed && !requestCache(payload).mixed ? payload : written;
}

/** What providers.dev publishes for a request of `model` that asks `profile`: its cache write price, where its lifetime is from. */
export function profileFacts(routes: RouteReader, model: Model<Api>, profile: string) {
	const { values } = routes.readFor(model, routes.servedNow(model), { lifetime: profile });
	const write = values.price.cache_write;
	return {
		write: write === null ? null : formatUsd(write),
		source: values.lifetime_s === null ? undefined : sourceWords(values.rely_on_source),
	};
}

/** "cache writes cost $20.00 per 1M tokens at 12h and $10.00 at 30m": each profile's published write price. */
export function writePrices(routes: RouteReader, model: Model<Api>, profiles: readonly string[]): string {
	const prices = profiles.map((profile) => profileFacts(routes, model, profile).write);
	const unitAt = prices.findIndex((price) => price !== null);
	const parts = profiles.map((profile, index) => {
		const price = prices[index];
		if (price === null) return `no published price at ${profile}`;
		return `${price}${index === unitAt ? " per 1M tokens" : ""} at ${profile}`;
	});
	return `cache writes cost ${parts.join(" and ")}`;
}
