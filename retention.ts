/**
 * Per-folder / per-session `cacheRetention` resolution and stream-option injection.
 *
 * Pi `1.8.0` has no built-in per-session `cacheRetention` setting or `ExtensionAPI` hook
 * (`node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.js:193-210`, `261-272`).
 * Every `pi-ai` adapter prioritizes `options.cacheRetention` over `process.env.PI_CACHE_RETENTION`
 * (`node_modules/@earendil-works/pi-ai/dist/types.d.ts:141`).
 *
 * This module NEVER writes or deletes `process.env.PI_CACHE_RETENTION`. An external
 * `PI_CACHE_RETENTION` is only read as a read-only fallback default when the folder's
 * `settings.json` does not explicitly specify `cacheKeeper.cacheRetention`.
 */
import type { CacheKeeperConfig } from "./config.ts";
import { getRuntime, type RuntimeRetentionHook } from "./runtime.ts";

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

function selectRetention(hook: RuntimeRetentionHook, sessionId: unknown, model?: unknown): RetentionTier | undefined {
	if (typeof sessionId === "string" && sessionId.length > 0) {
		for (const entry of hook.instances.values()) {
			if (entry.getSessionId() === sessionId) return entry.getRetention(model);
		}
	}
	if (hook.instances.size === 1) {
		const only = hook.instances.values().next().value;
		return only?.getRetention(model);
	}
	return undefined;
}

/**
 * Bind per-instance `cacheRetention` option injection onto Pi's per-folder `ModelRuntime`
 * (`ctx.modelRegistry.runtime` at `model-registry.js:7`, `model-runtime.js:508`).
 * Restores the original method automatically once the last bound instance detaches.
 */
export function bindRuntimeRetention(
	modelRegistry: unknown,
	instanceId: string,
	getSessionId: () => string | undefined,
	getRetention: (model?: unknown) => RetentionTier | undefined,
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
				typeof rawOptions === "object" && rawOptions !== null
					? (rawOptions as Record<string, unknown>)
					: undefined;
			if (opts?.cacheRetention !== undefined) {
				return Reflect.apply(boundHook.original, this, [model, context, rawOptions]);
			}
			const effective = selectRetention(boundHook, opts?.sessionId, model);
			const override = effective ? streamRetentionOverride(effective) : undefined;
			if (override === undefined) {
				return Reflect.apply(boundHook.original, this, [model, context, rawOptions]);
			}
			const nextOptions = opts ? { ...opts, cacheRetention: override } : { cacheRetention: override };
			return Reflect.apply(boundHook.original, this, [model, context, nextOptions]);
		};
		target.streamSimple = wrapped;
	}
	hook.instances.set(instanceId, { getSessionId, getRetention });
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
