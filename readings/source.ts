import { generationKey, sameSnapshot } from "./cache.ts";
import { instantKey } from "./guards.ts";
import type { Meta, One, ProviderReadings, ReadingsDiskCache, Snapshot } from "./types.ts";
import { parseMeta, parseProviderReadingEnvelope } from "./validate.ts";

/** One answer from `/meta`, and whether it names another generation than the one held. */
export type MetaRound = { etag: string | null; meta: Meta; snapshot: Snapshot; checkedAt: string; newGen: boolean };
/** One provider's shard and its ETag. */
export type ShardFetch = { etag: string | null; body: One<ProviderReadings> };
/** A transport's answer to one GET. Only a mirror answers `"absent"`, for a shard it does not hold. */
export type JsonAnswer =
	| { status: 200; etag: string | null; body: unknown }
	| { status: 304; etag: string | null }
	| { status: "absent" };
/** One origin's GET: `path` is `/meta` or `/readings/<provider>`, `etag` the validator held for it. */
export type ReadingsTransport = (path: string, etag: string | null) => Promise<JsonAnswer>;
/** What a source checks each answer against: the cache held now, the clock, and how far ahead a generation may be. */
export type HeldView = {
	held: () => ReadingsDiskCache | null;
	now: () => number;
	futureToleranceMs: number;
};
export type HttpTransportOptions = { baseUrl: string; fetch: typeof fetch; timeoutMs: number; maxBytes: number };

/** A shard is of another generation than its round's `/meta`: the round must start over. */
export class SkewError extends Error {}

/** An answer would take the held readings back to an older generation, or to another one of the same instant. */
export class StaleGenerationError extends Error {
	constructor() {
		super("stale or conflicting generation");
	}
}

/** Whether `answered` is older than `held`, or claims the same instant with another dataset version. */
export function olderOrConflicting(answered: Snapshot, held: Snapshot): boolean {
	const answeredKey = instantKey(answered.generated_at);
	const heldKey = instantKey(held.generated_at);
	if (answeredKey === heldKey) return answered.dataset_version !== held.dataset_version;
	return answeredKey < heldKey;
}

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
export async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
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

/** The headers of a readings GET: JSON, and the held validator when there is one. */
export function readingsHeaders(etag: string | null): Record<string, string> {
	return etag ? { Accept: "application/json", "If-None-Match": etag } : { Accept: "application/json" };
}

/**
 * A response as a transport answer: a 304 answers the ETag that was sent, and keeps it when it names none; a 200 is
 * bounded JSON; anything else is refused, a 304 to a request that carried no ETag included.
 */
export async function answerOf(response: Response, sentEtag: string | null, maxBytes: number): Promise<JsonAnswer> {
	const etag = response.headers.get("etag");
	const refuse = async (message: string): Promise<never> => {
		await response.body?.cancel();
		throw new Error(message);
	};
	if (response.status === 304) {
		if (!sentEtag) return refuse("304 without If-None-Match");
		await response.body?.cancel();
		return { status: 304, etag: etag ?? sentEtag };
	}
	if (response.status !== 200) return refuse(`HTTP ${response.status}`);
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null && Number(contentLength) > maxBytes) return refuse("Response too large");
	const bytes = await readBounded(response, maxBytes);
	return { status: 200, etag, body: JSON.parse(bytes.toString("utf8")) };
}

/** GETs `baseUrl` + path, each ended after `timeoutMs`. */
export function httpTransport(options: HttpTransportOptions): ReadingsTransport {
	return async (path, etag) => {
		const response = await options.fetch(`${options.baseUrl}${path}`, {
			headers: readingsHeaders(etag),
			signal: AbortSignal.timeout(options.timeoutMs),
		});
		return answerOf(response, etag, options.maxBytes);
	};
}

/**
 * One origin of the readings, through its transport, and the requests in flight to it. Callers asking for `/meta` or
 * for a shard already on its way share that request.
 */
export class ReadingsSource {
	private readonly get: ReadingsTransport;
	private metaFlight: Promise<MetaRound> | null = null;
	private activeRound: MetaRound | null = null;
	private roundUsers = 0;
	private readonly shardFlights = new Map<string, Promise<ShardFetch | null>>();

