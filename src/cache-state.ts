import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { answersSince, NO_ANSWER, OTHER_ANSWER } from "./compact-policy.ts";
import {
	FIVE_MINUTES_MS,
	hourCacheMs,
	ONE_HOUR_MS,
	written,
	writtenMs,
	type ReceiptWriteEvidence,
	type Written,
} from "./lifetime-evidence.ts";

export interface TimestampedReceipt {
	readonly at: number;
	readonly receipt: ReceiptWriteEvidence;
}

const fiveHeld = (model: Model<Api>): NonNullable<CacheState["lifetime"]> => {
	const declared = model.promptCache?.short;
	return declared !== undefined && declared * 1000 <= FIVE_MINUTES_MS
		? { ms: declared * 1000, source: DATA_LIFETIME }
		: { ms: FIVE_MINUTES_MS, source: "reported by the provider" };
};

/** The two caches an answer reports writing to, by the names of its own fields (5 minutes, 1 hour). */
const REPORTED_TIER_SECONDS = { short: 300, long: 3600 } as const;

/** Where a lifetime the model data gives comes from, as the footer and the log say it. */
export const DATA_LIFETIME = "providers.dev";

/** Where a lifetime is from, as `/cache-keeper` and the log say it: the model data's is the one providers.dev publishes. */
export const lifetimeSourceText = (source: string, detail?: string): string =>
	source === DATA_LIFETIME ? `published by providers.dev${detail ? `: ${detail}` : ""}` : source;

export interface CacheState {
	lifetime?: { ms: number; source: string };
	cached: boolean;
	expiresAt?: number;
	/** When the cache was last read or written: the answer, or a later refresh (Pi's or this extension's). */
	refreshedAt?: number;
	replied: boolean;
	/**
	 * When the latest answer arrived: the latest assistant message whose usage reports a cache read or write, whatever
	 * its stop reason (an aborted answer that read the cache counts), or a later successful one that reports none (then
	 * `cached` is false). Refreshes (Pi's or this extension's) do not move it. A new value means a request has gone to
	 * the provider since: a new keep-warm period.
	 */
	answeredAt?: number;
	/** That answer's prompt: input + cache read + cache write tokens. */
	answerPrompt?: number;
	/** With keep-warm on: what that answer wrote (see lifetime-evidence.ts). */
	answerWritten?: Written;
	/**
	 * With keep-warm on: what the latest cache write of the model's own answers wrote, up to and including that answer,
	 * where one reported which cache (a write in both stays until an answer reports a write in one cache only).
	 */
	latestWritten?: Written;
	/**
	 * With keep-warm on: what Pi's refreshes wrote after that answer started (`cache_warm` entries of the model's
	 * provider), with when each was recorded. A later answer that wrote is a new answer itself.
	 */
	piRefreshes?: { at: number; written: Written }[];
}

/**
 * The lifetime the route's data gives the tier a request asks for (`asked`): providers.dev's, as the model passed in
 * carries it (`promptCache`, set from providers.dev's values by shown.ts's valuedModel). Nothing an answer reported, and
 * nothing assumed for a model family: none published, none.
 */
export function lifetimeFor(model: Model<Api>, asked: "short" | "long"): CacheState["lifetime"] {
	const declared = model.promptCache?.[asked];
	return declared === undefined ? undefined : { ms: declared * 1000, source: DATA_LIFETIME };
}

/**
 * The lifetime a request's cache lasts, by the evidence: the answer's whole write in the 1-hour cache where one reported
 * it (that cache's lifetime, hourHeld: the data for the long tier where it is one of that cache, else the hour, whatever
 * the data says for the tier asked), else the route's data for the tier the request asked for (`lifetimeFor`). A write with nothing in the
 * 1-hour cache is not told (Pi's split left out reads 0), never five minutes.
 */
export function evidencedLifetime(
	model: Model<Api>,
	asked: "short" | "long",
	latest: Written | undefined,
): CacheState["lifetime"] {
	if (latest === "hour") return hourHeld(model, asked);
	if (latest === "five") return fiveHeld(model);
	return lifetimeFor(model, asked);
}

/**
 * The lifetime of a cache written all of it in the 1-hour cache: the data's for the long tier where it is one of that
 * cache (above five minutes, up to the hour), else the hour, as the provider reported which cache. The write says which
 * cache it went to, not how long to rely on it. Named the data's where the data gives the tier `named` (the tier asked,
 * or with keep-warm off the long tier) that lifetime, or where it is the data's long tier below the hour; else the
 * provider's report.
 */
