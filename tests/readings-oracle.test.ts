import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type AccountForecast,
	type AnsweredAttempt,
	type ClaudeBlock,
	type ClaudeObservation,
	captureBlockTtls,
	combineRoute,
	compareCodePoints,
	createReadingsCatalog,
	evaluateReading,
	FACT_KEYS,
	forecastClaudeBlock,
	instantKey,
	isDay,
	isInstant,
	match,
	normalizeFacts,
	type One,
	observeCacheBody,
	observeClaudeAnswer,
	type ProviderReadings,
	parseAccountForecast,
	parseAnsweredAttempt,
	parseMeta,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	parseWhen,
	piInput,
	priceSizeThresholds,
	type Reading,
	type Ref,
	settleClaudeWrite,
	splitRef,
} from "../readings/index.ts";

process.env.PI_CODING_AGENT_DIR ??= "/nonexistent-pi-cache-keeper-tests";

const EXPECTED_SHA256 = "1dd9f9abdd5982848c42a9da0c39e0ea74bf5631688770bef1063aafdfc4c4a1";
const EXPECTED_BYTES = 7_964_738;
const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "examples.json");

type ExampleCase = {
	id: string;
	route: { provider: string; model: string };
	facts: Record<string, unknown>;
	expect: Record<string, unknown>;
	client?: string;
	body?: Record<string, unknown>;
	block?: Record<string, unknown>;
	snapshot?: One<ProviderReadings>;
	snapshot_case?: string;
	forecast?: AccountForecast;
	forecast_block?: ClaudeBlock;
	answer?: Pick<AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry">;
	observed_attempt?: Pick<AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry" | "api" | "write_tokens">;
	observation?: ClaudeObservation;
	total?: number | null;
};

