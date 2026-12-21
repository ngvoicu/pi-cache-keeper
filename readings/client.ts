import * as fs from "node:fs";
import {
	cacheSignature,
	createReadingsCatalog,
	PROVIDERS_DEV_V3_API,
	parseDiskCache,
	READINGS_CACHE_FORMAT,
	READINGS_FUTURE_TOLERANCE_MS,
	READINGS_MAX_BYTES,
	READINGS_TIMEOUT_MS,
	READINGS_TTL_MS,
	readingsCachePath,
	sameSnapshot,
	writeDiskCacheAtomic,
} from "./cache.ts";
import { instantKey, isProviderId } from "./guards.ts";
import {
	type HeldView,
	httpTransport,
	type MetaRound,
	olderOrConflicting,
	ReadingsSource,
	raceAbort,
	type ShardFetch,
	SkewError,
	StaleGenerationError,
} from "./source.ts";
import type { ReadingsCatalog, ReadingsDiskCache, Snapshot } from "./types.ts";

/** What a router is asked: the client's own direct source, whether the caller forces a round, and its signal. */
export type RoundAsk = {
	direct: ReadingsSource;
	force: boolean;
	signal?: AbortSignal;
	heldSnapshot: Snapshot | null;
	/** Set when the round enters refresh, including after a fill encounters generation skew. */
	metaRound: boolean;
	allowDisk: () => boolean;
};
/** A round that did not fail: the catalog held after it, and whether its source supplied or revalidated any of it. */
export type RoundOutcome = { catalog: ReadingsCatalog; supplied: boolean };
/**
 * Picks the one source of a refresh round. `run` is the whole round against that source: it commits on success, and
 * throws a `RefreshFailure` having committed nothing. `null` keeps the held catalog without a request.
 */
export type RoundRouter = (
	run: (source: ReadingsSource) => Promise<RoundOutcome>,
	ask: RoundAsk,
) => Promise<RoundOutcome | null>;
export type ReadingsClientOptions = {
	agentDir?: string;
	cachePath?: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	now?: () => number;
	offline?: () => boolean;
	ttlMs?: number;
	timeoutMs?: number;
	maxBytes?: number;
	futureToleranceMs?: number;
	onWarning?: (message: string) => void;
	/** Picks each round's source; without one, every round asks `baseUrl` directly. */
	route?: RoundRouter;
};
export type EnsureProvidersOptions = {
	force?: boolean;
	signal?: AbortSignal;
	shouldCommit?: () => boolean;
};
/** Only the local consumer can request a conditional check of otherwise fresh readings. */
type LocalEnsureProvidersOptions = EnsureProvidersOptions & {
	revalidate?: (held: ReadingsDiskCache) => boolean;
};

export class IncompleteGenerationError extends Error {
	constructor() {
		super("new generation lacks a previously held provider");
	}
}
type ClientSettings = Required<Omit<ReadingsClientOptions, "agentDir" | "cachePath" | "onWarning" | "route">> & {
	onWarning?: (message: string) => void;
};

/**
 * A round that committed nothing. `phase` names what failed: `"fill"` loaded the held generation's missing shards,
 * `"round"` asked `/meta` and the shards. `newer` says the round saw a newer generation than the one held then, and
 * `observed` is that generation.
 */
export class RefreshFailure extends Error {
	readonly phase: "fill" | "round";
	readonly newer: boolean;
	readonly observed: Snapshot | null;

