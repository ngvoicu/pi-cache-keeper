/**
 * The retention option each request states: the published option of the tier in force, written onto every request Pi's
 * runtime sends (retention.ts's `bindRuntimeRetention`), and the words for it where `long` is held back.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainObject, type Payload, type RetentionWire, withRetentionSettings } from "./cached-request.ts";
import { sourceWords } from "./compact-policy.ts";
import { ifSessionAlive, type HeldBack, type KeeperState } from "./profile-state.ts";
import { bindRuntimeRetention, wireToWrite } from "./retention.ts";
import { formatUsd, requestCache } from "./keep-warm.ts";
import type { RouteReader } from "./route-reader.ts";

/**
 * Binds this instance's tier and request writing onto `ctx`'s runtime: a `short` or `long` request states the option
 * providers.dev publishes for that tier on the model's route, `long` held back where `routes.longHeldBack` says so and
 * 0.14 did not already send it (`state.heldBack` then says, by model, why).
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
			if (!m) return payload;
			const key = `${m.provider}/${m.id}`;
			const wires = { short: routes.wireFor(m, "short"), long: tier === "long" ? routes.wireFor(m, "long") : null };
			const blocked = tier === "long" ? routes.longHeldBack(m) : undefined;
			const { wire, heldBack } = wireToWrite(payload, tier, wires, blocked);
			if (heldBack && wires.long)
				state.heldBack.set(key, {
					model: key,
					reason: heldBack,
					long: wires.long.profile,
					used: wire?.profile ?? null,
				});
			else state.heldBack.delete(key);
			return withOneLifetime(payload, wire);
		},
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

/** Says once per session and model, where a `long` request asks the short lifetime: why, and what `long` would cost. */
export function heldBackNotices(state: KeeperState, routes: RouteReader): (ctx: ExtensionContext) => void {
	const said = new Set<string>();
	return (ctx) => {
		const model = ctx.model;
		const held = model && state.heldBackOn(model);
		if (!held || !ctx.hasUI) return;
		const key = `${state.sessionId} ${held.model}`;
		if (said.has(key)) return;
		said.add(key);
		ifSessionAlive(() =>
			ctx.ui.notify(`pi-cache-keeper · cache retention: ${heldBackSentence(routes, model, held)}`, "info"),
		);
	};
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

/** Why this session's `long` requests ask the short lifetime, what each lifetime costs, and how to ask the long one. */
export function heldBackSentence(routes: RouteReader, model: Model<Api>, held: HeldBack): string {
	const here = `${model.provider}/${model.id}`;
	const prices = writePrices(routes, model, held.used ? [held.long, held.used] : [held.long]);
	const asks = held.ahead
		? `This session will ask ${held.used ?? "what Pi's adapter sends"}, or ${held.long} where Pi's own request already asks it.`
		: held.used
			? `This session asks ${held.used}.`
			: "This session asks what Pi's adapter sends: providers.dev publishes no short option to write.";
	return held.reason === "not chosen"
		? `long is not chosen yet. On ${here} providers.dev publishes ${held.long}; ${prices}. ${asks} Choose long in /cache-keeper-settings to ask ${held.long}.`
		: `long is held back on ${here}: this gateway keeps its keeper record for less than ${held.long}, so a refresh or summary late in it would be refused; ${prices}. ${asks} A gateway whose model list reports keeper_record "lifetime" is asked ${held.long}.`;
}
