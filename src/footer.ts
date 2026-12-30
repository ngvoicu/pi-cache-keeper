import { fitParts, SEPARATOR, type Form, type Part, type Segment, type Tone } from "./footer-fit.ts";
import {
	FOOTER_ID_COLUMNS,
	NOTE_ID_COLUMNS,
	outsideText,
	SERVED_NAMED,
	servedText,
	type Countdown,
	type FooterView,
	type KeepWarmView,
	type LifetimesView,
	type LifetimeValue,
	type PriceView,
	type SentView,
	type ServedView,
	type Tier,
	type WarmGoal,
} from "./footer-view.ts";
import { formatCacheStatus, formatRemaining } from "./format.ts";
import { tokenCount, type Via } from "./models-overrides.ts";
import type { WarmStop } from "./trace.ts";
import { stopLabel } from "./warm-notice.ts";

/**
 * The extension's line in Pi's footer: the cache countdown, then what has gone wrong or where the extension stepped
 * back, then the values in use (the cache lifetimes, what the last request asked for, the price), as one status.
 *
 * Every piece has a wide and one or two narrower renderings and a priority. The line is fitted to the terminal's width:
 * the least important pieces are narrowed first, then dropped, then whatever room is left goes back to the most
 * important ones. Errors sit right after the countdown and are dropped last, so a footer that Pi or powerline-footer
 * cuts at the right still shows them.
 */

/** The countdown turns to the warning colour for its last 30 seconds. */
export const WARNING_MS = 30_000;
/** The narrowest rendering of an error: the mark alone, so an error is never dropped while a value is still shown. */
const ALERT = "⚠";

/**
 * What is kept longest: errors, the countdown (never dropped, but its wording goes before an error's detail), then the
 * values in use, then what explains them.
 */
const PRIORITY = {
	warmAlert: 95,
	countdownAlert: 93,
	countdown: 90,
	served: 85,
	dataAlert: 80,
	sentConflict: 75,
	warmNote: 60,
	warmGoal: 42,
	inUse: 55,
	price: 50,
	offline: 45,
	other: 40,
	sent: 30,
	noEntry: 20,
} as const;

const segment = (text: string, tone?: Tone): Segment => (tone ? { text, tone } : { text });
/** A part whose renderings are each one piece of text in one tone. */
const plainPart = (priority: number, texts: string[], tone?: Tone, keep = false): Part => ({
	forms: texts.map((text) => [segment(text, tone)]),
	priority,
	...(keep ? { keep } : {}),
	...(texts.at(-1) === ALERT ? { lastResort: true } : {}),
});

/** "5m", "1h", "150s": the countdown's units, in every rendering, so one line never mixes "1 h" and "1h". */
export function lifetimeText(seconds: number): string {
	const whole = Math.round(seconds);
	// 0 is a value providers.dev publishes: no cache to rely on.
	if (whole === 0) return "0s";
	if (whole % 3600 === 0) return `${whole / 3600}h`;
	if (whole % 60 === 0) return `${whole / 60}m`;
	return `${whole}s`;
}
/** A price per million tokens: "$5", "$0.25", "$37.5". */
const usd = (amount: number) => `$${amount >= 100 ? Math.round(amount) : Number(amount.toPrecision(3))}`;

/** How old the saved data is: "40m", "26h", "3d". */
function ageText(ms: number): string {
	if (ms < 2 * 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))}m`;
	if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)}h`;
	return `${Math.round(ms / 86_400_000)}d`;
}

// ------------------------------------------------------------------------------------------------------ the parts

function countdownPart(countdown: Countdown): Part {
	switch (countdown.state) {
		case "warm": {
			const tone = countdown.ms <= WARNING_MS ? "warning" : undefined;
			return plainPart(
				PRIORITY.countdown,
				[formatCacheStatus(countdown.ms), `warm ${formatRemaining(countdown.ms)}`],
				tone,
				true,
			);
		}
		case "cold":
			return plainPart(PRIORITY.countdown, [formatCacheStatus(0), "cold: full price", "cold"], "dim", true);
		case "running":
			return plainPart(PRIORITY.countdown, ["cache in use", "in use"], "dim", true);
		case "refreshing":
			return plainPart(PRIORITY.countdown, ["cache warm · refreshing", "refreshing"], undefined, true);
	}
}

