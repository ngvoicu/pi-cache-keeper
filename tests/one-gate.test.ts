// The one gate of every paid action (dispatch.ts): a table over its inputs, and a check of the source that no request
// leaves any other way.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { estimate, FETCH_APIS, mayDispatch, missCostOf, REFUSED, refreshesThatFit, refreshLimitOf, samePriceAt, situationOf, TIER_MARGIN, WEBSOCKET_APIS, writeLimitOf, type DispatchInput, type GatewayServing, type ListedAccount } from "../dispatch.ts";
import type { DataStore } from "../model-data.ts";
import { accountsRoute, datasetOf, piRoute, shownValues } from "../shown.ts";
import { store, summary } from "./data-fixture.ts";

const REF = "acme/model";
// providers.dev's entry: a 1,000,000 window, 128,000 out, 5 minutes and an hour, $4/$20, read $0.2, write $5 (5 min) and
// $8 (1 h), and above 272,000 input tokens $8/$30.
const entry = (change: (one: Record<string, any>) => void = () => {}) => {
	const one = summary(REF, { window: 1_000_000, maxOutput: 128_000, short: 300, long: 3600, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 8, output: 30, cacheRead: 0.4, cacheWrite: 10 }] }, longWrite: 8 }) as Record<string, any>;
	change(one);
	return one;
};
const dataOf = (summaries: Array<Record<string, unknown>>, piProviders?: Record<string, { apiKey: string[] | null; login: string[] | null }>) =>
	datasetOf(store(summaries, piProviders ? { piProviders } : {}) as unknown as DataStore);
const DATA = dataOf([entry()]);
const ROUTE = piRoute({ provider: "acme", id: "model" }, false);
const BASE: DispatchInput = { kind: "refresh", modelDataOn: true, data: DATA, route: ROUTE, marker: null, size: 200_000, carried: null, evidence: undefined, serviceTier: null, at: "2026-12-01T12:00:00.000Z" };
const without = (meter: string) => dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { meter: string }) => rate.meter !== meter)))]);
// A "priority" service tier priced $6/$30, and above 200,000 tokens $12/$45 (the base has its own tier at 272,000).
const withPriority = (one: Record<string, any>) => {
	const scaled = (k: number) => one.price_at_publication.rates.map((rate: Record<string, any>) => ({ ...rate, amount: rate.amount * k }));
	one.price_at_publication.service_tiers = [{ value: "priority", rates: scaled(1.5), tiers: [{ input_tokens_above: 200_000, input: 12, output: 45, cache_read: 0.6, cache_write: 15, cache_write_lifetimes: [] }], next_change: null }];
};
// A priority schedule with an interior step: higher from 272,000 to 273,000, the base again above (the review's case).
const withInteriorStep = (one: Record<string, any>) => {
	one.price_at_publication.service_tiers = [{ value: "priority", rates: one.price_at_publication.rates, tiers: [{ input_tokens_above: 272_000, input: 8, output: 30, cache_read: 0.4, cache_write: 10, cache_write_lifetimes: [] }, { input_tokens_above: 273_000, input: 4, output: 20, cache_read: 0.2, cache_write: 5, cache_write_lifetimes: [] }], next_change: null }];
};
// A change dated in the past, with a price by size at 200,000 tokens the published one lacks.
const withChange = (one: Record<string, any>) => {
	one.price_at_publication.next_change = { at: "2026-01-01T00:00:00Z", rates: one.price_at_publication.rates, tiers: [{ input_tokens_above: 200_000, input: 8, output: 30, cache_read: 0.4, cache_write: 10, cache_write_lifetimes: [] }] };
};
const row = (account: string) => ({ account, subscription: false, answered: [], expected: REF, adds: {} });
const listed = (account: string, priority: number | undefined, adds: Record<string, string> = {}, expected = REF): ListedAccount => ({ account, ...(priority !== undefined ? { priority } : {}), subscription: false, answered: [], expected, adds });
const served = (rows: ListedAccount[] | undefined, marker: string | null, entry: string | null = REF): GatewayServing => ({ model: "model", rows, answer: { marker, entry } });

