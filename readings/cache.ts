import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isInstant, isObj, isProviderId, splitRef } from "./guards.ts";
import { READINGS_CACHE_FILE, READINGS_TEMP_PREFIX } from "./identity.ts";
import type {
	Meta,
	Offer,
	ProviderReadings,
	Reading,
	ReadingsCatalog,
	ReadingsDiskCache,
	Ref,
	Snapshot,
} from "./types.ts";
import { parseMeta, parseProviderReadingEnvelope, parseSnapshot } from "./validate.ts";

export const PROVIDERS_DEV_V2_API = "https://providers.dev/api/v2";
export const READINGS_TTL_MS = 24 * 60 * 60 * 1000;
export const READINGS_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
export const READINGS_TIMEOUT_MS = 30_000;
export const READINGS_MAX_BYTES = 16 * 1024 * 1024;
export const READINGS_CACHE_FORMAT = 1 as const;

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

/** A listed provider's offers in listing order; `undefined` for a provider without a listing. */
function listedOffers(shard: ProviderReadings): readonly Offer[] | undefined {
	if (shard.listing === null) return undefined;
	const offers = shard.readings.flatMap((reading) => reading.offers).sort((a, b) => a.position - b.position);
	return Object.freeze(offers);
}

/** A read-only view of one generation's meta and the shards loaded for it. */
export function createReadingsCatalog(
	meta: Meta | null,
	shards: Iterable<ProviderReadings>,
	latest = true,
): ReadingsCatalog {
	const snapshot: Snapshot | null = meta
		? Object.freeze({ contract_version: 2, dataset_version: meta.dataset_version, generated_at: meta.generated_at })
		: null;
	const listedProviders = new Set(meta?.directory.providers ?? []);
	const loadedProviders = new Set<string>();
	const readingsByProvider = new Map<string, Map<string, Reading>>();
	const offersByProvider = new Map<string, readonly Offer[] | undefined>();
	const piRouteOrder = new Map<string, readonly string[]>();
	const readingsByPiModel = new Map<string, Reading[]>();
	if (meta) {
		for (const route of meta.directory.pi_routes) {
			if (route.api_key) piRouteOrder.set(`${route.pi_provider}\0api_key`, route.api_key);
			if (route.login) piRouteOrder.set(`${route.pi_provider}\0login`, route.login);
		}
		for (const shard of shards) {
			loadedProviders.add(shard.provider);
			readingsByProvider.set(shard.provider, new Map(shard.readings.map((reading) => [reading.model, reading])));
			offersByProvider.set(shard.provider, listedOffers(shard));
			for (const reading of shard.readings) {
				for (const pair of reading.pi) {
					const key = `${pair.provider}\0${pair.sign_in}\0${pair.model}`;
					let readings = readingsByPiModel.get(key);
					if (!readings) {
						readings = [];
						readingsByPiModel.set(key, readings);
					}
					readings.push(reading);
				}
			}
		}
		for (const [key, readings] of readingsByPiModel) {
			const order = piRouteOrder.get(key.slice(0, key.lastIndexOf("\0")));
			if (order) readings.sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
			Object.freeze(readings);
		}
	}
	return Object.freeze({
		snapshot,
		meta,
		latest,
		hasProvider: (provider: string) => loadedProviders.has(provider),
		isListedProvider: (provider: string) => listedProviders.has(provider),
		lookup: (ref: Ref) => {
			const parts = splitRef(ref);
			return parts ? readingsByProvider.get(parts.provider)?.get(parts.model) : undefined;
		},
		offers: (provider: string) => offersByProvider.get(provider),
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
