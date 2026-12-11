import { generationKey, sameSnapshot } from "./cache.ts";
import { instantKey } from "./guards.ts";
import type { Meta, One, ProviderReadings, ReadingsDiskCache, Snapshot } from "./types.ts";
import { parseMeta, parseProviderReadingEnvelope } from "./validate.ts";

/** One answer from `/meta`, and whether it names another generation than the one held. */
export type MetaRound = { etag: string | null; meta: Meta; snapshot: Snapshot; checkedAt: string; newGen: boolean };
/** One provider's shard and its ETag. */
export type ShardFetch = { etag: string | null; body: One<ProviderReadings> };
export type ReadingsSourceOptions = {
	baseUrl: string;
	fetch: typeof fetch;
	now: () => number;
	timeoutMs: number;
	maxBytes: number;
	futureToleranceMs: number;
	/** The cache the client holds at this moment. */
	held: () => ReadingsDiskCache | null;
};
type JsonAnswer = { status: 304; etag: string | null } | { status: 200; etag: string | null; body: unknown };

/** A shard is of another generation than its round's `/meta`: the round must start over. */
export class SkewError extends Error {}

/** Settles as `promise` does, or rejects once `signal` aborts; the promise runs on and its failure is ignored. */
export function raceAbort<Value>(promise: Promise<Value>, signal?: AbortSignal): Promise<Value> {
	if (!signal) return promise;
	if (signal.aborted) {
		void promise.catch(() => {});
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<Value>((resolve, reject) => {
		const onAbort = () => {
			void promise.catch(() => {});
			reject(signal.reason ?? new Error("Aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.finally(() => signal.removeEventListener("abort", onAbort)).then(resolve, reject);
	});
}

/** The whole body of a response, refused past `maxBytes`. */
async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	if (response.body) {
		const reader = response.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error("Response too large");
			}
			chunks.push(value);
		}
	} else {
		const buffer = await response.arrayBuffer();
		if (buffer.byteLength > maxBytes) throw new Error("Response too large");
		chunks.push(new Uint8Array(buffer));
		total = buffer.byteLength;
	}
	return Buffer.concat(chunks, total);
}

/**
 * One origin of the readings: a bounded JSON GET with ETags, and the requests in flight to it. Callers asking for
 * `/meta` or for a shard already on its way share that request.
 */
export class ReadingsSource {
	private readonly options: ReadingsSourceOptions;
	private metaFlight: Promise<MetaRound> | null = null;
	private activeRound: MetaRound | null = null;
	private roundUsers = 0;
	private readonly shardFlights = new Map<string, Promise<ShardFetch>>();

	constructor(options: ReadingsSourceOptions) {
		this.options = options;
	}

	/** A caller starts a refresh round; while one runs, later callers may share its `/meta` answer. */
	enterRound(): void {
		this.roundUsers++;
	}

	/** A caller's round is over; the last one out forgets the shared answer. */
	leaveRound(): void {
		this.roundUsers--;
		if (this.roundUsers === 0) this.activeRound = null;
	}

	/** Shares `round` with later callers, unless one is shared already and `replace` is false. */
	shareRound(round: MetaRound, replace: boolean): void {
		if (this.activeRound === null || replace) this.activeRound = round;
	}

	private async fetchJson(path: string, etag: string | null): Promise<JsonAnswer> {
		const response = await this.options.fetch(`${this.options.baseUrl}${path}`, {
			headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
			signal: AbortSignal.timeout(this.options.timeoutMs),
		});
		const responseEtag = response.headers.get("etag");
		const refuse = async (message: string): Promise<never> => {
			await response.body?.cancel();
			throw new Error(message);
		};
		if (response.status === 304) {
			await response.body?.cancel();
			return { status: 304, etag: responseEtag ?? etag };
		}
		if (response.status !== 200) return refuse(`HTTP ${response.status}`);
		const contentLength = response.headers.get("content-length");
		if (contentLength !== null && Number(contentLength) > this.options.maxBytes) return refuse("Response too large");
		const bytes = await readBounded(response, this.options.maxBytes);
		return { status: 200, etag: responseEtag, body: JSON.parse(bytes.toString("utf8")) };
	}

	/**
	 * Asks `/meta`. A conditional ask joins the one in flight, or takes the answer a running round shares unless
	 * `force` is set; an unconditional ask always goes out, without an ETag.
	 */
	fetchMeta(unconditional: boolean, force = false): Promise<MetaRound> {
		if (!unconditional && this.metaFlight) return this.metaFlight;
		if (!unconditional && !force && this.activeRound && this.roundUsers > 0) return Promise.resolve(this.activeRound);
		const flight = this.askMeta(unconditional);
		this.metaFlight = flight;
		void flight
			.finally(() => {
				if (this.metaFlight === flight) this.metaFlight = null;
			})
			.catch(() => {});
		return flight;
	}

	private async askMeta(unconditional: boolean): Promise<MetaRound> {
		const held = this.options.held();
		const nowMs = this.options.now();
		const checkedAt = new Date(nowMs).toISOString();
		const answer = await this.fetchJson("/meta", unconditional ? null : (held?.meta.etag ?? null));
		if (answer.status === 304) {
			if (!held) throw new Error("304 without meta");
			return { etag: answer.etag, meta: held.meta.body, snapshot: held.snapshot, checkedAt, newGen: false };
		}
		const meta = parseMeta(answer.body);
		if (Date.parse(meta.generated_at) > nowMs + this.options.futureToleranceMs)
			throw new Error("future generated_at");
		if (held) {
			const answeredKey = instantKey(meta.generated_at);
			const heldKey = instantKey(held.snapshot.generated_at);
			const conflicting = answeredKey === heldKey && meta.dataset_version !== held.snapshot.dataset_version;
			if (answeredKey < heldKey || conflicting) throw new Error("stale or conflicting generation");
		}
		const snapshot: Snapshot = {
			contract_version: 2,
			dataset_version: meta.dataset_version,
			generated_at: meta.generated_at,
		};
		const newGen = !held || !sameSnapshot(held.snapshot, snapshot);
		return { etag: answer.etag, meta, snapshot, checkedAt, newGen };
	}

	private fetchShard(snapshot: Snapshot, provider: string, etag: string | null): Promise<ShardFetch> {
		const key = `${generationKey(snapshot)}\0${provider}`;
		const inFlight = this.shardFlights.get(key);
		if (inFlight) return inFlight;
		const flight = this.askShard(snapshot, provider, etag);
		this.shardFlights.set(key, flight);
		void flight
			.finally(() => {
				if (this.shardFlights.get(key) === flight) this.shardFlights.delete(key);
			})
			.catch(() => {});
		return flight;
	}

	private async askShard(snapshot: Snapshot, provider: string, etag: string | null): Promise<ShardFetch> {
		const answer = await this.fetchJson(`/readings/${encodeURIComponent(provider)}`, etag);
		if (answer.status === 304) {
			const held = this.options.held()?.providers[provider];
			if (!held || !sameSnapshot(held.body.meta, snapshot)) throw new SkewError("304 mismatch");
			return { etag: answer.etag, body: held.body };
		}
		const envelope = parseProviderReadingEnvelope(answer.body, provider);
		if (!sameSnapshot(envelope.meta, snapshot)) throw new SkewError(`skew on ${provider}`);
		return { etag: answer.etag, body: envelope };
	}

	/** One generation's shards for these providers, as `[provider, shard]` pairs. */
	loadShards(
		snapshot: Snapshot,
		providers: readonly string[],
		etagFor: (provider: string) => string | null,
		signal?: AbortSignal,
	): Promise<(readonly [string, ShardFetch])[]> {
		const loads = providers.map(
			async (provider) => [provider, await this.fetchShard(snapshot, provider, etagFor(provider))] as const,
		);
		return raceAbort(Promise.all(loads), signal);
	}

	/** Forgets one generation's requests in flight, and any shared `/meta` answer. */
	clearGen(snapshot: Snapshot): void {
		const prefix = `${generationKey(snapshot)}\0`;
		for (const key of this.shardFlights.keys()) {
			if (key.startsWith(prefix)) this.shardFlights.delete(key);
		}
		this.metaFlight = null;
		this.activeRound = null;
	}
}
