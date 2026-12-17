// What keeping warm says in the transcript: a `warm` record's notice, and why warming ended, in a few words.
import { formatTokens } from "./format.ts";
import { formatUsd } from "./keep-warm.ts";
import type { TraceUsage, WarmStop, WarmTrace } from "./trace.ts";

/** A budget record's amounts: "2 of 23 refreshes, $0.08 spent (estimated at providers.dev's published prices), a miss costs $0.96". */
export function amountsText(budget: NonNullable<WarmTrace["budget"]>): string {
	if (budget.unit === "count") {
		const spent =
			budget.spent === null
				? "cost unknown (a refresh reported no usage, or a price it needs is not published)"
				: `${formatUsd(budget.spent)} spent (estimated at providers.dev's published prices)`;
		return `${budget.refreshes} of ${budget.limit} refreshes, ${spent}, a miss costs ${formatUsd(budget.missCost)}`;
	}
	if (budget.unit === "usd") return `${formatUsd(budget.spent)} spent, a miss costs ${formatUsd(budget.limit)}`;
	return `${budget.spent} of ${budget.limit} refreshes`;
}

/** Why keeping warm ended, in a few words; `limit` names the time limit when it is known ("2 h limit"). */
export function stopLabel(stop: WarmStop, limit?: string): string {
	switch (stop) {
		case "budget":
			return "budget reached";
		case "limit":
			return limit ? `${limit} limit` : "time limit";
		case "missed":
			return "a refresh missed the cache";
		case "failed":
			return "a refresh failed";
		case "unable":
			return "the request can't be re-sent";
		case "unknown":
			return "a refresh reported no usage";
		case "stopped":
			return "stopped by /cache-keeper-stop";
	}
}

/** The reason a switch-off ends a period's warming with: its notice is worded by it. */
export const SWITCHED_OFF = "keep-warm was turned off";

/** What a record says in the transcript. */
export interface Notice {
	readonly level: "info" | "warning";
	readonly text: string;
}

const UNTIL_NEXT = "Stopped until your next message.";

/** A refresh's cost as the notices say it: in dollars, or unknown. */
const refreshCost = (usage: TraceUsage): string => (usage.costUnknown ? "cost unknown" : formatUsd(usage.cost));

/**
 * What a `warm` record says in the transcript, or nothing: each event the extension meets while keeping warm, worded
 * from the record alone (docs/keep-warm.md). `limit` names the time limit, as for `stopLabel`. A record
 * whose `stop` is "stopped" says nothing (the stop's own notice has said it), nor does a `skip` that has neither an end,
 * a `hold` nor `handedOver`.
 */
