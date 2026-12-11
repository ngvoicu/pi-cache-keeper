import { checkTotals, hitRateInside, profileStampSource } from "./profile-evidence.ts";
import { price, type RawFacts, select } from "./select.ts";
import type { CacheProfile, Card, EvalResult, Offer, Reading, Registration } from "./types.ts";

const KIND_HEADS = new Set(["text", "image", "audio", "video"]);

/** A card's cache-write rate under one cache profile, else its `*` rate. */
export function writePrice(card: Card | null, profile: string | null): number | null {
	if (!card || profile === null) return null;
	if (Object.hasOwn(card.cache_write, profile)) return card.cache_write[profile]!;
	return card.cache_write["*"] ?? null;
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

/** What Pi registers for a reading: its own offer's input kinds, and the chosen API's effort settings. */
export function registration(
	reading: Pick<Reading, "provider" | "model" | "apis" | "modalities">,
	offers: readonly Offer[],
	api: string | null,
): Registration {
	const byPosition = [...offers].sort((a, b) => a.position - b.position);
	const isOwnEntry = (offer: Offer) =>
		offer.entry?.provider === reading.provider && offer.entry.model === reading.model;
	const offer = byPosition.find(isOwnEntry) ?? byPosition.find((candidate) => candidate.id === reading.model) ?? null;
	const spec = api === null ? undefined : reading.apis[api];
	const reasoning = offer?.reasoning;
	const offeredLevels = reasoning?.supported === false ? [] : (reasoning?.levels ?? null);
	return {
		input_kinds: offer?.input_modalities ?? reading.modalities.input,
		effort_levels: spec?.effort_levels ?? offeredLevels,
		effort_default: spec?.effort_default ?? null,
		effort_updates: spec?.effort_updates ?? null,
	};
}

/**
 * How long a client may rely on the cache: its own figure when the profile names one (`own`), else the profile's.
 */
function relyOnSeconds(
	profile: CacheProfile | undefined,
	client: string | null,
): { seconds: number | null; own: boolean } {
	if (client !== null && profile && Object.hasOwn(profile.through, client)) {
		return { seconds: profile.through[client]!, own: true };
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
	const rates = reading.pricing.rates.text;
	const api = typeof facts.api === "string" && Object.hasOwn(reading.apis, facts.api) ? facts.api : null;
	const priceOf = (meter: (card: Card | null) => number | null) => price(rates, facts, generatedAt, meter);
	const writeRate = (card: Card | null) =>
		profileId === null ? (card?.cache_write["*"] ?? null) : writePrice(card, profileId);
	const relyOn = relyOnSeconds(profile, client);
	return {
		access: reading.access,
		billing: select(reading.pricing.billing, facts),
		reference: reading.pricing.reference,
		reference_ref: reading.pricing.reference?.ref ?? null,
		price: [
			priceOf((card) => card?.input ?? null),
			priceOf((card) => card?.output ?? null),
			priceOf((card) => card?.cache_read ?? null),
			unknownCache ? null : priceOf(writeRate),
		],
		retention_s: profile?.retention_s ?? null,
		rely_on_s: relyOn.seconds,
		// A client's own figure has no published rate, and only that client's check rows back it.
		hit_rate_inside: relyOn.own ? null : hitRateInside(profile),
		rely_on_checks: checkTotals(profile, relyOn.own ? client : null),
		// Only a measurement proves a client lower, so a client's own figure is measured whatever the profile's stamp says.
		rely_on_source: relyOn.seconds === null ? null : relyOn.own ? "measured" : profileStampSource(profile),
		recommended_api: reading.recommended_api,
		registration: registration(reading, reading.offers, api),
		limits: reading.limits,
		output_kinds: reading.modalities.output,
		withheld: reading.pricing.rates.withheld,
		conditions: reading.pricing.conditions,
	};
}

/** The input sizes at which some reading's text price changes, ascending. */
export function priceSizeThresholds(readings: Iterable<Reading>): number[] {
	const thresholds = new Set<number>();
	for (const reading of readings) {
		for (const rule of reading.pricing.rates.text) {
			if (rule.when.context_tokens_gt !== undefined) thresholds.add(rule.when.context_tokens_gt);
		}
	}
	return [...thresholds].sort((a, b) => a - b);
}
