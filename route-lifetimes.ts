import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";
import { FIVE_MINUTES_MS, ONE_HOUR_MS, written } from "./lifetime-evidence.ts";
import { writeAtomic } from "./model-data.ts";

/**
 * What each route gave a request that states no cache lifetime, as the answer reported it: the only file that reads or
 * writes `cache-keeper-route-lifetimes.json` in Pi's agent directory, beside the extension's other files.
 *
 * A request with a `cache_control` that has no `ttl` asks for the provider's default cache. On Anthropic's own API that
 * lasts 5 minutes; a gateway may serve it for an hour (Provimux gives such markers `ttl: "1h"` on a Claude login). The
 * answer says which: its usage reports the 5-minute and the 1-hour writes apart. Before the first such answer on a
 * branch (the first request, the first after a compaction) nothing on the branch says it yet, so the footer reads the
 * lifetime the route's last answer to such a request reported, kept here per model and route (the key is the model and
 * the providers.dev entries the route is looked up at, as the footer's values are). Nothing is hard-coded for a gateway.
 *
 * Only a write all of it in one cache is remembered; a request that states its lifetime, and formats whose answers do not
 * report the write's lifetime, remember nothing.
 */

const FILE = "cache-keeper-route-lifetimes.json";
const path = () => join(getAgentDir(), FILE);
/** The most routes kept: the oldest go first. */
const MAX_ROUTES = 200;

interface Kept {
	ms: number;
	at: number;
}

let memo: { path: string; routes: Map<string, Kept> } | undefined;

function readFile(): Map<string, Kept> {
	const routes = new Map<string, Kept>();
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path(), "utf8"));
	} catch {
		return routes;
	}
	if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.routes)) return routes;
	for (const [key, kept] of Object.entries(value.routes)) {
		if (!isPlainObject(kept) || (kept.ms !== FIVE_MINUTES_MS && kept.ms !== ONE_HOUR_MS) || typeof kept.at !== "number" || !Number.isFinite(kept.at)) continue;
		routes.set(key, { ms: kept.ms, at: kept.at });
	}
	return routes;
}

/** The routes as last read; `fresh` reads the file again (another Pi window may have written it). Never throws. */
function routes(fresh = false): Map<string, Kept> {
	if (fresh || !memo || memo.path !== path()) memo = { path: path(), routes: readFile() };
	return memo.routes;
}

/** Reads the file again at a session's start. */
export function reloadRouteLifetimes(): void {
	routes(true);
}

/** The key of a model on a route: `provider/id` and the providers.dev entries the route is looked up at. */
export function routeLifetimeKey(model: { provider: string; id: string }, lookups: string): string {
	return `${model.provider}/${model.id} @ ${lookups}`;
}

/** The lifetime the route's last answer to a request that stated none reported; undefined where none was kept. */
export function rememberedLifetime(key: string): number | undefined {
	return routes().get(key)?.ms;
}

/**
 * After an answer to a request that states no lifetime: what it wrote, kept under each of `keys` (the route that
 * answered, and the route as configured, so a new session finds it before any answer). Only a write all of it in one
 * cache; anything else keeps what was there. Never throws: a file that can't be written keeps nothing.
 */
export function rememberAnswer(keys: string[], usage: { cacheWrite: number; cacheWrite1h?: number }, at: number): number | undefined {
	const wrote = written(usage);
	const ms = wrote === "hour" ? ONE_HOUR_MS : wrote === "five minutes" ? FIVE_MINUTES_MS : undefined;
	if (ms === undefined || keys.length === 0) return undefined;
	const current = routes();
	if (keys.every((key) => current.get(key)?.ms === ms)) return ms;
	try {
		const all = routes(true);
		for (const key of keys) all.set(key, { ms, at });
		const kept = [...all].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ROUTES);
		writeAtomic(path(), `${JSON.stringify({ version: 1, routes: Object.fromEntries(kept) }, null, "\t")}\n`);
		memo = { path: path(), routes: new Map(kept) };
	} catch {
		// Kept in this window only.
		for (const key of keys) current.set(key, { ms, at });
	}
	return ms;
}