const ENDED_SHORT: Record<WarmStop, (limit: string) => string> = {
	budget: () => "budget",
	limit: (limit) => `${limit} limit`,
	missed: () => "a refresh missed",
	failed: () => "a refresh failed",
	unable: () => "can't re-send",
	unknown: () => "cost unknown",
	billing: () => "billing changed",
	// Never shown: a stopped period's footer says the stop in its own part, in this one's place.
	stopped: () => "stopped",
};
const ENDED_TINY: Partial<Record<WarmStop, string>> = {
	missed: "keep-warm missed",
	failed: "keep-warm failed",
	unable: "keep-warm stopped",
	unknown: "keep-warm stopped",
	billing: "keep-warm stopped",
};

function keepWarmPart(view: KeepWarmView): Part {
	if ("fallback" in view) {
		return plainPart(
			PRIORITY.warmAlert,
			[
				"⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)",
				"⚠ keep-warm: Pi's after 2 without a hit",
				"⚠ keep-warm: Pi's",
				ALERT,
			],
			"warning",
		);
	}
	if ("ended" in view) {
		const { stop, limit, amounts } = view.ended;
		const wide = `keep-warm ended (${stopLabel(stop, limit)}): ${amounts}`;
		const mid = `keep-warm ended: ${ENDED_SHORT[stop](limit)}`;
		const tiny = ENDED_TINY[stop];
		// The budget and the time limit are the rule at work; the others are something gone wrong.
		return tiny
			? plainPart(PRIORITY.warmAlert, [`⚠ ${wide}`, `⚠ ${mid}`, `⚠ ${tiny}`, ALERT], "warning")
			: plainPart(PRIORITY.warmNote, [wide, mid], "muted");
	}
	if ("stopped" in view)
		return plainPart(PRIORITY.warmNote, [`keep-warm: stopped (${view.stopped})`, "keep-warm: stopped"], "muted");
	if ("leftToPi" in view)
		return plainPart(PRIORITY.warmNote, [`keep-warm: Pi's (${view.leftToPi})`, "keep-warm: Pi's"], "muted");
	if ("goal" in view) return goalPart(view.goal, true);
	return plainPart(PRIORITY.warmNote, ["keep-warm: from your next message", "keep-warm: next message"], "muted");
}

/** The keep-warm limit as the line writes times: "30m", "2h", "1h30m". */
function goalText(minutes: number): string {
	if (minutes < 60) return `${minutes}m`;
	if (minutes % 60 === 0) return `${minutes / 60}h`;
	return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}
/** A clock time, "16:40", or "tomorrow 09:10": never a duration, so it is not read as the cache's time left. */
export const clockText = (ms: number) => {
	const at = new Date(ms);
	const time = at.toTimeString().slice(0, 5);
	return at.toDateString() === new Date(Date.now()).toDateString() ? time : `tomorrow ${time}`;
};

/**
 * The goal. Where the period is kept warm (`active`: a warm cache, not run out), until when and the budget spent;
 * otherwise only the setting, so it never reads as a goal being met.
 */
function goalPart(goal: WarmGoal, active: boolean): Part {
	const setting = `keep-warm ${goalText(goal.minutes)}`;
	if (!active || goal.until === undefined || goal.until <= Date.now())
		return plainPart(PRIORITY.warmGoal, [setting], "muted");
	const until = `until ${clockText(goal.until)}`;
	const budget = goal.budget;
	const wide = budget ? spentText(budget) : undefined;
	const mid = budget ? `${budget.spent}/${budget.of}` : undefined;
	return plainPart(
		PRIORITY.warmGoal,
		[
			`${setting} ${until}${wide ? `, ${wide}` : ""}`,
			`keep-warm ${until}${mid ? `, ${mid}` : ""}`,
			`keep-warm ${until}`,
		],
		"muted",
	);
}

