import { evaluateReading } from "./evaluate.ts";
import { structuralKey } from "./guards.ts";
import { forecastClaudeBlock } from "./observe.ts";
import { combineEvidence } from "./profile-evidence.ts";
import { match, normalizeFacts, type RawFacts } from "./select.ts";
import type {
	AccountForecast,
	ClaudeBlock,
	EvalResult,
	Reading,
	ReadingsCatalog,
	Ref,
	RequestFacts,
	RouteAccount,
	RouteEstimate,
} from "./types.ts";

/** One entry an account may answer with, evaluated for this request; every field `null` when nothing is known. */
type Candidate = {
	ref: Ref | null;
	evaluation: EvalResult | null;
	reading: Reading | null;
	tiers: string[] | null;
	order: number;
};
export type CombineRouteOptions = { facts: RawFacts; client?: string | null; claudeBlock?: ClaudeBlock };

/** Orders strings by Unicode code point rather than by UTF-16 unit. */
export function compareCodePoints(left: string, right: string): number {
	let leftIndex = 0;
	let rightIndex = 0;
	for (;;) {
		if (leftIndex >= left.length || rightIndex >= right.length) {
			return left.length - leftIndex - (right.length - rightIndex);
		}
		const leftPoint = left.codePointAt(leftIndex)!;
		const rightPoint = right.codePointAt(rightIndex)!;
		if (leftPoint !== rightPoint) return leftPoint - rightPoint;
		leftIndex += leftPoint > 0xffff ? 2 : 1;
		rightIndex += rightPoint > 0xffff ? 2 : 1;
	}
}

/** The smallest value, or `null` when there is none or any is unknown. */
function smallest(values: readonly (number | null)[]): number | null {
	if (values.length === 0 || values.some((value) => value === null)) return null;
	return Math.min(...(values as number[]));
}

/** The value all agree on, or `null` when any is unknown or two differ. */
function agreed<Value>(values: readonly (Value | null)[]): Value | null {
	const first = values[0];
	if (first == null) return null;
	const firstKey = structuralKey(first);
	return values.every((value) => value !== null && structuralKey(value) === firstKey) ? first : null;
}

/** What every list holds; `null` when any list is unknown or they share nothing, though all empty stays empty. */
function intersect(lists: readonly (readonly string[] | null)[]): string[] | null {
	const [first, ...rest] = lists;
	if (!first || rest.some((list) => list === null)) return null;
	const others = rest as (readonly string[])[];
	if (first.length === 0 && others.every((list) => list.length === 0)) return [];
	const shared = [...new Set(first)].filter((value) => others.every((list) => list.includes(value)));
	return shared.length > 0 ? shared : null;
}

/** The service tiers a reading offers this request: none when unsupported, `null` when not known. */
function tiersOf(reading: Reading, facts: RequestFacts): string[] | null {
	const control = reading.controls.service_tier;
	if (control.support === "unsupported") return [];
	if (control.support !== "supported" || control.options === null) return null;
	const offered = control.options.filter((option) => match(option.when, facts) === true).map((option) => option.value);
	return [...new Set(offered)].sort();
}

/** The entries a forecast names: those that answered, else the one expected, else none. */
function forecastEntries(forecast: AccountForecast | null): Ref[] {
	if (!forecast) return [];
	if (forecast.answered.length > 0) return [...new Set(forecast.answered)];
	if (forecast.expected !== null) return [forecast.expected];
	return [];
}

/** The request as this account will send it, and whether its cache settings can be known. */
function accountRequest(
	facts: RawFacts,
	forecast: AccountForecast,
	claudeBlock: ClaudeBlock | undefined,
): { facts: Record<string, unknown>; unknownCache: boolean } {
	const sent: Record<string, unknown> = { ...facts, billing_mode: forecast.billing_mode ?? undefined };
	if (sent.api === "messages" && claudeBlock) {
		const block = forecastClaudeBlock(forecast, claudeBlock);
		if (!block.unknown_rewrite && block.cache_hint !== undefined) sent.cache_hint = block.cache_hint;
		return { facts: sent, unknownCache: block.unknown_rewrite };
	}
	if (forecast.adds === null) return { facts: sent, unknownCache: true };
	const added = forecast.adds["cache.retention"];
	if (added && (sent.cache_hint == null || sent.cache_hint === "none")) sent.cache_hint = added;
	return { facts: sent, unknownCache: false };
}

