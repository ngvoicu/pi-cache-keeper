import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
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
	decodeReading,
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
	parseDiskCache,
	READINGS_CACHE_FORMAT,
	writeDiskCacheAtomic,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	parseWhen,
	piInput,
	priceSizeThresholds,
	type Reading,
	type ReadingJSON,
	type Ref,
	settleClaudeWrite,
	splitRef,
} from "../readings/index.ts";

process.env.PI_CODING_AGENT_DIR ??= "/nonexistent-pi-cache-keeper-tests";

const EXPECTED_SHA256 = "421077f1fc4548da8c169857d9f478fbdd79cdb429440316e15ad4b3774631c8";
const EXPECTED_BYTES = 1_934_503;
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
	contract_version: 3;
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
/** A reading as the fixture holds it, before decoding. */
function rawReading(provider: string, model: string): ReadingJSON {
	const reading = fixture.providers.find((p) => p.provider === provider)?.readings.find((r) => r.model === model);
	if (!reading) throw new Error(`Missing fixture reading ${provider}/${model}`);
	return reading;
}

/**
 * A case's expected value as the reader holds it. The site states a registration's request facts as the block it
 * publishes; the reader keeps them decoded (`RequestFacts`), so the expected block is decoded by the reader itself.
 */
function asRead(vector: ExampleCase, key: string, expected: unknown): unknown {
	if (key !== "registration" || expected === null || typeof expected !== "object" || !("request" in expected)) {
		return expected;
	}
	const block = (expected as { request: unknown }).request;
	if (block === null) return expected;
	const api = String(vector.facts.api);
	const { provider, model } = vector.route;
	const base = rawReading(provider, model);
	const request = decodeReading(provider, { ...base, request: { [api]: block as Record<string, unknown> } }).request;
	return { ...expected, request: request?.[api] };
}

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
	"promotional",
	"settled_mode",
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
	"conditions",
	"promotional",
]);

function resolveCaseReading(vector: ExampleCase): { generatedAt: string; reading: Reading } {
	const { provider, model } = vector.route;
	const ref = `${provider}/${model}` as Ref;
	const altRaw = vector.snapshot ?? (vector.snapshot_case ? byId.get(vector.snapshot_case)?.snapshot : undefined);
	if (vector.snapshot_case && !altRaw) throw new Error(`Missing snapshot_case ${vector.snapshot_case}`);
	if (altRaw) {
		const env = parseProviderReadingEnvelope(altRaw, provider);
		const altMeta = parseMeta({ ...env.meta, directory: { providers: [env.data.provider], pi_routes: [] } });
		const altCatalog = createReadingsCatalog(altMeta, [env.data], true);
		const reading = altCatalog.lookup(ref);
		if (!reading) throw new Error(`Missing alternate reading ${ref}`);
		return { generatedAt: env.meta.generated_at, reading };
	}
	const reading = catalog.lookup(ref);
	if (!reading) throw new Error(`Missing fixture reading ${ref}`);
	return { generatedAt: fixture.generated_at, reading };
}

