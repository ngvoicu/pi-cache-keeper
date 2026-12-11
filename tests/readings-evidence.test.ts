/**
 * The evidence a cache profile publishes beside its lifetime (`hit_rate_inside`, `checks`, `stamp.source`), read
 * tolerantly after validation: per reading, per route of several accounts, and end to end from a shard's JSON through
 * the decode and the readings disk cache.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	type AccountForecast,
	type CacheProfile,
	type CheckTotals,
	checkTotals,
	combineEvidence,
	combineRoute,
	createReadingsCatalog,
	evaluateReading,
	hitRateInside,
	isImportedSource,
	type ProfileSource,
	type ProviderReadings,
	parseAccountForecast,
	parseDiskCache,
	parseMeta,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	profileStampSource,
	type ReadingsCatalog,
	ReadingsClient,
	type Ref,
	SOURCE_TRUST_RANK,
	writeDiskCacheAtomic,
} from "../readings/index.ts";

process.env.PI_CODING_AGENT_DIR ??= "/nonexistent-pi-cache-keeper-tests";

const GENERATED_AT = "2026-12-05T00:00:00Z";
const SNAPSHOT = { contract_version: 2, dataset_version: "evidence-1", generated_at: GENERATED_AT } as const;
const META = { ...SNAPSHOT, directory: { providers: ["synth"], pi_routes: [] } };
const NOTE = { source: null, date: null, at_least: false, reason: null };
const UNKNOWN_CONTROL = { support: "unknown", default: [], options: null };

/** One published check row, shaped as the v2 API sends it. */
function row(client: string, hits: unknown, checks: unknown, counts: unknown = true): Record<string, unknown> {
	return {
		client,
		label: client,
		kind: "direct",
		date: "2026-12-04",
		seconds: 1800,
		counts,
		checks,
		hits,
		first_miss_s: null,
		asked: null,
	};
}

/** A profile as JSON: the validated keys, plus whatever else the shard carries. */
function profileJson(rely: number | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { retention_s: rely, rely_on_s: rely, through: {}, ...extra };
}

const asProfile = (json: Record<string, unknown>) => json as unknown as CacheProfile;

/** The five sources a profile may rest on, in their published order. */
const SOURCES: readonly ProfileSource[] = ["measured", "providers.dev", "provider-docs", "models.dev", "pi.dev"];

/** A profile's stamp as JSON. */
const stamp = (source: unknown, date: unknown = "2026-12-04") => ({ source, date });

/** A reading of provider `synth` as JSON, its one profile chosen for every request. */
function readingJson(model: string, profile: Record<string, unknown>): Record<string, unknown> {
	return {
		provider: "synth",
		model,
		name: model,
		access: "api",
		canonical_id: null,
		entry: true,
		offers: [],
		pi: [],
		limits: { context: null, input_cap: null, input_window: null, max_output: null },
		limit_notes: { input_window: NOTE, max_output: NOTE },
		modalities: { input: ["text"], output: ["text"] },
		recommended_api: null,
		apis: {},
		controls: { "cache.retention": UNKNOWN_CONTROL, service_tier: UNKNOWN_CONTROL },
		cache: {
			support: "yes",
			short_profile: "short",
			long_profile: null,
			profiles: { short: profile },
			regimes: [{ when: {}, value: "short" }],
		},
		pricing: {
			rates: {
				text: [{ when: {}, value: { input: 1, output: 2, cache_read: 0.1, cache_write: { "*": 1.25 } } }],
				other: [],
				withheld: [],
			},
			billing: [{ when: {}, value: "per_use" }],
			reference: null,
			stamp: { source: null, date: null },
			conditions: [],
		},
	};
}

const shardJson = (readings: Record<string, unknown>[]) => ({ provider: "synth", listing: null, readings });

/**
 * The readings the route cases use: a measured pooled 30 min at 0.83, a 1 h at 0.9 from models.dev, a 30 min at 0.97
 * from provider docs, and a bare 30 min.
 */
const SHARD = shardJson([
	readingJson(
		"a",
		profileJson(1800, {
			hit_rate_inside: 0.83,
			checks: [row("pi", 13, 15), row("direct", 8, 10)],
			stamp: stamp("measured"),
		}),
	),
	readingJson(
		"b",
		profileJson(3600, { hit_rate_inside: 0.9, checks: [row("pi", 9, 10)], stamp: stamp("models.dev") }),
	),
	readingJson(
		"c",
		profileJson(1800, { hit_rate_inside: 0.97, checks: [row("pi", 30, 30)], stamp: stamp("provider-docs") }),
	),
	readingJson("d", profileJson(1800)),
]);

