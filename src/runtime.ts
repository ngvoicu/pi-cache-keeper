/**
 * Single process-scoped runtime registry (`Symbol.for("pi-cache-keeper.runtime.v3")`) isolating
 * every cross-reload structure by `(canonicalAgentDir, instanceScope)` and session id.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	canonicalDir,
	createReadingsCatalog,
	parseDiskCache,
	ReadingsClient,
	readingsCachePath,
	type ReadingsCatalog,
} from "../readings/index.ts";

/** The single process-wide global registry key owned by `pi-cache-keeper`. */
export const RUNTIME_KEY = Symbol.for("pi-cache-keeper.runtime.v3");

/** A refresh that did not show a hit and counts: a miss, or one that settled successfully without reported usage. */
export type WithoutHit = "miss" | "unreported";

/** Per-profile run of refreshes without a hit, models left to Pi, and refreshes currently in flight. */
export interface WarmMisses {
	counts: Map<string, number>;
	/** The kinds of the current run, the last two. */
	kinds: Map<string, WithoutHit[]>;
	fallback: Map<string, number>;
	/** What the two refreshes were that left a model to Pi. */
	fallbackKinds: Map<string, WithoutHit[]>;
	/** Per model: the refreshes on their way, by an id, with when each was sent. */
	inFlight: Map<string, Map<number, number>>;
}

/** Per-session refresh transcript line writer surviving `/reload`. */
export interface LineWriter {
	hasUI: boolean;
	append: (line: { level: "info" | "warning"; text: string }) => void;
}

/** Per-profile `/cache-keeper-stop` ids remembered in this process. */
export interface StopSeen {
	/** The record in place when the process first loaded the extension (none where absent or unreadable). */
	atLoad: string | null;
	/** Per session, at the user's latest message to it. */
	sessions: Map<string, string | null>;
	/** At the latest message to any session of this profile; absent before the first. */
	latest?: { id: string | null };
	/** Per session, the stop ids already announced there. */
	said: Map<string, Set<string>>;
}

/** Cached startup state surviving `/reload`, `/new`, `/resume`, and `/fork` for one `(agentDir, instanceScope)`. */
export interface StartState {
	at: string;
	/**
	 * This extension's own providers.dev v3 client, for the models no Provimux gateway serves: created lazily, at the first
	 * such model, so a session of the gateway's models alone asks providers.dev nothing and writes no cache file.
	 */
	directClient?: ReadingsClient;
	/** Held direct catalog fixed for this process once first populated (updated only on initial cold fill). */
	heldCatalog?: ReadingsCatalog;
	/** Direct disk cache stat stamp + parsed catalog, re-read strictly when `statSync` detects a change. */
	liveDisk?: { stamp: string; catalog: ReadingsCatalog; source?: ReadingsCatalog };
	/** Last successful check of the direct catalog (ms since epoch), including the saved cache on startup. */
	checkedAt?: number;
	/** Most recent warning emitted by the direct `ReadingsClient.ensureProviders`. */
	lastWarning?: string;
	/**
	 * What this extension owned in `models.json` (`cache-keeper-overrides.json`) when this process first loaded it. Pi's
	 * models keep those values until Pi reads `models.json` again, whatever a data refresh writes since (pi-warm-fit.ts).
	 */
	writtenAtLoad?: Record<string, Record<string, { promptCache?: { short?: number; long?: number } }>>;
}

/** One extension instance bound to a runtime (retention.ts's `bindRuntimeRetention`). */
export interface RetentionInstance {
	readonly getSessionId: () => string | undefined;
	readonly getRetention: (model?: unknown) => "short" | "long" | undefined;
	/** The request a call in `tier` sends, from the one Pi built (absent from an instance that writes nothing). */
	readonly rewrite?: (
		model: unknown,
		tier: "short" | "long",
		payload: Record<string, unknown>,
	) => Record<string, unknown>;
	/** Optional transparent observer for ordinary calls whose exact `sessionId` matches `getSessionId()`. */
	readonly observeCall?: (
		model: unknown,
		options: Record<string, unknown>,
	) => Partial<Record<"transformHeaders" | "onPayload" | "fetch" | "onProviderStreamEvent", unknown>> | undefined;
}

/** Wrapped `ModelRuntime.streamSimple` hook stored in a `WeakMap` keyed by `ModelRuntime` object. */
export interface RuntimeRetentionHook {
	readonly original: (...args: unknown[]) => unknown;
	readonly instances: Map<string, RetentionInstance>;
}

/** All cross-reload state belonging strictly to one `(canonicalAgentDir, instanceScope)`. */
export interface ProfileRuntime {
	readonly key: string;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly start: StartState;
	readonly warmMisses: WarmMisses;
	readonly lineWriters: Map<string, LineWriter>;
	/** Per-session guarded compaction summary deduplication reservations surviving `/reload`. */
	readonly summaryAttempts: Map<string, "in_flight" | "sent">;
	stopSeen?: StopSeen;
	nextRefreshId: number;
}