type ExamplesFixture = {
	contract_version: 2;
	dataset_version: string;
	generated_at: string;
	directory: {
		providers: string[];
		pi_routes: { pi_provider: string; api_key: string[] | null; login: string[] | null }[];
	};
	providers: ProviderReadings[];
	cases: ExampleCase[];
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function assertMatchesObject(actual: unknown, expected: unknown, label: string): void {
	if (Array.isArray(expected)) {
		assert.ok(Array.isArray(actual), `${label}: expected array`);
		assert.equal(actual.length, expected.length, `${label}: array length`);
		for (let i = 0; i < expected.length; i++) assertMatchesObject(actual[i], expected[i], `${label}[${i}]`);
		return;
	}
	if (isPlainObject(expected)) {
		assert.ok(isPlainObject(actual), `${label}: expected object`);
		for (const [k, v] of Object.entries(expected)) {
			assert.ok(k in actual, `${label}: missing key ${k}`);
			assertMatchesObject(actual[k], v, `${label}.${k}`);
		}
		return;
	}
	assert.deepEqual(actual, expected, label);
}

// Verify exact raw bytes and SHA-256 BEFORE parsing the fixture JSON.
const rawBytes = readFileSync(FIXTURE_PATH);
const rawSha256 = createHash("sha256").update(rawBytes).digest("hex");
assert.equal(rawSha256, EXPECTED_SHA256, "examples.json SHA-256 mismatch before parse");
assert.equal(rawBytes.byteLength, EXPECTED_BYTES, "examples.json byte length mismatch before parse");
const fixture = JSON.parse(rawBytes.toString("utf8")) as ExamplesFixture;

const rootMeta = parseMeta({
	contract_version: fixture.contract_version,
	dataset_version: fixture.dataset_version,
	generated_at: fixture.generated_at,
	directory: fixture.directory,
});
const parsedProviders = fixture.providers.map((p) => parseProviderReadings(p, p.provider));
const catalog = createReadingsCatalog(rootMeta, parsedProviders, true);
const byId = new Map(fixture.cases.map((c) => [c.id, c]));

const ALL_EXPECT_KEYS = new Set([
	"access",
	"billing",
	"block_ttls",
	"cache_read",
	"cache_write",
	"conditions",
	"input",
	"limits",
	"output",
	"output_kinds",
	"price",
	"recommended_api",
	"reference",
	"reference_ref",
	"registration",
	"rely_on_s",
	"retention_s",
	"settled_mode",
	"withheld",
	"write_tokens",
	"write_usd",
]);

const SETTLED_KEYS = new Set(["settled_mode", "billing", "block_ttls", "write_tokens", "write_usd"]);
const EVAL_KEYS = new Set([
	"access",
	"billing",
	"reference",
	"reference_ref",
	"price",
	"input",
	"output",
	"cache_read",
	"cache_write",
	"retention_s",
	"rely_on_s",
	"recommended_api",
	"registration",
	"limits",
	"output_kinds",
	"withheld",
	"conditions",
]);

function resolveCaseReading(vector: ExampleCase): { generatedAt: string; reading: Reading } {
	const { provider, model } = vector.route;
	const ref = `${provider}/${model}` as Ref;
	const altRaw = vector.snapshot ?? (vector.snapshot_case ? byId.get(vector.snapshot_case)?.snapshot : undefined);
	if (vector.snapshot_case && !altRaw) throw new Error(`Missing snapshot_case ${vector.snapshot_case}`);
	if (altRaw) {
		const env = parseProviderReadingEnvelope(altRaw, provider);
		const altMeta = parseMeta({
			...env.meta,
			directory: { providers: [env.data.provider], pi_routes: [] },
		});
		const altCatalog = createReadingsCatalog(altMeta, [env.data], true);
		const reading = altCatalog.lookup(ref);
		if (!reading) throw new Error(`Missing alternate reading ${ref}`);
		return { generatedAt: env.meta.generated_at, reading };
	}
	const reading = catalog.lookup(ref);
	if (!reading) throw new Error(`Missing fixture reading ${ref}`);
	return { generatedAt: fixture.generated_at, reading };
}

describe("v2 offline oracle conformance (examples.json)", () => {
	it("verifies raw fixture SHA-256, metadata, provider shards, cohorts, and exact 346-case / 585-field inventory", () => {
		assert.equal(rawSha256, EXPECTED_SHA256);
		assert.equal(rawBytes.byteLength, EXPECTED_BYTES);
		assert.equal(rootMeta.contract_version, 2);
		assert.deepEqual(
			parsedProviders.map((p) => p.provider),
			fixture.directory.providers,
		);
		assert.equal(parsedProviders.length, 45);
		assert.equal(byId.size, 346);
		assert.equal(fixture.cases.length, 346);
		assert.equal(fixture.cases.filter((c) => c.snapshot !== undefined).length, 4);
		assert.equal(fixture.cases.filter((c) => c.snapshot_case !== undefined).length, 10);
		const forecastCases = fixture.cases.filter((c) => c.forecast !== undefined);
		assert.equal(forecastCases.length, 8);
		assert.ok(forecastCases.every((c) => c.forecast!.account === "claude-account"));
		assert.equal(fixture.cases.filter((c) => c.observation !== undefined).length, 6);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("withheld-")).length, 167);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("included-")).length, 45);

		const vercelHistogram = new Map<string, number>();
		let vercelCount = 0;
		const seenExpectKeys = new Set<string>();
		let totalExpectedFields = 0;
		for (const c of fixture.cases) {
			if (c.id.startsWith("vercel-matrix-")) {
				vercelCount++;
				const key = String(c.expect.retention_s);
				vercelHistogram.set(key, (vercelHistogram.get(key) ?? 0) + 1);
			}
			for (const k of Object.keys(c.expect)) {
				assert.equal(ALL_EXPECT_KEYS.has(k), true, `${c.id}: unrecognized expect key ${k}`);
				seenExpectKeys.add(k);
				totalExpectedFields++;
			}
		}
		assert.equal(vercelCount, 36);
		assert.deepEqual(Object.fromEntries(vercelHistogram), { "3600": 1, "300": 28, null: 7 });
		assert.deepEqual(seenExpectKeys, ALL_EXPECT_KEYS);
		assert.equal(totalExpectedFields, 585);
	});

	it("evaluates ALL 346 cases and asserts ALL 585 expected fields with zero skips", () => {
		let evaluatedCases = 0;
		let assertedFields = 0;
		for (const vector of fixture.cases) {
			const { reading, generatedAt } = resolveCaseReading(vector);
			const facts = normalizeFacts(vector.facts);
			for (const [name, value] of Object.entries(vector.facts)) {
				assert.equal((FACT_KEYS as readonly string[]).includes(name), true, `${vector.id}: fact ${name}`);
				if (value !== null)
					assert.deepEqual(facts[name as keyof typeof facts], value, `${vector.id}: fact ${name}`);
			}
			if (vector.forecast) {
				// Must decode unmodified, including opaque "claude-account" identifiers.
				const decodedForecast = parseAccountForecast(vector.forecast);
				assert.deepEqual(decodedForecast, vector.forecast, `${vector.id}: forecast`);
			}
			if (vector.body) {
				assertMatchesObject(
					facts,
					observeCacheBody(reading, facts, vector.body, vector.block),
					`${vector.id}: observeCacheBody`,
				);
			}
			if (vector.observation && vector.observed_attempt && vector.answer) {
				const attempt = observeClaudeAnswer(vector.observed_attempt, vector.observation);
				assert.deepEqual(parseAnsweredAttempt(attempt), attempt, `${vector.id}: parseAnsweredAttempt`);
				const settled = settleClaudeWrite(
					reading,
					facts,
					generatedAt,
					vector.answer,
					attempt,
					vector.total ?? null,
				);
				for (const [key, expected] of Object.entries(vector.expect)) {
					assert.equal(SETTLED_KEYS.has(key), true, `${vector.id}: unsupported settled key ${key}`);
					assertMatchesObject(settled, { [key]: expected }, `${vector.id}.${key}`);
					assertedFields++;
				}
				evaluatedCases++;
				continue;
			}
			let unknownRewrite = false;
			if (vector.forecast && vector.forecast_block) {
				const fc = forecastClaudeBlock(vector.forecast, vector.forecast_block);
				unknownRewrite = fc.unknown_rewrite;
				if (!unknownRewrite) assert.equal(fc.cache_hint, facts.cache_hint, `${vector.id}: forecast cache_hint`);
			}
			const res = evaluateReading(reading, facts, generatedAt, vector.client ?? null, unknownRewrite);
			const actual: Record<string, unknown> = {
				...res,
				input: res.price[0],
				output: res.price[1],
				cache_read: res.price[2],
				cache_write: res.price[3],
			};
			for (const [key, expected] of Object.entries(vector.expect)) {
				assert.equal(EVAL_KEYS.has(key), true, `${vector.id}: unsupported eval key ${key}`);
				assertMatchesObject(actual, { [key]: expected }, `${vector.id}.${key}`);
				assertedFields++;
			}
			evaluatedCases++;
		}
		assert.equal(evaluatedCases, 346);
		assert.equal(assertedFields, 585);
	});

	it("preserves Astra UltraFast snapshot rebuild invariants and Claude wire-order marker capture", () => {
		for (const id of ["astra-boundary-rebuild", "astra-noon-rebuild"]) {
			const { reading } = resolveCaseReading(byId.get(id)!);
			const rows = reading.pricing.rates.text.filter(({ when }) => when.service_tier === "ultrafast");
			assert.ok(rows.length > 0);
			assert.equal(
				rows.every(({ when }) => !when.date_range && when.batch === false),
				true,
			);
			assert.equal(JSON.stringify(reading).includes("2027-03-01"), false);
		}
		const short = { cache_control: { type: "ephemeral" } };
		const hour = { cache_control: { type: "ephemeral", ttl: "1h" } };
		const unknown = { cache_control: { type: "ephemeral", ttl: "unknown" } };
		assert.deepEqual(
			captureBlockTtls({
				...short,
				tools: [hour, {}],
				system: [unknown],
				messages: [{ content: [hour, short] }],
			}),
			["5m", "1h", null, "1h", "5m"],
		);
		assert.equal(captureBlockTtls(null), null);
		assert.deepEqual(captureBlockTtls({}), []);

		const vector = byId.get("claude-top-level-only-five")!;
		const { reading, generatedAt } = resolveCaseReading(vector);
		const attempt = observeClaudeAnswer(vector.observed_attempt!, {
			...vector.observation!,
			credential_attributed: false,
		});
		const settle = (patch: Partial<AnsweredAttempt>, total: number | null) =>
			settleClaudeWrite(reading, vector.facts, generatedAt, vector.answer!, { ...attempt, ...patch }, total);
		assertMatchesObject(
			settle({ write_tokens: { "5m": 0, "1h": 0 }, block_ttls: null }, null),
			{ settled_mode: null, write_usd: 0 },
			"zero write tokens",
		);
		assertMatchesObject(
			settle({ write_tokens: { "5m": 0, "1h": null }, block_ttls: null }, null),
			{ settled_mode: null, write_usd: null },
			"partial null write tokens",
		);
		assert.equal(settle({ account: "different" }, 100_000).write_usd, null);
	});
});

