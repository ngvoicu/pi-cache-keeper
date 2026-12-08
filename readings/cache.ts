import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type * as T from "./types.ts";
import * as V from "./validate.ts";

export const PROVIDERS_DEV_V2_API = "https://providers.dev/api/v2";
export const READINGS_TTL_MS = 24 * 60 * 60 * 1000;
export const READINGS_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
export const READINGS_TIMEOUT_MS = 30_000;
export const READINGS_MAX_BYTES = 16 * 1024 * 1024;
export const READINGS_CACHE_FORMAT = 1 as const;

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
type MetaRound = { etag: string | null; meta: T.Meta; snapshot: T.Snapshot; checkedAt: string; newGen: boolean };
type ShardFetch = { etag: string | null; body: T.One<T.ProviderReadings> };

class SkewError extends Error {}

const isOfflineEnv = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");
const sameSnap = (a: T.Snapshot, b: T.Snapshot) =>
	a.contract_version === b.contract_version &&
	a.dataset_version === b.dataset_version &&
	a.generated_at === b.generated_at;
const genKey = (s: T.Snapshot) => `${s.dataset_version}@${s.generated_at}`;

export function canonicalDir(raw: string): string {
	const abs = resolve(raw),
		tail: string[] = [];
	for (let cur = abs; ; ) {
		try {
			return join(fs.realpathSync.native(cur), ...tail.reverse());
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			tail.push(cur.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
			cur = parent;
		}
	}
}

export const readingsCachePath = (agentDir?: string, file = "cache-keeper-readings-v2.json") =>
	agentDir?.trim() ? join(canonicalDir(agentDir), "tmp", file) : join(tmpdir(), `pi-cache-keeper-${file}`);

export function createReadingsCatalog(
	meta: T.Meta | null,
	shards: Iterable<T.ProviderReadings>,
	latest = true,
): T.ReadingsCatalog {
	const snapshot: T.Snapshot | null = meta
		? Object.freeze({ contract_version: 2, dataset_version: meta.dataset_version, generated_at: meta.generated_at })
		: null;
	const listed = new Set(meta?.directory.providers ?? []),
		loaded = new Set<string>();
	const byProv = new Map<string, Map<string, T.Reading>>(),
		offMap = new Map<string, readonly T.Offer[] | undefined>();
	const piOrd = new Map<string, readonly string[]>(),
		piIdx = new Map<string, T.Reading[]>();
	if (meta) {
		for (const w of meta.directory.pi_routes) {
			if (w.api_key) piOrd.set(`${w.pi_provider}\0api_key`, w.api_key);
			if (w.login) piOrd.set(`${w.pi_provider}\0login`, w.login);
		}
		for (const s of shards) {
			loaded.add(s.provider);
			byProv.set(s.provider, new Map(s.readings.map((r) => [r.model, r])));
			offMap.set(
				s.provider,
				s.listing === null
					? undefined
					: Object.freeze(s.readings.flatMap((r) => r.offers).sort((a, b) => a.position - b.position)),
			);
			for (const r of s.readings)
				for (const p of r.pi) {
					const k = `${p.provider}\0${p.sign_in}\0${p.model}`;
					(piIdx.get(k) ?? piIdx.set(k, []).get(k)!).push(r);
				}
		}
		for (const [k, xs] of piIdx) {
			const o = piOrd.get(k.slice(0, k.lastIndexOf("\0")));
			if (o) xs.sort((a, b) => o.indexOf(a.provider) - o.indexOf(b.provider));
			Object.freeze(xs);
		}
	}
	return Object.freeze({
		snapshot,
		meta,
		latest,
		hasProvider: (p: string) => loaded.has(p),
		isListedProvider: (p: string) => listed.has(p),
		lookup: (ref: T.Ref) => {
			const s = V.splitRef(ref);
			return s ? byProv.get(s.provider)?.get(s.model) : undefined;
		},
		offers: (p: string) => offMap.get(p),
		piLookup: (p: string, s: "api_key" | "login", m: string) => piIdx.get(`${p}\0${s}\0${m}`) ?? [],
	});
}

export function parseDiskCache(raw: unknown): T.ReadingsDiskCache | null {
	try {
		if (!V.isObj(raw) || raw.format !== READINGS_CACHE_FORMAT || !V.isInstant(raw.checked_at)) return null;
		const snap = V.parseSnapshot(raw.snapshot),
			etagOk = (x: unknown) => x === null || typeof x === "string";
		if (!V.isObj(raw.meta) || !etagOk(raw.meta.etag) || !sameSnap(snap, V.parseMeta(raw.meta.body))) return null;
		if (!V.isObj(raw.providers)) return null;
		for (const [p, e] of Object.entries(raw.providers)) {
			if (!V.isProviderId(p) || !V.isObj(e) || !etagOk(e.etag)) return null;
			if (!sameSnap(snap, V.parseProviderReadingEnvelope(e.body, p).meta)) return null;
		}
		return raw as unknown as T.ReadingsDiskCache;
	} catch {
		return null;
	}
}

export function writeDiskCacheAtomic(path: string, cache: T.ReadingsDiskCache): boolean {
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		fs.writeFileSync(fd, JSON.stringify(cache), "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.chmodSync(tmp, 0o600);
		fs.renameSync(tmp, path);
		return true;
	} catch {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
		try {
			fs.unlinkSync(tmp);
		} catch {}
		return false;
	}
}

function raceAbort<X>(p: Promise<X>, signal?: AbortSignal): Promise<X> {
	if (!signal) return p;
	if (signal.aborted) {
		p.catch(() => {});
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<X>((res, rej) => {
		const onAbort = () => {
			void p.catch(() => {});
			rej(signal.reason ?? new Error("Aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		p.finally(() => signal.removeEventListener("abort", onAbort)).then(res, rej);
	});
}

export class ReadingsClient {
	readonly cachePath: string;
	private readonly o: Required<Omit<ReadingsClientOptions, "agentDir" | "cachePath" | "onWarning">> & {
		onWarning?: (m: string) => void;
	};
	private loaded = false;
	private cache: T.ReadingsDiskCache | null = null;
	private catalog: T.ReadingsCatalog = createReadingsCatalog(null, [], true);
	private persistedSig = "";
	private metaFlight: Promise<MetaRound> | null = null;
	private activeRound: MetaRound | null = null;
	private roundUsers = 0;
	private readonly shardFlights = new Map<string, Promise<ShardFetch>>();
	private writeChain: Promise<void> = Promise.resolve();

	constructor(o: ReadingsClientOptions = {}) {
		this.cachePath = o.cachePath ?? readingsCachePath(o.agentDir);
		this.o = {
			baseUrl: (o.baseUrl ?? PROVIDERS_DEV_V2_API).replace(/\/+$/, ""),
			fetch: o.fetch ?? globalThis.fetch,
			now: o.now ?? Date.now,
			offline: o.offline ?? isOfflineEnv,
			ttlMs: o.ttlMs ?? READINGS_TTL_MS,
			timeoutMs: o.timeoutMs ?? READINGS_TIMEOUT_MS,
			maxBytes: o.maxBytes ?? READINGS_MAX_BYTES,
			futureToleranceMs: o.futureToleranceMs ?? READINGS_FUTURE_TOLERANCE_MS,
			onWarning: o.onWarning,
		};
	}

	private sig = (c: T.ReadingsDiskCache) =>
		`${genKey(c.snapshot)}|${c.checked_at}|${c.meta.etag ?? ""}|${Object.entries(c.providers)
			.map(([k, v]) => `${k}:${v.etag ?? ""}`)
			.sort()
			.join(",")}`;
	private rebuild = (c: T.ReadingsDiskCache | null, latest: boolean) =>
		createReadingsCatalog(c?.meta.body ?? null, c ? Object.values(c.providers).map((p) => p.body.data) : [], latest);
	private warn = (prefix: string, err: unknown, signal?: AbortSignal) => {
		if (!signal?.aborted) this.o.onWarning?.(`${prefix}: ${err instanceof Error ? err.message : String(err)}`);
	};

	private loadOnce(): void {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const c = parseDiskCache(JSON.parse(fs.readFileSync(this.cachePath, "utf8")));
			if (c) {
				this.cache = c;
				this.persistedSig = this.sig(c);
				this.catalog = this.rebuild(c, true);
			}
		} catch {}
	}

	getCatalog(): T.ReadingsCatalog {
		this.loadOnce();
		return this.catalog;
	}
	getCheckedAtMs(): number | undefined {
		this.loadOnce();
		const t = this.cache ? Date.parse(this.cache.checked_at) : Number.NaN;
		return Number.isFinite(t) ? t : undefined;
	}
	loadOffline = (): T.ReadingsCatalog => this.getCatalog();

	private async fetchJson(
		path: string,
		etag: string | null,
	): Promise<{ status: 304; etag: string | null } | { status: 200; etag: string | null; body: unknown }> {
		const res = await this.o.fetch(`${this.o.baseUrl}${path}`, {
			headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
			signal: AbortSignal.timeout(this.o.timeoutMs),
		});
		const resEtag = res.headers.get("etag"),
			max = this.o.maxBytes;
		const drop = async (msg: string): Promise<never> => {
			await res.body?.cancel();
			throw new Error(msg);
		};
		if (res.status === 304) {
			await res.body?.cancel();
			return { status: 304, etag: resEtag ?? etag };
		}
		if (res.status !== 200) return drop(`HTTP ${res.status}`);
		const cl = res.headers.get("content-length");
		if (cl !== null && Number(cl) > max) return drop("Response too large");
		const chunks: Uint8Array[] = [];
		let total = 0;
		if (res.body) {
			const reader = res.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > max) {
					await reader.cancel();
					throw new Error("Response too large");
				}
				chunks.push(value);
			}
		} else {
			const ab = await res.arrayBuffer();
			if (ab.byteLength > max) throw new Error("Response too large");
			chunks.push(new Uint8Array(ab));
			total = ab.byteLength;
		}
		return { status: 200, etag: resEtag, body: JSON.parse(Buffer.concat(chunks, total).toString("utf8")) };
	}

	private fetchMeta(uncond: boolean, force = false): Promise<MetaRound> {
		if (!uncond && this.metaFlight) return this.metaFlight;
		if (!uncond && !force && this.activeRound && this.roundUsers > 0) return Promise.resolve(this.activeRound);
		const run = (async (): Promise<MetaRound> => {
			const held = this.cache,
				nowMs = this.o.now(),
				checkedAt = new Date(nowMs).toISOString();
			const res = await this.fetchJson("/meta", uncond ? null : (held?.meta.etag ?? null));
			if (res.status === 304) {
				if (!held) throw new Error("304 without meta");
				return { etag: res.etag, meta: held.meta.body, snapshot: held.snapshot, checkedAt, newGen: false };
			}
			const meta = V.parseMeta(res.body);
			if (Date.parse(meta.generated_at) > nowMs + this.o.futureToleranceMs) throw new Error("future generated_at");
			if (held) {
				const nk = V.instantKey(meta.generated_at),
					pk = V.instantKey(held.snapshot.generated_at);
				if (nk < pk || (nk === pk && meta.dataset_version !== held.snapshot.dataset_version))
					throw new Error("stale or conflicting generation");
			}
			const { dataset_version, generated_at } = meta;
			const snapshot: T.Snapshot = { contract_version: 2, dataset_version, generated_at };
			return { etag: res.etag, meta, snapshot, checkedAt, newGen: !held || !sameSnap(held.snapshot, snapshot) };
		})();
		this.metaFlight = run;
		void run
			.finally(() => {
				if (this.metaFlight === run) this.metaFlight = null;
			})
			.catch(() => {});
		return run;
	}

	private fetchShard(snap: T.Snapshot, prov: string, etag: string | null): Promise<ShardFetch> {
		const key = `${genKey(snap)}\0${prov}`,
			hit = this.shardFlights.get(key);
		if (hit) return hit;
		const run = (async (): Promise<ShardFetch> => {
			const res = await this.fetchJson(`/readings/${encodeURIComponent(prov)}`, etag);
			if (res.status === 304) {
				const prev = this.cache?.providers[prov];
				if (!prev || !sameSnap(prev.body.meta, snap)) throw new SkewError("304 mismatch");
				return { etag: res.etag, body: prev.body };
			}
			const env = V.parseProviderReadingEnvelope(res.body, prov);
			if (!sameSnap(env.meta, snap)) throw new SkewError(`skew on ${prov}`);
			return { etag: res.etag, body: env };
		})();
		this.shardFlights.set(key, run);
		void run.finally(() => this.shardFlights.get(key) === run && this.shardFlights.delete(key)).catch(() => {});
		return run;
	}

	private loadShards(
		snap: T.Snapshot,
		provs: readonly string[],
		etagFor: (p: string) => string | null,
		signal?: AbortSignal,
	) {
		return raceAbort(
			Promise.all(provs.map(async (p) => [p, await this.fetchShard(snap, p, etagFor(p))] as const)),
			signal,
		);
	}

	private commit(
		round: MetaRound,
		fetched: ReadonlyMap<string, ShardFetch>,
		allowDisk: boolean,
	): Promise<T.ReadingsCatalog> {
		const task = this.writeChain.then(() => {
			const prev = this.cache, sameGen = prev !== null && sameSnap(prev.snapshot, round.snapshot);
			const providers: Record<string, ShardFetch> = sameGen ? { ...prev.providers } : {};
			for (const [p, e] of fetched) providers[p] = e;
			const next: T.ReadingsDiskCache = { format: READINGS_CACHE_FORMAT, checked_at: round.checkedAt, snapshot: round.snapshot, meta: { etag: round.etag, body: round.meta }, providers };
			const s = this.sig(next);
			if (allowDisk && s !== this.persistedSig && writeDiskCacheAtomic(this.cachePath, next)) this.persistedSig = s;
			if (prev && this.sig(prev) === s) return this.catalog;
			this.cache = next;
			this.catalog = this.rebuild(next, true);
			return this.catalog;
		});
		this.writeChain = task.then(() => {}, () => {});
		return task;
	}

	private clearGen(snap: T.Snapshot): void {
		const pfx = `${genKey(snap)}\0`;
		for (const k of this.shardFlights.keys()) if (k.startsWith(pfx)) this.shardFlights.delete(k);
		this.metaFlight = null;
		this.activeRound = null;
	}

	async ensureProviders(providers: readonly string[], opts: EnsureProvidersOptions = {}): Promise<T.ReadingsCatalog> {
		this.loadOnce();
		if (this.o.offline()) return this.catalog;
		const req = [...new Set(providers)].filter(V.isProviderId).sort();
		const allowDisk = () => !opts.signal?.aborted && (opts.shouldCommit?.() ?? true);
		const held = this.cache,
			age = held ? this.o.now() - Date.parse(held.checked_at) : -1;
		let uncond = false;
		if (!opts.force && held && age >= 0 && age < this.o.ttlMs) {
			const missing = req.filter((p) => this.catalog.isListedProvider(p) && !this.catalog.hasProvider(p));
			if (missing.length === 0) {
				if (allowDisk() && this.sig(held) !== this.persistedSig) {
					const flush = this.writeChain.then(() => {
						const cur = this.cache;
						if (!cur || !allowDisk()) return;
						const s = this.sig(cur);
						if (s !== this.persistedSig && writeDiskCacheAtomic(this.cachePath, cur)) this.persistedSig = s;
					});
					this.writeChain = flush.then(() => {}, () => {});
					await flush;
				}
				return this.catalog;
			}
			try {
				const got = await this.loadShards(held.snapshot, missing, () => null, opts.signal);
				const r: MetaRound = { etag: held.meta.etag, meta: held.meta.body, snapshot: held.snapshot, checkedAt: held.checked_at, newGen: false };
				return await this.commit(r, new Map(got), allowDisk());
			} catch (err) {
				if (!(err instanceof SkewError)) {
					this.warn("providers.dev shard fetch failed", err, opts.signal);
					return this.catalog;
				}
				this.clearGen(held.snapshot);
				uncond = true;
			}
		}
		let newer = false;
		for (let attempt = 0; attempt < 2; attempt++) {
			let round: MetaRound | undefined;
			this.roundUsers++;
			try {
				round = await raceAbort(this.fetchMeta(attempt > 0 || uncond, opts.force === true), opts.signal);
				if (this.activeRound === null || attempt > 0 || uncond || opts.force) this.activeRound = round;
				if (round.newGen) newer = true;
				const listed = new Set(round.meta.directory.providers);
				const all = round.newGen && this.cache ? new Set([...req, ...Object.keys(this.cache.providers)]) : req;
				const needed = [...all].filter((p) => listed.has(p)).sort();
				const toFetch =
					round.newGen || opts.force
						? needed
						: needed.filter((p) => !this.cache?.providers[p] || !sameSnap(this.cache.snapshot, round!.snapshot));
				const etagFor = (p: string) =>
					attempt === 0 && !round!.newGen ? (this.cache?.providers[p]?.etag ?? null) : null;
				return await this.commit(round, new Map(await this.loadShards(round.snapshot, toFetch, etagFor, opts.signal)), allowDisk());
			} catch (err) {
				if (err instanceof SkewError && round && attempt === 0) {
					this.clearGen(round.snapshot);
					continue;
				}
				this.warn("providers.dev refresh failed", err, opts.signal);
				if (newer && !opts.signal?.aborted) this.catalog = this.rebuild(this.cache, false);
				return this.catalog;
			} finally {
				if (--this.roundUsers === 0) this.activeRound = null;
			}
		}
		return this.catalog;
	}
}