function hourHeld(model: Model<Api>, named: "short" | "long"): NonNullable<CacheState["lifetime"]> {
	const ms = hourCacheMs(lifetimeFor(model, "long")?.ms);
	return lifetimeFor(model, named)?.ms === ms || ms !== ONE_HOUR_MS
		? { ms, source: DATA_LIFETIME }
		: { ms, source: "reported by the provider" };
}

/**
 * The lifetime counted with keep-warm off, and the one compacting before expiry relies on: where the latest cache write
 * was all of it in the 1-hour cache, that cache's (hourHeld: the data for the long tier where it is one of that cache,
 * else the hour), whatever the data declares for the tier asked; else, where it reported no breakdown or nothing, the data for the tier
 * asked (`lifetimeFor`). A write split between both caches gives the data for the long tier, as before, for display
 * only: compacting before expiry asks `expiryEvidence`, which sends nothing on it.
 */
function plainLifetime(
	model: Model<Api>,
	latest: Written | undefined,
	asked: "short" | "long",
): CacheState["lifetime"] {
	if (latest === "hour") return hourHeld(model, "long");
	if (latest === "five") return fiveHeld(model);
	if (latest === "both") {
		const declared = model.promptCache?.long;
		return declared !== undefined
			? { ms: declared * 1000, source: DATA_LIFETIME }
			: { ms: REPORTED_TIER_SECONDS.long * 1000, source: "reported by the provider" };
	}
	return lifetimeFor(model, asked);
}

/**
 * The cache tier in use: the one the latest cache write reported (Anthropic says which it wrote), else `requested` (the
 * tier a request was sent with), else the one Pi asks for now. A compaction starts over.
 */
export function cacheTier(
	entries: SessionEntry[],
	model?: { provider: string; id: string },
	requested?: "short" | "long",
	defaultRetention?: "short" | "long",
): "short" | "long" {
	let reported: "short" | "long" | undefined;
	for (const entry of entries) {
		if (entry.type === "compaction") reported = undefined;
		else if (entry.type === "message" && entry.message.role === "assistant") {
			// Given a model, only its own answers: another model's cache is another cache.
			if (model && (entry.message.provider !== model.provider || entry.message.model !== model.id)) continue;
			const { cacheWrite, cacheWrite1h } = entry.message.usage;
			// Only a positive 1-hour count says which: a zero is a split left out (not told), the tier asked then decides.
			if (cacheWrite > 0) reported = cacheWrite1h !== undefined && cacheWrite1h > 0 ? "long" : undefined;
		}
	}
	return reported ?? requested ?? defaultRetention ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
}

/**
 * What the latest answer on the branch wrote, since the last compaction (see lifetime-evidence.ts), where it is
 * `model`'s own and reported a write above zero: "hour" only where all of its write went to the 1-hour cache. Evidence
 * comes from that answer only: never carried across a later answer that only read, or another model's. Undefined
 * otherwise.
 */
export function latestWrite(
	entries: SessionEntry[],
	model: { provider: string; id: string },
	latestReceipt?: TimestampedReceipt | ReceiptWriteEvidence,
): Written | undefined {
	let latest: { own: boolean; at: number; usage: { cacheWrite: number; cacheWrite1h?: number } } | undefined;
	for (const entry of entries) {
		if (entry.type === "compaction") latest = undefined;
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const own = entry.message.provider === model.provider && entry.message.model === model.id;
			latest = { own, at: entry.message.timestamp, usage: entry.message.usage };
		}
	}
	if (!latest?.own) return undefined;
	const rec =
		latestReceipt && "receipt" in latestReceipt
			? latestReceipt.at === latest.at
				? latestReceipt.receipt
				: undefined
			: latestReceipt;
	const wrote = written(latest.usage, rec);
	return wrote === "nothing" ? undefined : wrote;
}