	constructor(phase: "fill" | "round", cause: unknown, observed: Snapshot | null) {
		const what = phase === "fill" ? "providers.dev shard fetch failed" : "providers.dev refresh failed";
		super(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.phase = phase;
		this.newer = observed !== null;
		this.observed = observed;
	}
}

const isOfflineEnv = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");
const ignore = () => {};
const directRoute: RoundRouter = (run, ask) => run(ask.direct);
const isNewerSnapshot = (candidate: Snapshot, current: Snapshot | null | undefined): boolean =>
	!current || (!sameSnapshot(candidate, current) && !olderOrConflicting(candidate, current));

function readDiskCache(path: string): ReadingsDiskCache | null {
	try {
		return parseDiskCache(JSON.parse(fs.readFileSync(path, "utf8")));
	} catch {
		return null;
	}
}

/** Another startup scope may have saved a later generation while this one awaited the gateway. */
export function supersededOnDisk(path: string, snapshot: Snapshot | null): boolean {
	const disk = readDiskCache(path);
	return disk !== null && (!snapshot || olderOrConflicting(snapshot, disk.snapshot));
}

/**
 * A fill may have landed in this scope or another since the round chose its fetch set.
 * Merge all shards of the target generation before checking whether the result
 * covers every still-listed provider of the older copies.
 */
function reconcile(next: ReadingsDiskCache, ...copies: (ReadingsDiskCache | null)[]): ReadingsDiskCache {
	let merged = next;
	const previouslyHeld = new Set<string>();
	for (const held of copies) {
		if (!held) continue;
		if (olderOrConflicting(next.snapshot, held.snapshot)) throw new StaleGenerationError();
		if (!sameSnapshot(next.snapshot, held.snapshot)) {
			for (const provider of Object.keys(held.providers)) previouslyHeld.add(provider);
			continue;
		}
		const heldIsLater = instantKey(held.checked_at) > instantKey(merged.checked_at);
		const [latest, earlier] = heldIsLater ? [held, merged] : [merged, held];
		merged = { ...latest, providers: { ...earlier.providers, ...latest.providers } };
	}
	for (const provider of previouslyHeld) {
		if (!Object.hasOwn(merged.providers, provider) && merged.meta.body.directory.providers.includes(provider)) {
			throw new IncompleteGenerationError();
		}
	}
	return merged;
}

/**
 * The readings this process holds: initialized from disk, refreshed from providers.dev once they are a day old (or
 * when a listed provider is missing), committed one at a time, and written back to disk when the caller allows.
 */
export class ReadingsClient {
	readonly cachePath: string;
	private readonly settings: ClientSettings;
	private readonly route: RoundRouter;
	private readonly direct: ReadingsSource;
	private readonly view: HeldView;
	private loaded = false;
	private cache: ReadingsDiskCache | null = null;
	private catalog: ReadingsCatalog = createReadingsCatalog(null, [], true);
	private persistedSignature = "";
	private writeChain: Promise<void> = Promise.resolve();

	constructor(options: ReadingsClientOptions = {}) {
		this.cachePath = options.cachePath ?? readingsCachePath(options.agentDir);
		this.settings = {
			baseUrl: (options.baseUrl ?? PROVIDERS_DEV_V3_API).replace(/\/+$/, ""),
			fetch: options.fetch ?? globalThis.fetch,
			now: options.now ?? Date.now,
			offline: options.offline ?? isOfflineEnv,
			ttlMs: options.ttlMs ?? READINGS_TTL_MS,
			timeoutMs: options.timeoutMs ?? READINGS_TIMEOUT_MS,
			maxBytes: options.maxBytes ?? READINGS_MAX_BYTES,
			futureToleranceMs: options.futureToleranceMs ?? READINGS_FUTURE_TOLERANCE_MS,
			onWarning: options.onWarning,
		};
		this.route = options.route ?? directRoute;
		this.direct = new ReadingsSource(
			httpTransport({
				baseUrl: this.settings.baseUrl,
				fetch: this.settings.fetch,
				timeoutMs: this.settings.timeoutMs,
				maxBytes: this.settings.maxBytes,
			}),
		);
		this.view = {
			held: () => this.cache,
			now: this.settings.now,
			futureToleranceMs: this.settings.futureToleranceMs,
		};
	}

	private rebuild(cache: ReadingsDiskCache | null, latest: boolean): ReadingsCatalog {
		const shards = cache ? Object.values(cache.providers).map((shard) => shard.body.data) : [];
		return createReadingsCatalog(cache?.meta.body ?? null, shards, latest);
	}

	private loadOnce(): void {
		if (this.loaded) return;
		this.loaded = true;
		const cache = readDiskCache(this.cachePath);
		if (!cache) return;
		this.persistedSignature = cacheSignature(cache);
		this.hold(cache, true);
	}

	getCatalog(): ReadingsCatalog {
		this.loadOnce();
		return this.catalog;
	}

	loadOffline = (): ReadingsCatalog => this.getCatalog();

