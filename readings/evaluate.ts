import { checkTotals, hitRateInside, profileSource } from "./profile-evidence.ts";
import { price, type RawFacts, select } from "./select.ts";
import type { Card, EvalResult, Profile, Reading, ReadingsCatalog, Reference, Registration, Table } from "./types.ts";

const KIND_HEADS = new Set(["text", "image", "audio", "video"]);

/** A card's cache-write rate under one cache profile, else its `*` rate. */
export function writePrice(card: Card | null, profile: string | null): number | null {
	const writes = card?.cache_write;
	if (!writes || profile === null) return null;
	if (Object.hasOwn(writes, profile)) return writes[profile]!;
	return writes["*"] ?? null;
}

function kindOf(modality: string): string {
	const lower = modality.toLowerCase();
	const head = lower.split("/")[0]!;
	if (lower === "application/pdf") return "pdf";
	if (KIND_HEADS.has(head)) return head;
	return modality;
}

/** Modalities (`text`, `image/png`, `application/pdf` …) as distinct kinds (`text`, `image`, `pdf` …). */
export function kinds(modalities: readonly string[]): string[] {
	return [...new Set(modalities.map(kindOf))];
}

/** The input kinds Pi can register: text and image, or text alone when neither is listed. */
export function piInput(input: readonly string[] | null): ("text" | "image")[] {
	const isPiKind = (kind: string): kind is "text" | "image" => kind === "text" || kind === "image";
	const piKinds = input === null ? [] : kinds(input).filter(isPiKind);
	return piKinds.length > 0 ? piKinds : ["text"];
}

/**
 * What Pi registers for a reading: its input kinds and effort levels; on an API it is served on, the default effort
 * and whether that API takes an effort change mid-session; and what the request's API accepts, where providers.dev
 * states it (a listing-only reading names no APIs but may have a block).
 */
export function registration(
	reading: Pick<Reading, "apis" | "modalities" | "effort_levels" | "effort_default" | "effort_updates" | "request">,
	api: string | null,
): Registration {
	const served = api !== null && reading.apis.includes(api) ? api : null;
	const blocks = reading.request;
	return {
		input_kinds: reading.modalities.input,
		effort_levels: reading.effort_levels,
		effort_default: served === null ? null : reading.effort_default,
		effort_updates:
			served === null
				? null
				: Object.hasOwn(reading.effort_updates, served)
					? reading.effort_updates[served]!
					: false,
		request: api !== null && blocks && Object.hasOwn(blocks, api) ? blocks[api]! : null,
	};
}

/**
 * How long a client may rely on the cache: its own figure when the profile names one (`own`), else the profile's.
 */
function relyOnSeconds(profile: Profile | undefined, client: string | null): { seconds: number | null; own: boolean } {
	if (client !== null && profile?.through && Object.hasOwn(profile.through, client)) {
		return { seconds: profile.through[client]!.rely_on_s, own: true };
	}
	return { seconds: profile?.rely_on_s ?? null, own: false };
}

/**
 * A reading priced and described for one request. `unknownCache` says the request's cache settings cannot be
 * known: no cache profile is chosen and no cache-write price is given.
 */
export function evaluateReading(
	reading: Reading,
	facts: RawFacts,
	generatedAt: string,
	client: string | null = null,
	unknownCache = false,
): EvalResult {
	const profileId = unknownCache ? null : select(reading.cache.regimes, facts);
	const profile = profileId === null ? undefined : reading.cache.profiles[profileId];
	const rates = reading.price.text;
	const api = typeof facts.api === "string" ? facts.api : null;
	const priceOf = (meter: (card: Card | null) => number | null) => price(rates, facts, generatedAt, meter);
	const writeRate = (card: Card | null) =>
		profileId === null ? (card?.cache_write?.["*"] ?? null) : writePrice(card, profileId);
	const relyOn = relyOnSeconds(profile, client);
	const reference = reading.price.reference;
	return {
		access: reading.access,
		billing: select(reading.price.billing, facts),
		reference,
		reference_ref: reference?.status === "known" ? reference.ref : null,
		price: [
			priceOf((card) => card?.input ?? null),
			priceOf((card) => card?.output ?? null),
			priceOf((card) => card?.cache_read ?? null),
			unknownCache ? null : priceOf(writeRate),
		],
		retention_s: profile?.retention_s ?? null,
		rely_on_s: relyOn.seconds,
		// A client's own figure has no published rate, and only that client's checks back it.
		hit_rate_inside: relyOn.own ? null : hitRateInside(profile),
		rely_on_checks: checkTotals(profile, relyOn.own ? client : null),
		// Only a measurement proves a client lower, so a client's own figure is measured whatever the profile says.
		rely_on_source: relyOn.seconds === null ? null : relyOn.own ? "measured" : profileSource(profile),
		recommended_api: reading.apis[0] ?? null,
		registration: registration(reading, api),
		limits: {
			input_window: reading.limits.input_window?.value ?? null,
			max_output: reading.limits.max_output?.value ?? null,
		},
		output_kinds: reading.modalities.output,
		conditions: reading.price.conditions,
		promotional: reading.price.promotional,
	};
}

/**
 * The text rates a known reference is valued at: those it carries, else its entry's in `catalog`; `undefined` when
 * neither is held. A reference that carries rates but no text table has none.
 */
export function referenceText(
	catalog: Pick<ReadingsCatalog, "lookup">,
	reference: Extract<Reference, { status: "known" }>,
): Table<Card | null> | undefined {
	if (reference.text !== undefined || reference.other !== undefined) return reference.text ?? [];
	return catalog.lookup(reference.ref)?.price.text;
}

/** The input sizes at which some reading's text price changes, ascending. */
export function priceSizeThresholds(readings: Iterable<Reading>): number[] {
	const thresholds = new Set<number>();
	for (const reading of readings) {
		for (const rule of reading.price.text) {
			if (rule.when.context_tokens_gt !== undefined) thresholds.add(rule.when.context_tokens_gt);
		}
	}
	return [...thresholds].sort((a, b) => a - b);
}