function catalogOf(shard: unknown): ReadingsCatalog {
	return createReadingsCatalog(parseMeta(META), [parseProviderReadings(shard, "synth")], true);
}

const account = (name: string, model: string): { forecast: AccountForecast } => ({
	forecast: parseAccountForecast({
		gateway_protocol: 3,
		account: name,
		model: "m",
		answered: [`synth/${model}`],
		expected: null,
		adds: {},
		billing_mode: null,
	}),
});

const evidenceOf = (value: { hit_rate_inside: number | null; rely_on_checks: CheckTotals | null }) => ({
	hit_rate_inside: value.hit_rate_inside,
	rely_on_checks: value.rely_on_checks,
});

describe("hitRateInside", () => {
	it("gives a finite share from 0 to 1, and null for a missing, null, text, non-finite or out-of-range value", () => {
		assert.equal(hitRateInside(undefined), null);
		assert.equal(hitRateInside(asProfile(profileJson(1800))), null);
		for (const bad of [null, "0.9", Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.2, true, {}]) {
			assert.equal(hitRateInside(asProfile(profileJson(1800, { hit_rate_inside: bad }))), null, String(bad));
		}
		for (const good of [0, 0.83, 1]) {
			assert.equal(hitRateInside(asProfile(profileJson(1800, { hit_rate_inside: good }))), good);
		}
	});
});

describe("checkTotals", () => {
	const totals = (checks: unknown, client: string | null = null) =>
		checkTotals(asProfile(profileJson(1800, { checks })), client);

	it("is null without a profile, without the key, or when the key is not a list", () => {
		assert.equal(checkTotals(undefined, null), null);
		assert.equal(checkTotals(asProfile(profileJson(1800)), null), null);
		for (const bad of [null, "21/25", { hits: 21, checks: 25 }, 25]) assert.equal(totals(bad), null);
	});

	it("sums the rows that count, passing over rows that do not and entries that are not rows", () => {
		const rows = [row("pi", 13, 15), row("direct", 8, 10), row("pi", 0, 40, false), row("pi", 1, 2, "true")];
		assert.deepEqual(totals([...rows, null, "row", 3, [row("pi", 5, 5)]]), { hits: 21, checks: 25 });
	});

	it("takes only the named client's rows when a client is named", () => {
		const rows = [row("pi", 13, 15), row("direct", 8, 10), row("pi", 2, 2)];
		assert.deepEqual(totals(rows, "pi"), { hits: 15, checks: 17 });
		assert.deepEqual(totals(rows, "direct"), { hits: 8, checks: 10 });
		assert.equal(totals(rows, "codex"), null);
	});

	it("is null when any row taken is unreadable, but not for one passed over", () => {
		assert.equal(totals([row("pi", 13, 15), row("direct", 11, 10)]), null);
		for (const [hits, checks] of [
			[1.5, 2],
			[-1, 2],
			["1", 2],
			[1, null],
			[1, Number.MAX_SAFE_INTEGER + 1],
		]) {
			assert.equal(totals([row("pi", 13, 15), row("direct", hits, checks)]), null, `${hits}/${checks}`);
		}
		assert.deepEqual(totals([row("pi", 13, 15), row("direct", 11, 10, false)]), { hits: 13, checks: 15 });
		assert.deepEqual(totals([row("pi", 13, 15), row("direct", 11, 10)], "pi"), { hits: 13, checks: 15 });
	});

	it("is null when no row counts or the rows hold no check", () => {
		assert.equal(totals([]), null);
		assert.equal(totals([row("pi", 13, 15, false)]), null);
		assert.equal(totals([row("pi", 0, 0)]), null);
	});
});

describe("profileStampSource", () => {
	const sourceOf = (extra: Record<string, unknown>) => profileStampSource(asProfile(profileJson(1800, extra)));

	it("gives each of the five sources a profile may rest on, with or without a date", () => {
		for (const source of SOURCES) {
			assert.equal(sourceOf({ stamp: stamp(source) }), source);
			assert.equal(sourceOf({ stamp: stamp(source, null) }), source);
			assert.equal(sourceOf({ stamp: { source } }), source);
		}
	});

	it("is null without a profile, without a stamp, or with a stamp that is not an object", () => {
		assert.equal(profileStampSource(undefined), null);
		assert.equal(sourceOf({}), null);
		for (const bad of [null, "measured", 123, true, [], ["measured"], [stamp("measured")]]) {
			assert.equal(sourceOf({ stamp: bad }), null, JSON.stringify(bad));
		}
	});

	it("is null for a source that is null, missing, unknown or malformed, a listing's included", () => {
		assert.equal(sourceOf({ stamp: { date: "2026-12-04" } }), null);
		const bad = [
			null,
			undefined,
			"foo",
			"listing",
			"Measured",
			" measured",
			"",
			"constructor",
			"__proto__",
			123,
			true,
		];
		for (const source of [...bad, {}, ["measured"], { source: "measured" }]) {
			assert.equal(sourceOf({ stamp: stamp(source) }), null, JSON.stringify(source));
		}
	});
});