	constructor(get: ReadingsTransport) {
		this.get = get;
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

	/**
	 * Asks `/meta`. A conditional ask joins the one in flight, or takes the answer a running round shares unless
	 * `force` is set; an unconditional ask always goes out, without an ETag.
	 */
	fetchMeta(view: HeldView, unconditional: boolean, force = false): Promise<MetaRound> {
		if (!unconditional && this.metaFlight) return this.metaFlight;
		if (!unconditional && !force && this.activeRound && this.roundUsers > 0) return Promise.resolve(this.activeRound);
		const flight = this.askMeta(view, unconditional);
		this.metaFlight = flight;
		void flight
			.finally(() => {
				if (this.metaFlight === flight) this.metaFlight = null;
			})
			.catch(() => {});
		return flight;
	}

	private async askMeta(view: HeldView, unconditional: boolean): Promise<MetaRound> {
		const held = view.held();
		const nowMs = view.now();
		const checkedAt = new Date(nowMs).toISOString();
		const answer = await this.get("/meta", unconditional ? null : (held?.meta.etag ?? null));
		if (answer.status === "absent") throw new Error("/meta absent");
		if (answer.status === 304) {
			if (!held) throw new Error("304 without meta");
			return { etag: answer.etag, meta: held.meta.body, snapshot: held.snapshot, checkedAt, newGen: false };
		}
		const meta = parseMeta(answer.body);
		if (Date.parse(meta.generated_at) > nowMs + view.futureToleranceMs) throw new Error("future generated_at");
		const snapshot: Snapshot = {
			contract_version: 2,
			dataset_version: meta.dataset_version,
			generated_at: meta.generated_at,
		};
		if (held && olderOrConflicting(snapshot, held.snapshot)) throw new StaleGenerationError();
		const newGen = !held || !sameSnapshot(held.snapshot, snapshot);
		return { etag: answer.etag, meta, snapshot, checkedAt, newGen };
	}

	private fetchShard(
		view: HeldView,
		snapshot: Snapshot,
		provider: string,
		etag: string | null,
	): Promise<ShardFetch | null> {
		const key = `${generationKey(snapshot)}\0${provider}`;
		const inFlight = this.shardFlights.get(key);
		if (inFlight) return inFlight;
		const flight = this.askShard(view, snapshot, provider, etag);
		this.shardFlights.set(key, flight);
		void flight
			.finally(() => {
				if (this.shardFlights.get(key) === flight) this.shardFlights.delete(key);
			})
			.catch(() => {});
		return flight;
	}

	/** One provider's shard of `snapshot`; `null` when the source holds none. */
	private async askShard(
		view: HeldView,
		snapshot: Snapshot,
		provider: string,
		etag: string | null,
	): Promise<ShardFetch | null> {
		const answer = await this.get(`/readings/${encodeURIComponent(provider)}`, etag);
		if (answer.status === "absent") return null;
		if (answer.status === 304) {
			const held = view.held()?.providers[provider];
			if (!held || !sameSnapshot(held.body.meta, snapshot)) throw new SkewError("304 mismatch");
			return { etag: answer.etag, body: held.body };
		}
		const envelope = parseProviderReadingEnvelope(answer.body, provider);
		if (!sameSnapshot(envelope.meta, snapshot)) throw new SkewError(`skew on ${provider}`);
		return { etag: answer.etag, body: envelope };
	}

	/**
	 * One generation's shards for these providers, by provider; `null` for a shard the source holds none of. A caller
	 * that has aborted already starts no request.
	 */
	async loadShards(
		view: HeldView,
		snapshot: Snapshot,
		providers: readonly string[],
		etagFor: (provider: string) => string | null,
		signal?: AbortSignal,
	): Promise<Map<string, ShardFetch | null>> {
		signal?.throwIfAborted();
		const loads = providers.map(
			async (provider) => [provider, await this.fetchShard(view, snapshot, provider, etagFor(provider))] as const,
		);
		return new Map(await raceAbort(Promise.all(loads), signal));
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
