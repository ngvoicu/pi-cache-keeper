import {
	amountOrNull,
	arrayOf,
	booleanOrNull,
	countOrNull,
	dayOrNull,
	isBoolean,
	isJsonValue,
	isNonNegInt,
	isObj,
	isPositiveInt,
	isProviderId,
	isRef,
	isRequestOption,
	isStr,
	nullable,
	oneOf,
	openShape,
	parseAs,
	positiveAmountOrNull,
	positiveOrNull,
	recordOf,
	shape,
	structuralKey,
	textOrNull,
	texts,
	textsOrNull,
	type Validator,
} from "./guards.ts";
import type { ControlOption, DateRange, Reading, Rule, UtcWindow, When } from "./types.ts";

const sourceSchema = oneOf("measured", "providers.dev", "provider-docs", "models.dev", "pi.dev", "listing");

const dateRangeShape = shape({ from: dayOrNull, until: dayOrNull });

/** A range of days that names at least one end, and starts before it ends. */
const dateRangeSchema: Validator = (value) => {
	if (!dateRangeShape(value)) return false;
	const { from, until } = value as DateRange;
	if (from === null && until === null) return false;
	return from === null || until === null || from < until;
};

const utcWindowShape = shape({
	days: arrayOf((day) => isPositiveInt(day) && day <= 7, 1),
	start: (minute) => isNonNegInt(minute) && minute <= 1439,
	end: (minute) => isPositiveInt(minute) && minute <= 1440,
});

/** Weekdays (Monday 1 to Sunday 7, each once) and a span of UTC minutes that starts before it ends. */
const utcWindowSchema: Validator = (value) => {
	if (!utcWindowShape(value)) return false;
	const utcWindow = value as UtcWindow;
	return utcWindow.start < utcWindow.end && new Set(utcWindow.days).size === utcWindow.days.length;
};

const WHEN_FIELD_SCHEMAS: Record<string, Validator> = {
	billing_mode: isStr,
	api: isStr,
	service_tier: isStr,
	batch: isBoolean,
	context_tokens_gt: isNonNegInt,
	region: isStr,
	cache_hint: isStr,
	request_option: isRequestOption,
	utc_window: utcWindowSchema,
	date_range: dateRangeSchema,
};

/** A condition: known fields only, each valid or left undefined. */
const whenSchema: Validator = (value) =>
	isObj(value) &&
	Object.entries(value).every(
		([field, fieldValue]) =>
			Object.hasOwn(WHEN_FIELD_SCHEMAS, field) &&
			(fieldValue === undefined || WHEN_FIELD_SCHEMAS[field]!(fieldValue)),
	);

/** One key per condition, whatever order its fields or weekdays were written in. */
function conditionKey(when: When): string {
	const defined: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(when)) {
		if (value !== undefined) defined[field] = value;
	}
	if (when.utc_window) {
		const days = [...when.utc_window.days].sort((a, b) => a - b);
		defined.utc_window = { ...when.utc_window, days };
	}
	return structuralKey(defined);
}

/**
 * A table of rules, read top to bottom: no condition twice, the catch-all `{}` only last, and rows whose conditions
 * differ only in `batch` give it the same value.
 */
function tableOf(valueSchema: Validator): Validator {
	const ruleSchema = shape({ when: whenSchema, value: valueSchema });
	return (value) => {
		if (!Array.isArray(value)) return false;
		const seenConditions = new Set<string>();
		const batchByRestOfCondition = new Map<string, boolean>();
		for (let index = 0; index < value.length; index++) {
			if (!ruleSchema(value[index])) return false;
			const when = (value[index] as Rule<unknown>).when;
			const key = conditionKey(when);
			if (seenConditions.has(key)) return false;
			if (key === "{}" && index !== value.length - 1) return false;
			seenConditions.add(key);
			if (when.batch === undefined) continue;
			const { batch, ...restOfCondition } = when;
			const restKey = conditionKey(restOfCondition);
			if (batchByRestOfCondition.has(restKey) && batchByRestOfCondition.get(restKey) !== batch) return false;
			batchByRestOfCondition.set(restKey, batch);
		}
		return true;
	};
}

const cardSchema = shape({
	input: amountOrNull,
	output: amountOrNull,
	cache_read: amountOrNull,
	cache_write: recordOf(amountOrNull),
});
const meterSchema = shape({
	meter: isStr,
	currency: textOrNull,
	unit: textOrNull,
	per: positiveAmountOrNull,
	rates: tableOf(amountOrNull),
});
const withheldSchema = shape({
	meter: isStr,
	when: whenSchema,
	reason: oneOf("unsupported_condition"),
	fields: arrayOf(isStr, 1),
});
const ratesSchema = shape({
	text: tableOf(nullable(cardSchema)),
	other: arrayOf(meterSchema),
	withheld: arrayOf(withheldSchema),
});

/** A known reference names its entry and may carry that entry's rates. */
function isKnownReference(value: unknown): boolean {
	if (!isObj(value) || value.status !== "known") return false;
	if (!Object.hasOwn(value, "ref") || !isRef(value.ref)) return false;
	const onlyKnownFields = Object.keys(value).every(
		(field) => field === "status" || field === "ref" || field === "rates",
	);
	return onlyKnownFields && (value.rates === undefined || ratesSchema(value.rates));
}