describe("readings selector, Claude forecast, combineRoute, and strict validator edge cases", () => {
	it("preserves explicit preserved 5m TTL even when forecast.adds is null (300s / $10 write on Fable)", () => {
		const forecast: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "claude-account",
			model: "claude-fable-5-2",
			answered: [],
			expected: "claude-subscription/claude-fable-5-2",
			adds: null,
			billing_mode: "included",
		});
		const block: ClaudeBlock = { ttl: "5m", preserved: true, eligible: true, client_default: null };
		const fc = forecastClaudeBlock(forecast, block);
		assert.deepEqual(fc, { cache_hint: "5m", unknown_rewrite: false });

		const fable = catalog.lookup("claude-subscription/claude-fable-5-2")!;
		const res = evaluateReading(
			fable,
			{
				at: "2026-12-05T12:00:00Z",
				api: "messages",
				service_tier: "standard",
				batch: false,
				input_tokens: 1000,
				cache_hint: fc.cache_hint,
				billing_mode: "included",
			},
			fixture.generated_at,
			null,
			fc.unknown_rewrite,
		);
		assert.equal(res.retention_s, 300);
		assert.equal(res.price[3], 10);

		const combined = combineRoute(catalog, [{ forecast }], {
			facts: {
				at: "2026-12-05T12:00:00Z",
				api: "messages",
				service_tier: "standard",
				batch: false,
				input_tokens: 1000,
			},
			claudeBlock: block,
		});
		assert.equal(combined.retention_s, 300);
		assert.equal(combined.price[3], 10);
		assert.equal(combined.ambiguous, false);
	});

	it("keeps absent or unknown region as undefined (never coerced to global) on Vertex Fable", () => {
		const vertexFable = catalog.lookup("google-vertex/claude-fable-5-2@default")!;
		assert.equal(normalizeFacts({ region: null, cache_hint: "1h" }).region, undefined);
		assert.equal(normalizeFacts({ region: "", cache_hint: "1h" }).region, undefined);
		const base = { at: "2026-12-05T12:00:00Z", service_tier: "standard", batch: false, cache_hint: "1h" };
		assert.deepEqual(
			evaluateReading(vertexFable, { ...base, region: "global" }, fixture.generated_at).price,
			[8, 40, 0.2, 16],
		);
		assert.deepEqual(
			evaluateReading(vertexFable, { ...base, region: "regional" }, fixture.generated_at).price,
			[8.8, 44, 0.22, 17.6],
		);
		assert.deepEqual(evaluateReading(vertexFable, base, fixture.generated_at).price, [null, null, null, null]);
		assert.deepEqual(evaluateReading(vertexFable, { ...base, region: null }, fixture.generated_at).price, [
			null,
			null,
			null,
			null,
		]);
	});

	it("handles combineRoute with forecast: null, repeated refs with distinct adds/billing_mode, Unicode code-point ref ties, and unknown write first", () => {
		const fable = catalog.lookup("claude-subscription/claude-fable-5-2")!;
		const facts = {
			at: "2026-12-05T12:00:00Z",
			api: "messages",
			service_tier: "standard",
			batch: false,
			input_tokens: 1000,
		};

		// 1. forecast: null keeps route ambiguous and withholds price/limits/billing
		const withUndisclosed = combineRoute(
			catalog,
			[
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "a.known",
						model: "claude-fable-5-2",
						answered: ["claude-subscription/claude-fable-5-2"],
						expected: null,
						adds: { "cache.retention": "1h" },
						billing_mode: "included",
					}),
				},
				{ forecast: null },
			],
			{ facts },
		);
		assert.equal(withUndisclosed.ambiguous, true);
		assert.deepEqual(withUndisclosed.entries, ["claude-subscription/claude-fable-5-2"]);
		assert.deepEqual(withUndisclosed.price, [null, null, null, null]);
		assert.equal(withUndisclosed.input_window, null);
		assert.equal(withUndisclosed.billing, null);
		assert.equal(withUndisclosed.retention_s, null);

		// 2. Repeated refs across two accounts with distinct adds & billing_mode
		const acc5m: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-1",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: { "cache.retention": "5m" },
			billing_mode: "included",
		});
		const acc1h: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-2",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: { "cache.retention": "1h" },
			billing_mode: "usage_credits",
		});
		const accUnkWrite: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-3",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: null,
			billing_mode: "included",
		});
		const mixed5m1h = combineRoute(catalog, [{ forecast: acc5m }, { forecast: acc1h }], { facts });
		assert.equal(mixed5m1h.ambiguous, true);
		assert.deepEqual(mixed5m1h.entries, ["claude-subscription/claude-fable-5-2"]);
		assert.equal(mixed5m1h.billing, null); // differing charge bases ("included" vs "per_use")
		assert.equal(mixed5m1h.retention_s, 300); // min(300, 3600)
		assert.equal(mixed5m1h.price[3], 16); // higher write rate ($16 vs $10) wins on tied ref

		// Unknown cache_write ranks FIRST on tied ref (before $16)
		const withUnkWrite = combineRoute(catalog, [{ forecast: acc1h }, { forecast: accUnkWrite }], { facts });
		assert.equal(withUnkWrite.price[0], fable.pricing.rates.text[0]!.value!.input);
		assert.equal(withUnkWrite.price[3], null);
		assert.equal(withUnkWrite.retention_s, null);

		// 3. True Unicode code-point comparison: U+E000 < U+10000 (opposite of UTF-16 <)
		assert.equal("\u{10000}" < "\uE000", true); // UTF-16 is backwards
		assert.ok(compareCodePoints("\uE000", "\u{10000}") < 0);
		assert.ok(compareCodePoints("\u{10000}", "\uE000") > 0);

		const makeSynthReading = (model: string, writeRate: number, inputKinds: string[], effort: string[]): Reading => ({
			...fable,
			provider: "synth",
			model,
			access: "api",
			offers: [],
			pi: [],
			modalities: { input: inputKinds, output: ["text"] },
			apis: {
				messages: {
					effort_default: "high",
					effort_updates: true,
					effort_levels: effort,
					cache: {
						implicit: { supported: false, min_tokens: null, max_breakpoints: null, targets: null },
						explicit: { supported: true, min_tokens: null, max_breakpoints: null, targets: null },
					},
				},
			},
			cache: {
				support: "yes",
				short_profile: "p",
				long_profile: null,
				profiles: { p: { retention_s: 300, rely_on_s: 300, through: {} } },
				regimes: [{ when: {}, value: "p" }],
			},
			controls: {
				"cache.retention": { support: "unknown", default: [], options: null },
				service_tier: { support: "unknown", default: [], options: null },
			},
			pricing: {
				rates: {
					text: [{ when: {}, value: { input: 5, output: 20, cache_read: 0.5, cache_write: { p: writeRate } } }],
					other: [],
					withheld: [],
				},
				billing: [{ when: {}, value: "per_use" }],
				reference: null,
				stamp: { source: "provider-docs", date: "2026-12-05" },
				conditions: [],
			},
		});
		const modelBmp = "m-\uE000"; // U+E000 = 57344
		const modelAstral = "m-\u{10000}"; // U+10000 = 65536
		const synthMeta = parseMeta({
			contract_version: 2,
			dataset_version: "synth-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["synth"], pi_routes: [] },
		});
		const synthShard = parseProviderReadings({
			provider: "synth",
			listing: null,
			readings: [
				makeSynthReading(modelAstral, 99, ["image", "text", "pdf"], ["high", "medium"]),
				makeSynthReading(modelBmp, 7, ["text", "image"], ["medium", "low"]),
			],
		});
		const synthCat = createReadingsCatalog(synthMeta, [synthShard], true);
		const tieRes = combineRoute(
			synthCat,
			[
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "acc-astral",
						model: "m",
						answered: [`synth/${modelAstral}` as Ref],
						expected: null,
						adds: {},
						billing_mode: null,
					}),
				},
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "acc-bmp",
						model: "m",
						answered: [`synth/${modelBmp}` as Ref],
						expected: null,
						adds: {},
						billing_mode: null,
					}),
				},
			],
			{ facts: { at: "2026-12-05T12:00:00Z", api: "messages" } },
		);
		// U+E000 sorts BEFORE U+10000 in true Unicode code-point order, so modelBmp's card (write=7) wins over astral (write=99)!
		assert.deepEqual(tieRes.price, [5, 20, 0.5, 7]);
		assert.equal(tieRes.billing, "per_use");
		assert.deepEqual(tieRes.input_kinds, ["image", "text"]); // first-candidate order intersection
		assert.deepEqual(tieRes.effort_levels, ["medium"]);
		assert.deepEqual(piInput(["image/jpeg", "application/pdf", "TEXT/CSV", "image", "audio"]), ["image", "text"]);
		assert.deepEqual(piInput(["audio"]), ["text"]);
	});

	it("splits Ref strictly on first slash, distinguishes absent vs empty offers(), and collects priceSizeThresholds", () => {
		assert.deepEqual(splitRef("openrouter/anthropic/claude-fable-5-2"), {
			provider: "openrouter",
			model: "anthropic/claude-fable-5-2",
		});
		assert.equal(splitRef("no-slash"), null);
		assert.equal(splitRef("/leading"), null);
		assert.equal(splitRef("trailing/"), null);

		const meta = parseMeta({
			contract_version: 2,
			dataset_version: "off-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["absent-listing", "empty-listing"], pi_routes: [] },
		});
		const shardAbsent = parseProviderReadings({ provider: "absent-listing", listing: null, readings: [] });
		const shardEmpty = parseProviderReadings({
			provider: "empty-listing",
			listing: { basis: "listed", listed_at: "2026-12-05" },
			readings: [],
		});
		const cat = createReadingsCatalog(meta, [shardAbsent, shardEmpty], true);
		assert.equal(cat.offers("not-loaded"), undefined);
		assert.equal(cat.offers("absent-listing"), undefined);
		assert.deepEqual(cat.offers("empty-listing"), []);

		const astra = catalog.lookup("openai/gpt-6.2-astra")!;
		assert.ok(priceSizeThresholds([astra]).includes(272_000));
	});

	it("enforces strict runtime validation (exhaustive batch, precision instants, invalid dates/windows, dangling profiles)", () => {
		// Fractional instant precision comparison (no ms truncation)
		assert.equal(instantKey("2026-12-05T00:00:00.000000001Z") > instantKey("2026-12-05T00:00:00Z"), true);
		assert.equal(instantKey("2026-12-05T00:00:00.000Z") === instantKey("2026-12-05T00:00:00Z"), true);
		assert.equal(isInstant("2026-12-05T00:00:00Z"), true);
		assert.equal(isInstant("2026-12-05T00:00Z"), false); // missing seconds
		assert.equal(isInstant("2026-12-05T00:00:00+00:00"), false); // non-Z offset
		assert.equal(isDay("2026-02-29"), false);
		assert.equal(isDay("2024-02-29"), true);

		// Unknown predicate key, bad utc_window, bad date_range
		assert.throws(() => parseWhen({ unknown_key: "x" }));
		assert.throws(() => parseWhen({ utc_window: { days: [1, 1], start: 0, end: 60 } }));
		assert.throws(() => parseWhen({ utc_window: { days: [1], start: 60, end: 60 } }));
		assert.throws(() => parseWhen({ date_range: { from: null, until: null } }));
		assert.throws(() => parseWhen({ date_range: { from: "2026-12-05", until: "2026-12-05" } }));
		assert.throws(() => parseWhen({ context_tokens_gt: Number.MAX_SAFE_INTEGER + 1 }));

		// Exhaustive batch partition, dangling profile
		const baseShard = parsedProviders.find((p) => p.provider === "openai")!;
		const sample = baseShard.readings[0]!;
		assert.throws(() =>
			parseProviderReadings({
				provider: "openai",
				listing: null,
				readings: [
					{
						...sample,
						offers: [],
						pricing: {
							...sample.pricing,
							billing: [
								{ when: { batch: true }, value: "per_use" },
								{ when: { batch: false }, value: "per_use" },
							],
						},
					},
				],
			}),
		);
		assert.throws(() =>
			parseProviderReadings({
				provider: "openai",
				listing: null,
				readings: [
					{
						...sample,
						offers: [],
						cache: { ...sample.cache, regimes: [{ when: {}, value: "missing-profile" }] },
					},
				],
			}),
		);
		assert.equal(match({ api: "responses" }, { api: "responses" }), true);
	});
});
