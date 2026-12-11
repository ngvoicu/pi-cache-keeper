import { instantKey, isInstant, isNonNegInt, isRequestOption, isStr, structuralKey } from "./guards.ts";
import { FACT_KEYS, REQUEST_OPTIONS, type RequestFacts, type Table, type When } from "./types.ts";

type Fact = (typeof FACT_KEYS)[number];

/** Request facts as callers hand them in; `normalizeFacts` keeps the known, valid ones. */
export type RawFacts = Readonly<Record<string, unknown>>;

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.parse("0000-01-01");
const LAST_DAY = Date.parse("9999-12-31");
const MINUTES_PER_DAY = 1440;

function isValidFact(fact: Fact, value: unknown): boolean {
	if (value == null) return false;
	if (fact === "batch") return typeof value === "boolean";
	if (fact === "input_tokens") return isNonNegInt(value);
	if (fact === "request_option") return isRequestOption(value);
	if (fact === "at") return isInstant(value);
	return isStr(value);
}

export function normalizeFacts(input: RawFacts): RequestFacts {
	const facts: Record<string, unknown> = {};
	for (const fact of FACT_KEYS) {
		const value = input[fact];
		if (isValidFact(fact, value)) facts[fact] = value;
	}
	return facts as RequestFacts;
}

/** Whether a condition says anything about this fact. */
function testsFact(when: When, fact: Fact): boolean {
	if (fact === "input_tokens") return when.context_tokens_gt !== undefined;
	if (fact === "at") return when.date_range !== undefined || when.utc_window !== undefined;
	return when[fact] !== undefined;
}

/** Whether a fact the request states meets a condition that tests it. */
function matchesFact(when: When, facts: RequestFacts, fact: Fact): boolean {
	if (fact === "input_tokens") return facts.input_tokens! > when.context_tokens_gt!;
	if (fact !== "at") return facts[fact] === when[fact];
	const at = facts.at!;
	const day = at.slice(0, 10);
	const range = when.date_range;
	if (range) {
		if (range.from !== null && day < range.from) return false;
		if (range.until !== null && day >= range.until) return false;
	}
	const utcWindow = when.utc_window;
	if (!utcWindow) return true;
	const date = new Date(at);
	const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
	const weekday = date.getUTCDay() || 7;
	return utcWindow.days.includes(weekday) && minute >= utcWindow.start && minute < utcWindow.end;
}

/** `true` when every fact the condition tests matches, `false` when one does not, `null` when one is missing. */
export function match(when: When, facts: RequestFacts): boolean | null {
	let missing = false;
	for (const fact of FACT_KEYS) {
		if (!testsFact(when, fact)) continue;
		if (facts[fact] === undefined) missing = true;
		else if (!matchesFact(when, facts, fact)) return false;
	}
	return missing ? null : true;
}

/**
 * Instants that between them meet every combination of these rows' date ranges and UTC windows: a week of days
 * from each range boundary, at each minute a window starts or ends.
 */
function* representativeInstants(rows: readonly When[]): Generator<string> {
	const dayBounds = new Set([FIRST_DAY, LAST_DAY + DAY_MS]);
	const minutes = new Set([0]);
	for (const { date_range: range, utc_window: utcWindow } of rows) {
		if (range?.from) dayBounds.add(Date.parse(range.from));
		if (range?.until) dayBounds.add(Date.parse(range.until));
		if (utcWindow) {
			minutes.add(utcWindow.start);
			if (utcWindow.end < MINUTES_PER_DAY) minutes.add(utcWindow.end);
		}
	}
	const days = [...dayBounds].sort((a, b) => a - b);
	for (let index = 0; index + 1 < days.length; index++) {
		const firstDay = days[index]!;
		const endDay = Math.min(days[index + 1]!, firstDay + 7 * DAY_MS);
		for (let day = firstDay; day < endDay; day += DAY_MS) {
			for (const minute of minutes) yield new Date(day + minute * 60_000).toISOString();
		}
	}
}

/** Values of a fact the request leaves out that, between them, reach every answer these rows can give. */
function representativeValues(fact: Fact, rows: readonly When[]): Iterable<string | boolean | number> {
	if (fact === "at") return representativeInstants(rows);
	if (fact === "batch") return [false, true];
	if (fact === "input_tokens") {
		const justAbove = rows.flatMap(({ context_tokens_gt: threshold }) =>
			threshold === undefined || threshold >= Number.MAX_SAFE_INTEGER ? [] : [threshold + 1],
		);
		return new Set([0, ...justAbove]);
	}
	const named = new Set(rows.flatMap((when) => (when[fact] === undefined ? [] : [when[fact]])));
	if (fact === "request_option") {
		const unnamedOption = REQUEST_OPTIONS.find((option) => !named.has(option));
		return unnamedOption === undefined ? named : [...named, unnamedOption];
	}
	let unnamed = "_";
	while (named.has(unnamed)) unnamed += "_";
	return [...named, unnamed];
}

/**
 * The value of the first row from `start` that matches. When a row tests a fact the request leaves out, the answer
 * stands only if every representative value of that fact leads to the same one; otherwise it is `null`.
 */
function selectFrom<Value, Projected>(
	table: Table<Value>,
	start: number,
	facts: RequestFacts,
	project: (value: Value) => Projected,
): Projected | null {
	for (let index = start; index < table.length; index++) {
		const { when, value } = table[index]!;
		const result = match(when, facts);
		if (result === false) continue;
		if (result === true) return project(value);
		const missingFact = FACT_KEYS.find((fact) => facts[fact] === undefined && testsFact(when, fact))!;
		const remainingConditions = table.slice(index).map((rule) => rule.when);
		let agreedAnswer: Projected | null = null;
		let agreedKey: string | undefined;
		for (const candidate of representativeValues(missingFact, remainingConditions)) {
			const answer = selectFrom(table, index, { ...facts, [missingFact]: candidate }, project);
			const answerKey = structuralKey(answer);
			if (agreedKey !== undefined && answerKey !== agreedKey) return null;
			agreedAnswer = answer;
			agreedKey = answerKey;
		}
		return agreedAnswer;
	}
	return null;
}

export function select<Value>(table: Table<Value>, facts: RawFacts): Value | null;
export function select<Value, Projected>(
	table: Table<Value>,
	facts: RawFacts,
	project: (value: Value) => Projected,
): Projected | null;
export function select<Value, Projected>(
	table: Table<Value>,
	facts: RawFacts,
	project?: (value: Value) => Projected,
): Value | Projected | null {
	return selectFrom<Value, Value | Projected>(table, 0, normalizeFacts(facts), project ?? ((value) => value));
}

/** `select` for a price: known only for a request at or after `generatedAt`, the dataset's own instant. */
export function price<Value, Projected>(
	table: Table<Value>,
	input: RawFacts,
	generatedAt: string,
	meter: (value: Value) => Projected,
): Projected | null {
	const facts = normalizeFacts(input);
	if (facts.at === undefined) return null;
	if (instantKey(facts.at) < instantKey(generatedAt)) return null;
	return selectFrom(table, 0, facts, meter);
}