/** Every entry each account may answer with; an account or entry nothing is known of counts as one unknown. */
function candidatesOf(
	catalog: ReadingsCatalog,
	accounts: readonly RouteAccount[],
	options: CombineRouteOptions,
): Candidate[] {
	const generatedAt = catalog.snapshot?.generated_at ?? null;
	const client = options.client ?? null;
	const candidates: Candidate[] = [];
	const addUnknown = () => {
		candidates.push({ ref: null, evaluation: null, reading: null, tiers: null, order: candidates.length });
	};
	for (const { forecast } of accounts) {
		const refs = forecastEntries(forecast);
		if (!forecast || refs.length === 0) {
			addUnknown();
			continue;
		}
		for (const ref of refs) {
			const reading = generatedAt ? catalog.lookup(ref) : undefined;
			if (!reading || !generatedAt) {
				addUnknown();
				continue;
			}
			const request = accountRequest(options.facts, forecast, options.claudeBlock);
			candidates.push({
				ref,
				evaluation: evaluateReading(reading, request.facts, generatedAt, client, request.unknownCache),
				reading,
				tiers: tiersOf(reading, normalizeFacts(request.facts)),
				order: candidates.length,
			});
		}
	}
	return candidates;
}

/** Highest first; an unknown value sorts first or last as asked. */
function compareDescending(left: number | null, right: number | null, unknownFirst: boolean): number {
	if (left === right) return 0;
	if (left === null) return unknownFirst ? -1 : 1;
	if (right === null) return unknownFirst ? 1 : -1;
	return right - left;
}

/**
 * The candidate whose price the route shows. One evaluated candidate is it, with every rate it states, known input
 * or not; one that nothing is known of is none. Of several (R8), none unless every input rate is known: then the
 * highest input rate, then the highest output rate (unknown last), then the entry, then the highest cache-write rate
 * (unknown first), then the first listed.
 */
function priciest(candidates: readonly Candidate[]): Candidate | null {
	if (candidates.length === 1) return candidates[0]!.evaluation !== null ? candidates[0]! : null;
	const allPriced =
		candidates.length > 0 &&
		candidates.every((candidate) => candidate.evaluation !== null && candidate.evaluation.price[0] !== null);
	if (!allPriced) return null;
	const ranked = [...candidates].sort(
		(a, b) =>
			b.evaluation!.price[0]! - a.evaluation!.price[0]! ||
			compareDescending(a.evaluation!.price[1], b.evaluation!.price[1], false) ||
			compareCodePoints(a.ref!, b.ref!) ||
			compareDescending(a.evaluation!.price[3], b.evaluation!.price[3], true) ||
			a.order - b.order,
	);
	return ranked[0]!;
}

/** One estimate from several accounts' readings: what they all agree on, the tightest limits, the dearest price. */
export function combineRoute(
	catalog: ReadingsCatalog,
	accounts: readonly RouteAccount[],
	options: CombineRouteOptions,
): RouteEstimate {
	const candidates = candidatesOf(catalog, accounts, options);
	const winner = priciest(candidates);
	const evaluations = candidates.map((candidate) => candidate.evaluation);
	const inputWindow = smallest(evaluations.map((evaluation) => evaluation?.limits.input_window ?? null));
	const maxOutput = smallest(evaluations.map((evaluation) => evaluation?.limits.max_output ?? null));
	const relyOn = smallest(evaluations.map((evaluation) => evaluation?.rely_on_s ?? null));
	const known = evaluations.filter((evaluation): evaluation is EvalResult => evaluation !== null);
	const isListed = (note: "input_window" | "max_output") =>
		candidates.some((candidate) => candidate.reading?.limit_notes[note].source === "listing");
	const from_listing: ("input_window" | "max_output")[] = [];
	if (inputWindow !== null && isListed("input_window")) from_listing.push("input_window");
	if (maxOutput !== null && isListed("max_output")) from_listing.push("max_output");
	return {
		entries: [...new Set(candidates.flatMap((candidate) => (candidate.ref ? [candidate.ref] : [])))],
		access: agreed(evaluations.map((evaluation) => evaluation?.access ?? null)),
		billing: agreed(evaluations.map((evaluation) => evaluation?.billing ?? null)),
		reference: winner ? winner.evaluation!.reference : null,
		price: winner ? winner.evaluation!.price : [null, null, null, null],
		input_window: inputWindow,
		max_output: maxOutput,
		retention_s: smallest(evaluations.map((evaluation) => evaluation?.retention_s ?? null)),
		rely_on_s: relyOn,
		...combineEvidence(known, relyOn),
		effort_levels: intersect(evaluations.map((evaluation) => evaluation?.registration.effort_levels ?? null)),
		effort_default: agreed(evaluations.map((evaluation) => evaluation?.registration.effort_default ?? null)),
		effort_updates: agreed(evaluations.map((evaluation) => evaluation?.registration.effort_updates ?? null)),
		input_kinds: intersect(evaluations.map((evaluation) => evaluation?.registration.input_kinds ?? null)),
		service_tiers: agreed(candidates.map((candidate) => candidate.tiers)),
		from_listing,
		ambiguous: candidates.length > 1 || candidates.some((candidate) => candidate.ref === null),
	};
}