const cases: Array<[string, Partial<DispatchInput>, string | { ok: true; check?: (quote: any) => void }]> = [
	// The lifetime it names is the one the request reaches the provider with: here the entry's default, 5 minutes.
	["the ordinary case: a quote", {}, { ok: true, check: (q) => assert.deepEqual([q.entry, q.price, q.serviceTier, q.lifetime, q.size], [REF, { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }, null, { value: "5m", seconds: 300 }, 200_000]) }],
	["a summary: a quote", { kind: "summary" }, { ok: true }],
	// The setting.
	["model data off (in memory, on disk, or latched)", { modelDataOn: false }, REFUSED.modelDataOff],
	["model data off, a summary", { kind: "summary", modelDataOn: false }, REFUSED.modelDataOff],
	// The data.
	["no data", { data: dataOf([]) }, REFUSED.noEntry],
	["no window", { data: dataOf([entry((one) => (one.safe.input_window = { value: null }))]) }, REFUSED.window],
	["no output limit", { data: dataOf([entry((one) => (one.safe.max_output = { value: null }))]) }, REFUSED.output],
	["no lifetime, no evidence: no refresh", { data: dataOf([entry((one) => ((one.safe.cache_short = { value: null }), (one.safe.cache_long = { value: null })))]) }, REFUSED.lifetime],
	["no lifetime, a summary needs none", { kind: "summary", data: dataOf([entry((one) => ((one.safe.cache_short = { value: null }), (one.safe.cache_long = { value: null })))]) }, { ok: true }],
	["no lifetime published, the answer's whole 1-hour write: an hour", { data: dataOf([entry((one) => ((one.safe.cache_short = { value: null }), (one.safe.cache_long = { value: null })))]), evidence: "hour" }, { ok: true, check: (q) => assert.equal(q.lifetime.seconds, 3600) }],
	// Each price.
	["no input price", { data: without("text.input") }, REFUSED.price],
	["no output price", { data: without("text.output") }, REFUSED.price],
	["no cache-read price", { data: without("text.cache_read") }, REFUSED.price],
	["no cache-write price", { data: without("text.cache_write") }, REFUSED.price],
	["no cache-write price, a summary", { kind: "summary", data: without("text.cache_write") }, REFUSED.price],
	// The lifetime evidence and the write price for it (R5).
	["the answer's whole 1-hour write: the hour's write price", { evidence: "hour" }, { ok: true, check: (q) => assert.deepEqual([q.lifetime, q.price.cache_write], [{ value: "1h", seconds: 3600 }, 8]) }],
	// Pi's split is never five-minute evidence: a write whose split was not told goes by the request's own value, else the
	// default (here 5 minutes); the hour where the request carries it.
	["a write whose split was not told: the request's lifetime", { evidence: "no breakdown" }, { ok: true, check: (q) => assert.deepEqual([q.lifetime.value, q.price.cache_write], ["5m", 5]) }],
	["a write whose split was not told, the request carrying the hour: the hour", { evidence: "no breakdown", carried: "1h" }, { ok: true, check: (q) => assert.deepEqual([q.lifetime.value, q.price.cache_write], ["1h", 8]) }],
	["the request carries the hour", { carried: "1h" }, { ok: true, check: (q) => assert.equal(q.price.cache_write, 8) }],
	[
		"the hour's write price not published, the answer on the hour",
		{ evidence: "hour", data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { lifetime_s?: number }) => rate.lifetime_s !== 3600)))]) },
		REFUSED.price,
	],
	// The size tier (R3).
	["a summary of 200,000 tokens: the base price", { kind: "summary", size: 200_000 }, { ok: true, check: (q) => assert.equal(q.price.input, 4) }],
	["272,001 tokens: the tier above 272,000", { size: 272_001 }, { ok: true, check: (q) => assert.equal(q.price.input, 8) }],
	// A refresh: within 1% under a published boundary (input_tokens_above) is refused. The review's case: a refresh quoted
	// at 272,000 whose re-sent request reported 272,004, in the tier above.
	["a refresh at 269,280 (1% under 272,000): the base price", { size: 269_280 }, { ok: true, check: (q) => assert.equal(q.price.input, 4) }],
	["a refresh at 269,281 (within 1% under 272,000)", { size: 269_281 }, REFUSED.nearTier],
	["a refresh at the boundary (272,000, the review's 272,004 case)", { size: 272_000 }, REFUSED.nearTier],
	// The review's interior step: a priority schedule priced higher only from 272,000 to 273,000, the same again above. A
	// price sampled at the size and 1% more is the same; the published boundary list is not.
	["a refresh at 271,500 under an interior step of the priority schedule", { serviceTier: "priority", size: 271_500, data: dataOf([entry(withInteriorStep)]) }, REFUSED.nearTier],
	["a refresh at 260,000 under that interior step: well under it", { serviceTier: "priority", size: 260_000, data: dataOf([entry(withInteriorStep)]) }, { ok: true }],
	// A summary: refused where a published boundary lies between 0.8 and 1.25 times its estimated size, either way the
	// estimate is off (the review's reasoning tokens counted in, and a trailing tool result counted low).
	["a summary at 217,600 (1.25 times reaches 272,000)", { kind: "summary", size: 217_600 }, REFUSED.summaryTier],
	["a summary at 217,599", { kind: "summary", size: 217_599 }, { ok: true }],
	["a summary at 260,000", { kind: "summary", size: 260_000 }, REFUSED.summaryTier],
	["a summary at 340,000 (0.8 times is 272,000)", { kind: "summary", size: 340_000 }, REFUSED.summaryTier],
	["a summary at 340,001: the tier above", { kind: "summary", size: 340_001 }, { ok: true, check: (q) => assert.equal(q.price.input, 8) }],
	// Boundaries in the selected service tier's schedule, and a dated change's.
	["no service tier at 199,000: the base price", { size: 199_000, data: dataOf([entry(withPriority)]) }, { ok: true, check: (q) => assert.equal(q.price.input, 4) }],
	["a service tier with a price by size: near its boundary", { serviceTier: "priority", size: 199_000, data: dataOf([entry(withPriority)]) }, REFUSED.nearTier],
	["a service tier with a price by size: well under it, that tier's price", { serviceTier: "priority", size: 150_000, data: dataOf([entry(withPriority)]) }, { ok: true, check: (q) => assert.deepEqual([q.serviceTier, q.price.input], ["priority", 6]) }],
	["a dated change in effect with a price by size: near its boundary", { size: 199_000, data: dataOf([entry(withChange)]) }, REFUSED.nearTier],
	// Only Pi's built-in adapter sends (a provider registered with a stream of its own for the model's API: refused).
	["a provider registered with its own stream for the model's API", { registeredHandler: true }, REFUSED.registeredHandler],
	// Every option of the entry's retention control has a published write price (the hour's removed: refused, both ways).
	["the hour's write price not published, the request on 5 minutes", { data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { lifetime_s?: number }) => rate.lifetime_s !== 3600)))]) }, REFUSED.retentionPrices],
	["one lifetime only: its price is enough", { data: dataOf([entry((one) => { one.request_controls = { items: [{ ...one.request_controls.items[0], options: one.request_controls.items[0].options.slice(0, 1) }] }; one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { lifetime_s?: number }) => rate.lifetime_s !== 3600); })]) }, { ok: true }],
	// The answer's whole write in the hour, and no 1-hour option published (the review's bug 4): no quote.
	["the hour told, no 1-hour option published", { evidence: "hour", data: dataOf([entry((one) => (one.request_controls = { items: [{ ...one.request_controls.items[0], options: one.request_controls.items[0].options.filter((o: { attributes?: { profile?: string } }) => o.attributes?.profile !== "long") }] }))]) }, REFUSED.hourOption],
	// A lifetime of 0 seconds keeps nothing warm.
	["a refresh on a 0-second lifetime", { data: dataOf([entry((one) => (one.safe.cache_short = { value: 0 }))]) }, REFUSED.lifetimeZero],
	// The route's kind and the accounts.
	["a Pi login matched to two providers, both with the entry", { route: piRoute({ provider: "acme", id: "model" }, true), data: dataOf([entry(), { ...entry(), ref: "acme-login/model", provider: "acme-login" }], { acme: { apiKey: ["acme"], login: ["acme", "acme-login"] } }) }, REFUSED.severalEntries],
	// A gateway's route without its account listing (an answer came before pi-provimux listed the accounts, or a resume
	// before the listing): refused in the gate itself, with or without a marker (the review's before-list case).
	["a gateway route without the account listing, a marker", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a" }, REFUSED.noRows],
	["a gateway route without the account listing, no marker", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: null }, REFUSED.noRows],
	["a gateway's two accounts naming the entry, no listing", { route: accountsRoute({ id: "model" }, [row("a.a"), row("a.b")]) }, REFUSED.noRows],
	["a gateway that names no account, no listing", { route: accountsRoute({ id: "model" }, []) }, REFUSED.noRows],
	// What the action rests on: its entry and account.
	["the same entry and marker as the period's", { gateway: served([listed("a.a", 5)], "a.a"), expected: { entry: REF, marker: "a.a" } }, { ok: true }],
	["another marker than the period's", { gateway: served([listed("a.b", 5)], "a.b"), expected: { entry: REF, marker: "a.a" } }, `${REFUSED.routeChanged}: ${REF} (account a.a), now ${REF} (account a.b)`],
	["another entry than the period's", { expected: { entry: "acme/other", marker: null } }, `${REFUSED.routeChanged}: acme/other, now ${REF}`],
	// A gateway's listed rows (pi-provimux's model-upstreams `accounts`, with their priorities) and the latest answer's
	// account: the gate decides which serves. Only the sole account at the top priority, by the latest answer's marker.
	["the top account alone, a fallback below; the top answered", { gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.a") }, { ok: true, check: (q) => assert.deepEqual([q.marker, q.entry], ["a.a", REF]) }],
	["a pool: two at the top priority, one entry; A answered", { gateway: served([listed("a.a", 5), listed("a.b", 5)], "a.a") }, REFUSED.pool],
	["the fallback answered", { gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.b") }, `the latest answer came from a fallback account (a.b), not the one at the top priority; ${REFUSED.fallback}`],
	["a row without a priority", { gateway: served([listed("a.a", 5), listed("a.b", undefined)], "a.a") }, REFUSED.priority],
	["the answer named no account (no marker)", { gateway: served([listed("a.a", 5)], null) }, REFUSED.noMarker],
	["no answer yet", { gateway: { model: "model", rows: [listed("a.a", 5)], answer: undefined } }, REFUSED.noMarker],
	["an answer from an account the gateway does not list", { gateway: served([listed("a.a", 5)], "a.z") }, REFUSED.unlisted],
	["a gateway that lists no accounts", { gateway: served(undefined, "a.a") }, REFUSED.noRows],
	// The answer named its account but no entry: never priced at the entry the row expects (the review's null-entry case).
	["an answer with a marker but no entry", { gateway: served([listed("a.a", 5)], "a.a", null) }, REFUSED.noAnswerEntry],
	["the route narrowed beforehand does not count: the listed pool does", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a", gateway: served([listed("a.a", 5), listed("a.b", 5)], "a.a") }, REFUSED.pool],
	["what the top account adds: the hour on its row", { gateway: served([listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1)], "a.a") }, { ok: true, check: (q) => assert.deepEqual([q.lifetime, q.price.cache_write], [{ value: "1h", seconds: 3600 }, 8]) }],
	["the period rests on A, and A still answers", { gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.a"), expected: { entry: REF, marker: "a.a" } }, { ok: true }],
	// The period's limit, none of it in money: the refreshes one miss pays for, and a tenth of the context written.
	["the 23rd of 23 refreshes", { budget: { refreshes: 22, refreshLimit: 23, written: 0, writeLimit: 20_000 } }, { ok: true }],
	["a 24th of 23 refreshes", { budget: { refreshes: 23, refreshLimit: 23, written: 0, writeLimit: 20_000 } }, REFUSED.budget],
	["a tenth of the context written", { budget: { refreshes: 3, refreshLimit: 23, written: 20_000, writeLimit: 20_000 } }, REFUSED.budget],
];

test("the gate, over its inputs: a quote where every value it needs is known, and why not where one is not", () => {
	for (const [label, change, expected] of cases) {
		const verdict = mayDispatch({ ...BASE, ...change });
		if (typeof expected === "string") {
			assert.ok(!verdict.ok, `${label}: refused`);
			assert.equal(verdict.ok ? undefined : verdict.reason, expected, label);
			// Every refusal ends paid actions until the next answer, but the budget's, which ends the warming only.
			assert.equal(verdict.ok ? undefined : verdict.halt, expected !== REFUSED.budget, `${label}: halt`);
		} else {
			assert.ok(verdict.ok, `${label}: ${verdict.ok ? "" : verdict.reason}`);
			if (verdict.ok) expected.check?.(verdict.quote);
		}
	}
	// Pure: the same input, the same verdict.
	assert.deepEqual(mayDispatch(BASE), mayDispatch(BASE));
});

test("the limit at the period's start: as many refreshes as one miss pays for (23 in both of the review's cases), and a tenth of the context", () => {
	const verdict = mayDispatch(BASE);
	assert.ok(verdict.ok);
	if (!verdict.ok) return;
	// 200,000 tokens: a refresh $0.040020 (read at $0.2, one output token at $20), a miss $0.96 (written at $5, less the read).
	assert.ok(Math.abs(missCostOf(verdict.quote) - 0.96) < 1e-12);
	assert.equal(refreshLimitOf(verdict.quote), 23);
	assert.equal(writeLimitOf(verdict.quote.size), 20_000);
	// The Sol case: 272,000 tokens read at $0.1, written at $2.5 (the review's $0.6528 miss, $0.0272 refresh).
	const sol = mayDispatch({ ...BASE, size: 260_000, data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.map((rate: { meter: string; lifetime_s?: number }) => ({ ...rate, amount: ({ "text.input": 2, "text.output": 10, "text.cache_read": 0.1, "text.cache_write": 2.5 } as Record<string, number>)[rate.meter] }))))]) });
	assert.ok(sol.ok);
	if (sol.ok) assert.equal(refreshLimitOf(sol.quote), 23);
	// What a settled refresh's reported size is checked against: the reader's price there, in the quote's situation.
	assert.ok(samePriceAt(BASE, verdict.quote, 200_004) && samePriceAt(BASE, verdict.quote, 272_000) && !samePriceAt(BASE, verdict.quote, 272_004));
	assert.equal(TIER_MARGIN, 0.01);
});

// The ledger, display only: each call from its own reported usage, at the answering entry's published prices, in its own
// size's tier, its writes by bucket; unknown where a part is.
test("the ledger: its own tier, its writes by bucket, the answering entry's prices, unknown where a part is not published", () => {
	const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
	// 4 in at $4, 200,000 read at $0.2, 1 out at $20.
	near(estimate(BASE, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 })?.total, 0.040036);
	// Its own size's tier: 300,000 read is above 272,000 ($0.4 a million), whatever the quote's size.
	near(estimate(BASE, { input: 0, output: 0, cacheRead: 300_000, cacheWrite: 0 })?.total, 0.12);
	// The review's mixed write: 100,000 in the 5-minute cache at $5 and 100,000 in the hour at $8.
	near(estimate(BASE, { input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 100_000 })?.total, 0.5 + 0.8 + 0.000036);
	// The review's missing split, then all 200,000 in the hour bucket: at the hour's $8, not the 5 minutes' $5.
	near(estimate(BASE, { input: 4, output: 20, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 })?.total, 1.6 + 0.000016 + 0.0004);
	// No breakdown: at the lifetime the request reached the provider with.
	near(estimate({ ...BASE, carried: "1h" }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 100_000 })?.total, 0.8);
	// The answering account through a gateway: the fallback key's own entry, 5-minute writes at its $5.
	const KEY = "acme-key/model";
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1, {}, KEY)];
	const data = dataOf([entry(), { ...entry(), ref: KEY, provider: "acme-key" }]);
	near(estimate({ ...BASE, data, gateway: served(rows, "a.b", KEY) }, { input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 0 })?.total, 1.000036);
	// The review's fallback key without a write price: unknown, not the login's.
	const unpriced = dataOf([entry(), { ...entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { meter: string }) => rate.meter !== "text.cache_write"))), ref: KEY, provider: "acme-key" }]);
	assert.equal(estimate({ ...BASE, data: unpriced, gateway: served(rows, "a.b", KEY) }, { input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 0 }), null);
	// A part without tokens needs no price: the same key, a hit that wrote nothing.
	near(estimate({ ...BASE, data: unpriced, gateway: served(rows, "a.b", KEY) }, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 })?.total, 0.040036);
	// The answering account named no entry, or an unlisted one, or model data off: unknown.
	assert.equal(estimate({ ...BASE, data, gateway: served(rows, "a.b", null) }, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 }), null);
	assert.equal(estimate({ ...BASE, data, gateway: served(rows, "a.z") }, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 }), null);
	assert.equal(estimate({ ...BASE, modelDataOn: false }, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 }), null);
});

