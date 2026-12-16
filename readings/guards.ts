import { type ClaudeTtl, type Instant, PROVIDER_RE, REQUEST_OPTIONS, type Ref, type RequestOption } from "./types.ts";

/** Whether a JSON value fits one part of the v3 contract. */
export type Validator = (value: unknown) => boolean;

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

export const isObj = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
export const isStr = (value: unknown): value is string => typeof value === "string" && value.length > 0;
export const isNonNegInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
export const isProviderId = (value: unknown): value is string => typeof value === "string" && PROVIDER_RE.test(value);
export const isClaudeTtl = (value: unknown): value is ClaudeTtl => value === "5m" || value === "1h";
export const isRequestOption = (value: unknown): value is RequestOption =>
	typeof value === "string" && (REQUEST_OPTIONS as readonly string[]).includes(value);

/** `provider/model`, split at the first slash; `null` unless both parts are there and the provider is an id. */
export function splitRef(ref: string): { provider: string; model: string } | null {
	const slash = ref.indexOf("/");
	const hasBothParts = slash > 0 && slash < ref.length - 1;
	if (!hasBothParts || !PROVIDER_RE.test(ref.slice(0, slash))) return null;
	return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

export const isRef = (value: unknown): value is Ref => typeof value === "string" && splitRef(value) !== null;

/** A calendar day, `YYYY-MM-DD`, that exists. */
export function isDay(value: unknown): value is string {
	const parts = typeof value === "string" ? DAY_PATTERN.exec(value) : null;
	if (!parts) return false;
	const year = Number(parts[1]);
	const month = Number(parts[2]);
	const day = Number(parts[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A UTC instant, `YYYY-MM-DDTHH:MM:SS[.fraction]Z`, that exists. */
export function isInstant(value: unknown): value is Instant {
	const parts = typeof value === "string" ? INSTANT_PATTERN.exec(value) : null;
	if (!parts) return false;
	return isDay(parts[1]) && Number(parts[2]) <= 23 && Number(parts[3]) <= 59 && Number(parts[4]) <= 59;
}

/** A key that sorts as the instant does: seconds always written, the fraction without trailing zeros. */
export function instantKey(at: string): string {
	const [dateTime, fraction = ""] = at.slice(0, -1).split(".");
	const withSeconds = dateTime!.length === 16 ? `${dateTime}:00` : dateTime;
	return `${withSeconds}.${fraction.replace(/0+$/, "")}`;
}

function compareEntryKeys([left]: [string, unknown], [right]: [string, unknown]): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

/** One string per JSON value, whatever order its object keys were written in. */
export function structuralKey(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(structuralKey).join(",")}]`;
	if (!isObj(value)) return JSON.stringify(value);
	const members = Object.entries(value)
		.sort(compareEntryKeys)
		.map(([key, member]) => `${JSON.stringify(key)}:${structuralKey(member)}`);
	return `{${members.join(",")}}`;
}

export function nullable(validator: Validator): Validator {
	return (value) => value === null || validator(value);
}

export function arrayOf(validator: Validator, minLength = 0): Validator {
	return (value) => Array.isArray(value) && value.length >= minLength && value.every(validator);
}

/** An object whose keys are non-empty and whose every value passes. */
export function recordOf(validator: Validator): Validator {
	return (value) => isObj(value) && Object.entries(value).every(([key, member]) => isStr(key) && validator(member));
}

export function oneOf(...allowed: readonly unknown[]): Validator {
	return (value) => allowed.includes(value);
}

/**
 * An object whose `required` fields are there and valid and whose `optional` fields, when there, are valid. `closed`
 * refuses any other field.
 */
export function fieldsShape(
	required: Record<string, Validator>,
	optional: Record<string, Validator> = {},
	closed = true,
): Validator {
	const all = { ...optional, ...required };
	const requiredKeys = Object.keys(required);
	return (value) =>
		isObj(value) &&
		requiredKeys.every((key) => Object.hasOwn(value, key)) &&
		Object.entries(value).every(([key, member]) => (Object.hasOwn(all, key) ? all[key]!(member) : !closed));
}

/** An object with exactly these fields. */
export const shape = (fields: Record<string, Validator>): Validator => fieldsShape(fields);

/** An object with at least these fields; other fields are allowed. */
export const openShape = (fields: Record<string, Validator>): Validator => fieldsShape(fields, {}, false);

export const isJsonValue: Validator = (value) =>
	value === null ||
	isBoolean(value) ||
	typeof value === "string" ||
	(typeof value === "number" && Number.isFinite(value)) ||
	(Array.isArray(value) && value.every(isJsonValue)) ||
	(isObj(value) && Object.values(value).every(isJsonValue));

/** A price or rate: zero or more, or not published. */
export const amountOrNull: Validator = (value) =>
	value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
export const positiveAmountOrNull: Validator = (value) =>
	value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);
export const textOrNull = nullable(isStr);
export const countOrNull = nullable(isNonNegInt);
export const positiveOrNull = nullable(isPositiveInt);
export const booleanOrNull = nullable(isBoolean);
export const dayOrNull = nullable(isDay);
export const refOrNull = nullable(isRef);
export const texts = arrayOf(isStr);
export const textsOrNull = nullable(texts);

/** The value, typed, when it passes; otherwise throws `Invalid v3 <label>`. */
export function parseAs<Parsed>(value: unknown, validator: Validator, label: string): Parsed {
	if (!validator(value)) throw new Error(`Invalid v3 ${label}`);
	return value as Parsed;
}