/** The goal's budget, wide: "3 of 23 refreshes", or what was spent of what one cache miss costs. */
function spentText(budget: NonNullable<WarmGoal["budget"]>): string {
	if (budget.refreshes) return `${budget.spent} of ${budget.of} refreshes`;
	return `${budget.spent} spent of ${budget.of}`;
}

/** Whether a lifetime above 0 rests on an imported source nobody checked (models.dev, pi.dev): "(imported)", wide. */
const importedValue = (value: LifetimeValue) => value.imported === true && (value.seconds ?? 0) > 0;
/** A known lifetime as the line writes it: "30m", "~30m" where it is best effort (never an imported one). */
const lifetimeValueText = (value: LifetimeValue) =>
	`${value.approx && !importedValue(value) ? "~" : ""}${lifetimeText(value.seconds as number)}`;

/**
 * The cache lifetimes, one part where the pair says one thing (no cache; both unknown; a short tier alone, with a
 * lifetime or with none safe), else one part per tier, the tier in use first. "~" marks a measured best-effort lifetime
 * in every rendering; "(imported)", wide only, one that rests on models.dev or pi.dev, which nobody checked (never "~").
 */
function lifetimeParts(view: LifetimesView): Part[] {
	const { short, long } = view;
	const one = (forms: string[]) => [plainPart(PRIORITY.inUse, forms, "muted")];
	if (short.state === "none") return one(["no cache"]);
	if (short.seconds === undefined && long.seconds === undefined) {
		const forms =
			view.unknownWhy === "gateway"
				? ["cache lifetime unknown: the gateway may change it", "cache lifetime unknown"]
				: ["cache lifetime unknown"];
		return one([...forms, "lifetime unknown", "lifetime –"]);
	}
	if (long.state === "absent" && short.seconds !== undefined && short.seconds > 0) {
		const text = lifetimeValueText(short);
		return one([...(importedValue(short) ? [`cache ${text} (imported)`] : []), `cache ${text}`, text]);
	}
	if (long.state === "absent" && short.seconds === 0) {
		const counted = short.hits !== undefined && short.checks !== undefined;
		const counts = counted ? [`no safe cache lifetime · hit ${short.hits}/${short.checks}`] : [];
		return one([...counts, "no safe cache lifetime", "no safe lifetime"]);
	}
	const tierPart = (tier: Tier, value: LifetimeValue, inUse: boolean): Part => {
		const forms = [false, true].map((narrow): Form => {
			const known = value.seconds !== undefined;
			const unknownText = narrow ? "–" : "unknown";
			const text = !known ? unknownText : value.seconds === 0 ? "no safe lifetime" : lifetimeValueText(value);
			const base: Tone | undefined = inUse ? undefined : "dim";
			const form: Form = [segment(`${tier} `, base), segment(text, known ? base : "dim")];
			const notes = narrow ? [] : [...(inUse ? ["in use"] : []), ...(importedValue(value) ? ["imported"] : [])];
			if (notes.length > 0) form.push(segment(` (${notes.join(", ")})`, "dim"));
			return form;
		});
		const [wideForm, narrowForm] = forms;
		const formText = (form: Form) => form.map((piece) => piece.text).join("");
		const sameText = formText(wideForm) === formText(narrowForm);
		return { forms: sameText ? [wideForm] : forms, priority: inUse ? PRIORITY.inUse : PRIORITY.other };
	};
	// The tier in use first; without one (Claude Code picks it), short then long.
	if (!view.inUse)
		return [tierPart("short", short, false), tierPart("long", long, false)].map((part, index) => ({
			...part,
			priority: index === 0 ? PRIORITY.inUse : PRIORITY.other,
		}));
	const other: Tier = view.inUse === "long" ? "short" : "long";
	return [tierPart(view.inUse, view[view.inUse], true), tierPart(other, view[other], false)];
}

function sentPart(view: SentView): Part {
	const text = (narrow: boolean) => {
		if (view.what === "none") return narrow ? "default" : "default cache";
		if (view.what === "unreadable") return narrow ? "unreadable" : "a cache marker it can't read";
		return [...view.what.lifetimes.map((ms) => lifetimeText(ms / 1000)), ...view.what.tiers].join(
			narrow ? "+" : " + ",
		);
	};
	if (view.conflict)
		return plainPart(PRIORITY.sentConflict, [`⚠ sent ${text(false)}`, `⚠ sent ${text(true)}`, ALERT], "warning");
	if (view.retention)
		return plainPart(
			PRIORITY.sent,
			[`sent ${text(false)} (retention ${view.retention})`, `sent ${text(true)}`],
			"muted",
		);
	return plainPart(PRIORITY.sent, [`sent ${text(false)}`, `sent ${text(true)}`], "dim");
}