// No paid request leaves but through the gate: in every source file, the one streamSimple call and the one ctx.compact
// call are in dispatchStream and dispatchCompact, which take a quote only mayDispatch makes (`Approved`); every other
// call site passes one.
const sources = readdirSync(new URL("..", import.meta.url)).filter((name) => name.endsWith(".ts"));
const source = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const calls = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;
test("no streamSimple or ctx.compact call outside the gate's two wrappers, and each wrapper takes an approved quote", () => {
	for (const name of sources) {
		const text = source(name);
		const stream = calls(text, /\.streamSimple\(/g);
		const compact = calls(text, /\bctx\.compact\(/g);
		if (name !== "index.ts") {
			assert.equal(stream, 0, `${name} calls streamSimple`);
			assert.equal(compact, 0, `${name} calls ctx.compact`);
			continue;
		}
		assert.equal(stream, 1, "index.ts: one streamSimple call");
		assert.equal(compact, 1, "index.ts: one ctx.compact call");
		const wrapper = (fn: string) => text.slice(text.indexOf(`const ${fn} = `), text.indexOf("\n", text.indexOf(`const ${fn} = `)));
		assert.match(wrapper("dispatchStream"), /^const dispatchStream = \(_approved: Approved, [^\n]*registry\.streamSimple\(/);
		assert.match(wrapper("dispatchCompact"), /^const dispatchCompact = \(_approved: Approved, [^\n]*ctx\.compact\(/);
		// Every call of a wrapper passes a quote the gate gave (`<verdict>.quote`).
		for (const match of text.matchAll(/\bdispatch(Stream|Compact)\(([^,]+),/g)) assert.match(match[2] as string, /^\w+\.quote$/, `a call of dispatch${match[1]} passes ${match[2]}`);
		assert.equal(calls(text, /\bdispatchStream\(/g), 2, "the refresh, the cached summary (the fallback model's is gone in 0.12)");
		assert.equal(calls(text, /\bdispatchCompact\(/g), 2, "compacting before expiry, compacting when full");
	}
	// Approved is made by mayDispatch alone.
	const gate = source("dispatch.ts");
	assert.equal(calls(gate, /as Approved/g), 1);
	for (const name of sources.filter((one) => one !== "dispatch.ts")) assert.doesNotMatch(source(name), /as Approved|\[APPROVED\]/, name);
});

// The bound: a paid request whose answer came from the fallback is never approved by the gate; the ledger prices it at
// the answering entry (above), and paid actions stop.
test("a request the fallback answered: the gate never approves the fallback", () => {
	const KEY = "acme-key/model";
	const data = dataOf([entry(), { ...entry(), ref: KEY, provider: "acme-key" }]);
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1, {}, KEY)];
	const quoted = mayDispatch({ ...BASE, data, gateway: served(rows, "a.a") });
	assert.ok(quoted.ok && quoted.quote.price.cache_write === 8, "quoted at the login's hour");
	const gate = mayDispatch({ ...BASE, data, gateway: served(rows, "a.b", KEY) });
	assert.ok(!gate.ok && gate.halt);
});

// Every paid request is quoted again at its real send: each dispatchStream call passes a transport (`fetch`) that reads
// the gate again, fresh, and refuses there; a request on an API whose adapter takes no transport is never sent (it is
// refused before, and a compaction the extension started is cancelled). Nothing goes through pi-claude-bridge.
test("every send path re-quotes at fetch, or is not used for a paid action", () => {
	const text = source("index.ts");
	// The text of one call, from its name to its closing parenthesis.
	const callAt = (start: number): string => {
		let depth = 0;
		for (let i = text.indexOf("(", start); i < text.length; i++) {
			if (text[i] === "(") depth++;
			else if (text[i] === ")" && --depth === 0) return text.slice(start, i + 1);
		}
		throw new Error("unbalanced");
	};
	const sends = [...text.matchAll(/\bdispatchStream\(/g)].map((match) => callAt(match.index as number)).filter((call) => !call.startsWith("dispatchStream = "));
	assert.equal(sends.length, 2, "the refresh, the cached summary");
	const quoter = (name: string) => new RegExp(`const ${name} = \\([^)]*\\)(: \\w+)? => quoteFor\\("(summary|refresh)"`);
	for (const call of sends) {
		assert.match(call, /\bfetch: /, `a transport at the send: ${call.slice(0, 120)}`);
		const at = call.slice(call.indexOf("fetch: "));
		// The refresh quotes inline; the summary through `ask`, quoteFor.
		assert.match(at, /quoteFor\("refresh"|\bask\(\)/, "the gate again at the send");
		assert.match(at, /reject\(|return again\.reason/, "refused at the send, the request does not leave");
	}
	assert.match(text, quoter("ask"));
	assert.match(source("index.ts"), /const sendChecked = [^\n]*\n[\s\S]{0,400}if \(why\) return Promise\.reject\(new Error\(why\)\);\n\t\tsent\(\);\n\t\treturn \(own \?\? globalThis\.fetch\)\(input, init\);/);
	// Only on APIs whose adapters take the transport; pi-claude-bridge is not one, and its fork header is gone.
	for (const api of ["claude-bridge", "bedrock-converse-stream", "pi-virtual"]) assert.ok(!FETCH_APIS.has(api), api);
	// The WebSocket-first Codex adapters (Pi's, and pi-provimux's copy, extensions/codex-stream.ts): never.
	assert.deepEqual([...WEBSOCKET_APIS].sort(), ["openai-codex-responses", "provimux-codex-responses"]);
	for (const api of WEBSOCKET_APIS) assert.ok(!FETCH_APIS.has(api), api);
	assert.doesNotMatch(text, /x-claude-bridge-fork|FORK_REQUEST_HEADER/);
	// The refresh too: only on an API whose request is checked at its send.
	assert.match(text, /if \(!REPLAYABLE_APIS\.has\(request\.model\.api\) \|\| !FETCH_APIS\.has\(request\.model\.api\)\)/);
	assert.match(text, /if \(!prefix \|\| !FETCH_APIS\.has\(request\.model\.api\)\) return fallBack\(unsentApi\(request\.model\.api\)\);/, "the cached summary");
	// One exit for a compaction the extension started: in the compaction handler, no bare `return undefined`; each refusal
	// or failure is `ownStarted ? { cancel: true } : undefined` or a cancel.
	const handler = text.slice(text.indexOf('pi.on("session_before_compact"'), text.indexOf("const percentLabel = "));
	// (The check at the send returns undefined for "passed": not an exit of the compaction.)
	assert.doesNotMatch(handler.replaceAll("if (again.ok) return undefined;", ""), /return undefined;/);
	for (const exit of handler.replaceAll("if (again.ok) return undefined;", "").matchAll(/return ([^;]*undefined[^;]*);/g)) assert.equal(exit[1], "ownStarted ? { cancel: true } : undefined");
});

// Fix 5: a text names the prices the quote used: its situation is the quote's, service tier included.
test("situationOf: the quote's situation, its service tier included, reads back the quote's prices", () => {
	const data = dataOf([entry(withPriority)]);
	const verdict = mayDispatch({ ...BASE, data, serviceTier: "priority", size: 150_000 });
	assert.ok(verdict.ok);
	if (!verdict.ok) return;
	const situation = situationOf(verdict.quote, BASE.at);
	assert.equal(situation.service_tier, "priority");
	const shown = shownValues(data, ROUTE, situation);
	assert.deepEqual(shown.price, verdict.quote.price, "the priority tier's $6/$30, not the base $4/$20");
	assert.notDeepEqual(shownValues(data, ROUTE, { ...situation, service_tier: null }).price, verdict.quote.price);
});

// Fix 6: Pi's split is never five-minute evidence. The owner's route (a login adding the hour at priority 5, a key at 1),
// the hour's write rate removed, an answer whose split was left out (Pi's 0): the request reaches the provider on the
// hour the gateway adds, whose write price is not published, so nothing is sent (before: priced at the 5 minutes).
test("the owner's route with the hour's write rate removed and the split not told: no quote", () => {
	const data = dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { lifetime_s?: number }) => rate.lifetime_s !== 3600)))]);
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1)];
	for (const kind of ["refresh", "summary"] as const) {
		const verdict = mayDispatch({ ...BASE, kind, data, gateway: served(rows, "a.a"), evidence: "no breakdown" });
		assert.deepEqual(verdict.ok ? undefined : verdict.reason, REFUSED.price, kind);
	}
	// With the hour's rate published: the hour.
	const priced = mayDispatch({ ...BASE, gateway: served(rows, "a.a"), evidence: "no breakdown" });
	assert.ok(priced.ok && priced.quote.price.cache_write === 8 && priced.quote.lifetime.value === "1h");
});

// Fix 7: prices of zero as published.
test("a published zero write price: a miss costs nothing more, nothing is kept warm; a published zero read price: the count is what fits in the period", () => {
	const zeroWrite = mayDispatch({ ...BASE, data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.map((rate: Record<string, any>) => (rate.meter === "text.cache_write" ? { ...rate, amount: 0 } : rate))))]) });
	assert.ok(zeroWrite.ok);
	if (zeroWrite.ok) {
		// Never the input price in its place (before: $0.76, 18 refreshes, the review's case).
		assert.equal(missCostOf(zeroWrite.quote), 0);
		assert.equal(refreshLimitOf(zeroWrite.quote, 25), 0);
	}
	const zeroRead = mayDispatch({ ...BASE, data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.map((rate: Record<string, any>) => (rate.meter === "text.cache_read" ? { ...rate, amount: 0 } : rate))))]) });
	assert.ok(zeroRead.ok);
	if (zeroRead.ok) {
		// A refresh is its output token ($0.00002), a miss $1: 49,999 by the miss, a count with no meaning; capped at what
		// fits in the period.
		assert.equal(missCostOf(zeroRead.quote), 1);
		assert.equal(refreshLimitOf(zeroRead.quote), 49_999);
		// A 5-minute cache is refreshed every 275 s: 2 h fit 27 of them, and one more.
		assert.equal(refreshesThatFit(120, 275), 28);
		assert.equal(refreshLimitOf(zeroRead.quote, refreshesThatFit(120, 275)), 28, "capped at what fits: the time limit ends it");
	}
	// An ordinary read price: the miss decides, whatever fits.
	const ordinary = mayDispatch(BASE);
	assert.ok(ordinary.ok && refreshLimitOf(ordinary.quote, 3) === 23);
});
