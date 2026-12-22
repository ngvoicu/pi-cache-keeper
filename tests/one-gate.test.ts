// The one gate of every paid action (dispatch.ts): a table over its inputs, and a check of the source that no request
// leaves any other way.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ModelRouteView } from "../bridge-client.ts";
import {
	FETCH_APIS,
	mayDispatch,
	missCostOf,
	REFUSED,
	refreshesThatFit,
	refreshLimitOf,
	samePriceAt,
	situationOf,
	TIER_MARGIN,
	WEBSOCKET_APIS,
	writeLimitOf,
	type DispatchInput,
	type GatewayServing,
	type ListedAccount,
} from "../dispatch.ts";
import { createCacheKeeperExtension } from "../index.ts";
import { estimate } from "../ledger.ts";
import { withEstimate } from "../paid-gate.ts";
import type * as R from "../readings/index.ts";
import { accountsRoute, piRoute, shownValues } from "../shown.ts";
import {
	ANTHROPIC_RETENTION,
	catalogOf,
	createFakeProvimuxBridge,
	type FixtureReading,
	resetProcessModelData,
	summary,
	type PiProviderMatch,
} from "./data-fixture.ts";

const REF = "acme/model";
// providers.dev reading: 1,000,000 window, 128,000 out, 5 min and 1 h, $4/$20, read $0.2, write $5 (5m) and $8 (1h),
// and above 272,000 input tokens $8/$30, read $0.4, write $10 (5m) / $8 (1h).
const entry = (change: (one: any) => void = () => {}): FixtureReading => {
	const one = structuredClone(
		summary(REF, {
			window: 1_000_000,
			maxOutput: 128_000,
			short: 300,
			long: 3600,
			cost: {
				input: 4,
				output: 20,
				cacheRead: 0.2,
				cacheWrite: 5,
				tiers: [{ inputTokensAbove: 272_000, input: 8, output: 30, cacheRead: 0.4, cacheWrite: 10 }],
			},
			longWrite: 8,
		}),
	) as any;
	change(one);
	return one as FixtureReading;
};
const dataOf = (readings: readonly FixtureReading[], piProviders?: PiProviderMatch) =>
	catalogOf(readings, piProviders ? { piProviders } : {});
const DATA = dataOf([entry()]);
const withoutLifetimes = (one: any) => {
	delete one.cache.profiles["5m"].rely_on_s;
	delete one.cache.profiles["1h"].rely_on_s;
};
const ROUTE = piRoute({ provider: "acme", id: "model" }, false);
const BASE: DispatchInput = {
	kind: "refresh",
	modelDataOn: true,
	data: DATA,
	route: ROUTE,
	marker: null,
	size: 200_000,
	carried: null,
	evidence: undefined,
	serviceTier: null,
	at: "2026-12-01T12:00:00.000Z",
};
const withoutField = (field: "input" | "output" | "cache_read" | "cache_write") =>
	dataOf([
		entry((one) => {
			for (const row of one.price.text) {
				if (!row.value) continue;
				if (field === "cache_write") row.value.cache_write = { "5m": null, "1h": null };
				else row.value[field] = null;
			}
		}),
	]);
const withoutLongWrite = () =>
	dataOf([
		entry((one) => {
			for (const row of one.price.text) {
				if (row.value) row.value.cache_write = { "5m": row.value.cache_write["5m"], "1h": null };
			}
		}),
	]);
// A "priority" service tier priced $6/$30 (1.5x base), and above 200,000 tokens $12/$45 (base tier at 272,000).
const withPriority = (one: any) => {
	one.price.text = [
		{
			when: { service_tier: "priority", context_tokens_gt: 200_000 },
			value: { input: 12, output: 45, cache_read: 0.6, cache_write: { "5m": 15, "1h": 15 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 6, output: 30, cache_read: 0.3, cache_write: { "5m": 7.5, "1h": 12 } },
		},
		...one.price.text,
	];
};
// A priority schedule with an interior step: higher from 272,000 to 273,000, base again above.
const withInteriorStep = (one: any) => {
	one.price.text = [
		{
			when: { service_tier: "priority", context_tokens_gt: 273_000 },
			value: { input: 4, output: 20, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8 } },
		},
		{
			when: { service_tier: "priority", context_tokens_gt: 272_000 },
			value: { input: 8, output: 30, cache_read: 0.4, cache_write: { "5m": 10, "1h": 8 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 4, output: 20, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8 } },
		},
		...one.price.text,
	];
};
// A dated change already in effect at BASE.at with a price tier at 200,000 tokens.
const withChange = (one: any) => {
	one.price.text = [
		{
			when: { date_range: { from: "2026-01-01", until: null }, context_tokens_gt: 200_000 },
			value: { input: 8, output: 30, cache_read: 0.4, cache_write: { "5m": 10, "1h": 8 } },
		},
		{
			when: { date_range: { from: "2026-01-01", until: null } },
			value: { input: 4, output: 20, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8 } },
		},
		...one.price.text,
	];
};
const row = (account: string) => ({ account, subscription: false, answered: [], expected: REF, adds: {} });
const listed = (
	account: string,
	priority: number | undefined,
	adds: Record<string, string> = {},
	expected = REF,
): ListedAccount => ({
	account,
	...(priority !== undefined ? { priority } : {}),
	subscription: false,
	answered: [],
	expected,
	adds,
});
const served = (
	rows: ListedAccount[] | undefined,
	marker: string | null,
	entryRef: string | null = REF,
): GatewayServing => ({
	model: "model",
	rows,
	answer: { marker, entry: entryRef },
});