describe("SOURCE_TRUST_RANK and isImportedSource", () => {
	it("ranks the three tiers: measured, above providers.dev and provider-docs, above models.dev and pi.dev", () => {
		assert.deepEqual(
			{ ...SOURCE_TRUST_RANK },
			{ measured: 3, "providers.dev": 2, "provider-docs": 2, "models.dev": 1, "pi.dev": 1 },
		);
		assert.ok(Object.isFrozen(SOURCE_TRUST_RANK));
	});

	it("calls only models.dev and pi.dev imported, and not an unknown source", () => {
		assert.deepEqual(SOURCES.filter(isImportedSource), ["models.dev", "pi.dev"]);
		assert.equal(isImportedSource(null), false);
	});
});

describe("combineEvidence", () => {
	const part = (rely: number | null, rate: number | null, checks: CheckTotals | null = null) => ({
		rely_on_s: rely,
		hit_rate_inside: rate,
		rely_on_checks: checks,
	});

	it("gives nothing when the combined lifetime is unknown", () => {
		assert.deepEqual(
			combineEvidence([{ ...part(1800, 0.83, { hits: 21, checks: 25 }), rely_on_source: "measured" }], null),
			{ hit_rate_inside: null, rely_on_checks: null, rely_on_source: null },
		);
		assert.deepEqual(combineEvidence([], 0), { hit_rate_inside: null, rely_on_checks: null, rely_on_source: null });
	});

	it("takes the lowest rate from 0 to 1 of the parts with a lifetime, the longer-lived ones included", () => {
		const parts = [part(1800, 0.97), part(3600, 0.84), part(1800, null), part(7200, Number.NaN)];
		assert.equal(combineEvidence(parts, 1800).hit_rate_inside, 0.84);
		const outOfRange = [part(1800, 0.97), part(1800, -0.2), part(3600, 1.5), part(3600, Number.NEGATIVE_INFINITY)];
		assert.equal(combineEvidence(outOfRange, 1800).hit_rate_inside, 0.97);
		assert.equal(combineEvidence([part(1800, -0.2), part(3600, 1.5)], 1800).hit_rate_inside, null);
		assert.equal(combineEvidence([part(1800, 0.97), part(null, 0.5)], 1800).hit_rate_inside, 0.97);
		assert.equal(combineEvidence([part(1800, null), part(3600, null)], 1800).hit_rate_inside, null);
	});

	it("gives the totals of the parts at the combined lifetime when they agree, and null when two differ", () => {
		const agree = [part(1800, 1, { hits: 21, checks: 25 }), part(1800, 1, { hits: 21, checks: 25 })];
		assert.deepEqual(combineEvidence(agree, 1800).rely_on_checks, { hits: 21, checks: 25 });
		const differ = [part(1800, 1, { hits: 21, checks: 25 }), part(1800, 1, { hits: 30, checks: 30 })];
		assert.equal(combineEvidence(differ, 1800).rely_on_checks, null);
		const sameHits = [part(0, null, { hits: 28, checks: 52 }), part(0, null, { hits: 28, checks: 53 })];
		assert.equal(combineEvidence(sameHits, 0).rely_on_checks, null);
	});

	it("passes over the totals of longer-lived parts", () => {
		const parts = [part(1800, 0.83, { hits: 21, checks: 25 }), part(3600, 0.9, { hits: 9, checks: 10 })];
		assert.deepEqual(combineEvidence(parts, 1800), {
			hit_rate_inside: 0.83,
			rely_on_checks: { hits: 21, checks: 25 },
			rely_on_source: null,
		});
		assert.equal(
			combineEvidence([part(1800, 0.83), part(3600, 0.9, { hits: 9, checks: 10 })], 1800).rely_on_checks,
			null,
		);
	});

	it("gives no totals when any part at the combined lifetime has none, whatever the others agree on", () => {
		const parts = [part(0, null, null), part(0, null, { hits: 21, checks: 25 })];
		assert.equal(combineEvidence(parts, 0).rely_on_checks, null);
		const reversed = [
			part(0, null, { hits: 21, checks: 25 }),
			part(0, null, { hits: 21, checks: 25 }),
			part(0, null, null),
		];
		assert.equal(combineEvidence(reversed, 0).rely_on_checks, null);
		assert.equal(combineEvidence([part(0, null, null), part(0, null, null)], 0).rely_on_checks, null);
		const longerUnknown = [part(0, null, { hits: 28, checks: 52 }), part(1800, 0.9, null)];
		assert.deepEqual(combineEvidence(longerUnknown, 0).rely_on_checks, { hits: 28, checks: 52 });
	});
});