export interface CacheKeeperRuntime {
	readonly profiles: Map<string, ProfileRuntime>;
	readonly retentionHooks: WeakMap<object, RuntimeRetentionHook>;
}

export function getRuntime(): CacheKeeperRuntime {
	const host = globalThis as Record<symbol, CacheKeeperRuntime | undefined>;
	let runtime = host[RUNTIME_KEY];
	if (!runtime) {
		runtime = {
			profiles: new Map(),
			retentionHooks: new WeakMap(),
		};
		host[RUNTIME_KEY] = runtime;
	}
	return runtime;
}

/** Resolve and canonicalize `agentDir` once at extension factory entry (matches `pi-provimux`). */
export function resolveCanonicalAgentDir(
	explicit: string | undefined,
	apiAgentDir: string | undefined,
	fallback: () => string,
): string {
	const raw =
		typeof explicit === "string" && explicit.trim()
			? explicit.trim()
			: typeof apiAgentDir === "string" && apiAgentDir.trim()
				? apiAgentDir.trim()
				: fallback();
	return canonicalDir(raw);
}

/** Stable map key isolating `(canonicalAgentDir, instanceScope)`. */
export function profileKey(agentDir: string, instanceScope?: string): string {
	const dir = canonicalDir(agentDir);
	return instanceScope === undefined ? `${dir}\0` : `${dir}\0s:${instanceScope}`;
}

/** Return (creating if needed) the isolated runtime bucket for `(canonicalAgentDir, instanceScope)`. */
export function getProfileRuntime(agentDir: string, instanceScope?: string): ProfileRuntime {
	const dir = canonicalDir(agentDir);
	const key = profileKey(dir, instanceScope);
	const { profiles } = getRuntime();
	let profile = profiles.get(key);
	if (!profile) {
		profile = {
			key,
			agentDir: dir,
			...(instanceScope !== undefined ? { instanceScope } : {}),
			start: { at: new Date().toISOString() },
			warmMisses: {
				counts: new Map(),
				kinds: new Map(),
				fallback: new Map(),
				fallbackKinds: new Map(),
				inFlight: new Map(),
			},
			lineWriters: new Map(),
			summaryAttempts: new Map(),
			nextRefreshId: 0,
		};
		profiles.set(key, profile);
	}
	return profile;
}

/** Lazily obtain the direct providers.dev `ReadingsClient` saving `tmp/cache-keeper-readings.json` (`0600`). */
export function getDirectClient(profile: ProfileRuntime): ReadingsClient {
	if (!profile.start.directClient) {
		profile.start.directClient = new ReadingsClient({
			agentDir: profile.agentDir,
			fetch: (input, init) => globalThis.fetch(input, init),
			now: () => Date.now(),
			onWarning: (message) => {
				profile.start.lastWarning = message;
			},
		});
	}
	return profile.start.directClient;
}

/** Cheap `statSync` stamp for direct disk cache change detection (zero file reads when unchanged). */
export function diskStampOf(path: string): string | undefined {
	try {
		const st = statSync(path, { bigint: true });
		return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
	} catch {
		return undefined;
	}
}

/**
 * Live direct `ReadingsCatalog` for period-validity, expiry, and dispatch checks: checks `statSync(cachePath)`
 * and re-reads/parses the disk file ONLY when its `mtimeNs`/`ctimeNs`/`size`/`ino` changed (zero timers, zero watch).
 */
export function readDirectLiveCatalog(
	profile: ProfileRuntime,
	held: ReadingsCatalog,
	inMemory: ReadingsCatalog,
): ReadingsCatalog {
	const path = readingsCachePath(profile.agentDir);
	const stamp = diskStampOf(path);
	const cached = profile.start.liveDisk;
	if (inMemory.snapshot !== null && inMemory !== cached?.source) {
		profile.start.liveDisk = { stamp: stamp ?? "", catalog: inMemory, source: inMemory };
		return inMemory;
	}
	if (stamp !== undefined && stamp !== cached?.stamp) {
		try {
			const parsed = parseDiskCache(JSON.parse(readFileSync(path, "utf8")));
			if (parsed) {
				const shards = Object.values(parsed.providers).map((shard) => shard.body.data);
				const reloaded = createReadingsCatalog(parsed.meta.body, shards, true);
				profile.start.liveDisk = { stamp, catalog: reloaded, source: inMemory };
				return reloaded;
			}
		} catch {}
	}
	if (cached) return cached.catalog;
	return inMemory.snapshot !== null ? inMemory : held;
}

/** Clear isolated runtime state (for tests simulating a fresh Pi process). */
export function resetProfileRuntime(agentDir?: string, instanceScope?: string): void {
	const runtime = getRuntime();
	if (agentDir === undefined) {
		runtime.profiles.clear();
		return;
	}
	runtime.profiles.delete(profileKey(agentDir, instanceScope));
}

/** Write a file atomically via a unique sibling temporary file and rename. */
export function writeAtomic(path: string, text: string, mode?: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temporary, text, mode === undefined ? undefined : { mode });
		if (mode !== undefined) chmodSync(temporary, mode);
		renameSync(temporary, path);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {}
		throw error;
	}
}
