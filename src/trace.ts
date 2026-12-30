// The trace: what the extension decided and did, one JSON record per line in cache-keeper.jsonl in Pi's agent directory.
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const tracePath = (agentDir: string) => join(agentDir, "cache-keeper.jsonl");
export function tracePathLabel(agentDir: string): string {
	const path = tracePath(agentDir);
	return path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path;
}
const MAX_TRACE_BYTES = 5_000_000;

export type Trigger = "manual" | "threshold" | "overflow" | "expiry" | "full";

export interface TraceUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	/** The ledger's estimate at providers.dev's published prices (display only); 0 with `costUnknown`. */
	cost: number;
	/** A part of the call has no published price (or the entry that answered is not known): its cost is unknown. */
	costUnknown?: true;
}

/**
 * The fallback compaction model's part of a compaction's record: present whenever one was set and the cached path did not
 * write the summary. `response` when it wrote it, `skipped` (why) when it did not.
 */
export interface ColdTrace {
	/** "provider/id", as set. */
	model: string;
	via?: "sub" | "api" | "sub or api";
	/** The thinking level sent. */
	thinking?: string;
	/** The fit rule's two numbers, where it got that far. */
	needTokens?: number;
	window?: number;
	/** The requests really sent: 1, or 2 for a split turn; 0 where nothing left. */
	requests?: number;
	/** The output cap the requests were sent with, the one the fit rule assumed. */
	maxTokens?: number;
	response?: { seconds: number; usage: TraceUsage; summaryChars: number };
	skipped?: string;
}

/** A route's billing as a record keeps it: per use, included in a plan, or not known. */
export type TraceBilling = "per_use" | "included" | null;

/** What a summary the cached path wrote shows of the cache. */
export type CachedPathOutcome = "cached" | "uncached" | "unreported";

/**
 * Read from the cache (some of its prompt read from it), read nothing (its prompt reported, none from the cache), or not
 * reported (no prompt tokens reported: whether it read from the cache is not known).
 */
export function cachedPathOutcome(usage: { input: number; cacheRead: number; cacheWrite: number }): CachedPathOutcome {
	if (usage.cacheRead > 0) return "cached";
	return usage.input + usage.cacheWrite > 0 ? "uncached" : "unreported";
}

/** Whether the cached path wrote a record's summary, whatever its answer showed of the cache. */
export const wroteOnCachedPath = (outcome: CompactTrace["outcome"]): outcome is CachedPathOutcome =>
	outcome === "cached" || outcome === "uncached" || outcome === "unreported";

export interface CompactTrace {
	event: "compact";
	trigger: Trigger;
	model: string;
	/**
	 * The cached path wrote the summary: "cached", its answer read from the cache; "uncached", its answer read nothing from
	 * it; "unreported", its answer reported no usage (`cachedPathOutcome`; records of 0.14 and earlier say "cached" for all three).
	 * "fallback": Pi's own compaction ran; "cancelled": none ran. "cold": the fallback compaction model wrote it (records
	 * before 0.12).
	 */
	outcome: CachedPathOutcome | "cold" | "fallback" | "cancelled";
	reason?: string;
	mismatch?: { captured?: string; rebuilt?: string };
	tokensBefore: number;
	cwd: string;
	sessionFile?: string;
	lastRequest?: { secondsAgo: number; messages: number; promptTokens?: number; newMessages: number };
	cache?: { lifetimeSeconds?: number; source?: string; expiresInSeconds?: number };
	request?: { thinking: string; bridgeFork: boolean; toolChoiceNone: boolean };
	response?: { stopReason: string; seconds: number; usage: TraceUsage; summaryChars: number; error?: string };
	/** Pi's own compaction: its input tokens and its cost at the savings card. */
	piEstimate?: { input: number; cost: number };
	/** The summary request's billing: its cost is money only where the route bills per use. */
	billing?: TraceBilling;
	cold?: ColdTrace;
}

export interface ResultTrace {
	event: "result";
	trigger: Trigger;
	by: "extension" | "pi";
	entryId: string;
	tokensBefore: number;
	usage?: TraceUsage;
	/** Pi's compaction's billing: its cost is money only where the route bills per use. */
	billing?: TraceBilling;
	summaryChars: number;
}

export interface FailedTrace {
	event: "failed";
	trigger: Trigger;
	aborted: boolean;
	error?: string;
}

/** The model and cache lifetime a timer decision was made for (records before 0.5 have none). */
export interface TimerContext {
	/** "provider/id". */
	model?: string;
	lifetimeSeconds?: number;
	/** Where the lifetime came from: "declared by the model", "reported by the provider", … */
	lifetimeSource?: string;
}

export interface ExpiryTrace extends TimerContext {
	event: "expiry";
	action: "compact" | "skip";
	reason?: string;
	secondsLeft: number;
	contextTokens?: number;
}

export interface FullTrace {
	event: "full";
	action: "compact" | "skip";
	reason?: string;
	contextTokens: number;
	threshold: number;
	percent: number;
	/** The compactAtTokens cap, when it is the mark that was passed instead of the percentage. */
	tokens?: number;
}