const cases: Array<[string, Partial<DispatchInput>, string | { ok: true; check?: (quote: any) => void }]> = [
	[
		"the ordinary case: a quote",
		{},
		{
			ok: true,
			check: (q) =>
				assert.deepEqual(
					[q.entry, q.price, q.serviceTier, q.lifetime, q.size],
					[
						REF,
						{ input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
						null,
						{ value: "5m", seconds: 300 },
						200_000,
					],
				),
		},
	],
	["a summary: a quote", { kind: "summary" }, { ok: true }],
	["model data off (in memory, on disk, or latched)", { modelDataOn: false }, REFUSED.modelDataOff],
	["model data off, a summary", { kind: "summary", modelDataOn: false }, REFUSED.modelDataOff],
	["no data", { data: dataOf([]) }, REFUSED.noEntry],
	["no window", { data: dataOf([entry((one) => delete one.limits.input_window)]) }, REFUSED.window],
	["no output limit", { data: dataOf([entry((one) => delete one.limits.max_output)]) }, REFUSED.output],
	[
		"no lifetime, no evidence: no refresh",
		{
			data: dataOf([entry(withoutLifetimes)]),
		},
		REFUSED.lifetime,
	],
	[
		"no lifetime, a summary needs none",
		{
			kind: "summary",
			data: dataOf([entry(withoutLifetimes)]),
		},
		{ ok: true },
	],
	[
		"no lifetime published, even with 1-hour write evidence: refused (no hardcoded 3600s fallback)",
		{
			data: dataOf([entry(withoutLifetimes)]),
			evidence: "hour",
		},
		REFUSED.lifetime,
	],
	["no input price", { data: withoutField("input") }, REFUSED.price],
	["no output price", { data: withoutField("output") }, REFUSED.price],
	["no cache-read price", { data: withoutField("cache_read") }, REFUSED.price],
	["no cache-write price", { data: withoutField("cache_write") }, REFUSED.price],
	["no cache-write price, a summary", { kind: "summary", data: withoutField("cache_write") }, REFUSED.price],
	[
		"the answer's whole 1-hour write without carried 1h or adds 1h does not strip adds or override carried lifetime",
		{ evidence: "hour" },
		{
			ok: true,
			check: (q) => assert.deepEqual([q.lifetime, q.price.cache_write], [{ value: "5m", seconds: 300 }, 5]),
		},
	],
	[
		"a write whose split was not told: the request's lifetime",
		{ evidence: "no breakdown" },
		{ ok: true, check: (q) => assert.deepEqual([q.lifetime.value, q.price.cache_write], ["5m", 5]) },
	],
	[
		"a write whose split was not told, the request carrying the hour: the hour",
		{ evidence: "no breakdown", carried: "1h" },
		{ ok: true, check: (q) => assert.deepEqual([q.lifetime.value, q.price.cache_write], ["1h", 8]) },
	],
	[
		"the request carries the hour",
		{ carried: "1h" },
		{ ok: true, check: (q) => assert.equal(q.price.cache_write, 8) },
	],
	[
		"the hour's write price not published, the answer on the hour",
		{ evidence: "hour", data: withoutLongWrite() },
		REFUSED.retentionPrices,
	],
	[
		"a summary of 200,000 tokens: the base price",
		{ kind: "summary", size: 200_000 },
		{ ok: true, check: (q) => assert.equal(q.price.input, 4) },
	],
	[
		"272,001 tokens: the tier above 272,000",
		{ size: 272_001 },
		{ ok: true, check: (q) => assert.equal(q.price.input, 8) },
	],
	[
		"a refresh at 269,280 (1% under 272,000): the base price",
		{ size: 269_280 },
		{ ok: true, check: (q) => assert.equal(q.price.input, 4) },
	],
	["a refresh at 269,281 (within 1% under 272,000)", { size: 269_281 }, REFUSED.nearTier],
	["a refresh at the boundary (272,000, the review's 272,004 case)", { size: 272_000 }, REFUSED.nearTier],
	[
		"a refresh at 271,500 under an interior step of the priority schedule",
		{ serviceTier: "priority", size: 271_500, data: dataOf([entry(withInteriorStep)]) },
		REFUSED.nearTier,
	],
	[
		"a refresh at 260,000 under that interior step: well under it",
		{ serviceTier: "priority", size: 260_000, data: dataOf([entry(withInteriorStep)]) },
		{ ok: true },
	],
	["a summary at 217,600 (1.25 times reaches 272,000)", { kind: "summary", size: 217_600 }, REFUSED.summaryTier],
	["a summary at 217,599", { kind: "summary", size: 217_599 }, { ok: true }],
	["a summary at 260,000", { kind: "summary", size: 260_000 }, REFUSED.summaryTier],
	["a summary at 340,000 (0.8 times is 272,000)", { kind: "summary", size: 340_000 }, REFUSED.summaryTier],
	[
		"a summary at 340,001: the tier above",
		{ kind: "summary", size: 340_001 },
		{ ok: true, check: (q) => assert.equal(q.price.input, 8) },
	],
	[
		"no service tier at 199,000: the base price",
		{ size: 199_000, data: dataOf([entry(withPriority)]) },
		{ ok: true, check: (q) => assert.equal(q.price.input, 4) },
	],
	[
		"a service tier with a price by size: near its boundary",
		{ serviceTier: "priority", size: 199_000, data: dataOf([entry(withPriority)]) },
		REFUSED.nearTier,
	],
	[
		"a service tier with a price by size: well under it, that tier's price",
		{ serviceTier: "priority", size: 150_000, data: dataOf([entry(withPriority)]) },
		{ ok: true, check: (q) => assert.deepEqual([q.serviceTier, q.price.input], ["priority", 6]) },
	],
	[
		"a dated change in effect with a price by size: near its boundary",
		{ size: 199_000, data: dataOf([entry(withChange)]) },
		REFUSED.nearTier,
	],
	[
		"a provider registered with its own stream for the model's API",
		{ registeredHandler: true },
		REFUSED.registeredHandler,
	],
	[
		"the hour's write price not published, the request on 5 minutes",
		{ data: withoutLongWrite() },
		REFUSED.retentionPrices,
	],
	[
		"one lifetime only: its price is enough",
		{
			data: dataOf([
				entry((one) => {
					one.cache.retention = { options: [ANTHROPIC_RETENTION.options[0]!] };
					for (const r of one.price.text) {
						if (r.value) r.value.cache_write = { "5m": r.value.cache_write["5m"], "1h": null };
					}
				}),
			]),
		},
		{ ok: true },
	],
	[
		"the hour told, no 1-hour option published",
		{
			evidence: "hour",
			data: dataOf([
				entry((one) => {
					one.cache.retention = { options: ANTHROPIC_RETENTION.options.filter((o) => o.profile !== "1h") };
				}),
			]),
		},
		REFUSED.hourOption,
	],
	[
		"a refresh on a 0-second lifetime",
		{ data: dataOf([entry((one) => (one.cache.profiles["5m"].rely_on_s = 0))]) },
		REFUSED.lifetimeZero,
	],
	[
		"a Pi login matched to two providers, both with the entry",
		{
			route: piRoute({ provider: "acme", id: "model" }, true),
			data: dataOf([entry(), entry((one) => (one.provider = "acme-login"))], {
				acme: { apiKey: ["acme"], login: ["acme", "acme-login"] },
			}),
		},
		REFUSED.severalEntries,
	],
	[
		"a gateway route without the account listing, a marker",
		{ route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a" },
		REFUSED.noRows,
	],
	[
		"a gateway route without the account listing, no marker",
		{ route: accountsRoute({ id: "model" }, [row("a.a")]), marker: null },
		REFUSED.noRows,
	],
	[
		"a gateway's two accounts naming the entry, no listing",
		{ route: accountsRoute({ id: "model" }, [row("a.a"), row("a.b")]) },
		REFUSED.noRows,
	],
	["a gateway that names no account, no listing", { route: accountsRoute({ id: "model" }, []) }, REFUSED.noRows],
	[
		"the same entry and marker as the period's",
		{ gateway: served([listed("a.a", 5)], "a.a"), expected: { entry: REF, marker: "a.a" } },
		{ ok: true },
	],
	[
		"another marker than the period's",
		{ gateway: served([listed("a.b", 5)], "a.b"), expected: { entry: REF, marker: "a.a" } },
		`${REFUSED.routeChanged}: ${REF} (account a.a), now ${REF} (account a.b)`,
	],
	[
		"another entry than the period's",
		{ expected: { entry: "acme/other", marker: null } },
		`${REFUSED.routeChanged}: acme/other, now ${REF}`,
	],
	[
		"the top account alone, a fallback below; the top answered",
		{ gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.a") },
		{ ok: true, check: (q) => assert.deepEqual([q.marker, q.entry], ["a.a", REF]) },
	],
	[
		"a pool: two at the top priority, one entry; A answered",
		{ gateway: served([listed("a.a", 5), listed("a.b", 5)], "a.a") },
		REFUSED.pool,
	],
	[
		"the fallback answered",
		{ gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.b") },
		`the latest answer came from a fallback account (a.b), not the one at the top priority; ${REFUSED.fallback}`,
	],
	[
		"a row without a priority",
		{ gateway: served([listed("a.a", 5), listed("a.b", undefined)], "a.a") },
		REFUSED.priority,
	],
	["the answer named no account (no marker)", { gateway: served([listed("a.a", 5)], null) }, REFUSED.noMarker],
	["no answer yet", { gateway: { model: "model", rows: [listed("a.a", 5)], answer: undefined } }, REFUSED.noMarker],
	[
		"an answer from an account the gateway does not list",
		{ gateway: served([listed("a.a", 5)], "a.z") },
		REFUSED.unlisted,
	],
	["a gateway that lists no accounts", { gateway: served(undefined, "a.a") }, REFUSED.noRows],
	[
		"an answer with a marker but no entry",
		{ gateway: served([listed("a.a", 5)], "a.a", null) },
		REFUSED.noAnswerEntry,
	],
	[
		"the route narrowed beforehand does not count: the listed pool does",
		{
			route: accountsRoute({ id: "model" }, [row("a.a")]),
			marker: "a.a",
			gateway: served([listed("a.a", 5), listed("a.b", 5)], "a.a"),
		},
		REFUSED.pool,
	],
	[
		"what the top account adds: the hour on its row",
		{ gateway: served([listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1)], "a.a") },
		{
			ok: true,
			check: (q) => assert.deepEqual([q.lifetime, q.price.cache_write], [{ value: "1h", seconds: 3600 }, 8]),
		},
	],
	[
		"the period rests on A, and A still answers",
		{ gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.a"), expected: { entry: REF, marker: "a.a" } },
		{ ok: true },
	],
	[
		"the 23rd of 23 refreshes",
		{ budget: { refreshes: 22, refreshLimit: 23, written: 0, writeLimit: 20_000 } },
		{ ok: true },
	],
	[
		"a 24th of 23 refreshes",
		{ budget: { refreshes: 23, refreshLimit: 23, written: 0, writeLimit: 20_000 } },
		REFUSED.budget,
	],
	[
		"a tenth of the context written",
		{ budget: { refreshes: 3, refreshLimit: 23, written: 20_000, writeLimit: 20_000 } },
		REFUSED.budget,
	],
];

test("the gate, over its inputs: a quote where every value it needs is known, and why not where one is not", () => {
	for (const [label, change, expected] of cases) {
		const verdict = mayDispatch({ ...BASE, ...change });
		if (typeof expected === "string") {
			assert.ok(!verdict.ok, `${label}: refused`);
			assert.equal(verdict.ok ? undefined : verdict.reason, expected, label);
			assert.equal(verdict.ok ? undefined : verdict.halt, expected !== REFUSED.budget, `${label}: halt`);
		} else {
			assert.ok(verdict.ok, `${label}: ${verdict.ok ? "" : verdict.reason}`);
			if (verdict.ok) expected.check?.(verdict.quote);
		}
	}
	assert.deepEqual(mayDispatch(BASE), mayDispatch(BASE));
});

test("the limit at the period's start: as many refreshes as one miss pays for (23), and a tenth of the context", () => {
	const verdict = mayDispatch(BASE);
	assert.ok(verdict.ok);
	if (!verdict.ok) return;
	assert.ok(Math.abs(missCostOf(verdict.quote) - 0.96) < 1e-12);
	assert.equal(refreshLimitOf(verdict.quote), 23);
	assert.equal(writeLimitOf(verdict.quote.size), 20_000);
	const sol = mayDispatch({
		...BASE,
		size: 260_000,
		data: dataOf([
			entry((one) => {
				one.price.text = [
					{ when: {}, value: { input: 2, output: 10, cache_read: 0.1, cache_write: { "*": 2.5 } } },
				];
			}),
		]),
	});
	assert.ok(sol.ok);
	if (sol.ok) assert.equal(refreshLimitOf(sol.quote), 23);
	assert.ok(
		samePriceAt(BASE, verdict.quote, 200_004) &&
			samePriceAt(BASE, verdict.quote, 272_000) &&
			!samePriceAt(BASE, verdict.quote, 272_004),
	);
	assert.equal(TIER_MARGIN, 0.01);
});

test("implicit refresh quotes hold within a tier until a write rate is published or the gateway settings become unknown", () => {
	const rates = (publish = false) =>
		dataOf([
			entry((one) => {
				withPriority(one);
				for (const { value } of one.price.text) {
					if (value) value.cache_write = publish ? { "*": value.input } : {};
				}
			}),
		]);
	const data = rates();
	const published = rates(true);
	for (const [serviceTier, boundary] of [
		[null, 272_000],
		["priority", 200_000],
	] as const) {
		const input = { ...BASE, api: "openai-completions", size: 150_000, data, serviceTier };
		const verdict = mayDispatch(input);
		assert.ok(verdict.ok, verdict.ok ? "" : verdict.reason);
		const { quote } = verdict;
		assert.equal(quote.price.cache_write, quote.price.input);
		assert.equal(samePriceAt(input, quote, boundary), true);
		assert.equal(samePriceAt(input, quote, boundary + 1), false);
		const updated = { ...input, data: published };
		const now = mayDispatch(updated);
		assert.ok(now.ok);
		assert.deepEqual(now.quote.price, quote.price, "the new rate even matches the old estimate");
		assert.equal(samePriceAt(updated, quote, input.size), false);
		const gateway = served([{ ...listed("a", 1), adds: null }], "a");
		assert.equal(samePriceAt({ ...input, gateway }, quote, input.size), false);
	}
});

test("the ledger: its own tier, its writes by bucket, the answering entry's prices, unknown where a part is not published", () => {
	const near = (a: number | undefined, b: number) =>
		assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
	near(estimate(BASE, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 })?.total, 0.040036);
	near(estimate(BASE, { input: 0, output: 0, cacheRead: 300_000, cacheWrite: 0 })?.total, 0.12);
	near(
		estimate(BASE, { input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 100_000 })?.total,
		0.5 + 0.8 + 0.000036,
	);
	near(
		estimate(BASE, { input: 4, output: 20, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 })?.total,
		1.6 + 0.000016 + 0.0004,
	);
	near(estimate({ ...BASE, carried: "1h" }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 100_000 })?.total, 0.8);
	const KEY = "acme-key/model";
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1, {}, KEY)];
	const data = dataOf([entry(), entry((one) => (one.provider = "acme-key"))]);
	near(
		estimate(
			{ ...BASE, data, gateway: served(rows, "a.b", KEY) },
			{ input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 0 },
		)?.total,
		1.000036,
	);
	const unpriced = dataOf([
		entry(),
		entry((one) => {
			one.provider = "acme-key";
			for (const r of one.price.text) {
				if (r.value) r.value.cache_write = { "5m": null, "1h": null };
			}
		}),
	]);
	assert.equal(
		estimate(
			{ ...BASE, data: unpriced, gateway: served(rows, "a.b", KEY) },
			{ input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 0 },
		),
		null,
	);
	near(
		estimate(
			{ ...BASE, data: unpriced, gateway: served(rows, "a.b", KEY) },
			{ input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 },
		)?.total,
		0.040036,
	);
	assert.equal(
		estimate(
			{ ...BASE, data, gateway: served(rows, "a.b", null) },
			{ input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 },
		),
		null,
	);
	assert.equal(
		estimate(
			{ ...BASE, data, gateway: served(rows, "a.z") },
			{ input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 },
		),
		null,
	);
	assert.equal(
		estimate({ ...BASE, modelDataOn: false }, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 }),
		null,
	);
});