describe("combineEvidence: the source the combined lifetime rests on", () => {
	const at = (rely: number | null, source: ProfileSource | null) => ({
		rely_on_s: rely,
		hit_rate_inside: null,
		rely_on_checks: null,
		rely_on_source: source,
	});
	const sourceOf = (parts: Parameters<typeof combineEvidence>[0], combined: number | null = 1800) =>
		combineEvidence(parts, combined).rely_on_source;

	/** Every pair of sources, an unknown one (`null`) included, and what the two combine into. */
	const PAIRS: readonly [ProfileSource | null, ProfileSource | null, ProfileSource | null][] = [
		["measured", "measured", "measured"],
		["measured", "providers.dev", "providers.dev"],
		["measured", "provider-docs", "provider-docs"],
		["measured", "models.dev", "models.dev"],
		["measured", "pi.dev", "pi.dev"],
		["measured", null, null],
		["providers.dev", "providers.dev", "providers.dev"],
		["providers.dev", "provider-docs", "provider-docs"],
		["providers.dev", "models.dev", "models.dev"],
		["providers.dev", "pi.dev", "pi.dev"],
		["providers.dev", null, null],
		["provider-docs", "provider-docs", "provider-docs"],
		["provider-docs", "models.dev", "models.dev"],
		["provider-docs", "pi.dev", "pi.dev"],
		["provider-docs", null, null],
		["models.dev", "models.dev", "models.dev"],
		["models.dev", "pi.dev", "pi.dev"],
		["models.dev", null, "models.dev"],
		["pi.dev", "pi.dev", "pi.dev"],
		["pi.dev", null, "pi.dev"],
		[null, null, null],
	];

	it("lists every pair once", () => {
		const all = [...SOURCES, null];
		const unordered = (left: unknown, right: unknown) => [String(left), String(right)].sort().join(" + ");
		const listed = PAIRS.map(([left, right]) => unordered(left, right)).sort();
		const expected = all.flatMap((left, index) => all.slice(index).map((right) => unordered(left, right))).sort();
		assert.deepEqual(listed, expected);
	});

	it("gives the least trusted of every pair, failing closed, in either order and whichever lifetime is longer", () => {
		for (const [left, right, expected] of PAIRS) {
			const label = `${left} + ${right}`;
			assert.equal(sourceOf([at(1800, left), at(1800, right)]), expected, label);
			assert.equal(sourceOf([at(1800, right), at(1800, left)]), expected, `${label}, reversed`);
			assert.equal(sourceOf([at(1800, left), at(3600, right)]), expected, `${label}, the second longer`);
			assert.equal(sourceOf([at(3600, left), at(1800, right)]), expected, `${label}, the first longer`);
			assert.equal(sourceOf([at(0, left), at(0, right)], 0), expected, `${label}, both at 0`);
		}
	});

	it("fails closed over three parts: an imported source wins over an unknown one, an unknown over a verified one", () => {
		assert.equal(sourceOf([at(1800, "measured"), at(1800, "provider-docs"), at(3600, null)]), null);
		assert.equal(sourceOf([at(1800, "measured"), at(3600, null), at(1800, "pi.dev")]), "pi.dev");
		assert.equal(sourceOf([at(1800, null), at(1800, "models.dev"), at(3600, "measured")]), "models.dev");
		assert.equal(sourceOf([at(1800, "pi.dev"), at(1800, null), at(3600, "models.dev")]), "pi.dev");
		assert.equal(
			sourceOf([at(1800, "measured"), at(3600, "providers.dev"), at(1800, "provider-docs")]),
			"provider-docs",
		);
	});

	it("gives a lone part's source, and passes over the source of a part without a lifetime", () => {
		for (const source of [...SOURCES, null]) assert.equal(sourceOf([at(300, source)], 300), source);
		assert.equal(sourceOf([at(1800, "measured"), at(null, "models.dev")]), "measured");
		assert.equal(sourceOf([at(1800, "provider-docs"), at(null, null)]), "provider-docs");
		assert.equal(sourceOf([at(null, "measured")]), null);
	});

	it("is null when the combined lifetime is unknown, or no part has one", () => {
		for (const source of SOURCES) assert.equal(sourceOf([at(1800, source), at(1800, source)], null), null);
		assert.equal(sourceOf([], 0), null);
		assert.equal(sourceOf([at(null, "measured"), at(null, "pi.dev")]), null);
	});

	it("counts a part that gives no source, or one it cannot read, as unknown", () => {
		const bare = { rely_on_s: 1800, hit_rate_inside: null, rely_on_checks: null };
		assert.equal(sourceOf([at(1800, "measured"), bare]), null);
		assert.equal(sourceOf([bare, at(1800, "models.dev")]), "models.dev");
		for (const bad of ["listing", "foo", "constructor", 123, undefined]) {
			const odd = { ...bare, rely_on_source: bad as unknown as ProfileSource };
			assert.equal(sourceOf([at(1800, "measured"), odd]), null, String(bad));
			assert.equal(sourceOf([odd, at(1800, "pi.dev")]), "pi.dev", String(bad));
		}
	});
});

