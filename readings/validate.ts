import {
	arrayOf,
	countOrNull,
	isClaudeTtl,
	isInstant,
	isObj,
	isProviderId,
	isRef,
	isStr,
	nullable,
	oneOf,
	openShape,
	parseAs,
	refOrNull,
	shape,
	textOrNull,
	type Validator,
} from "./guards.ts";
import { isValidReading } from "./reading-schema.ts";
import type { AccountForecast, AnsweredAttempt, Meta, One, ProviderReadings, Snapshot, WriteTokens } from "./types.ts";

export {
	instantKey,
	isClaudeTtl,
	isDay,
	isInstant,
	isNonNegInt,
	isObj,
	isProviderId,
	isRef,
	isRequestOption,
	isStr,
	splitRef,
	structuralKey,
} from "./guards.ts";
export { decodeReading, expandCache, parseWhen } from "./reading-schema.ts";

const snapshotSchema = shape({ contract_version: oneOf(3), dataset_version: isStr, generated_at: isInstant });
const metaSchema = openShape({
	contract_version: oneOf(3),
	dataset_version: isStr,
	generated_at: isInstant,
	directory: shape({
		providers: arrayOf(isProviderId),
		pi_routes: arrayOf(
			shape({
				pi_provider: isStr,
				api_key: nullable(arrayOf(isProviderId)),
				login: nullable(arrayOf(isProviderId)),
			}),
		),
	}),
});
const writeTokensSchema = shape({ "5m": countOrNull, "1h": countOrNull });

/** What the gateway adds to a request: nothing known (`null`), or at most a Claude cache lifetime. */
const addsSchema: Validator = (value) => {
	if (value === null) return true;
	if (!isObj(value)) return false;
	const added = value["cache.retention"];
	return Object.keys(value).every((key) => key === "cache.retention") && (added === undefined || isClaudeTtl(added));
};
const accountForecastSchema = shape({
	gateway_protocol: oneOf(3),
	account: isStr,
	model: isStr,
	answered: arrayOf(isRef),
	expected: refOrNull,
	adds: addsSchema,
	billing_mode: textOrNull,
});
const answeredAttemptSchema = shape({
	gateway_protocol: oneOf(3),
	request_id: isStr,
	attempt_id: isStr,
	account: isStr,
	entry: refOrNull,
	api: textOrNull,
	billing_mode: textOrNull,
	block_ttls: nullable(arrayOf(nullable(isClaudeTtl))),
	write_tokens: nullable(writeTokensSchema),
});
const providerReadingsSchema = shape({ provider: isProviderId, readings: Array.isArray });
const envelopeSchema = shape({ meta: snapshotSchema, data: isObj });

export const parseSnapshot = (value: unknown): Snapshot => parseAs(value, snapshotSchema, "Snapshot");
export const parseMeta = (value: unknown): Meta => parseAs(value, metaSchema, "Meta");
export const parseWriteTokens = (value: unknown): WriteTokens => parseAs(value, writeTokensSchema, "WriteTokens");
export const parseAccountForecast = (value: unknown): AccountForecast =>
	parseAs(value, accountForecastSchema, "AccountForecast");
export const parseAnsweredAttempt = (value: unknown): AnsweredAttempt =>
	parseAs(value, answeredAttemptSchema, "AnsweredAttempt");

/** One provider's shard: every reading valid, and each model once. */
export function parseProviderReadings(value: unknown, expectedProvider?: string): ProviderReadings {
	const shard = parseAs<ProviderReadings>(value, providerReadingsSchema, "ProviderReadings");
	const wrongProvider = expectedProvider !== undefined && shard.provider !== expectedProvider;
	if (wrongProvider || !shard.readings.every(isValidReading)) throw new Error("Invalid v3 ProviderReadings");
	const models = new Set<string>();
	for (const reading of shard.readings) {
		if (models.has(reading.model)) throw new Error("Duplicate model");
		models.add(reading.model);
	}
	return shard;
}

export function parseProviderReadingEnvelope(value: unknown, expectedProvider?: string): One<ProviderReadings> {
	const envelope = parseAs<One<ProviderReadings>>(value, envelopeSchema, "ProviderReadingEnvelope");
	parseProviderReadings(envelope.data, expectedProvider);
	return envelope;
}