const unknownReferenceSchema = shape({
	status: oneOf("unknown"),
	ref: oneOf(null),
	reason: oneOf("not_listed", "no_api_model", "not_established", "unpriced"),
});
const referenceSchema: Validator = (value) => isKnownReference(value) || unknownReferenceSchema(value);

const cacheModeSchema = shape({
	supported: booleanOrNull,
	min_tokens: countOrNull,
	max_breakpoints: countOrNull,
	targets: textsOrNull,
});
const apiSpecSchema = shape({
	effort_default: textOrNull,
	effort_updates: booleanOrNull,
	effort_levels: textsOrNull,
	cache: shape({ implicit: cacheModeSchema, explicit: cacheModeSchema }),
});
const controlSettingSchema = shape({
	location: oneOf("header", "body", "query"),
	path: isStr,
	scope: oneOf("request", "content_block"),
	value: isJsonValue,
});
const controlOptionShape = shape({
	value: isStr,
	when: whenSchema,
	settings: arrayOf(controlSettingSchema),
	profile: textOrNull,
});

/** A control; given the reading's cache profiles, each option may name only one of them. */
function controlSchema(profiles?: Record<string, unknown>): Validator {
	const optionSchema: Validator = (value) => {
		if (!controlOptionShape(value)) return false;
		const profile = (value as ControlOption).profile;
		return !profiles || profile === null || Object.hasOwn(profiles, profile);
	};
	return shape({
		support: oneOf("supported", "unsupported", "unknown"),
		default: tableOf(textOrNull),
		options: nullable(arrayOf(optionSchema)),
	});
}

const serviceTierControlSchema = controlSchema();
const limitNoteSchema = shape({
	source: nullable(sourceSchema),
	date: dayOrNull,
	at_least: isBoolean,
	reason: textOrNull,
});
const limitsSchema = shape({
	context: positiveOrNull,
	input_cap: positiveOrNull,
	input_window: positiveOrNull,
	max_output: positiveOrNull,
});
const cacheProfileSchema = openShape({
	retention_s: countOrNull,
	rely_on_s: countOrNull,
	through: recordOf(isNonNegInt),
});
const cacheSchema = shape({
	support: oneOf("yes", "no", "unknown"),
	short_profile: textOrNull,
	long_profile: textOrNull,
	profiles: recordOf(cacheProfileSchema),
	regimes: tableOf(textOrNull),
});
const pricingSchema = shape({
	rates: ratesSchema,
	billing: tableOf(nullable(oneOf("per_use", "included"))),
	reference: nullable(referenceSchema),
	stamp: shape({ source: nullable(sourceSchema), date: dayOrNull }),
	conditions: texts,
});
const offerSchema = openShape({
	id: isStr,
	entry: nullable(shape({ provider: isProviderId, model: isStr })),
	position: isNonNegInt,
	name: textOrNull,
	aliases: texts,
	variants: texts,
	input_modalities: textsOrNull,
	output_modalities: textsOrNull,
	reasoning: nullable(openShape({ supported: booleanOrNull, levels: textsOrNull })),
});

/** The fields of a reading; `isValidReading` adds what the fields say of each other. */
const readingFieldsSchema = openShape({
	provider: isProviderId,
	model: isStr,
	name: isStr,
	access: nullable(oneOf("api", "subscription")),
	canonical_id: textOrNull,
	entry: isBoolean,
	offers: arrayOf(offerSchema),
	pi: arrayOf(shape({ provider: isStr, sign_in: oneOf("api_key", "login"), model: isStr })),
	limits: limitsSchema,
	limit_notes: shape({ input_window: limitNoteSchema, max_output: limitNoteSchema }),
	modalities: shape({ input: textsOrNull, output: textsOrNull }),
	recommended_api: textOrNull,
	apis: recordOf(apiSpecSchema),
	controls: shape({ "cache.retention": isObj, service_tier: isObj }),
	cache: cacheSchema,
	pricing: pricingSchema,
});

/**
 * One reading of `provider`: its fields, then that its recommended API is one it describes and that every cache
 * profile it names is one it defines.
 */
export function isValidReading(value: unknown, provider: string): boolean {
	if (!readingFieldsSchema(value)) return false;
	const reading = value as Reading;
	const profiles = reading.cache.profiles;
	if (reading.provider !== provider) return false;
	if (reading.recommended_api !== null && !Object.hasOwn(reading.apis, reading.recommended_api)) return false;
	const namedProfiles = [
		reading.cache.short_profile,
		reading.cache.long_profile,
		...reading.cache.regimes.map((rule) => rule.value),
	];
	if (namedProfiles.some((id) => id !== null && !Object.hasOwn(profiles, id))) return false;
	return (
		controlSchema(profiles)(reading.controls["cache.retention"]) &&
		serviceTierControlSchema(reading.controls.service_tier)
	);
}

export const parseWhen = (value: unknown): When => parseAs(value, whenSchema, "When");
