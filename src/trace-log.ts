// The `/cache-keeper` log: one line per trace record, the details under a compaction, and its comparison with Pi's.
import { lifetimeSourceText } from "./cache-state.ts";
import { cachedPercent, formatDuration, formatTokens, formatWindow } from "./format.ts";
import { formatUsd } from "./keep-warm.ts";
import {
	cachedPathOutcome,
	wroteOnCachedPath,
	type ColdTrace,
	type CompactTrace,
	type TraceBilling,
	type TraceRecord,
	type TraceUsage,
	type Trigger,
	type WarmTrace,
} from "./trace.ts";
import { amountsText, costBeside, spentText as billedText, stopLabel } from "./warm-notice.ts";

const TRIGGER_LABELS: Record<Trigger, string> = {
	manual: "/compact",
	threshold: "auto-compaction",
	overflow: "overflow recovery",
	expiry: "compact before expiry",
	full: "compact when full",
};

function formatCost(cost: number): string {
	return `$${Number(cost.toPrecision(2))}`;
}

function cacheShare(usage: TraceUsage): string {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	const share = prompt > 0 ? cachedPercent(usage.cacheRead, prompt) : "0%";
	return `${share} of ${formatTokens(prompt)} from cache, ${formatTokens(usage.output)} out`;
}

/** A call's estimated cost, as the texts say it. */
export const costText = (usage: TraceUsage): string => (usage.costUnknown ? "cost unknown" : formatCost(usage.cost));

/** A compaction's cost: money only where the route bills per use; on a plan, its quota; else no amount. */
const spentText = (usage: TraceUsage, billing: TraceBilling | undefined): string =>
	billedText(costText(usage), billing);

/**
 * A fallback summary's cost, as its requests recorded it: a cost is shown as that cost (also through a route announced
 * as a subscription); none, on a subscription login, is the subscription's.
 */
function coldCostText(usage: TraceUsage, via: ColdTrace["via"]): string {
	if (usage.costUnknown) return "cost unknown";
	if (usage.cost > 0) return formatCost(usage.cost);
	return via === "sub" ? "on a subscription" : "no price";
}

function budgetText(budget: NonNullable<WarmTrace["budget"]>, billing: TraceBilling | undefined): string {
	if (budget.unit === "refreshes") return `${budget.spent} of at most ${budget.limit} refreshes (no prices)`;
	if (budget.unit === "usd")
		return billedText(`${formatUsd(budget.spent)} of ${formatUsd(budget.limit)} (one cache miss) spent`, billing);
	return amountsText(budget, billing);
}

/** A cost against Pi's: "40% less", "about the same", "30% more", "2.5× as much". */
function deltaText(ratio: number): string {
	if (ratio <= 0.95) return `${Math.round(100 * (1 - ratio))}% less`;
	if (ratio < 1.05) return "about the same";
	if (ratio < 2) return `${Math.round(100 * (ratio - 1))}% more`;
	return `${ratio.toFixed(1)}× as much`;
}

/**
 * The line under a summary the cached path wrote, whatever it read from the cache: against Pi's compaction. In money
 * only where the route bills per use; on a plan, or where the billing is not known, in the tokens not read from the
 * cache, saying which. A summary the fallback model wrote has none: its own cost is on its line.
 */
export function comparison(record: CompactTrace): { text: string; ratio: number } | undefined {
	const { piEstimate, response, billing } = record;
	if (!wroteOnCachedPath(record.outcome) || !piEstimate || !response) return undefined;
	const { usage } = response;
	const priced = billing === "per_use" && piEstimate.cost > 0 && !usage.costUnknown;
	const ratio = priced ? usage.cost / piEstimate.cost : (usage.input + usage.cacheWrite) / piEstimate.input;
	const delta = deltaText(ratio);
	const quota = billing === "per_use" ? "" : `; ${billedText("", billing)}`;
	const text = priced
		? `vs Pi's compaction: ${delta}, ${formatCost(usage.cost)} instead of ~${formatCost(piEstimate.cost)} (it sends ~${formatTokens(piEstimate.input)} tokens, none from cache)`
		: `vs Pi's compaction: ${delta}, ${formatTokens(usage.input + usage.cacheWrite)} tokens not from cache instead of ~${formatTokens(piEstimate.input)}${quota}`;
	return { text, ratio };
}

