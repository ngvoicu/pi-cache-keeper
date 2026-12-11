import * as fs from "node:fs";
import {
	cacheSignature,
	createReadingsCatalog,
	PROVIDERS_DEV_V2_API,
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
import { type MetaRound, ReadingsSource, raceAbort, type ShardFetch, SkewError } from "./source.ts";
import type { ReadingsCatalog, ReadingsDiskCache } from "./types.ts";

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
};
export type EnsureProvidersOptions = { force?: boolean; signal?: AbortSignal; shouldCommit?: () => boolean };
type ClientSettings = Required<Omit<ReadingsClientOptions, "agentDir" | "cachePath" | "onWarning">> & {
	onWarning?: (message: string) => void;
};

const isOfflineEnv = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");
const ignore = () => {};

/**
 * The readings this process holds: read once from disk, refreshed from providers.dev once they are a day old (or
 * when a listed provider is missing), committed one at a time, and written back to disk when the caller allows.
 */
export class ReadingsClient {
	readonly cachePath: string;
	private readonly settings: ClientSettings;
	private readonly source: ReadingsSource;
	private loaded = false;
	private cache: ReadingsDiskCache | null = null;
	private catalog: ReadingsCatalog = createReadingsCatalog(null, [], true);
	private persistedSignature = "";
	private writeChain: Promise<void> = Promise.resolve();

	constructor(options: ReadingsClientOptions = {}) {
		this.cachePath = options.cachePath ?? readingsCachePath(options.agentDir);
		this.settings = {
			baseUrl: (options.baseUrl ?? PROVIDERS_DEV_V2_API).replace(/\/+$/, ""),
			fetch: options.fetch ?? globalThis.fetch,
			now: options.now ?? Date.now,
			offline: options.offline ?? isOfflineEnv,
			ttlMs: options.ttlMs ?? READINGS_TTL_MS,
			timeoutMs: options.timeoutMs ?? READINGS_TIMEOUT_MS,
			maxBytes: options.maxBytes ?? READINGS_MAX_BYTES,
			futureToleranceMs: options.futureToleranceMs ?? READINGS_FUTURE_TOLERANCE_MS,
			onWarning: options.onWarning,
		};
		this.source = new ReadingsSource({
			baseUrl: this.settings.baseUrl,
			fetch: this.settings.fetch,
			now: this.settings.now,
			timeoutMs: this.settings.timeoutMs,
			maxBytes: this.settings.maxBytes,
			futureToleranceMs: this.settings.futureToleranceMs,
			held: () => this.cache,
		});
	}

	private rebuild(cache: ReadingsDiskCache | null, latest: boolean): ReadingsCatalog {
		const shards = cache ? Object.values(cache.providers).map((shard) => shard.body.data) : [];
		return createReadingsCatalog(cache?.meta.body ?? null, shards, latest);
	}

	private warn(prefix: string, error: unknown, signal?: AbortSignal): void {
		if (signal?.aborted) return;
		this.settings.onWarning?.(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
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

	/** Folds a round's shards into the held cache, after any commit before it. */
	private commit(
		round: MetaRound,
		fetched: ReadonlyMap<string, ShardFetch>,
		allowDisk: boolean,
	): Promise<ReadingsCatalog> {
		const task = this.writeChain.then(() => {
			const previous = this.cache;
			const sameGeneration = previous !== null && sameSnapshot(previous.snapshot, round.snapshot);
			const providers: Record<string, ShardFetch> = sameGeneration ? { ...previous.providers } : {};
			for (const [provider, shard] of fetched) providers[provider] = shard;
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

	/** The catalog with these providers loaded, where providers.dev lists them. */
	async ensureProviders(providers: readonly string[], options: EnsureProvidersOptions = {}): Promise<ReadingsCatalog> {
		this.loadOnce();
		if (this.settings.offline()) return this.catalog;
		const requested = [...new Set(providers)].filter(isProviderId).sort();
		const allowDisk = () => !options.signal?.aborted && (options.shouldCommit?.() ?? true);
		const held = this.cache;
		const ageMs = held ? this.settings.now() - Date.parse(held.checked_at) : -1;
		let unconditional = false;
		if (!options.force && held && ageMs >= 0 && ageMs < this.settings.ttlMs) {
			const catalog = await this.completeHeld(held, requested, options, allowDisk);
			if (catalog) return catalog;
			unconditional = true;
		}
		return this.refresh(requested, unconditional, options, allowDisk);
	}

	/**
	 * Within a day of the last check, keeps the held generation: loads the listed providers it lacks, else makes sure
	 * it is on disk. `null` when a shard has moved on to another generation, so a full round must run.
	 */
	private async completeHeld(
		held: ReadingsDiskCache,
		requested: readonly string[],
		options: EnsureProvidersOptions,
		allowDisk: () => boolean,
	): Promise<ReadingsCatalog | null> {
		const isMissing = (provider: string) =>
			this.catalog.isListedProvider(provider) && !this.catalog.hasProvider(provider);
		const missing = requested.filter(isMissing);
		if (missing.length === 0) {
			if (allowDisk() && cacheSignature(held) !== this.persistedSignature) await this.flushHeld(allowDisk);
			return this.catalog;
		}
		try {
			const shards = await this.source.loadShards(held.snapshot, missing, () => null, options.signal);
			const round: MetaRound = {
				etag: held.meta.etag,
				meta: held.meta.body,
				snapshot: held.snapshot,
				checkedAt: held.checked_at,
				newGen: false,
			};
			return await this.commit(round, new Map(shards), allowDisk());
		} catch (error) {
			if (!(error instanceof SkewError)) {
				this.warn("providers.dev shard fetch failed", error, options.signal);
				return this.catalog;
			}
			this.source.clearGen(held.snapshot);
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

	/** Asks `/meta`, then the shards the round needs; starts over once, unconditionally, when a shard has moved on. */
	private async refresh(
		requested: readonly string[],
		unconditional: boolean,
		options: EnsureProvidersOptions,
		allowDisk: () => boolean,
	): Promise<ReadingsCatalog> {
		let sawNewerGeneration = false;
		for (let attempt = 0; attempt < 2; attempt++) {
			let round: MetaRound | undefined;
			this.source.enterRound();
			try {
				const askUnconditionally = attempt > 0 || unconditional;
				round = await raceAbort(this.source.fetchMeta(askUnconditionally, options.force === true), options.signal);
				this.source.shareRound(round, askUnconditionally || Boolean(options.force));
				if (round.newGen) sawNewerGeneration = true;
				const toFetch = this.shardsToFetch(round, requested, Boolean(options.force));
				const reuseEtags = attempt === 0 && !round.newGen;
				const etagFor = (provider: string) => (reuseEtags ? (this.cache?.providers[provider]?.etag ?? null) : null);
				const shards = await this.source.loadShards(round.snapshot, toFetch, etagFor, options.signal);
				return await this.commit(round, new Map(shards), allowDisk());
			} catch (error) {
				if (error instanceof SkewError && round && attempt === 0) {
					this.source.clearGen(round.snapshot);
					continue;
				}
				this.warn("providers.dev refresh failed", error, options.signal);
				if (sawNewerGeneration && !options.signal?.aborted) this.catalog = this.rebuild(this.cache, false);
				return this.catalog;
			} finally {
				this.source.leaveRound();
			}
		}
		return this.catalog;
	}
}
