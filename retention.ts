/**
 * Per-folder / per-session `cacheRetention` resolution and stream-option injection.
 *
 * Pi `1.9.0` has no built-in per-session `cacheRetention` setting or `ExtensionAPI` hook
 * (`node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.js:193-210`, `261-272`).
 * Every `pi-ai` adapter prioritizes `options.cacheRetention` over `process.env.PI_CACHE_RETENTION`
 * (`node_modules/@earendil-works/pi-ai/dist/types.d.ts:141`).
 *
 * This module NEVER writes or deletes `process.env.PI_CACHE_RETENTION`. An external
 * `PI_CACHE_RETENTION` is only read as a read-only fallback default when the folder's
 * `settings.json` does not explicitly specify `cacheKeeper.cacheRetention`.
 */
import { cacheSites } from "./cache-sites.ts";
import { isPlainObject, type Payload, type RetentionWire, valueAt, withRetentionSettings } from "./cached-request.ts";
import type { CacheKeeperConfig } from "./config.ts";
import { getRuntime, type RetentionInstance, type RuntimeRetentionHook } from "./runtime.ts";

export type RetentionTier = "short" | "long";

/** Read external `process.env.PI_CACHE_RETENTION` strictly read-only. */
export function externalRetentionEnv(): string | undefined {
	return process.env.PI_CACHE_RETENTION;
}

/**
 * Effective cache retention for one extension instance:
 * - When `explicit` is true (`cacheKeeper.cacheRetention` was explicitly set in this folder's `settings.json`),
 *   honors the folder setting (`"long"` only in interactive sessions; `"short"` otherwise).
 * - When `explicit` is false, falls back read-only to external `process.env.PI_CACHE_RETENTION` if set,
 *   else defaults to `interactive && config.cacheRetention === "long" ? "long" : "short"`.
 */
export function resolveEffectiveRetention(
	config: Pick<CacheKeeperConfig, "cacheRetention">,
	explicit: boolean,
	interactive: boolean,
): RetentionTier {
	if (explicit) return config.cacheRetention === "long" && interactive ? "long" : "short";
	const env = externalRetentionEnv();
	if (env !== undefined) return env === "long" ? "long" : "short";
	return config.cacheRetention === "long" && interactive ? "long" : "short";
}

/** Display value for `/cache-keeper` (`"long"`, `"short"`, or an unmapped external env string when unset in folder config). */
export function describeEffectiveRetention(
	config: Pick<CacheKeeperConfig, "cacheRetention">,
	explicit: boolean,
	interactive: boolean,
): string {
	if (explicit) return config.cacheRetention === "long" && interactive ? "long" : "short";
	const env = externalRetentionEnv();
	if (env !== undefined) return env;
	return config.cacheRetention === "long" && interactive ? "long" : "short";
}

/**
 * Compute the `cacheRetention` stream option override needed for an outgoing request whose caller left
 * `options.cacheRetention` unset. Returns `undefined` when the provider adapter's default already matches,
 * preserving byte-identical unchanged request bodies (including `pi-messages` where unset stays `undefined`).
 */
export function streamRetentionOverride(effective: RetentionTier, allowLong = true): RetentionTier | undefined {
	const envLong = externalRetentionEnv() === "long";
	if (effective === "long" && allowLong) return "long";
	return envLong ? "short" : undefined;
}

interface StreamRuntimeLike {
	streamSimple?: (...args: unknown[]) => unknown;
}

type PayloadHook = (payload: unknown, model: unknown) => unknown;

/**
 * Writes the request a call builds before the caller's own payload hook sees it, so extension hooks (this one's capture
 * among them) see the request as it will be sent; the rewritten request also when the hook returns nothing.
 */
const rewriteFirst =
	(rewrite: (payload: Payload) => Payload, inner: unknown): PayloadHook =>
	async (payload, model) => {
		const mine = isPlainObject(payload) ? rewrite(payload) : payload;
		const next = typeof inner === "function" ? await (inner as PayloadHook)(mine, model) : undefined;
		return next ?? (mine === payload ? undefined : mine);
	};

function selectInstance(hook: RuntimeRetentionHook, sessionId: unknown): RetentionInstance | undefined {
	if (typeof sessionId === "string" && sessionId.length > 0) {
		for (const entry of hook.instances.values()) if (entry.getSessionId() === sessionId) return entry;
	}
	return hook.instances.size === 1 ? hook.instances.values().next().value : undefined;
}

