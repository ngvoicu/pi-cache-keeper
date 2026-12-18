import {
	amountOrNull,
	arrayOf,
	dayOrNull,
	fieldsShape,
	isBoolean,
	isDay,
	isJsonValue,
	isNonNegInt,
	isObj,
	isPositiveInt,
	isRef,
	isRequestOption,
	isStr,
	nullable,
	oneOf,
	parseAs,
	positiveAmountOrNull,
	positiveOrNull,
	recordOf,
	shape,
	structuralKey,
	textOrNull,
	texts,
	type Validator,
} from "./guards.ts";
import type {
	Cache,
	CacheJSON,
	DateRange,
	Profile,
	Reading,
	ReadingJSON,
	RequestFacts,
	Rule,
	Table,
	UtcWindow,
	When,
} from "./types.ts";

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

const cardSchema = fieldsShape(
	{ input: amountOrNull, output: amountOrNull, cache_read: amountOrNull },
	{ cache_write: recordOf(amountOrNull) },
);
const meterSchema = shape({
	meter: isStr,
	currency: textOrNull,
	unit: textOrNull,
	per: positiveAmountOrNull,
	rates: tableOf(amountOrNull),
});
const rateFields = { text: tableOf(nullable(cardSchema)), other: arrayOf(meterSchema) };
const referenceSchema: Validator = (value) =>
	fieldsShape({ status: oneOf("known"), ref: isRef }, rateFields)(value) ||
	shape({ status: oneOf("unknown"), reason: oneOf("not_listed", "no_api_model", "not_established", "unpriced") })(
		value,
	);
const priceSchema = fieldsShape(
	{},
	{
		...rateFields,
		source: sourceSchema,
		date: isDay,
		billing: tableOf(nullable(oneOf("per_use", "included"))),
		reference: referenceSchema,
		conditions: arrayOf(isStr, 1),
		promotional: oneOf(true),
	},
);
const limitSchema = fieldsShape(
	{ value: positiveOrNull, source: sourceSchema },
	{ date: isDay, at_least: oneOf(true) },
);
/**
 * A cache profile's lifetimes; what it publishes beside them (source, date, hit rate, check totals) is read by
 * `profile-evidence.ts`, which turns anything unreadable into `null`, so it does not refuse the reading here.
 */
const profileSchema = fieldsShape(
	{},
	{
		rely_on_s: isNonNegInt,
		retention_s: isNonNegInt,
		through: recordOf(fieldsShape({ rely_on_s: isNonNegInt }, {}, false)),
	},
	false,
);
const settingSchema = shape({
	location: oneOf("header", "body", "query"),
	path: isStr,
	scope: oneOf("request", "content_block"),
	value: isJsonValue,
});
const retentionSchema = fieldsShape(
	{ options: arrayOf(fieldsShape({ profile: isStr, settings: arrayOf(settingSchema) }, { when: whenSchema }), 1) },
	{ default: oneOf(null) },
);
const cacheSchema = fieldsShape(
	{ support: oneOf("yes", "no", "unknown") },
	{
		short_profile: isStr,
		long_profile: isStr,
		profiles: recordOf(profileSchema),
		regimes: tableOf(textOrNull),
		retention: retentionSchema,
	},
);

/** The fields of a reading; `isValidReading` adds what the fields say of each other. */
const readingFieldsSchema = fieldsShape(
	{ model: isStr, name: isStr },
	{
		listing_only: oneOf(true),
		access: oneOf("api", "subscription"),
		release_date: isStr,
		variants: arrayOf(isStr, 1),
		limits: fieldsShape({}, { input_window: limitSchema, max_output: limitSchema }),
		modalities: fieldsShape({}, { input: texts, output: texts }),
		effort_levels: texts,
		effort_default: isStr,
		apis: arrayOf(isStr, 1),
		effort_updates: recordOf(oneOf(true, null)),
		service_tiers: arrayOf(isStr, 1),
		price: priceSchema,
		cache: cacheSchema,
		// Open: a block's facts are read by `decodeRequestFacts`, so a fact added later refuses no reading.
		request: recordOf(isObj),
	},
	false,
);

const NO_RETENTION: Cache["retention"] = { support: "unknown", default: null, options: [] };
const NO_LIFETIME: Profile = { rely_on_s: 0, retention_s: 0 };

/**
 * A reading's cache with the shorthands spelled out:
 * - left out: nothing known;
 * - `{ support: "no" }`: no cache, its short and long profiles 0 s, and no retention control;
 * - `{ support: "yes" }` without profiles: one implicit cache, `implicit`, that always applies;
 * - profiles without regimes: the short profile always applies;
 * - retention without `default`: the short profile is the default; `default: null` states none.
 */