function pricePart(view: PriceView): Part {
	const lead = view.via ? `${view.via} ` : "";
	const comma = view.via ? `${view.via}, ` : "";
	const narrowVia = view.via === "sub or api" ? "sub/api" : view.via;
	const narrowLead = narrowVia ? `${narrowVia} ` : "";
	// Row 10: no per-token price (billing not applicable), whatever rates there are.
	if (view.billing === "not_applicable")
		return view.via
			? plainPart(PRIORITY.price, [`${view.via}, no per-token price`, view.via], "muted")
			: plainPart(PRIORITY.price, ["no per-token price"], "muted");
	if (view.rates) {
		const { input, output, above } = view.rates;
		const amounts = `${usd(input)}/${usd(output)}`;
		const per = ` per M${above === undefined ? "" : ` above ${tokenCount(above)}`}`;
		// A reference price: what a subscription is counted at, the API list price of `priceFrom`, not billed per token.
		if (view.billing === "reference") {
			const forms: Form[] = [
				[segment(`${comma}counted at ${amounts}`, "muted"), segment(per, "dim")],
				[segment(`${comma}counted ${amounts}`, "muted")],
			];
			if (view.via) forms.push([segment(view.via, "muted")]);
			return { forms, priority: PRIORITY.price };
		}
		// Rates whose billing providers.dev has not established: shown as listed, and said so.
		if (view.billing === "unknown" || view.billing === null) {
			return {
				forms: [
					[segment(`${lead}${amounts}`), segment(per, "dim"), segment(", billing not established", "dim")],
					[segment(`${narrowLead}${amounts}`), segment(" ?", "dim")],
				],
				priority: PRIORITY.price,
			};
		}
		const wide: Form = [segment(`${lead}${amounts}`), segment(per, "dim")];
		return { forms: [wide, [segment(`${narrowLead}${amounts}`)]], priority: PRIORITY.price };
	}
	return {
		forms: [
			[segment(comma), segment("price unknown", "dim")],
			[segment(narrowLead), segment("$–", "dim")],
		],
		priority: PRIORITY.price,
	};
}

/** Unnamed, narrow: "⚠ API key answered". */
const SERVED_NARROW: Record<Via, string> = { api: "API key", sub: "login", "sub or api": "other account" };

/** What answered, narrow: "⚠ devin login", "⚠ by devin" (the kind not reported); unnamed "⚠ login answered". */
function servedNarrowText(view: ServedView): string {
	if (!view.by) return `⚠ ${SERVED_NARROW[view.via]} answered`;
	const kind = SERVED_NAMED[view.via];
	return kind ? `⚠ ${view.by} ${kind}` : `⚠ by ${view.by}`;
}

/** "⚠ answered by devin (login)", narrow "⚠ devin login"; unnamed "⚠ answered by a login", narrow "⚠ login answered". */
function servedPart(view: ServedView): Part {
	return plainPart(PRIORITY.served, [`⚠ answered by ${servedText(view)}`, servedNarrowText(view), ALERT], "warning");
}

