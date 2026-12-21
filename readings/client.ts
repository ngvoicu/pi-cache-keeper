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
import { isProviderId } from "./guards.ts";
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

/**
 * The readings this process holds: read once from disk, refreshed from providers.dev once they are a day old (or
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
		try {
			const cache = parseDiskCache(JSON.parse(fs.readFileSync(this.cachePath, "utf8")));
			if (!cache) return;
			this.cache = cache;
			this.persistedSignature = cacheSignature(cache);
			this.catalog = this.rebuild(cache, true);
		} catch {}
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

	/** Writes `cache` to disk unless it is what was written last. */
	private persist(cache: ReadingsDiskCache): void {
		const signature = cacheSignature(cache);
		if (signature === this.persistedSignature) return;
		if (writeDiskCacheAtomic(this.cachePath, cache)) this.persistedSignature = signature;
	}

	/**
	 * Folds a round's shards into the held cache, after any commit before it, leaving out a shard its source holds
	 * none of. A round of an older generation than the held one, or of another at the same instant, is refused.
	 */
	private commit(
		round: MetaRound,
		fetched: ReadonlyMap<string, ShardFetch | null>,
		allowDisk: boolean,
	): Promise<ReadingsCatalog> {
		const task = this.writeChain.then(() => {
			const previous = this.cache;
			if (previous && olderOrConflicting(round.snapshot, previous.snapshot)) throw new StaleGenerationError();
			const sameGeneration = previous !== null && sameSnapshot(previous.snapshot, round.snapshot);
			const providers: Record<string, ShardFetch> = sameGeneration ? { ...previous.providers } : {};
			for (const [provider, shard] of fetched) {
				// Only listed shards requested in this round appear in fetched. A temporary
				// absence must not replace a coherent offline copy with a thinner generation.
				if (!sameGeneration && previous?.providers[provider] && !shard) throw new IncompleteGenerationError();
				if (shard) providers[provider] = shard;
			}
			const next: ReadingsDiskCache = {
				format: READINGS_CACHE_FORMAT,
				checked_at: round.checkedAt,
				snapshot: round.snapshot,
				meta: { etag: round.etag, body: round.meta },
				providers,
			};
			if (allowDisk) this.persist(next);
			if (previous && cacheSignature(previous) === cacheSignature(next)) return this.catalog;
			this.cache = next;
			this.catalog = this.rebuild(next, true);
			return this.catalog;
		});
		this.writeChain = task.then(ignore, ignore);
		return task;
	}

	/** Writes the held cache to disk after any commit in progress, if the caller still allows it. */
	private flushHeld(allowDisk: () => boolean): Promise<void> {
		const flush = this.writeChain.then(() => {
			const current = this.cache;
			if (!current || !allowDisk()) return;
			this.persist(current);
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
		const run = (source: ReadingsSource) => this.round(source, held, missing, requested, options, allowDisk);
		try {
			const routed = await this.route(run, {
				direct: this.direct,
				force,
				signal: options.signal,
				heldSnapshot: this.cache?.snapshot ?? null,
				metaRound: held === null,
				allowDisk,
			});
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
	 * One whole round against `source`. With a fresh held cache it loads the listed providers that cache lacks; without
	 * one, or once a shard has moved on to another generation, it asks `/meta` and the shards the round needs.
	 */
	private async round(
		source: ReadingsSource,
		freshHeld: ReadingsDiskCache | null,
		missing: readonly string[],
		requested: readonly string[],
		options: EnsureProvidersOptions,
		allowDisk: () => boolean,
	): Promise<RoundOutcome> {
		if (!freshHeld) return this.refresh(source, requested, false, options, allowDisk);
		const filled = await this.fill(source, freshHeld, missing, options, allowDisk);
		return filled ?? this.refresh(source, requested, true, options, allowDisk);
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