describe("v3 offline oracle conformance (examples.json)", () => {
	it("verifies raw fixture SHA-256, metadata, provider shards, cohorts, and exact 217-case / 546-field inventory", () => {
		assert.equal(rawSha256, EXPECTED_SHA256);
		assert.equal(rawBytes.byteLength, EXPECTED_BYTES);
		assert.equal(rootMeta.contract_version, 3);
		assert.equal(rootMeta.dataset_version, "ae57dc5cfefd7fa6");
		assert.deepEqual(
			parsedProviders.map((p) => p.provider),
			fixture.directory.providers,
		);
		assert.equal(parsedProviders.length, 40);
		assert.equal(byId.size, 217);
		assert.equal(fixture.cases.length, 217);
		assert.equal(fixture.cases.filter((c) => c.snapshot !== undefined).length, 6);
		assert.equal(fixture.cases.filter((c) => c.snapshot_case !== undefined).length, 10);
		const forecastCases = fixture.cases.filter((c) => c.forecast !== undefined);
		assert.equal(forecastCases.length, 8);
		assert.ok(forecastCases.every((c) => c.forecast!.account === "claude-account"));
		assert.equal(fixture.cases.filter((c) => c.observation !== undefined).length, 6);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("included-")).length, 53);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("google-ai-ultra-")).length, 4);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("gemini-2027-partial-")).length, 10);
		assert.equal(fixture.cases.filter((c) => c.id.startsWith("v3-request-")).length, 5);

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
		assert.equal(totalExpectedFields, 546);
	});

	it("evaluates ALL 217 cases and asserts ALL 546 expected fields with zero skips", () => {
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
				assertMatchesObject(actual, { [key]: asRead(vector, key, expected) }, `${vector.id}.${key}`);
				assertedFields++;
			}
			evaluatedCases++;
		}
		assert.equal(evaluatedCases, 217);
		assert.equal(assertedFields, 546);
	});

	it("preserves Astra UltraFast snapshot rebuild invariants and Claude wire-order marker capture", () => {
		for (const id of ["astra-boundary-rebuild", "astra-noon-rebuild"]) {
			const { reading } = resolveCaseReading(byId.get(id)!);
			const rows = reading.price.text.filter(({ when }) => when.service_tier === "ultrafast");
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
		assert.equal(withUnkWrite.price[0], fable.price.text[0]!.value!.input);
		assert.equal(withUnkWrite.price[3], null);
		assert.equal(withUnkWrite.retention_s, null);

		// 3. True Unicode code-point comparison: U+E000 < U+10000 (opposite of UTF-16 <)
		assert.equal("\u{10000}" < "\uE000", true); // UTF-16 is backwards
		assert.ok(compareCodePoints("\uE000", "\u{10000}") < 0);
		assert.ok(compareCodePoints("\u{10000}", "\uE000") > 0);

		const makeSynthReading = (
			model: string,
			writeRate: number,
			inputKinds: string[],
			effort: string[],
		): ReadingJSON => ({
			model,
			name: model,
			access: "api",
			modalities: { input: inputKinds, output: ["text"] },
			effort_levels: effort,
			effort_default: "high",
			apis: ["messages"],
			effort_updates: { messages: true },
			price: {
				text: [{ when: {}, value: { input: 5, output: 20, cache_read: 0.5, cache_write: { p: writeRate } } }],
				source: "provider-docs",
				date: "2026-12-05",
				billing: [{ when: {}, value: "per_use" }],
			},
			cache: { support: "yes", short_profile: "p", profiles: { p: { retention_s: 300, rely_on_s: 300 } } },
		});
		const modelBmp = "m-\uE000"; // U+E000 = 57344
		const modelAstral = "m-\u{10000}"; // U+10000 = 65536
		const synthMeta = parseMeta({
			contract_version: 3,
			dataset_version: "synth-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["synth"], pi_routes: [] },
		});
		const synthShard = parseProviderReadings({
			provider: "synth",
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

	it("splits Ref strictly on first slash and collects priceSizeThresholds", () => {
		assert.deepEqual(splitRef("openrouter/anthropic/claude-fable-5-2"), {
			provider: "openrouter",
			model: "anthropic/claude-fable-5-2",
		});
		assert.equal(splitRef("no-slash"), null);
		assert.equal(splitRef("/leading"), null);
		assert.equal(splitRef("trailing/"), null);
		const astra = catalog.lookup("openai/gpt-6.2-astra")!;
		assert.ok(priceSizeThresholds([astra]).includes(272_000));
	});

	it("enforces strict runtime validation (exhaustive batch, precision instants, invalid dates/windows, incoherent caches)", () => {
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

		const sample = rawReading("anthropic", "claude-opus-5-5");
		const shardOf = (reading: unknown) => ({ provider: "anthropic", readings: [reading] });
		assert.doesNotThrow(() => parseProviderReadings(shardOf(sample)));
		const refused: Array<[string, unknown]> = [
			[
				"an exhaustive batch partition",
				{
					...sample,
					price: {
						...sample.price,
						billing: [
							{ when: { batch: true }, value: "per_use" },
							{ when: { batch: false }, value: "per_use" },
						],
					},
				},
			],
			[
				"a regime naming no profile",
				{ ...sample, cache: { ...sample.cache, regimes: [{ when: {}, value: "gone" }] } },
			],
			[
				"a retention option naming no profile",
				{
					...sample,
					cache: {
						...sample.cache,
						retention: { options: [{ profile: "gone", settings: [] }] },
					},
				},
			],
			["a support: no cache stating more", { ...sample, cache: { support: "no", short_profile: "5m" } }],
			["a bare support: yes stating a profile", { ...sample, cache: { support: "yes", short_profile: "5m" } }],
			["an effort update for an API it is not on", { ...sample, effort_updates: { responses: true } }],
			["an API named twice", { ...sample, apis: ["messages", "messages"] }],
			["a v2 limit", { ...sample, limits: { input_window: 1_000_000 } }],
			["a v2 price", { ...sample, price: { ...sample.price, withheld: [] } }],
			["a card without cache_read", { ...sample, price: { text: [{ when: {}, value: { input: 1, output: 2 } }] } }],
		];
		for (const [label, reading] of refused) {
			assert.throws(() => parseProviderReadings(shardOf(reading)), /Invalid v3 ProviderReadings/, label);
		}
		assert.throws(() => parseProviderReadings({ ...shardOf(sample), listing: null }), /Invalid v3 ProviderReadings/);
		assert.throws(
			() => parseProviderReadings({ provider: "anthropic", readings: [sample, sample] }),
			/Duplicate model/,
		);
		assert.equal(match({ api: "responses" }, { api: "responses" }), true);
	});
});

describe("v3 decoding of the pinned readings", () => {
	const rawRows = fixture.providers.flatMap((shard) =>
		shard.readings.map((reading) => ({ ref: `${shard.provider}/${reading.model}` as Ref, reading })),
	);
	const decoded = (ref: Ref) => {
		const reading = catalog.lookup(ref);
		assert.ok(reading, ref);
		return reading;
	};
	const at = "2026-12-05T12:00:00Z";

	it("keeps an explicit retention.default: null as no stated default (never the short profile)", () => {
		const nullDefault = rawRows.filter(({ reading }) => reading.cache?.retention?.default === null);
		assert.deepEqual(
			nullDefault.map(({ ref }) => ref),
			[
				"aimlapi/anthropic/claude-haiku-5.5",
				"aimlapi/anthropic/claude-opus-5.5",
				"aimlapi/anthropic/claude-sonnet-5.5",
				"alibaba/qwen4-35b-a3b",
				"alibaba/qwen4-max",
				"alibaba-cn/qwen4-max",
			],
		);
		for (const { ref, reading } of nullDefault) {
			const { cache } = decoded(ref);
			assert.notEqual(cache.short_profile, null, ref);
			assert.equal(cache.retention.support, "supported", ref);
			assert.equal(cache.retention.default, null, ref);
			assert.equal(cache.retention.options.length, reading.cache!.retention!.options.length, ref);
		}

		// Contrast: a retention control that leaves its default out defaults to the short profile.
		const omittedDefault = rawRows.filter(
			({ reading }) => reading.cache?.retention !== undefined && !Object.hasOwn(reading.cache.retention, "default"),
		);
		assert.equal(omittedDefault.length, 74);
		for (const { ref } of omittedDefault) {
			const { cache } = decoded(ref);
			assert.equal(cache.retention.default, cache.short_profile, ref);
			assert.notEqual(cache.retention.default, null, ref);
		}
	});

	it('decodes cache: { support: "no" } as no cache: 0 s short and long profiles, no regime, retention unsupported', () => {
		const noCache = rawRows.filter(({ reading }) => reading.cache?.support === "no");
		assert.equal(noCache.length, 54);
		for (const { ref, reading } of noCache) {
			assert.deepEqual(reading.cache, { support: "no" }, ref);
			const { cache } = decoded(ref);
			assert.equal(cache.support, "no", ref);
			assert.deepEqual(cache.profiles[cache.short_profile!], { rely_on_s: 0, retention_s: 0 }, ref);
			assert.deepEqual(cache.profiles[cache.long_profile!], { rely_on_s: 0, retention_s: 0 }, ref);
			assert.deepEqual(cache.regimes, [], ref);
			assert.deepEqual(cache.retention, { support: "unsupported", default: null, options: [] }, ref);
			const evaluation = evaluateReading(decoded(ref), { at, cache_hint: "none" }, fixture.generated_at);
			assert.equal(evaluation.retention_s, null, ref);
			assert.equal(evaluation.rely_on_s, null, ref);
		}
	});

	it('decodes a bare cache: { support: "yes" } as one implicit cache that always applies', () => {
		const bareYes = rawRows.filter(
			({ reading }) => reading.cache?.support === "yes" && reading.cache.profiles === undefined,
		);
		assert.equal(bareYes.length, 452);
		for (const { ref, reading } of bareYes) {
			assert.deepEqual(reading.cache, { support: "yes" }, ref);
			const { cache } = decoded(ref);
			assert.equal(cache.support, "yes", ref);
			assert.equal(cache.short_profile, "implicit", ref);
			assert.equal(cache.long_profile, null, ref);
			assert.deepEqual(cache.profiles, { implicit: {} }, ref);
			assert.deepEqual(cache.regimes, [{ when: {}, value: "implicit" }], ref);
			assert.equal(cache.retention.support, "unknown", ref);
		}
		const yesWithProfiles = rawRows.filter(
			({ reading }) => reading.cache?.support === "yes" && reading.cache.profiles !== undefined,
		);
		assert.ok(yesWithProfiles.length > 0);
		for (const { ref, reading } of yesWithProfiles) {
			assert.equal(decoded(ref).cache.support, "yes", ref);
			assert.deepEqual(decoded(ref).cache.profiles, reading.cache!.profiles, ref);
		}
	});

	it("derives Pi lookups from meta.directory.pi_routes: model and variants, entries before listing-only rows, route order", () => {
		const opus = catalog.piLookup("anthropic", "api_key", "claude-opus-5-5");
		assert.deepEqual(
			opus.map((reading) => `${reading.provider}/${reading.model}`),
			["anthropic/claude-opus-5-5"],
		);
		const meta = parseMeta({
			contract_version: 3,
			dataset_version: "pi-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: {
				providers: ["first", "second"],
				pi_routes: [{ pi_provider: "pi", api_key: ["second", "first"], login: ["first"] }],
			},
		});
		const reading = (model: string, extra: Partial<ReadingJSON> = {}): ReadingJSON => ({
			model,
			name: model,
			...extra,
		});
		const first = parseProviderReadings({
			provider: "first",
			readings: [reading("m", { listing_only: true }), reading("fixed", { variants: ["fixed-low", "fixed-high"] })],
		});
		const second = parseProviderReadings({
			provider: "second",
			readings: [reading("m"), reading("only-listed", { listing_only: true }), reading("fixed-low")],
		});
		const cat = createReadingsCatalog(meta, [first, second]);
		const refs = (signIn: "api_key" | "login", id: string) =>
			cat.piLookup("pi", signIn, id).map((row) => `${row.provider}/${row.model}`);
		// An entry with the id hides a listing-only row with it on the same route.
		assert.deepEqual(refs("api_key", "m"), ["second/m"]);
		// Without an entry on the route, the listing-only row is reached.
		assert.deepEqual(refs("login", "m"), ["first/m"]);
		assert.deepEqual(refs("api_key", "only-listed"), ["second/only-listed"]);
		// A variant id reaches its reading, in the route's provider order.
		assert.deepEqual(refs("api_key", "fixed-low"), ["second/fixed-low", "first/fixed"]);
		assert.deepEqual(refs("api_key", "fixed-high"), ["first/fixed"]);
		assert.deepEqual(refs("login", "fixed-low"), ["first/fixed"]);
		assert.deepEqual(refs("api_key", "unknown"), []);
		assert.deepEqual(cat.piLookup("other", "api_key", "m"), []);
		// Only loaded shards are reached.
		assert.deepEqual(
			createReadingsCatalog(meta, [first])
				.piLookup("pi", "api_key", "m")
				.map((row) => row.provider),
			["first"],
		);
	});

	it("reads safe limits, their listing source, APIs, effort updates and service tiers as published", () => {
		const astra = decoded("openai/gpt-6.2-astra");
		const raw = rawReading("openai", "gpt-6.2-astra");
		assert.equal(astra.apis[0], raw.apis![0]);
		assert.deepEqual(astra.limits.input_window, raw.limits?.input_window ?? null);
		assert.deepEqual(astra.service_tiers, raw.service_tiers ?? null);
		const listed = decoded("google/gemini-2.5-flash");
		assert.equal(listed.listing_only, true);
		assert.equal(listed.limits.input_window?.source, "listing");
		assert.deepEqual(listed.price.text, []);
		assert.equal(listed.price.reference, null);
		const ultra = decoded("google-ai-ultra/gemini-4-neon");
		assert.equal(
			evaluateReading(ultra, { at, api: "interactions" }, fixture.generated_at).registration.effort_updates,
			null,
		);
		const opus = decoded("anthropic/claude-opus-5-5");
		assert.equal(
			evaluateReading(opus, { at, api: "messages" }, fixture.generated_at).registration.effort_updates,
			true,
		);
		assert.equal(
			evaluateReading(opus, { at, api: "chat-completions" }, fixture.generated_at).registration.effort_updates,
			false,
		);
		assert.equal(
			evaluateReading(opus, { at, api: "responses" }, fixture.generated_at).registration.effort_updates,
			null,
		);
	});
});

describe("source validation and disk cache", () => {
	const sample = (source: string) => ({
		model: "sample",
		name: "Sample",
		limits: { input_window: { value: 8192, source }, max_output: { value: 512, source } },
		price: { source },
		cache: { support: "yes", short_profile: "short", profiles: { short: { source, rely_on_s: 300 } } },
	});
	it("keeps all source names verbatim through the catalog and disk cache", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "keeper-sources-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "cache.json");
		const { contract_version, dataset_version, generated_at } = rootMeta;
		const snapshot = { contract_version, dataset_version, generated_at };
		for (const source of ["litellm", "future-x", " measured "]) {
			const shard = parseProviderReadings({ provider: "openai", readings: [sample(source)] });
			assert.ok(
				writeDiskCacheAtomic(file, {
					format: READINGS_CACHE_FORMAT,
					checked_at: generated_at,
					snapshot,
					meta: { body: rootMeta, etag: null },
					providers: { openai: { body: { meta: snapshot, data: shard }, etag: null } },
				}),
			);
			const disk = parseDiskCache(JSON.parse(readFileSync(file, "utf8")));
			assert.ok(disk);
			for (const data of [shard, disk.providers.openai.body.data]) {
				const { limits, price, cache } = createReadingsCatalog(rootMeta, [data]).lookup("openai/sample")!;
				for (const field of [limits.input_window, limits.max_output, price, cache.profiles.short])
					assert.equal(field?.source, source);
			}
		}
	});
	it("rejects malformed source fields independently", () => {
		const reading = sample("measured");
		const parse = () => parseProviderReadings({ provider: "openai", readings: [reading] });
		parse();
		for (const field of [...Object.values(reading.limits), reading.price, reading.cache.profiles.short]) {
			for (const source of ["", " ", "\t\n", null, 123, true, [], {}]) {
				Object.assign(field, { source });
				assert.throws(parse, /Invalid v3 ProviderReadings/);
			}
			field.source = "measured";
		}
	});
});