/**
 * `warmedAt` is when the latest of the current period's refreshes by this extension that reported a hit left (a period
 * the extension kept warm before it was left to Pi). Pi's own refreshes are `cache_warm` usage entries; the extension's
 * are kept in memory, because an extension cannot add usage entries. A period the extension keeps warm does not count its
 * expiry here (see `expiryOf` in warm-period.ts).
 * `keepWarmOn` changes three things, so the countdown follows the cache the period keeps warm; with it off everything
 * is counted as before:
 * - the expiry is counted from the latest real answer, so a failed or aborted answer whose usage reports a cache read
 *   or write moves it too (otherwise such an answer is skipped);
 * - a `cache_warm` entry later than the answer counts wherever it sits: Pi appends an answer when it has finished
 *   streaming, with the timestamp of its start, so Pi's refresh during a long answer can come before it on the branch;
 * - the lifetime is the request's, by the evidence (`evidencedLifetime`): the write bucket the model's own latest
 *   cache write reported, where all of it went to one cache, else the data for the tier asked (`requested`, the tier the
 *   cached request was sent with, else the retention Pi asks for now); another model's cache is another cache;
 * - what was written is kept as reports for lifetime-evidence.ts: the answer's own, the model's latest, and Pi's
 *   refreshes after the answer (`answerWritten`, `latestWritten`, `piRefreshes`).
 */
// Pi's refreshes after the answer started: one is recorded when it settles, so one during a long answer can come before
// the answer on the branch (Pi appends an answer when it has finished, stamped with its start).
const after = (refreshes: { at: number; written: Written }[], answeredAt: number) =>
	refreshes.filter((w) => w.at > answeredAt);

export function cacheState(
	model: Model<Api>,
	entries: SessionEntry[],
	warmedAt?: number,
	keepWarmOn = false,
	requested?: "short" | "long",
	defaultRetention?: "short" | "long",
	latestReceipt?: TimestampedReceipt,
): CacheState {
	let refreshedAt: number | undefined;
	let latestWarm: number | undefined;
	let answer: { at: number; prompt: number; written: Written } | undefined;
	let latest: Written | undefined;
	// What Pi's refreshes wrote, and when they were recorded.
	let later: { at: number; written: Written }[] = [];
	let replied = false;
	for (const entry of entries) {
		if (entry.type === "compaction") {
			refreshedAt = answer = latestWarm = latest = undefined;
			later = [];
			replied = false;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const { input, cacheRead, cacheWrite } = entry.message.usage;
			const ownModel = entry.message.provider === model.provider && entry.message.model === model.id;
			const own = !keepWarmOn || ownModel;
			const rec =
				ownModel && latestReceipt && entry.message.timestamp === latestReceipt.at
					? latestReceipt.receipt
					: undefined;
			const wrote = written(entry.message.usage, rec);
			// The latest write decides: keep "no breakdown" (do not erase it to undefined) so a downgraded write followed by a
			// pure cache read cannot masquerade as confirmed.
			if (own && wrote !== "nothing") latest = wrote;
			const failed = entry.message.stopReason === "error" || entry.message.stopReason === "aborted";
			if (cacheRead + cacheWrite > 0 || !failed)
				answer = { at: entry.message.timestamp, prompt: input + cacheRead + cacheWrite, written: wrote };
			// A failed request may not have reached the cache.
			if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") {
				if (keepWarmOn && cacheRead + cacheWrite > 0) refreshedAt = entry.message.timestamp;
				continue;
			}
			replied = true;
			refreshedAt = cacheRead + cacheWrite > 0 ? entry.message.timestamp : undefined;
		} else if (entry.type === "usage" && entry.kind === "cache_warm") {
			const at = Date.parse(entry.timestamp);
			latestWarm = Math.max(latestWarm ?? at, at);
			// Pi records its refresh under the model that answered it (a gateway may name another), so the provider decides.
			if (entry.usage && entry.provider === model.provider) later.push({ at, written: written(entry.usage) });
			if (refreshedAt !== undefined) refreshedAt = Math.max(refreshedAt, at);
		}
	}
	if (keepWarmOn && refreshedAt !== undefined && latestWarm !== undefined)
		refreshedAt = Math.max(refreshedAt, latestWarm);
	// A refresh before the latest real request (or before a compaction, which leaves refreshedAt unset) is stale.
	if (refreshedAt !== undefined && warmedAt !== undefined) refreshedAt = Math.max(refreshedAt, warmedAt);
	const asked = requested ?? defaultRetention ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
	const lifetime = keepWarmOn ? evidencedLifetime(model, asked, latest) : plainLifetime(model, latest, asked);
	const expiresAt = lifetime && refreshedAt !== undefined ? refreshedAt + lifetime.ms : undefined;
	return {
		lifetime,
		cached: refreshedAt !== undefined,
		expiresAt,
		...(refreshedAt === undefined ? {} : { refreshedAt }),
		replied,
		...(keepWarmOn && latest !== undefined ? { latestWritten: latest } : {}),
		...(answer
			? {
					answeredAt: answer.at,
					answerPrompt: answer.prompt,
					...(keepWarmOn ? { answerWritten: answer.written } : {}),
					...(keepWarmOn ? { piRefreshes: after(later, answer.at) } : {}),
				}
			: {}),
	};
}