	getCheckedAtMs(): number | undefined {
		this.loadOnce();
		const checkedAtMs = this.cache ? Date.parse(this.cache.checked_at) : Number.NaN;
		return Number.isFinite(checkedAtMs) ? checkedAtMs : undefined;
	}

	/** Save the reconciled copy only if it differs from what is currently on disk. */
	private persist(cache: ReadingsDiskCache, disk: ReadingsDiskCache | null): void {
		const signature = cacheSignature(cache);
		if ((disk && cacheSignature(disk) === signature) || writeDiskCacheAtomic(this.cachePath, cache)) {
			this.persistedSignature = signature;
		}
	}

	private hold(cache: ReadingsDiskCache, latest: boolean): ReadingsCatalog {
		if (this.cache && cacheSignature(this.cache) === cacheSignature(cache)) return this.catalog;
		this.cache = cache;
		this.catalog = this.rebuild(cache, latest);
		return this.catalog;
	}

	/** Reconcile the fetched shards with both held copies inside the serialized commit. */
	private commit(
		round: MetaRound,
		fetched: ReadonlyMap<string, ShardFetch | null>,
		allowDisk: boolean,
	): Promise<ReadingsCatalog> {
		const task = this.writeChain.then(() => {
			const providers: Record<string, ShardFetch> = {};
			for (const [provider, shard] of fetched) {
				if (shard) providers[provider] = shard;
			}
			const staged: ReadingsDiskCache = {
				format: READINGS_CACHE_FORMAT,
				checked_at: round.checkedAt,
				snapshot: round.snapshot,
				meta: { etag: round.etag, body: round.meta },
				providers,
			};
			const disk = readDiskCache(this.cachePath);
			const next = reconcile(staged, disk, this.cache);
			if (allowDisk) this.persist(next, disk);
			return this.hold(next, true);
		});
		this.writeChain = task.then(ignore, ignore);
		return task;
	}

	/** Writes the held cache to disk after any commit in progress, if the caller still allows it. */
	private flushHeld(allowDisk: () => boolean): Promise<void> {
		const flush = this.writeChain.then(() => {
			const current = this.cache;
			if (!current || !allowDisk()) return;
			const disk = readDiskCache(this.cachePath);
			try {
				const next = reconcile(current, disk);
				this.persist(next, disk);
				this.hold(next, this.catalog.latest);
			} catch (error) {
				// A deferred write can become stale or incomplete while waiting for permission.
				if (!(error instanceof StaleGenerationError || error instanceof IncompleteGenerationError)) throw error;
			}
		});
		this.writeChain = flush.then(ignore, ignore);
		return flush;
	}

	/** The held cache while it is within a day of its last check, unless the caller forces a round. */
	private freshHeld(force: boolean): ReadingsDiskCache | null {
		const held = this.cache;
		if (force || !held) return null;
		const ageMs = this.settings.now() - Date.parse(held.checked_at);
		return ageMs >= 0 && ageMs < this.settings.ttlMs ? held : null;
	}

	/** The catalog with these providers loaded, where providers.dev lists them. An aborted caller starts no round. */
	async ensureProviders(
		providers: readonly string[],
		options: LocalEnsureProvidersOptions = {},
	): Promise<ReadingsCatalog> {
		this.loadOnce();
		if (this.settings.offline() || options.signal?.aborted) return this.catalog;
		const requested = [...new Set(providers)].filter(isProviderId).sort();
		const allowDisk = () => !options.signal?.aborted && (options.shouldCommit?.() ?? true);
		const force = options.force === true;
		const fresh = this.freshHeld(force);
		const held = fresh && options.revalidate?.(fresh) ? null : fresh;
		const isMissing = (provider: string) =>
			this.catalog.isListedProvider(provider) && !this.catalog.hasProvider(provider);
		const missing = held ? requested.filter(isMissing) : [];
		if (held && missing.length === 0) {
			if (allowDisk() && cacheSignature(held) !== this.persistedSignature) await this.flushHeld(allowDisk);
			return this.catalog;
		}
		const ask: RoundAsk = {
			direct: this.direct,
			force,
			signal: options.signal,
			heldSnapshot: this.cache?.snapshot ?? null,
			metaRound: false,
			allowDisk,
		};
		const run = async (source: ReadingsSource) => {
			if (held) {
				const filled = await this.fill(source, held, missing, options, allowDisk);
				if (filled) return filled;
			}
			ask.metaRound = true;
			return this.refresh(source, requested, held !== null, options, allowDisk);
		};
		try {
			const routed = await this.route(run, ask);
			return routed?.catalog ?? this.catalog;
		} catch (failure) {
			return this.keepHeld(failure, options.signal);
		}
	}