export function describeTrace(record: TraceRecord): string {
	const time = new Date(record.at).toLocaleTimeString([], {
		hourCycle: "h23",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	switch (record.event) {
		case "compact": {
			const what = TRIGGER_LABELS[record.trigger];
			if (wroteOnCachedPath(record.outcome) && record.response) {
				const { usage, seconds, summaryChars } = record.response;
				const took = `${seconds.toFixed(1)}s, summary ${summaryChars} chars`;
				// By the answer's usage, so that a record written before the outcomes were told apart reads as it was.
				const outcome = cachedPathOutcome(usage);
				if (outcome === "cached") return `${time} ${what}: cached, ${cacheShare(usage)}, ${took}`;
				if (outcome === "unreported")
					return `${time} ${what}: sent on the cached request, but its answer reported no usage, so whether it read from the cache is not known, ${took}`;
				const prompt = formatTokens(usage.input + usage.cacheWrite);
				return `${time} ${what}: sent on the cached request, but it read nothing from the cache (${prompt} in, ${formatTokens(usage.output)} out, ${spentText(usage, record.billing)}), ${took}`;
			}
			const cold = record.cold;
			if (record.outcome === "cold" && cold?.response) {
				const { usage, seconds, summaryChars } = cold.response;
				const cost = coldCostText(usage, cold.via);
				const sent = usage.input + usage.cacheRead + usage.cacheWrite;
				return `${time} ${what}: summary by ${cold.model}, ${record.reason}: ${formatTokens(sent)} in, ${formatTokens(usage.output)} out, ${cost}, ${seconds.toFixed(1)}s, summary ${summaryChars} chars`;
			}
			const then = record.outcome === "fallback" ? "Pi's compaction" : "cancelled";
			const usage = record.response?.usage;
			const spent =
				usage && usage.input + usage.cacheRead + usage.cacheWrite > 0
					? ` (the summary request used ${cacheShare(usage)}, ${spentText(usage, record.billing)})`
					: "";
			const fallbackNote =
				record.outcome === "fallback" && cold?.skipped
					? `; ${cold.model} did not write the summary: ${cold.skipped}`
					: "";
			return `${time} ${what}: ${then}, ${record.reason}${spent}${fallbackNote}`;
		}
		case "result": {
			if (record.by !== "pi") return `${time}   saved, ${formatTokens(record.tokensBefore)} tokens summarized`;
			const used = record.usage ? `: ${cacheShare(record.usage)}, ${spentText(record.usage, record.billing)}` : "";
			return `${time}   Pi's compaction saved${used}, summary ${record.summaryChars} chars`;
		}
		case "failed":
			return `${time} ${TRIGGER_LABELS[record.trigger]}: ${record.aborted ? "aborted" : (record.error ?? "failed")}`;
		case "expiry":
			return record.action === "compact"
				? `${time} cache expires in ${record.secondsLeft}s: compacting ${formatTokens(record.contextTokens ?? 0)} tokens`
				: `${time} cache expires in ${record.secondsLeft}s: not compacting, ${record.reason}`;
		case "warm": {
			const idle = record.idleMinutes === undefined ? "" : `, idle ${record.idleMinutes} min`;
			const cost = record.usage && costBeside(costText(record.usage), record.billing, record.budget !== undefined);
			const used = record.usage ? `: ${cacheShare(record.usage)}${cost ? `, ${cost}` : ""}` : "";
			const budget = record.budget ? `; ${budgetText(record.budget, record.billing)}` : "";
			const ended = record.stop ? `; keep-warm ended (${stopLabel(record.stop)})` : "";
			const leftToPi = record.leftToPi ? `; ${record.leftToPi}` : "";
			if (record.action === "warm") return `${time} kept the cache warm${idle}${used}${budget}${ended}`;
			if (record.action === "missed") {
				const stopped = ended || "; stopped until your next message";
				return `${time} keeping the cache warm missed the cache${idle}${used}${budget}${stopped}${leftToPi}`;
			}
			if (record.action === "failed")
				return `${time} keeping the cache warm failed: ${record.reason}${used}${budget}${ended}${leftToPi}`;
			if (record.action === "pi-stopped")
				return `${time} told Pi's own ${record.running ? "" : "idle "}warming to stop: ${record.reason}${budget}`;
			if (record.action === "declined") return `${time} keep-warm: stopped, ${record.reason}`;
			if (record.action === "left") return `${time} keep-warm: left to Pi's own warming, ${record.reason}`;
			if (record.action === "cancelled")
				return `${time} a refresh of the cache was cancelled: ${record.reason}${used}${budget}${ended}${leftToPi}`;
			if (record.stop)
				return `${time} cache expires in ${record.secondsLeft}s: keep-warm ended (${stopLabel(record.stop)}), ${record.reason}${budget}`;
			if (record.handedOver)
				return `${time} cache expires in ${record.secondsLeft}s: left to Pi's own warming from now, ${record.reason}`;
			return `${time} cache expires in ${record.secondsLeft}s: not keeping it warm, ${record.reason}`;
		}
		case "data": {
			const source =
				record.source &&
				{
					direct: "providers.dev",
					gateway: "the Provimux gateway",
					both: "providers.dev and the Provimux gateway",
				}[record.source];
			const label = source ? `${time} model data from ${source}` : `${time} model data`;
			if (record.action === "failed") return `${label}: failed, ${record.reason}`;
			if (record.models > 0)
				return `${label}: ${record.models} model${record.models === 1 ? "" : "s"} updated in models.json`;
			return `${label}: ${record.action === "updated" ? "updated" : "nothing to change"}`;
		}
		case "full": {
			const mark =
				record.tokens === undefined
					? `${record.percent}% (${formatTokens(record.threshold)})`
					: `the ${formatTokens(record.tokens)}-token cap`;
			const where = `context at ${formatTokens(record.contextTokens)}, past ${mark}`;
			return record.action === "compact"
				? `${time} ${where}: compacting`
				: `${time} ${where}: not compacting, ${record.reason}`;
		}
	}
}

const VIA_LABELS: Record<NonNullable<ColdTrace["via"]>, string> = {
	sub: "subscription",
	api: "API key",
	"sub or api": "subscription or API key",
};

export function traceDetails(record: CompactTrace): string[] {
	const lines: string[] = [];
	const { cache, lastRequest, request, response, mismatch, cold } = record;
	if (cache) {
		const lifetime =
			cache.lifetimeSeconds === undefined
				? "lifetime unknown"
				: `lifetime ${formatDuration(cache.lifetimeSeconds * 1000)} (${lifetimeSourceText(cache.source ?? "")})`;
		const left =
			cache.expiresInSeconds === undefined ? "" : `, ${formatDuration(cache.expiresInSeconds * 1000)} left`;
		lines.push(`cache: ${lifetime}${left}`);
	}
	if (lastRequest) {
		const sent = lastRequest.promptTokens ? `, ${formatTokens(lastRequest.promptTokens)} prompt tokens` : "";
		lines.push(
			`last request: ${formatDuration(lastRequest.secondsAgo * 1000)} ago, ${lastRequest.messages} messages${sent}, ${lastRequest.newMessages} new since`,
		);
	}
	if (request) {
		const extras = [
			request.toolChoiceNone ? "tool_choice none" : "",
			request.bridgeFork ? "Claude Code fork" : "",
		].filter(Boolean);
		lines.push(`request: thinking ${request.thinking}${extras.map((extra) => `, ${extra}`).join("")}`);
	}
	if (response?.error) lines.push(`error: ${response.error}`);
	if (mismatch?.captured !== undefined)
		lines.push(`last request had: ${mismatch.captured}`, `summary request had: ${mismatch.rebuilt ?? "(nothing)"}`);
	if (cold) {
		// The cost line's rule: a cost recorded is an API key's, also on a route announced as a subscription.
		const shown = cold.via !== undefined && (cold.response?.usage.cost ?? 0) > 0 ? "api" : cold.via;
		const via = shown === undefined ? "" : ` (${VIA_LABELS[shown]})`;
		const ofWindow = cold.window ? ` of a ${formatWindow(cold.window)} window` : "";
		const size = cold.needTokens === undefined ? "" : `, about ${formatTokens(cold.needTokens)} tokens${ofWindow}`;
		const parts = [
			`fallback model: ${cold.model}${via}`,
			...(cold.thinking === undefined ? [] : [`thinking ${cold.thinking}`]),
		];
		const requests = cold.requests === undefined ? "" : `, ${cold.requests} request${cold.requests === 1 ? "" : "s"}`;
		lines.push(`${parts.join(", ")}${size}${requests}`);
	}
	return lines;
}