const sources = readdirSync(new URL("..", import.meta.url)).filter((name) => name.endsWith(".ts"));
const source = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const calls = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;

test("no streamSimple or ctx.compact call outside paid-gate.ts's two wrappers, and each wrapper takes an approved quote", () => {
	let totalDispatchStream = 0;
	let totalDispatchCompact = 0;
	for (const name of sources) {
		const text = source(name);
		const stream = calls(text, /\.streamSimple\(/g);
		const compact = calls(text, /\bctx\.compact\(/g);
		if (name !== "paid-gate.ts") {
			assert.equal(stream, 0, `${name} calls streamSimple`);
			assert.equal(compact, 0, `${name} calls ctx.compact`);
		} else {
			assert.equal(stream, 1, "paid-gate.ts: one streamSimple call");
			assert.equal(compact, 1, "paid-gate.ts: one ctx.compact call");
			assert.match(
				text,
				/export const dispatchStream = \(\s*_approved: Approved,[\s\S]{0,200}=> registry\.streamSimple\(/,
			);
			assert.match(text, /export const dispatchCompact = \(\s*_approved: Approved,[\s\S]{0,200}=> ctx\.compact\(/);
		}
		for (const match of text.matchAll(/\bdispatch(Stream|Compact)\(\s*([^,]+?)\s*,/g)) {
			assert.match(match[2] as string, /^\w+\.quote$/, `${name}: dispatch${match[1]} passes ${match[2]}`);
		}
		totalDispatchStream += calls(text, /\bdispatchStream\(/g);
		totalDispatchCompact += calls(text, /\bdispatchCompact\(/g);
	}
	assert.equal(totalDispatchStream, 2, "the refresh (warm-runner.ts) and the cached summary (compact.ts)");
	assert.equal(totalDispatchCompact, 2, "compacting before expiry and compacting when full (compact-triggers.ts)");
	const gate = source("dispatch.ts");
	assert.equal(calls(gate, /as Approved/g), 1);
	for (const name of sources.filter((one) => one !== "dispatch.ts")) {
		assert.doesNotMatch(source(name), /as Approved|\[APPROVED\]/, name);
	}
});

test("a request the fallback answered: the gate never approves the fallback", () => {
	const KEY = "acme-key/model";
	const data = dataOf([entry(), entry((one) => (one.provider = "acme-key"))]);
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1, {}, KEY)];
	const quoted = mayDispatch({ ...BASE, data, gateway: served(rows, "a.a") });
	assert.ok(quoted.ok && quoted.quote.price.cache_write === 8, "quoted at the login's hour");
	const gate = mayDispatch({ ...BASE, data, gateway: served(rows, "a.b", KEY) });
	assert.ok(!gate.ok && gate.halt);
});

test("every send path re-quotes at fetch, or is not used for a paid action", () => {
	const warmText = source("warm-runner.ts");
	const compactText = source("compact.ts");
	const paidGateText = source("paid-gate.ts");

	assert.match(warmText, /quoteFor\("refresh", ctx, ask\(/, "warm refresh re-quotes inside fetch transport");
	assert.match(warmText, /sentLifetimeDiffers\(\s*"refresh"/, "warm refresh re-checks lifetime at send");
	assert.match(warmText, /fetch: sendFetch/, "warm dispatchStream passes checked fetch");
	assert.match(
		source("warm-ownership.ts"),
		/if \(!FETCH_APIS\.has\(request\.model\.api\) && !isDirectCodexSseApi\(request\.model\.api\)\) \{/,
	);

	assert.match(compactText, /const ask = \(\): Verdict => this\.gate\.quoteFor\("summary"/);
	assert.match(
		compactText,
		/const checkedFetch = sendChecked\(checkAtSend,/,
		"summary checks quote/lifetime via sendChecked",
	);
	assert.match(compactText, /fetch: sendFetch/, "summary dispatchStream passes checked fetch");
	assert.match(
		compactText,
		/if \(!prefix \|\| \(!FETCH_APIS\.has\(request\.model\.api\) && !isCodex\)\) return fallBack\(unsentApi\(request\.model\.api\)\);/,
	);

	assert.match(
		paidGateText,
		/export const sendChecked =[\s\S]{0,400}if \(why\) return Promise\.reject\(new Error\(why\)\);\n\t\tsent\(\);\n\t\treturn \(own \?\? globalThis\.fetch\)\(input, init\);/,
	);

	// Paid requests leave only on a format with a row in the capability table (adapters.ts), whose requests go through
	// options.fetch: Bedrock's leave through the AWS SDK, and pi-messages hands a gateway Pi's own messages.
	// pi-provimux's own stream has a row, and leaves only pinned (keeper-pin-eligibility.ts's `onlyPinned`).
	assert.deepEqual([...FETCH_APIS].sort(), [
		"anthropic-messages",
		"azure-openai-responses",
		"google-generative-ai",
		"google-interactions",
		"google-vertex",
		"mistral-conversations",
		"openai-completions",
		"openai-responses",
		"provimux-codex-responses",
	]);
	for (const api of ["claude-bridge", "bedrock-converse-stream", "pi-virtual", "pi-messages"])
		assert.ok(!FETCH_APIS.has(api), api);
	assert.deepEqual([...WEBSOCKET_APIS].sort(), ["openai-codex-responses"]);
	for (const api of WEBSOCKET_APIS) assert.ok(!FETCH_APIS.has(api), api);
	for (const name of sources) assert.doesNotMatch(source(name), /x-claude-bridge-fork|FORK_REQUEST_HEADER/, name);

	// Single exit invariant for compaction handler: no bare `return undefined;` outside sendChecked callback.
	const handler = compactText.slice(compactText.indexOf("handleBeforeCompact = async"));
	const cleaned = handler.replaceAll("if (again.ok) return undefined;", "");
	assert.doesNotMatch(cleaned, /return undefined;/);
	for (const exit of cleaned.matchAll(/return ([^;]*undefined[^;]*);/g)) {
		assert.equal(exit[1], "ownStarted ? { cancel: true } : undefined");
	}
});

test("situationOf: the quote's situation, its service tier included, reads back the quote's prices", () => {
	const data = dataOf([entry(withPriority)]);
	const verdict = mayDispatch({ ...BASE, data, serviceTier: "priority", size: 150_000 });
	assert.ok(verdict.ok);
	if (!verdict.ok) return;
	const situation = situationOf(verdict.quote, BASE.at);
	assert.equal(situation.service_tier, "priority");
	const shown = shownValues(data, ROUTE, situation);
	assert.deepEqual(shown.price, verdict.quote.price);
	assert.notDeepEqual(shownValues(data, ROUTE, { ...situation, service_tier: null }).price, verdict.quote.price);
});

test("the owner's route with the hour's write rate removed and the split not told: no quote", () => {
	const data = withoutLongWrite();
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1)];
	for (const kind of ["refresh", "summary"] as const) {
		const verdict = mayDispatch({ ...BASE, kind, data, gateway: served(rows, "a.a"), evidence: "no breakdown" });
		assert.deepEqual(verdict.ok ? undefined : verdict.reason, REFUSED.price, kind);
	}
	const priced = mayDispatch({ ...BASE, gateway: served(rows, "a.a"), evidence: "no breakdown" });
	assert.ok(priced.ok && priced.quote.price.cache_write === 8 && priced.quote.lifetime.value === "1h");
});

test("a published zero write price: missCost=0; zero read price: capped by refreshesThatFit", () => {
	const zeroWrite = mayDispatch({
		...BASE,
		data: dataOf([
			entry((one) => {
				for (const r of one.price.text) {
					if (r.value) r.value.cache_write = { "5m": 0, "1h": 0 };
				}
			}),
		]),
	});
	assert.ok(zeroWrite.ok);
	if (zeroWrite.ok) {
		assert.equal(missCostOf(zeroWrite.quote), 0);
		assert.equal(refreshLimitOf(zeroWrite.quote, 25), 0);
	}
	const zeroRead = mayDispatch({
		...BASE,
		data: dataOf([
			entry((one) => {
				for (const r of one.price.text) {
					if (r.value) r.value.cache_read = 0;
				}
			}),
		]),
	});
	assert.ok(zeroRead.ok);
	if (zeroRead.ok) {
		assert.equal(missCostOf(zeroRead.quote), 1);
		assert.equal(refreshLimitOf(zeroRead.quote), 49_999);
		assert.equal(refreshesThatFit(120, 275), 28);
		assert.equal(refreshLimitOf(zeroRead.quote, refreshesThatFit(120, 275)), 28);
	}
	const ordinary = mayDispatch(BASE);
	assert.ok(ordinary.ok && refreshLimitOf(ordinary.quote, 3) === 23);
});

test("withEstimate zeroes stored compaction cost when settlement is unknown without altering tokens or mutating input", () => {
	const raw = {
		input: 120,
		output: 45,
		cacheRead: 10_000,
		cacheWrite: 500,
		cacheWrite1h: 200,
		reasoning: 15,
		totalTokens: 10_665,
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, totalFromProvider: false },
	};
	const cleared = withEstimate(raw, null);
	assert.deepEqual(cleared.cost, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
		totalFromProvider: false,
	});
	assert.equal(cleared.input, 120);
	assert.equal(cleared.output, 45);
	assert.equal(cleared.cacheRead, 10_000);
	assert.equal(cleared.cacheWrite, 500);
	assert.equal(cleared.cacheWrite1h, 200);
	assert.equal(cleared.reasoning, 15);
	assert.equal(cleared.totalTokens, 10_665);
	assert.equal(raw.cost.total, 10);
});

test("piCost returns null for unpriced card and records costUnknown on fallback Pi compaction trace", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-picost-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({ cacheKeeper: { cacheRetention: "long", keepWarmMinutes: 0, modelData: true } }),
	);
	resetProcessModelData();
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus = {
		on(ch: string, fn: (data: unknown) => void) {
			const s = listeners.get(ch) ?? new Set();
			s.add(fn);
			listeners.set(ch, s);
			return () => s.delete(fn);
		},
		emit(ch: string, data: unknown) {
			for (const fn of [...(listeners.get(ch) ?? [])]) fn(data);
		},
	};
	const unpricedRef = "meta/muse-unpriced" as R.Ref;
	const catalog = catalogOf([
		summary(unpricedRef, {
			textRates: [{ when: {}, value: { input: null, output: null, cache_read: null, cache_write: {} } }],
		}),
	]);
	const routes: Record<string, ModelRouteView> = {
		"muse-unpriced": {
			modelId: "muse-unpriced",
			ownedBy: "meta",
			registeredApi: "openai-responses",
			accounts: [
				{
					provider: "meta",
					kind: "apikey",
					priority: 10,
					host: null,
					keeperPin: ["messages", "responses"] as const,
					forecast: {
						gateway_protocol: 3,
						account: "acct-m",
						model: "m",
						answered: [unpricedRef],
						expected: unpricedRef,
						adds: {},
						billing_mode: "per_use",
					},
				},
			],
		},
	};
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19002",
		catalog,
		routes,
	});
	t.after(() => bridge.dispose());

	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	createCacheKeeperExtension({ agentDir: dir })({
		on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, fn),
		registerEntryRenderer: () => {},
		events: bus,
		registerCommand: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const unpricedModel = {
		provider: "provimux",
		id: "muse-unpriced",
		api: "openai-responses",
		baseUrl: "http://127.0.0.1:19002",
		contextWindow: 200_000,
		maxTokens: 16_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const branch: SessionEntry[] = [];
	const ctx: Record<string, unknown> = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model: unpricedModel,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		ui: {
			setStatus: () => {},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "sess-picost",
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			getAvailable: () => [unpricedModel],
			find: () => unpricedModel,
			isUsingOAuth: () => false,
			getProvider: () => ({}),
		},
	};
	handlers.get("session_start")!({ reason: "startup" }, ctx);
	t.after(() => handlers.get("session_shutdown")!({}, ctx));
	handlers.get("model_select")!({ model: unpricedModel }, ctx);
	handlers.get("session_compact")!(
		{
			reason: "manual",
			fromExtension: false,
			compactionEntry: {
				id: "c-1",
				summary: "short summary",
				tokensBefore: 10_000,
				usage: {
					input: 1000,
					output: 200,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1200,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
		ctx,
	);
	const lines = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	const compactRec = lines.find((l) => l.event === "result" && l.entryId === "c-1");
	assert.equal(compactRec?.usage?.costUnknown, true);
	assert.equal(compactRec?.usage?.cost, 0);
});

test("Pi's compaction cost is unknown where a cache meter it used has no price, and a known zero or an unused meter keeps it", async (t) => {
	const { describeTrace } = await import("../trace-log.ts");
	// An API key's own card per row; and a Claude login with no table of its own, valued at its key's $10 5m write and
	// $16 1h write, through a gateway adding 1h (the reference write is unknown where the sent marker is unreadable).
	const key = (card: [number | null, number | null, number | null, number | null]) =>
		summary("acme/neon", {
			window: 200_000,
			maxOutput: 16_000,
			piRef: null,
			textRates: [
				{
					when: {},
					value: { input: card[0], output: card[1], cache_read: card[2], cache_write: { "*": card[3] } },
				},
			],
		});
	const CLAUDE_KEY = "anthropic/claude-neon" as R.Ref;
	const LOGIN = "claude-plan/claude-neon" as R.Ref;
	const claude = (): FixtureReading[] => {
		const login = summary(LOGIN, {
			window: 200_000,
			maxOutput: 16_000,
			short: 300,
			long: 3600,
			access: "subscription",
			priceFrom: CLAUDE_KEY,
			textRates: [],
			billingRules: [{ when: { billing_mode: "included" }, value: "included" }],
			piRef: null,
		});
		const apiKey = summary(CLAUDE_KEY, {
			window: 200_000,
			maxOutput: 16_000,
			short: 300,
			long: 3600,
			cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
			longWrite: 16,
			piRef: null,
		});
		return [{ ...login, price: { ...login.price, reference: { status: "known", ref: CLAUDE_KEY } } }, apiKey];
	};
	const usage = (over: Record<string, number> = {}) => ({
		input: 1000,
		output: 200,
		cacheRead: 5000,
		cacheWrite: 3000,
		totalTokens: 9200,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...over,
	});
	type Row = {
		readings: FixtureReading[];
		marker?: Record<string, unknown>;
		usage?: ReturnType<typeof usage>;
		fromExtension?: boolean;
	};
	const compact = async (id: string, row: Row) => {
		const dir = mkdtempSync(join(tmpdir(), "pck-picost-meter-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ cacheKeeper: { keepWarmMinutes: 0, modelData: true } }),
		);
		resetProcessModelData();
		const listeners = new Map<string, Set<(data: unknown) => void>>();
		const bus = {
			on(ch: string, fn: (data: unknown) => void) {
				const s = listeners.get(ch) ?? new Set();
				s.add(fn);
				listeners.set(ch, s);
				return () => s.delete(fn);
			},
			emit(ch: string, data: unknown) {
				for (const fn of [...(listeners.get(ch) ?? [])]) fn(data);
			},
		};
		const entryRef = `${row.readings[0]!.provider}/${row.readings[0]!.model}` as R.Ref;
		const login = entryRef === LOGIN;
		const routes: Record<string, ModelRouteView> = {
			[id]: {
				modelId: id,
				ownedBy: "trial",
				registeredApi: "anthropic-messages",
				accounts: [
					{
						provider: login ? "claude-plan" : "acme",
						kind: login ? "oauth" : "apikey",
						priority: 10,
						host: null,
						keeperPin: ["messages", "responses"] as const,
						forecast: {
							gateway_protocol: 3,
							account: "acct-m",
							model: "m",
							answered: [entryRef],
							expected: entryRef,
							adds: login ? { "cache.retention": "1h" } : {},
							billing_mode: login ? "included" : "per_use",
						},
					},
				],
			},
		};
		const bridge = createFakeProvimuxBridge(bus, {
			agentDir: dir,
			rootOrigin: "http://127.0.0.1:19002",
			catalog: catalogOf(row.readings),
			routes,
		});
		t.after(() => bridge.dispose());
		const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
		const cards: unknown[] = [];
		createCacheKeeperExtension({ agentDir: dir })({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, fn),
			registerEntryRenderer: () => {},
			events: bus,
			registerCommand: () => {},
			appendEntry: (_type: string, data: { records: unknown[] }) => cards.push(...data.records),
			getThinkingLevel: () => "off",
		} as never);
		const model = {
			provider: "provimux",
			id,
			api: "anthropic-messages",
			baseUrl: "http://127.0.0.1:19002",
			contextWindow: 200_000,
			maxTokens: 16_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const branch: SessionEntry[] = [];
		const ctx: Record<string, unknown> = {
			hasUI: true,
			mode: "tui",
			cwd: dir,
			model,
			isIdle: () => true,
			hasPendingMessages: () => false,
			isProjectTrusted: () => false,
			getContextUsage: () => ({ tokens: 1000 }),
			ui: {
				setStatus: () => {},
				notify: () => {},
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			},
			sessionManager: {
				getBranch: () => branch,
				getEntries: () => branch,
				getSessionId: () => `sess-${id}`,
				getSessionFile: () => undefined,
			},
			modelRegistry: {
				getAvailable: () => [model],
				find: () => model,
				isUsingOAuth: () => false,
				getProvider: () => ({}),
			},
		};
		handlers.get("session_start")!({ reason: "startup" }, ctx);
		t.after(() => handlers.get("session_shutdown")!({}, ctx));
		handlers.get("model_select")!({ model }, ctx);
		// The request Pi sent last: its cache marker is read for the route's lifetime and reference write.
		const cached = row.marker ? { cache_control: { type: "ephemeral", ...row.marker } } : {};
		handlers.get("agent_start")!({}, ctx);
		handlers.get("context_with_system")!({ messages: [] }, ctx);
		handlers.get("before_provider_request")!(
			{ payload: { model: id, system: [{ type: "text", text: "x", ...cached }] } },
			ctx,
		);
		handlers.get("agent_settled")!({}, ctx);
		handlers.get("session_compact")!(
			{
				reason: "manual",
				fromExtension: row.fromExtension ?? false,
				compactionEntry: {
					id: `c-${id}`,
					summary: "short summary",
					tokensBefore: 10_000,
					...(row.usage ? { usage: row.usage } : {}),
				},
			},
			ctx,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const record = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((line) => line.event === "result" && line.entryId === `c-${id}`);
		// The card shows the record the trace holds (as JSON: an absent usage is not written).
		assert.deepEqual(JSON.parse(JSON.stringify(cards.at(-1))), record, `${id}: the card shows the trace's record`);
		const { cost, costUnknown } = record.usage ?? {};
		return { id, cost, costUnknown, line: describeTrace(record).replace(/^\S+ +/, "") };
	};
	const saved = (cost: string, share = "55% of 9k") =>
		`Pi's compaction saved: ${share} from cache, 200 out, ${cost}, summary 13 chars`;
	// On the Claude plan the cost is kept in the record, but the line claims no money.
	const onPlan = (share?: string) => saved("on a plan, quota rather than money", share);
	// Row, then what Pi's compaction costs and the card's line say.
	const rows: Array<[string, Row, number | undefined, true | undefined, string]> = [
		["write unpriced", { readings: [key([3, 15, 0.3, null])], usage: usage() }, 0, true, saved("cost unknown")],
		[
			"write unpriced, all of it 1h",
			{ readings: [key([3, 15, 0.3, null])], usage: usage({ cacheWrite1h: 3000 }) },
			0,
			true,
			saved("cost unknown"),
		],
		["read unpriced", { readings: [key([3, 15, null, 3.75])], usage: usage() }, 0, true, saved("cost unknown")],
		["an unreadable Claude marker", { readings: claude(), marker: { ttl: 123 }, usage: usage() }, 0, true, onPlan()],
		[
			"an unreadable Claude marker, no write",
			{ readings: claude(), marker: { ttl: 123 }, usage: usage({ cacheWrite: 0, totalTokens: 6200 }) },
			0.017,
			undefined,
			onPlan("83% of 6k"),
		],
		[
			"a preserved 5m Claude marker",
			{ readings: claude(), marker: { ttl: "5m" }, usage: usage() },
			0.047,
			undefined,
			onPlan(),
		],
		[
			"an unmarked Claude block, 1h added",
			{ readings: claude(), marker: {}, usage: usage() },
			0.065,
			undefined,
			onPlan(),
		],
		["zero read and write", { readings: [key([3, 15, 0, 0])], usage: usage() }, 0.006, undefined, saved("$0.006")],
		[
			"no cache used, read and write unpriced",
			{ readings: [key([3, 15, null, null])], usage: usage({ cacheRead: 0, cacheWrite: 0, totalTokens: 1200 }) },
			0.006,
			undefined,
			saved("$0.006", "0% of 1k"),
		],
		["all four priced", { readings: [key([3, 15, 0.3, 3.75])], usage: usage() }, 0.01875, undefined, saved("$0.019")],
		["input unpriced", { readings: [key([null, 15, 0.3, 3.75])], usage: usage() }, 0, true, saved("cost unknown")],
		[
			"no usage",
			{ readings: [key([3, 15, 0.3, null])] },
			undefined,
			undefined,
			"Pi's compaction saved, summary 13 chars",
		],
		[
			"the extension's, nothing booked",
			{ readings: [key([3, 15, 0.3, null])], usage: usage(), fromExtension: true },
			0,
			true,
			"saved, 10k tokens summarized",
		],
	];
	const slug = (name: string) => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
	const round = (cost: number | undefined) => (cost === undefined ? undefined : Number(cost.toFixed(6)));
	const actual = [];
	for (const [name, row] of rows) {
		const { id, cost, costUnknown, line } = await compact(slug(name), row);
		actual.push([id, round(cost), costUnknown, line]);
	}
	// The whole table at once, so every row that differs shows.
	assert.deepEqual(
		actual,
		rows.map(([name, , cost, costUnknown, line]) => [slug(name), cost, costUnknown, line]),
	);
});

test("a delayed answer can identify a pinned row in a pool, but a stale or changed marker cannot authorize a send", () => {
	const rows = [listed("a.a", 1), listed("a.b", 1)];
	const quote = (gateway: GatewayServing) =>
		mayDispatch({ ...BASE, gateway, expected: { entry: REF, marker: "a.a" } });
	const refused = (gateway: GatewayServing, why: string) => {
		const verdict = quote(gateway);
		assert.ok(!verdict.ok && verdict.reason.startsWith(why), JSON.stringify(verdict));
	};
	refused(served(rows, null), REFUSED.noMarker);
	refused(served(rows, "a.a"), REFUSED.pool);
	const pinned = { ...served(rows, "a.a"), pinned: true };
	assert.ok(quote(pinned).ok);
	refused({ ...pinned, rows: rows.slice(1) }, REFUSED.unlisted);
	refused({ ...served(rows, "a.b"), pinned: true }, REFUSED.routeChanged);
});
