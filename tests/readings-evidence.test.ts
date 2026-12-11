/**
 * The evidence a cache profile publishes beside its lifetime (`hit_rate_inside`, `checks`), read tolerantly after
 * validation: per reading, per route of several accounts, and end to end from a shard's JSON through the decode and
 * the readings disk cache.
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
	type ProviderReadings,
	parseAccountForecast,
	parseDiskCache,
	parseMeta,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	type ReadingsCatalog,
	ReadingsClient,
	type Ref,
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

/** The three readings the route cases use: a pooled 30 min at 0.83, a 1 h at 0.9, a 30 min at 0.97. */
const SHARD = shardJson([
	readingJson("a", profileJson(1800, { hit_rate_inside: 0.83, checks: [row("pi", 13, 15), row("direct", 8, 10)] })),
	readingJson("b", profileJson(3600, { hit_rate_inside: 0.9, checks: [row("pi", 9, 10)] })),
	readingJson("c", profileJson(1800, { hit_rate_inside: 0.97, checks: [row("pi", 30, 30)] })),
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

describe("combineEvidence", () => {
	const part = (rely: number | null, rate: number | null, checks: CheckTotals | null = null) => ({
		rely_on_s: rely,
		hit_rate_inside: rate,
		rely_on_checks: checks,
	});

	it("gives nothing when the combined lifetime is unknown", () => {
		assert.deepEqual(combineEvidence([part(1800, 0.83, { hits: 21, checks: 25 })], null), {
			hit_rate_inside: null,
			rely_on_checks: null,
		});
		assert.deepEqual(combineEvidence([], 0), { hit_rate_inside: null, rely_on_checks: null });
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
		const estimate = combineRoute(catalog, [account("one", "a"), account("two", "b")], { facts: {} });
		assert.deepEqual(evidenceOf(estimate), { hit_rate_inside: 0.83, rely_on_checks: { hits: 21, checks: 25 } });
	}

	it("keeps both keys through the decode, the atomic write and the checked read back", () => {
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
		const cache = parseDiskCache(JSON.parse(readFileSync(path, "utf8")));
		assert.ok(cache, "disk cache read back");
		const shards = Object.values(cache.providers).map((shard) => shard.body.data as ProviderReadings);
		assertEvidence(createReadingsCatalog(cache.meta.body, shards, true));
	});

	it("keeps both keys through the client's fetch, its disk cache, and an offline client reading that cache", async () => {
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