/**
 * Bind per-instance `cacheRetention` option injection and request writing onto Pi's per-folder `ModelRuntime`
 * (`ctx.modelRegistry.runtime` at `model-registry.js:7`, `model-runtime.js:508`). Every request Pi's session sends
 * passes it (its turns, its own warmer's refreshes, its compaction), as do this extension's summaries and refreshes.
 * A call's tier is its caller's `cacheRetention` where one is given, else the instance's (`getRetention`); under
 * `short` or `long`, `rewrite` writes the request Pi builds (session-lifecycle.ts: the published option of the tier).
 * A caller's `"none"` (Pi's own compaction, "avoid cache writes for one-off summaries") passes untouched.
 * Restores the original method automatically once the last bound instance detaches.
 */
export function bindRuntimeRetention(
	modelRegistry: unknown,
	instanceId: string,
	getSessionId: () => string | undefined,
	getRetention: (model?: unknown) => RetentionTier | undefined,
	rewrite?: RetentionInstance["rewrite"],
): () => void {
	const runtime =
		typeof modelRegistry === "object" && modelRegistry !== null
			? (modelRegistry as { runtime?: unknown }).runtime
			: undefined;
	if (typeof runtime !== "object" || runtime === null) return () => {};
	const target = runtime as StreamRuntimeLike;
	if (typeof target.streamSimple !== "function") return () => {};

	const hooks = getRuntime().retentionHooks;
	let hook = hooks.get(runtime);
	if (!hook) {
		const original = target.streamSimple;
		const instances: RuntimeRetentionHook["instances"] = new Map();
		hook = { original, instances };
		hooks.set(runtime, hook);
		const boundHook = hook;
		const wrapped = function (this: unknown, model: unknown, context: unknown, rawOptions?: unknown) {
			const opts =
				typeof rawOptions === "object" && rawOptions !== null ? (rawOptions as Record<string, unknown>) : undefined;
			const entry = selectInstance(boundHook, opts?.sessionId);
			const asked = opts?.cacheRetention;
			const tier = asked ?? entry?.getRetention(model);
			const override =
				asked === undefined && (tier === "short" || tier === "long") ? streamRetentionOverride(tier) : undefined;
			const write =
				entry?.rewrite && (tier === "short" || tier === "long")
					? (payload: Payload) => entry.rewrite!(model, tier, payload)
					: undefined;
			if (!write && override === undefined)
				return Reflect.apply(boundHook.original, this, [model, context, rawOptions]);
			const nextOptions = {
				...opts,
				...(override !== undefined ? { cacheRetention: override } : {}),
				...(write ? { onPayload: rewriteFirst(write, opts?.onPayload) } : {}),
			};
			return Reflect.apply(boundHook.original, this, [model, context, nextOptions]);
		};
		target.streamSimple = wrapped;
	}
	hook.instances.set(instanceId, { getSessionId, getRetention, ...(rewrite ? { rewrite } : {}) });
	let detached = false;
	return () => {
		if (detached) return;
		detached = true;
		const current = hooks.get(runtime);
		if (!current) return;
		current.instances.delete(instanceId);
		if (current.instances.size === 0) {
			target.streamSimple = current.original;
			hooks.delete(runtime);
		}
	};
}

/**
 * Whether 0.14 already sent the route's long option on this request: Pi's adapter states it (in the request, or in its
 * own cache markers, as Claude's `1h` blocks), or Pi asked its own longest (`prompt_cache_retention: "24h"`), beside
 * which 0.14 wrote the option's settings. Its users keep it at upgrade.
 */
export function alreadyLong(payload: Payload, long: RetentionWire): boolean {
	if (withRetentionSettings(payload, long) === payload || payload.prompt_cache_retention === "24h") return true;
	const lifetimeFields = long.settings.filter((setting) => setting.value === long.profile);
	return cacheSites(payload).some(({ node }) =>
		lifetimeFields.some(({ path, value }) => valueAt(node, path) === value),
	);
}

/** Why a `long` request asks the published short option instead of the long one (`heldBack`). */
export type HeldBackReason = "not chosen" | "gateway";

/**
 * The option a request in `tier` is written with: the tier's own, except where the long one is held back (`blocked`:
 * `long` not chosen in this version, or a gateway whose keeper record would not outlive it) and 0.14 did not already
 * send it. Then the short one, or nothing where there is none: never a lifetime or a write price above what 0.14 asked.
 */
export function wireToWrite(
	payload: Payload,
	tier: RetentionTier,
	wires: { short: RetentionWire | null; long: RetentionWire | null },
	blocked: HeldBackReason | undefined,
): { wire: RetentionWire | null; heldBack?: HeldBackReason } {
	if (tier === "short") return { wire: wires.short };
	const long = wires.long;
	if (!long || blocked === undefined || alreadyLong(payload, long)) return { wire: long };
	return { wire: wires.short, heldBack: blocked };
}