describe("evaluateReading with published evidence", () => {
	const reading = (profile: Record<string, unknown>) =>
		catalogOf(shardJson([readingJson("x", profile)])).lookup("synth/x")!;
	const rows = [row("pi", 13, 15), row("direct", 8, 10), row("codex", 1, 4, false)];

	it("carries the profile's rate and the totals of every row that counts", () => {
		const result = evaluateReading(
			reading(profileJson(1800, { hit_rate_inside: 0.83, checks: rows })),
			{},
			GENERATED_AT,
		);
		assert.equal(result.rely_on_s, 1800);
		assert.deepEqual(evidenceOf(result), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
		const named = evaluateReading(
			reading(profileJson(1800, { hit_rate_inside: 0.83, checks: rows })),
			{},
			GENERATED_AT,
			"pi",
		);
		assert.deepEqual(evidenceOf(named), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
	});

	it("gives no rate when the client's own figure in `through` wins, and only that client's totals", () => {
		const profile = profileJson(1800, { hit_rate_inside: 0.83, checks: rows, through: { pi: 1200 } });
		const result = evaluateReading(reading(profile), {}, GENERATED_AT, "pi");
		assert.equal(result.rely_on_s, 1200);
		assert.deepEqual(evidenceOf(result), { hit_rate_inside: null, rely_on_checks: { hits: 13, checks: 15 } });
		const other = evaluateReading(reading(profile), {}, GENERATED_AT, "direct");
		assert.equal(other.rely_on_s, 1800);
		assert.deepEqual(evidenceOf(other), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
	});

	it("gives neither for a profile without the keys, or when the request's cache settings cannot be known", () => {
		const bare = evaluateReading(reading(profileJson(1800)), {}, GENERATED_AT);
		assert.deepEqual(evidenceOf(bare), { hit_rate_inside: null, rely_on_checks: null });
		const full = reading(profileJson(1800, { hit_rate_inside: 0.83, checks: rows }));
		const unknown = evaluateReading(full, {}, GENERATED_AT, null, true);
		assert.equal(unknown.rely_on_s, null);
		assert.deepEqual(evidenceOf(unknown), { hit_rate_inside: null, rely_on_checks: null });
	});

	it("still validates a shard whose profile carries malformed evidence, and reads it as nothing", () => {
		const profile = profileJson(1800, { hit_rate_inside: "bad", checks: "bad" });
		const shard = parseProviderReadings(shardJson([readingJson("x", profile)]), "synth");
		assert.equal(shard.readings.length, 1);
		const result = evaluateReading(shard.readings[0]!, {}, GENERATED_AT);
		assert.equal(result.rely_on_s, 1800);
		assert.deepEqual(evidenceOf(result), { hit_rate_inside: null, rely_on_checks: null });
	});

	it("gives the source the profile's stamp names for its lifetime", () => {
		const imported = evaluateReading(reading(profileJson(300, { stamp: stamp("models.dev") })), {}, GENERATED_AT);
		assert.equal(imported.rely_on_s, 300);
		assert.equal(imported.rely_on_source, "models.dev");
		for (const source of SOURCES) {
			const result = evaluateReading(reading(profileJson(300, { stamp: stamp(source) })), {}, GENERATED_AT, "pi");
			assert.equal(result.rely_on_source, source);
		}
		const zero = evaluateReading(reading(profileJson(0, { stamp: stamp("measured") })), {}, GENERATED_AT);
		assert.deepEqual([zero.rely_on_s, zero.rely_on_source], [0, "measured"]);
		const unstamped = evaluateReading(reading(profileJson(300)), {}, GENERATED_AT);
		assert.deepEqual([unstamped.rely_on_s, unstamped.rely_on_source], [300, null]);
	});

	it("gives no source without a lifetime, or when the request's cache settings cannot be known", () => {
		const none = evaluateReading(reading(profileJson(null, { stamp: stamp("measured") })), {}, GENERATED_AT);
		assert.deepEqual([none.rely_on_s, none.rely_on_source], [null, null]);
		const stamped = reading(profileJson(300, { stamp: stamp("measured") }));
		const unknown = evaluateReading(stamped, {}, GENERATED_AT, null, true);
		assert.deepEqual([unknown.rely_on_s, unknown.rely_on_source], [null, null]);
	});

	it("calls a client's own figure in `through` measured, whatever the profile's stamp says", () => {
		const profile = reading(profileJson(1800, { stamp: stamp("models.dev"), through: { pi: 1200 } }));
		const own = evaluateReading(profile, {}, GENERATED_AT, "pi");
		assert.deepEqual([own.rely_on_s, own.rely_on_source], [1200, "measured"]);
		const other = evaluateReading(profile, {}, GENERATED_AT, "direct");
		assert.deepEqual([other.rely_on_s, other.rely_on_source], [1800, "models.dev"]);
		const anyone = evaluateReading(profile, {}, GENERATED_AT);
		assert.deepEqual([anyone.rely_on_s, anyone.rely_on_source], [1800, "models.dev"]);
		const unstated = reading(profileJson(null, { stamp: stamp(null, null), through: { pi: 150 } }));
		const ownOnly = evaluateReading(unstated, {}, GENERATED_AT, "pi");
		assert.deepEqual([ownOnly.rely_on_s, ownOnly.rely_on_source], [150, "measured"]);
		const nobody = evaluateReading(unstated, {}, GENERATED_AT, "direct");
		assert.deepEqual([nobody.rely_on_s, nobody.rely_on_source], [null, null]);
	});

	it("still validates a shard whose profile carries a malformed stamp, and reads its source as unknown", () => {
		const malformed = ["bad", 123, null, [], stamp("foo"), stamp(123), stamp("listing"), { date: "2026-12-04" }];
		for (const bad of malformed) {
			const shard = parseProviderReadings(shardJson([readingJson("x", profileJson(1800, { stamp: bad }))]), "synth");
			assert.equal(shard.readings.length, 1);
			const result = evaluateReading(shard.readings[0]!, {}, GENERATED_AT);
			assert.deepEqual([result.rely_on_s, result.rely_on_source], [1800, null], JSON.stringify(bad));
		}
	});
});

describe("combineRoute with published evidence", () => {
	const catalog = catalogOf(SHARD);
	const route = (...accounts: { forecast: AccountForecast | null }[]) =>
		combineRoute(catalog, accounts, { facts: {} });

	it("gives the lowest rate and the totals of the account the lifetime rests on", () => {
		const estimate = route(account("one", "a"), account("two", "b"));
		assert.equal(estimate.rely_on_s, 1800);
		assert.deepEqual(evidenceOf(estimate), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
	});

	it("gives the totals when every account reaches the same entry, and none when entries at the lifetime differ or one has none", () => {
		assert.deepEqual(evidenceOf(route(account("one", "a"), account("two", "a"))), {
			hit_rate_inside: 0.83,
			rely_on_checks: { hits: 21, checks: 25 },
		});
		assert.deepEqual(evidenceOf(route(account("one", "a"), account("two", "c"))), {
			hit_rate_inside: 0.83,
			rely_on_checks: null,
		});
		assert.deepEqual(evidenceOf(route(account("one", "d"), account("two", "a"))), {
			hit_rate_inside: 0.83,
			rely_on_checks: null,
		});
	});

	it("gives neither when no account is known, or one is not", () => {
		assert.deepEqual(evidenceOf(route()), { hit_rate_inside: null, rely_on_checks: null });
		const withUnknown = route(account("one", "a"), { forecast: null });
		assert.equal(withUnknown.rely_on_s, null);
		assert.deepEqual(evidenceOf(withUnknown), { hit_rate_inside: null, rely_on_checks: null });
	});
});

describe("combineRoute with published sources", () => {
	/** One 30 min reading per source and a bare one; a 1 h one from models.dev, and one that gives `pi` 20 min. */
	const catalog = catalogOf(
		shardJson([
			readingJson("m", profileJson(1800, { stamp: stamp("measured") })),
			readingJson("v", profileJson(1800, { stamp: stamp("providers.dev") })),
			readingJson("p", profileJson(1800, { stamp: stamp("provider-docs") })),
			readingJson("i", profileJson(1800, { stamp: stamp("models.dev") })),
			readingJson("k", profileJson(1800, { stamp: stamp("pi.dev") })),
			readingJson("n", profileJson(1800)),
			readingJson("h", profileJson(3600, { stamp: stamp("models.dev") })),
			readingJson("t", profileJson(3600, { stamp: stamp("models.dev"), through: { pi: 1200 } })),
		]),
	);
	const route = (models: readonly string[], client: string | null = null) =>
		combineRoute(
			catalog,
			models.map((model, index) => account(`account-${index}`, model)),
			{ facts: {}, client },
		);

	it("gives the least trusted source of the accounts' lifetimes, failing closed, in any order", () => {
		const cases: [readonly string[], ProfileSource | null][] = [
			[["m"], "measured"],
			[["m", "m"], "measured"],
			[["m", "v"], "providers.dev"],
			[["m", "p"], "provider-docs"],
			[["v", "p"], "provider-docs"],
			[["m", "i"], "models.dev"],
			[["m", "h"], "models.dev"],
			[["p", "k"], "pi.dev"],
			[["i", "k"], "pi.dev"],
			[["m", "n"], null],
			[["i", "n"], "models.dev"],
			[["m", "p", "n"], null],
			[["m", "n", "k"], "pi.dev"],
		];
		for (const [models, expected] of cases) {
			assert.equal(route(models).rely_on_s, 1800, models.join(" + "));
			assert.equal(route(models).rely_on_source, expected, models.join(" + "));
			assert.equal(route([...models].reverse()).rely_on_source, expected, `${models.join(" + ")}, reversed`);
		}
	});

	it("counts a client's own figure as measured, beside the stamps of the other accounts", () => {
		const own = route(["t"], "pi");
		assert.deepEqual([own.rely_on_s, own.rely_on_source], [1200, "measured"]);
		const stated = route(["t"]);
		assert.deepEqual([stated.rely_on_s, stated.rely_on_source], [3600, "models.dev"]);
		const withMeasured = route(["t", "m"], "pi");
		assert.deepEqual([withMeasured.rely_on_s, withMeasured.rely_on_source], [1200, "measured"]);
		const withDocs = route(["p", "t"], "pi");
		assert.deepEqual([withDocs.rely_on_s, withDocs.rely_on_source], [1200, "provider-docs"]);
	});

	it("gives no source when the combined lifetime is unknown: no account, or one nothing is known of", () => {
		assert.equal(route([]).rely_on_source, null);
		const withUnknown = combineRoute(catalog, [account("one", "m"), { forecast: null }], { facts: {} });
		assert.deepEqual([withUnknown.rely_on_s, withUnknown.rely_on_source], [null, null]);
		const unlisted = route(["m", "missing"]);
		assert.deepEqual([unlisted.rely_on_s, unlisted.rely_on_source], [null, null]);
	});
});

describe("published evidence end to end: shard JSON, decode, disk cache, evaluation", () => {
	const dirs: string[] = [];
	const tempPath = () => {
		const dir = mkdtempSync(join(tmpdir(), "pck-evidence-"));
		dirs.push(dir);
		return join(dir, "tmp", "readings.json");
	};
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const envelopeText = JSON.stringify({ meta: SNAPSHOT, data: SHARD });

	function assertEvidence(catalog: ReadingsCatalog): void {
		const reading = catalog.lookup("synth/a" as Ref);
		assert.ok(reading, "reading read back");
		const result = evaluateReading(reading, {}, catalog.snapshot!.generated_at);
		assert.equal(result.rely_on_s, 1800);
		assert.deepEqual(evidenceOf(result), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
		assert.equal(result.rely_on_source, "measured");
		const estimate = combineRoute(catalog, [account("one", "a"), account("two", "b")], { facts: {} });
		assert.deepEqual(evidenceOf(estimate), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
		assert.equal(estimate.rely_on_source, "models.dev");
		const docs = combineRoute(catalog, [account("one", "a"), account("two", "c")], { facts: {} });
		assert.equal(docs.rely_on_source, "provider-docs");
		const unstamped = combineRoute(catalog, [account("one", "a"), account("two", "d")], { facts: {} });
		assert.equal(unstamped.rely_on_source, null);
	}

	it("keeps every key through the decode, the atomic write and the checked read back", () => {
		const path = tempPath();
		const envelope = parseProviderReadingEnvelope(JSON.parse(envelopeText), "synth");
		const meta = parseMeta(META);
		const written = writeDiskCacheAtomic(path, {
			format: 1,
			checked_at: "2026-12-05T12:00:00Z",
			snapshot: SNAPSHOT,
			meta: { etag: '"meta"', body: meta },
			providers: { synth: { etag: '"synth"', body: envelope } },
		});
		assert.equal(written, true);
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(onDisk.providers.synth.body.data.readings[1].cache.profiles.short.stamp, stamp("models.dev"));
		const cache = parseDiskCache(onDisk);
		assert.ok(cache, "disk cache read back");
		const shards = Object.values(cache.providers).map((shard) => shard.body.data as ProviderReadings);
		assertEvidence(createReadingsCatalog(cache.meta.body, shards, true));
	});

	it("keeps every key through the client's fetch, its disk cache, and an offline client reading that cache", async () => {
		const cachePath = tempPath();
		const now = () => Date.parse("2026-12-05T12:00:00Z");
		const answer = (body: string, etag: string) =>
			new Response(body, { status: 200, headers: { "content-type": "application/json", etag } });
		const fetched: string[] = [];
		const online = new ReadingsClient({
			cachePath,
			now,
			offline: () => false,
			fetch: async (input) => {
				const url = String(input);
				fetched.push(url);
				if (url.endsWith("/meta")) return answer(JSON.stringify(META), '"meta"');
				if (url.endsWith("/readings/synth")) return answer(envelopeText, '"synth"');
				throw new Error(`Unexpected URL ${url}`);
			},
		});
		assertEvidence(await online.ensureProviders(["synth"]));
		assert.deepEqual(fetched, ["https://providers.dev/api/v2/meta", "https://providers.dev/api/v2/readings/synth"]);
		const onDisk = JSON.parse(readFileSync(cachePath, "utf8"));
		const profile = onDisk.providers.synth.body.data.readings[0].cache.profiles.short;
		assert.equal(profile.hit_rate_inside, 0.83);
		assert.equal(profile.checks.length, 2);
		assert.deepEqual(profile.stamp, stamp("measured"));
		const offline = new ReadingsClient({
			cachePath,
			now,
			offline: () => true,
			fetch: () => {
				throw new Error("network forbidden offline");
			},
		});
		assertEvidence(await offline.ensureProviders(["synth"]));
	});
});

describe("profile stamps in the published examples", () => {
	type RawShard = ProviderReadings & {
		readings: { cache: { profiles: Record<string, { stamp?: { source?: unknown } }> } }[];
	};
	const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "examples.json"), "utf8")) as {
		contract_version: 2;
		dataset_version: string;
		generated_at: string;
		directory: unknown;
		providers: RawShard[];
	};
	const shards = fixture.providers.map((shard) => parseProviderReadings(shard, shard.provider));
	const { contract_version, dataset_version, generated_at, directory } = fixture;
	const meta = parseMeta({ contract_version, dataset_version, generated_at, directory });
	const catalog = createReadingsCatalog(meta, shards, true);

	it("reads each profile's source as its shard states it, after validation", () => {
		const tally: Record<string, number> = {};
		for (const [shardIndex, shard] of shards.entries()) {
			const raw = fixture.providers[shardIndex]!;
			assert.equal(shard.readings.length, raw.readings.length, shard.provider);
			for (const [readingIndex, reading] of shard.readings.entries()) {
				for (const [id, profile] of Object.entries(reading.cache.profiles)) {
					const stated = raw.readings[readingIndex]!.cache.profiles[id]!.stamp?.source;
					const label = `${reading.provider}/${reading.model} ${id}`;
					assert.equal(profileStampSource(profile), stated, label);
					const key = `${profile.rely_on_s === null ? "no lifetime" : "lifetime"}: ${stated}`;
					tally[key] = (tally[key] ?? 0) + 1;
				}
			}
		}
		// Every profile with a lifetime names its source; none rests on pi.dev in this dataset.
		assert.deepEqual(tally, {
			"lifetime: measured": 124,
			"lifetime: providers.dev": 22,
			"lifetime: provider-docs": 1,
			"lifetime: models.dev": 258,
			"no lifetime: null": 499,
		});
	});

	it("calls a gateway's own figure measured where the profile's stamp says models.dev", () => {
		const astra = catalog.lookup("openrouter/openai/gpt-6-astra")!;
		const facts = { cache_hint: "30m" };
		const direct = evaluateReading(astra, facts, generated_at);
		assert.deepEqual([direct.rely_on_s, direct.rely_on_source], [1800, "models.dev"]);
		const gateway = evaluateReading(astra, facts, generated_at, "cliproxyapi");
		assert.deepEqual([gateway.rely_on_s, gateway.rely_on_source], [1800, "measured"]);
		const flash = catalog.lookup("openrouter/deepseek/deepseek-v4.1-flash")!;
		const unstated = evaluateReading(flash, {}, generated_at);
		assert.deepEqual([unstated.rely_on_s, unstated.rely_on_source], [null, null]);
		const own = evaluateReading(flash, {}, generated_at, "cliproxyapi");
		assert.deepEqual([own.rely_on_s, own.rely_on_source], [150, "measured"]);
	});
});
