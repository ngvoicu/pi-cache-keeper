import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isInstant, isObj, isProviderId } from "./guards.ts";
import { READINGS_CACHE_FILE, READINGS_TEMP_PREFIX } from "./identity.ts";
import type { Meta, ProviderReadings, Reading, ReadingsCatalog, ReadingsDiskCache, Ref, Snapshot } from "./types.ts";
import { decodeReading, parseMeta, parseProviderReadingEnvelope, parseSnapshot } from "./validate.ts";

export const PROVIDERS_DEV_V3_API = "https://providers.dev/api/v3";
export const READINGS_TTL_MS = 24 * 60 * 60 * 1000;
export const READINGS_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
export const READINGS_TIMEOUT_MS = 30_000;
export const READINGS_MAX_BYTES = 16 * 1024 * 1024;
export const READINGS_CACHE_FORMAT = 2 as const;

/** Whether two snapshots are the same generation of the dataset. */
export function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
	return (
		left.contract_version === right.contract_version &&
		left.dataset_version === right.dataset_version &&
		left.generated_at === right.generated_at
	);
}

/** A generation's name: its dataset version at its generation instant. */
export const generationKey = (snapshot: Snapshot): string => `${snapshot.dataset_version}@${snapshot.generated_at}`;

/** A held cache in brief: its generation, when it was checked, and every ETag. An unchanged signature needs no write. */
export function cacheSignature(cache: ReadingsDiskCache): string {
	const shardTags = Object.entries(cache.providers)
		.map(([provider, shard]) => `${provider}:${shard.etag ?? ""}`)
		.sort()
		.join(",");
	return `${generationKey(cache.snapshot)}|${cache.checked_at}|${cache.meta.etag ?? ""}|${shardTags}`;
}

/** The directory with symlinks resolved as far as it exists; the part that does not exist yet is kept as written. */
export function canonicalDir(raw: string): string {
	const absolute = resolve(raw);
	const missingTail: string[] = [];
	let current = absolute;
	for (;;) {
		try {
			return join(fs.realpathSync.native(current), ...missingTail);
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			missingTail.unshift(current.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
			current = parent;
		}
	}
}

/** Where the readings are kept: in the agent's `tmp` directory, or in the system's without one. */
export const readingsCachePath = (agentDir?: string, file = READINGS_CACHE_FILE): string =>
	agentDir?.trim() ? join(canonicalDir(agentDir), "tmp", file) : join(tmpdir(), `${READINGS_TEMP_PREFIX}${file}`);

/**
 * The readings each Pi model id reaches on each of Pi's routes, keyed `pi provider \0 sign-in \0 id`. A reading
 * answers to its model and its variants; for one id, the entries among the route's providers win over listing-only
 * rows, which count only when no entry has that id. Readings keep the route's provider order, then the shard's.
 */
function piReadings(meta: Meta, readingsByProvider: ReadonlyMap<string, readonly Reading[]>): Map<string, Reading[]> {
	const byKey = new Map<string, Reading[]>();
	for (const route of meta.directory.pi_routes) {
		for (const signIn of ["api_key", "login"] as const) {
			const hitsById = new Map<string, Reading[]>();
			for (const provider of route[signIn] ?? []) {
				for (const reading of readingsByProvider.get(provider) ?? []) {
					for (const id of new Set([reading.model, ...reading.variants])) {
						const hits = hitsById.get(id) ?? [];
						hits.push(reading);
						hitsById.set(id, hits);
					}
				}
			}
			for (const [id, hits] of hitsById) {
				const entries = hits.filter((reading) => !reading.listing_only);
				byKey.set(`${route.pi_provider}\0${signIn}\0${id}`, entries.length > 0 ? entries : hits);
			}
		}
	}
	return byKey;
}

/** A read-only view of one generation's meta and the shards loaded for it, each reading decoded once. */
export function createReadingsCatalog(
	meta: Meta | null,
	shards: Iterable<ProviderReadings>,
	latest = true,
): ReadingsCatalog {
	const snapshot: Snapshot | null = meta
		? Object.freeze({ contract_version: 3, dataset_version: meta.dataset_version, generated_at: meta.generated_at })
		: null;
	const listedProviders = new Set(meta?.directory.providers ?? []);
	const readingsByProvider = new Map<string, readonly Reading[]>();
	const readingsByRef = new Map<string, Reading>();
	if (meta) {
		for (const shard of shards) {
			const readings = shard.readings.map((reading) => decodeReading(shard.provider, reading));
			readingsByProvider.set(shard.provider, readings);
			for (const reading of readings) readingsByRef.set(`${shard.provider}/${reading.model}`, reading);
		}
	}
	const readingsByPiModel = meta ? piReadings(meta, readingsByProvider) : new Map<string, Reading[]>();
	for (const readings of readingsByPiModel.values()) Object.freeze(readings);
	return Object.freeze({
		snapshot,
		meta,
		latest,
		hasProvider: (provider: string) => readingsByProvider.has(provider),
		isListedProvider: (provider: string) => listedProviders.has(provider),
		lookup: (ref: Ref) => readingsByRef.get(ref),
		piLookup: (piProvider: string, signIn: "api_key" | "login", piModel: string) =>
			readingsByPiModel.get(`${piProvider}\0${signIn}\0${piModel}`) ?? [],
	});
}

const isEtag = (value: unknown) => value === null || typeof value === "string";

/** The cache file's contents when every part is valid and of one generation; `null` otherwise. */
export function parseDiskCache(raw: unknown): ReadingsDiskCache | null {
	try {
		if (!isObj(raw) || raw.format !== READINGS_CACHE_FORMAT || !isInstant(raw.checked_at)) return null;
		const snapshot = parseSnapshot(raw.snapshot);
		if (!isObj(raw.meta) || !isEtag(raw.meta.etag) || !sameSnapshot(snapshot, parseMeta(raw.meta.body))) return null;
		if (!isObj(raw.providers)) return null;
		for (const [provider, shard] of Object.entries(raw.providers)) {
			if (!isProviderId(provider) || !isObj(shard) || !isEtag(shard.etag)) return null;
			if (!sameSnapshot(snapshot, parseProviderReadingEnvelope(shard.body, provider).meta)) return null;
		}
		return raw as unknown as ReadingsDiskCache;
	} catch {
		return null;
	}
}

/** Writes the cache owner-only through a temporary file and a rename, so no reader sees half of it. */
export function writeDiskCacheAtomic(path: string, cache: ReadingsDiskCache): boolean {
	const tempPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let descriptor: number | undefined;
	try {
		fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		descriptor = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		fs.writeFileSync(descriptor, JSON.stringify(cache), "utf8");
		fs.fsyncSync(descriptor);
		fs.closeSync(descriptor);
		descriptor = undefined;
		fs.chmodSync(tempPath, 0o600);
		fs.renameSync(tempPath, path);
		return true;
	} catch {
		if (descriptor !== undefined) {
			try {
				fs.closeSync(descriptor);
			} catch {}
		}
		try {
			fs.unlinkSync(tempPath);
		} catch {}
		return false;
	}
}