export function noticeOf(record: WarmTrace, limit?: string): Notice | undefined {
	const info = (text: string): Notice => ({ level: "info", text });
	const warning = (text: string): Notice => ({ level: "warning", text });
	const { budget, usage, reason = "" } = record;
	const amounts = budget ? amountsText(budget) : undefined;
	const tail = amounts ? `; ${amounts}` : "";
	const prompt = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
	const readPercent = usage && prompt > 0 ? Math.floor((100 * usage.cacheRead) / prompt) : undefined;
	const read = readPercent === undefined ? undefined : `${readPercent}% of ${formatTokens(prompt)} from the cache`;
	// The cost, for a model with prices only.
	const priced = budget?.unit === "usd" || budget?.unit === "count";
	const cost = usage && priced ? refreshCost(usage) : undefined;
	const commaCost = cost ? `, ${cost}` : "";
	const colonCost = cost ? `: ${cost}` : "";
	const refreshNumber = record.refresh === undefined ? "" : ` ${record.refresh}`;
	const refreshNote = record.refresh === undefined ? "" : ` (refresh ${record.refresh})`;
	const warmedBy = record.refresh === undefined ? "pi-cache-keeper" : `pi-cache-keeper, refresh ${record.refresh}`;
	const warmed = () => `Cache warmed (${warmedBy}): ${read ?? "what it read is unknown"}${commaCost}${tail}`;
	const readOnly = () => `read only ${read}${colonCost}`;
	const handed = (text: string) => (record.handedOver === "let go" ? info(text) : warning(text));
	switch (record.action) {
		case "declined":
			return warning(`Keep-warm stopped for this idle period (Pi's own warming is told to stop): ${reason}`);
		case "left":
			return info(`Keep-warm: this session is left to Pi's own warming: ${reason}`);
		case "pi-stopped":
			return info(`Told Pi's own ${record.running ? "" : "idle "}warming to stop: ${reason}`);
		case "warm": {
			if (record.stop === "unknown" || !read)
				return warning(
					`Keeping the cache warm: refresh${refreshNumber} reported no usage, so what it cost is unknown${tail}. ${UNTIL_NEXT}`,
				);
			if (record.stop === "budget" || record.stop === "limit")
				return info(`${warmed()}. Keep-warm ended until your next message (${stopLabel(record.stop, limit)}).`);
			if (record.handedOver)
				return handed(`${warmed()}. Keep-warm ended, and this idle period is left to Pi's own warming: ${reason}.`);
			if (record.stop === "unable")
				return warning(`${warmed()}. Keep-warm ended until your next message: ${reason}.`);
			return info(warmed());
		}
		case "missed": {
			const missed = read ? `read only ${read}` : "missed the cache";
			return warning(
				`Keeping the cache warm ${missed}, so it wrote the context again${colonCost}${tail}. ${UNTIL_NEXT}`,
			);
		}
		case "failed": {
			if (record.verdict === "hit") return info(`${warmed()}. The request then failed: ${reason}`);
			if (record.refresh === undefined)
				return warning(
					`pi-cache-keeper could not keep the cache warm: ${reason} (nothing was sent)${tail}. ${UNTIL_NEXT}`,
				);
			const hadRead = record.verdict === "miss" && read ? ` It had ${readOnly()}.` : "";
			return warning(`pi-cache-keeper could not keep the cache warm: ${reason}${tail}. ${UNTIL_NEXT}${hadRead}`);
		}
		case "cancelled":
			if (record.verdict === "hit")
				return info(`${warmed()}. It was then cancelled by a new request or a change of session.`);
			if (record.verdict === "miss" && read)
				return warning(
					`The cache refresh on its way${refreshNote} was cancelled by a new request; it had ${readOnly()}${tail}`,
				);
			return info(
				`The cache refresh on its way${refreshNote} was cancelled by a new request or a change of session; it stays counted${amounts ? `: ${amounts}` : ""}`,
			);
		case "skip":
			switch (record.stop) {
				case "stopped":
					return undefined;
				case "budget":
				case "limit":
					return info(
						`Keep-warm ended until your next message (${stopLabel(record.stop, limit)}): ${reason}${tail}`,
					);
				case "unable":
					if (reason === SWITCHED_OFF) return info(`Keep-warm ended for this idle period: ${reason}${tail}`);
					if (record.handedOver)
						return handed(`Keep-warm ended, and this idle period is left to Pi's own warming: ${reason}${tail}`);
					return warning(
						`Keep-warm ended until your next message (the request can't be re-sent): ${reason}${tail}`,
					);
				case "failed":
					return warning(
						`pi-cache-keeper could not keep the cache warm: ${reason} (nothing was sent)${tail}. ${UNTIL_NEXT}`,
					);
				case undefined:
					break;
				default:
					return warning(
						`Keep-warm ended until your next message (${stopLabel(record.stop, limit)}): ${reason}${tail}`,
					);
			}
			if (record.hold === "busy")
				return info(
					"Cache refresh held back: Pi is busy or has queued messages; tried again until the last safe moment.",
				);
			if (record.hold === "settling")
				return info(
					"Cache refresh held back: an earlier refresh of this model has not settled yet, and it may have missed the cache; tried again until the last safe moment.",
				);
			if (record.hold === "late") {
				return warning(
					`The cache was not refreshed: too late, less than half the warm lead was left before it expires (the computer slept, or Pi was busy until then). It expires in ${Math.max(0, record.secondsLeft)}s.`,
				);
			}
			if (record.handedOver) return handed(`This idle period is left to Pi's own warming from now: ${reason}`);
			return undefined;
	}
}