/** The line's parts, in reading order. */
export function footerParts(view: FooterView): Part[] {
	const parts: Part[] = [];
	const { data } = view;
	// A cold cache says nothing where the tier in use has no lifetime to rely on (none safe, or no cache): every message
	// is full price. Warm, in use and refreshing rest on what an answer reported, and are shown.
	const inUse = view.lifetimes?.[view.lifetimes.inUse ?? "short"];
	const noLifetime = inUse !== undefined && (inUse.seconds === 0 || inUse.state === "none");
	const countdown = view.countdown?.state === "cold" && noLifetime ? undefined : view.countdown;
	if (countdown) parts.push(countdownPart(countdown));
	// Only beside a countdown that says how long the cache lasts.
	if (view.countdownTier && (countdown?.state === "warm" || countdown?.state === "cold")) {
		parts.push(
			plainPart(
				PRIORITY.countdownAlert,
				[`⚠ countdown on another model's ${view.countdownTier} tier`, "⚠ countdown: other model", ALERT],
				"warning",
			),
		);
	}
	const warm = view.keepWarm ? keepWarmPart(view.keepWarm) : undefined;
	if (warm && warm.priority === PRIORITY.warmAlert) parts.push(warm);
	if (data?.served) parts.push(servedPart(data.served));
	if (data?.bridgeMismatch !== undefined) {
		const wide =
			typeof data.bridgeMismatch === "number"
				? `⚠ pi-provimux bridge v${data.bridgeMismatch} (update pi-provimux & restart Pi)`
				: "⚠ pi-provimux bridge mismatch (update & restart Pi)";
		parts.push(plainPart(PRIORITY.dataAlert, [wide, "⚠ update pi-provimux", ALERT], "warning"));
	}
	const source = data?.gateway ? "Provimux gateway" : "providers.dev";
	if (data?.fetch === "failed")
		parts.push(
			plainPart(PRIORITY.dataAlert, [`⚠ ${source}: no data, fetch failed`, `⚠ ${source} failed`, ALERT], "warning"),
		);
	if (data?.staleMs !== undefined) {
		parts.push(
			plainPart(
				PRIORITY.dataAlert,
				[
					`⚠ ${data.gateway ? "Provimux" : source} refresh failed: data ${ageText(data.staleMs)} old`,
					`⚠ data ${ageText(data.staleMs)} old`,
					ALERT,
				],
				"warning",
			),
		);
	}
	// The goal says how far the period stands only beside a warm cache: not while a request runs or once it is cold.
	const kept = countdown?.state === "warm" || countdown?.state === "refreshing";
	if (view.stopped)
		parts.push(plainPart(PRIORITY.warmNote, ["warming stopped until your next message", "warming stopped"], "muted"));
	else if (view.keepWarm && "goal" in view.keepWarm && !kept) parts.push(goalPart(view.keepWarm.goal, false));
	else if (warm && warm.priority !== PRIORITY.warmAlert) parts.push(warm);
	if (view.lifetimes) parts.push(...lifetimeParts(view.lifetimes));
	if (view.sent) parts.push(sentPart(view.sent));
	if (view.price) parts.push(pricePart(view.price));
	if (data?.fetch === "offline")
		parts.push(plainPart(PRIORITY.offline, [`${source}: no data (PI_OFFLINE)`, "PI_OFFLINE"], "muted"));
	if (data?.noData) {
		const named = data.noData.filter((entry): entry is string => entry !== null);
		const wide =
			named.length === 0
				? "no data: no providers.dev entry named"
				: `providers.dev: no data for ${named.map((entry) => outsideText(entry, NOTE_ID_COLUMNS)).join(" or ")}`;
		const narrow = named.length === 1 ? `no data for ${outsideText(named[0], FOOTER_ID_COLUMNS)}` : "no data";
		parts.push(plainPart(PRIORITY.noEntry, [wide, narrow, "no data"], "dim"));
	} else if (data?.noEntry) parts.push(plainPart(PRIORITY.noEntry, ["providers.dev: no data for this model"], "dim"));
	return parts;
}

/** The footer text, fitted to `width` columns; `paint` colours a segment in its tone. Undefined when there is nothing to show. */
export function formatFooter(
	view: FooterView,
	width = Number.POSITIVE_INFINITY,
	paint: (text: string, tone: Tone) => string = (text) => text,
): string | undefined {
	const parts = footerParts(view);
	if (parts.length === 0) return undefined;
	const chosen = fitParts(parts, width);
	const painted = (form: Form) =>
		form.map((piece) => (piece.tone ? paint(piece.text, piece.tone) : piece.text)).join("");
	const shown = parts.flatMap((part, index) => {
		const form = chosen[index];
		return form === undefined ? [] : [painted(part.forms[form])];
	});
	return shown.join(SEPARATOR);
}