	/**
	 * A failed round keeps the held catalog: warned once unless the caller aborted, and not latest if the round saw a
	 * generation newer than the one held by now.
	 */
	private keepHeld(failure: unknown, signal?: AbortSignal): ReadingsCatalog {
		if (signal?.aborted) return this.catalog;
		const refresh = failure instanceof RefreshFailure ? failure : new RefreshFailure("round", failure, null);
		this.settings.onWarning?.(refresh.message);
		const { observed } = refresh;
		if (observed && isNewerSnapshot(observed, this.cache?.snapshot)) {
			this.catalog = this.rebuild(this.cache, false);
		}
		return this.catalog;
	}

	/**
	 * Loads the held generation's missing shards, committing nothing when the source holds none of them. `null` when a
	 * shard has moved on, so a full round must run.
	 */
	private async fill(
		source: ReadingsSource,
		held: ReadingsDiskCache,
		missing: readonly string[],
		options: EnsureProvidersOptions,
		allowDisk: () => boolean,
	): Promise<RoundOutcome | null> {
		const round: MetaRound = {
			etag: held.meta.etag,
			meta: held.meta.body,
			snapshot: held.snapshot,
			checkedAt: held.checked_at,
			newGen: false,
		};
		try {
			const shards = await source.loadShards(this.view, held.snapshot, missing, () => null, options.signal);
			if ([...shards.values()].every((shard) => shard === null)) return { catalog: this.catalog, supplied: false };
			return { catalog: await this.commit(round, shards, allowDisk()), supplied: true };
		} catch (error) {
			if (!(error instanceof SkewError)) throw new RefreshFailure("fill", error, null);
			source.clearGen(held.snapshot);
			return null;
		}
	}

	/** The listed providers a round fetches: all it needs for a new generation or when forced, else those not held. */
	private shardsToFetch(round: MetaRound, requested: readonly string[], force: boolean): string[] {
		const listed = new Set(round.meta.directory.providers);
		const cache = this.cache;
		const wanted = round.newGen && cache ? new Set([...requested, ...Object.keys(cache.providers)]) : requested;
		const needed = [...wanted].filter((provider) => listed.has(provider)).sort();
		if (round.newGen || force) return needed;
		return needed.filter((provider) => !cache?.providers[provider] || !sameSnapshot(cache.snapshot, round.snapshot));
	}

	/**
	 * Asks `/meta`, then the shards the round needs; starts over once, unconditionally, when a shard has moved on. A
	 * caller that has aborted already starts no request.
	 */
	private async refresh(
		source: ReadingsSource,
		requested: readonly string[],
		unconditional: boolean,
		options: EnsureProvidersOptions,
		allowDisk: () => boolean,
	): Promise<RoundOutcome> {
		const force = options.force === true;
		let observed: Snapshot | null = null;
		for (let attempt = 0; ; attempt++) {
			let round: MetaRound | undefined;
			source.enterRound();
			try {
				options.signal?.throwIfAborted();
				const askUnconditionally = attempt > 0 || unconditional;
				round = await raceAbort(source.fetchMeta(this.view, askUnconditionally, force), options.signal);
				source.shareRound(round, askUnconditionally || force);
				if (round.newGen && isNewerSnapshot(round.snapshot, observed)) observed = round.snapshot;
				const toFetch = this.shardsToFetch(round, requested, force);
				const reuseEtags = attempt === 0 && !round.newGen;
				const etagFor = (provider: string) => (reuseEtags ? (this.cache?.providers[provider]?.etag ?? null) : null);
				const shards = await source.loadShards(this.view, round.snapshot, toFetch, etagFor, options.signal);
				return { catalog: await this.commit(round, shards, allowDisk()), supplied: true };
			} catch (error) {
				if (error instanceof SkewError && round && attempt === 0) {
					source.clearGen(round.snapshot);
					continue;
				}
				throw new RefreshFailure("round", error, observed);
			} finally {
				source.leaveRound();
			}
		}
	}
}