export function expandCache(cache: CacheJSON | undefined): Cache {
	if (!cache) {
		return {
			support: "unknown",
			short_profile: null,
			long_profile: null,
			profiles: {},
			regimes: [],
			retention: NO_RETENTION,
		};
	}
	if (cache.support === "no") {
		return {
			support: "no",
			short_profile: "short",
			long_profile: "long",
			profiles: { short: NO_LIFETIME, long: NO_LIFETIME },
			regimes: [],
			retention: { support: "unsupported", default: null, options: [] },
		};
	}
	const bareYes = cache.support === "yes" && cache.profiles === undefined;
	const shortProfile = bareYes ? "implicit" : (cache.short_profile ?? null);
	const always: Table<string | null> = shortProfile === null ? [] : [{ when: {}, value: shortProfile }];
	const retention = cache.retention;
	return {
		support: cache.support,
		short_profile: shortProfile,
		long_profile: cache.long_profile ?? null,
		profiles: bareYes ? { implicit: {} } : (cache.profiles ?? {}),
		regimes: cache.regimes ?? always,
		retention: retention
			? {
					support: "supported",
					default: retention.default === null ? null : shortProfile,
					options: retention.options.map(({ profile, when, settings }) => ({
						profile,
						when: when ?? {},
						settings,
					})),
				}
			: NO_RETENTION,
	};
}

/** Whether a cache names only profiles it defines, and states nothing beside a shorthand. */
function isCoherentCache(cache: CacheJSON | undefined): boolean {
	if (!cache) return true;
	const fields = Object.keys(cache);
	if (cache.support === "no" && fields.length > 1) return false;
	if (cache.profiles === undefined && fields.some((field) => field !== "support")) return false;
	const { profiles, short_profile, long_profile, regimes, retention } = expandCache(cache);
	const named = [
		short_profile,
		long_profile,
		...regimes.map((rule) => rule.value),
		...retention.options.map((option) => option.profile),
	];
	return named.every((id) => id === null || Object.hasOwn(profiles, id));
}

/**
 * One reading: its fields, then that its APIs are named once, that only those APIs have an effort-update value, and
 * that its cache is coherent.
 */
export function isValidReading(value: unknown): boolean {
	if (!readingFieldsSchema(value)) return false;
	const reading = value as ReadingJSON;
	const apis = reading.apis ?? [];
	if (new Set(apis).size !== apis.length) return false;
	if (Object.keys(reading.effort_updates ?? {}).some((api) => !apis.includes(api))) return false;
	return isCoherentCache(reading.cache);
}

const booleanFact = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const textFact = (value: unknown): string | null => (isStr(value) ? value : null);
const listFact = (value: unknown): readonly string[] | null =>
	Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;

/** The `thinking.type` values a block states, each accepted or refused; `null` when it states none. */
function thinkingTypesFact(value: unknown): Readonly<Record<string, boolean>> | null {
	if (!isObj(value)) return null;
	const stated = Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean");
	return stated.length > 0 ? Object.fromEntries(stated) : null;
}

/**
 * The facts a client reads from one `request` block. A fact left out, `null` or of another type is `null`; `false`
 * and an empty list are kept. Facts this reader does not know are left on the wire.
 */
function decodeRequestFacts(block: Readonly<Record<string, unknown>>): RequestFacts {
	const cacheRules = block.cache_rules;
	const explicit = isObj(cacheRules) ? cacheRules.explicit : undefined;
	return {
		api_version: textFact(block.api_version),
		thinking_types: thinkingTypesFact(block.thinking_types),
		temperature: booleanFact(block.temperature),
		tools_strict: booleanFact(block.tools_strict),
		tools_updates: listFact(block.tools_updates),
		tools_freeform: listFact(block.tools_freeform),
		tools_search: booleanFact(block.tools_search),
		system_updates: booleanFact(block.system_updates),
		cache_targets: isObj(explicit) ? listFact(explicit.targets) : null,
	};
}

/** A valid wire reading of `provider` as the catalog holds it: every field it leaves out spelled out. */
export function decodeReading(provider: string, reading: ReadingJSON): Reading {
	const price = reading.price;
	const request = reading.request;
	return {
		provider,
		model: reading.model,
		name: reading.name,
		listing_only: reading.listing_only === true,
		access: reading.access ?? null,
		release_date: reading.release_date ?? null,
		variants: reading.variants ?? [],
		limits: {
			input_window: reading.limits?.input_window ?? null,
			max_output: reading.limits?.max_output ?? null,
		},
		modalities: { input: reading.modalities?.input ?? null, output: reading.modalities?.output ?? null },
		effort_levels: reading.effort_levels ?? null,
		effort_default: reading.effort_default ?? null,
		apis: reading.apis ?? [],
		effort_updates: reading.effort_updates ?? {},
		service_tiers: reading.service_tiers ?? null,
		price: {
			text: price?.text ?? [],
			other: price?.other ?? [],
			source: price?.source ?? null,
			date: price?.date ?? null,
			billing: price?.billing ?? [],
			reference: price?.reference ?? null,
			conditions: price?.conditions ?? [],
			promotional: price?.promotional === true,
		},
		cache: expandCache(reading.cache),
		...(request
			? {
					request: Object.fromEntries(
						Object.entries(request).map(([api, block]) => [api, decodeRequestFacts(block)]),
					),
				}
			: {}),
	};
}

export const parseWhen = (value: unknown): When => parseAs(value, whenSchema, "When");
