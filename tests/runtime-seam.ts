// What Pi's model runtime sends for a call once a session has bound it (retention.ts's `bindRuntimeRetention`): the
// payload Pi's adapter built, written by the bound instance for the tier the session asks, before any payload hook sees
// it; as built where no session is bound or no short or long tier is asked. A turn asks none of its own, so the
// session's tier applies. `watchedByRuntime` gives the options that call reaches Pi's adapter with. Not a test file itself.
import type { Api, Model } from "@earendil-works/pi-ai";
import { isPlainObject } from "../src/cached-request.ts";
import { getRuntime } from "../src/runtime.ts";

export function sentByRuntime(runtime: object, model: Model<Api>, payload: unknown): unknown {
	const entry = getRuntime().retentionHooks.get(runtime)?.instances.values().next().value;
	const tier = entry?.getRetention(model);
	return entry?.rewrite && isPlainObject(payload) && (tier === "short" || tier === "long")
		? entry.rewrite(model, tier, payload)
		: payload;
}

/** The options a turn reaches Pi's adapter with: the caller's, each watched by the bound instance where it watches one. */
export function watchedByRuntime<T extends Record<string, unknown>>(runtime: object, model: Model<Api>, options: T): T {
	const entry = getRuntime().retentionHooks.get(runtime)?.instances.values().next().value;
	return { ...options, ...entry?.observeCall?.(model, options) };
}