/**
 * Whether compacting before expiry may rely on the cache's lifetime; the reason it may not, else undefined. Only the
 * latest answer on the branch since the last compaction is read, and it must be `model`'s own (a switch of model, an
 * answer of another model after it, resets it). That answer must have written to the cache, or on Anthropic Messages
 * only read it after a write of this model on the branch, which is then the evidence. Where it wrote all of it in
 * the 1-hour cache (a positive count of Anthropic's split), the hour must be the lifetime `model` declares for the tier
 * the request asked for (`asked`). Where its split was not told (Pi reports a split left out as 0), on Anthropic Messages
 * R5's next source decides, the request's default, five minutes: relied on only where the tier asked is declared that
 * (nothing to confirm); a longer declared lifetime needs a write all in that cache to confirm it, as a keep-warm period's
 * does. A write never says five minutes. Every other case is Pi's. `deadline`, a taken period's: the lifetime it counts a
 * 1-hour write with (`hourMs`, from the route's data at its start) and the one its deadline was computed from (`ms`).
 * Where the 1-hour write stands for another lifetime now (new data), the deadline must have been computed from that
 * one, else compacting is Pi's (the summary is never re-timed on it).
 */
export function expiryEvidence(
	model: Model<Api>,
	entries: SessionEntry[],
	asked: "short" | "long",
	deadline?: { hourMs: number; ms: number | undefined },
	latestReceipt?: TimestampedReceipt,
): string | undefined {
	const { latest, wrote: lastWrite } = answersSince(entries, model);
	if (!latest) return NO_ANSWER;
	if (!latest.own) return OTHER_ANSWER;
	// On Anthropic Messages an answer that only read the cache read the one this model's latest write on the branch made
	// (and kept it): that write is the evidence. With no such write, a read alone confirms nothing.
	const inherits = model.api === "anthropic-messages" && latest.usage.cacheWrite === 0 && latest.usage.cacheRead > 0;
	const answer = inherits && lastWrite ? lastWrite : latest;
	const rec = latestReceipt && latestReceipt.at === answer.at ? latestReceipt.receipt : undefined;
	const wrote = written(answer.usage, rec);
	if (wrote === "nothing") return "the last answer wrote nothing to the cache, so it reported no lifetime";
	// Not told on Anthropic Messages (Pi's split reads 0): the request's default, five minutes, where the tier asked is
	// declared that; anything longer is unconfirmed.
	if (wrote === "no breakdown" && answer.usage.cacheWrite1h !== undefined && model.api === "anthropic-messages") {
		const declared = model.promptCache?.[asked];
		if (declared === undefined) return `the model declares no lifetime for the ${asked} tier the request asked for`;
		return declared * 1000 === FIVE_MINUTES_MS
			? undefined
			: `the last answer did not report which cache it wrote, and the ${asked} tier the request asked for is declared ${declared} s, which only a write all in that cache confirms`;
	}
	if (wrote === "no breakdown") return "the last answer did not report which cache it wrote";
	if (wrote === "both") return "the last cache write was split between the 5-minute and the 1-hour cache";
	const declared = model.promptCache?.[asked];
	if (declared === undefined) return `the model declares no lifetime for the ${asked} tier the request asked for`;
	const ms = writtenMs(
		wrote,
		hourCacheMs(model.promptCache?.long === undefined ? undefined : model.promptCache.long * 1000),
	) as number;
	const label = wrote === "hour" ? "1-hour" : "5-minute";
	if (declared * 1000 !== ms)
		return `the last answer wrote a ${label} cache, and the ${asked} tier the request asked for is declared ${declared} s`;
	const expectedDeadlineMs = wrote === "hour" ? deadline?.hourMs : FIVE_MINUTES_MS;
	if (deadline && ms !== expectedDeadlineMs && ms !== deadline.ms)
		return `the last answer's ${label} write stands for ${ms / 1000} s now, and the summary's deadline was counted on ${deadline.ms === undefined ? "an unknown lifetime" : `${deadline.ms / 1000} s`}`;
	return undefined;
}