/**
 * Why keeping warm ended for the rest of an idle period: the budget (as many refreshes as one cache miss pays for at
 * the period's quote, or a tenth of the context in cache writes; unpriced refreshes are refused before dispatch), the
 * time limit (the cache lasts to the end of the window), a refresh that missed the cache, a refresh that failed, a
 * request that can no longer be re-sent, a /cache-keeper-stop, or a change of the billing since the answer
 * (billing-watch.ts).
 */
export type WarmStop = "budget" | "limit" | "missed" | "failed" | "unable" | "unknown" | "stopped" | "billing";

export interface WarmTrace extends TimerContext {
	event: "warm";
	/**
	 * "warm": the cache was refreshed; "missed": the refresh wrote the cache again instead of reading it; "cancelled": a
	 * new request (or a change of session) cancelled a refresh that had gone out, still counted; "skip": no refresh went
	 * out (with `stop`: warming ended); "pi-stopped": Pi's own idle warming was told to stop, since the extension keeps
	 * this idle period's cache warm (or a /cache-keeper-stop holds, or lifetime safety stopped warming), or Pi's own
	 * warming, idle or running, since it times its refreshes by another lifetime than the cache in use (pi-warm-fit.ts,
	 * `running` where Pi was running); "declined": a
	 * period declined for lifetime safety with Pi's own warming stopped too (`reason`: why); "left": a period left to
	 * Pi's own warming from its start, written when the reason changes (`reason`: why).
	 */
	action: "warm" | "missed" | "failed" | "cancelled" | "skip" | "pi-stopped" | "left" | "declined";
	reason?: string;
	secondsLeft: number;
	contextTokens?: number;
	idleMinutes?: number;
	seconds?: number;
	usage?: TraceUsage;
	/** The refresh's billing, as its response reported it, else as quoted: its cost is money only where billed per use. */
	billing?: TraceBilling;
	/**
	 * What the extension's refreshes did in this idle period against its limit ("count"): the refreshes sent against as
	 * many as one cache miss pays for (`limit`), the cache writes they reported against a tenth of the context, and the
	 * ledger's estimate of what they cost (display only; null: unknown), beside what a miss costs. "usd" and "refreshes"
	 * are the records of earlier versions.
	 */
	budget?:
		| {
				unit: "count";
				refreshes: number;
				limit: number;
				written: number;
				writeLimit: number;
				spent: number | null;
				missCost: number;
				/** The period's billing: its amounts are money only where it is billed per use. */
				billing?: TraceBilling;
		  }
		| { unit: "usd" | "refreshes"; spent: number; limit: number; next?: number };
	/** Set on the one record where keeping warm ended for the rest of the idle period. */
	stop?: WarmStop;
	/**
	 * Set on the refresh that was a model's second miss in a row: from then on, until /cache-keeper-warm or the end of
	 * the Pi process, this model is left to Pi's own warming. The line `/cache-keeper` shows.
	 */
	leftToPi?: string;
	/** On the record of a refresh that left: its number in its idle period, and what its reported usage showed. */
	refresh?: number;
	verdict?: "hit" | "miss";
	/** On a `skip` without an end: why the refresh that was due did not leave. */
	hold?: "busy" | "settling" | "late";
	/** On the record where a period changes hands: why it is Pi's from now (evidence against it, or its request let go). */
	handedOver?: "evidence" | "let go";
	/** On a `pi-stopped` record: Pi's warmer asked while Pi was running, not idle. */
	running?: true;
}

export type DataSource = "direct" | "gateway" | "both" | null;

export type DataTrace = { event: "data"; source: DataSource } & (
	| { action: "failed"; reason: string }
	| {
			action: "updated" | "unchanged";
			/** Only direct overrides change models.json. Provider or match changes can update data alone. */
			models: number;
			dataset?: string;
			downloaded?: boolean;
	  }
);

export type TraceEvent = CompactTrace | ResultTrace | FailedTrace | ExpiryTrace | FullTrace | WarmTrace | DataTrace;
export type TraceRecord = TraceEvent & { at: string; session: string };
const TRACE_EVENTS = new Set<string>([
	"compact",
	"result",
	"failed",
	"expiry",
	"full",
	"warm",
	"data",
] satisfies TraceEvent["event"][]);

export function appendTrace(agentDir: string, record: TraceRecord): void {
	const path = tracePath(agentDir);
	try {
		if (statSync(path).size > MAX_TRACE_BYTES) renameSync(path, `${path}.1`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	appendFileSync(path, `${JSON.stringify(record)}\n`);
}

export function readTraces(agentDir: string, session: string, limit: number): TraceRecord[] {
	let text: string;
	try {
		text = readFileSync(tracePath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records: TraceRecord[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		// Skips lines cut short by a crash and events from other versions.
		try {
			const record = JSON.parse(line) as TraceRecord;
			if (record.session === session && TRACE_EVENTS.has(record.event)) records.push(record);
		} catch {}
	}
	return records.slice(-limit);
}
