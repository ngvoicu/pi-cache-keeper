// The one gate of every paid action (dispatch.ts): a table over its inputs, and a check of the source that no request
// leaves any other way.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { book, inTier, mayDispatch, missCostOf, REFUSED, repriceAt, type DispatchInput, type GatewayServing, type ListedAccount } from "../dispatch.ts";
import type { DataStore } from "../model-data.ts";
import { accountsRoute, datasetOf, piRoute } from "../shown.ts";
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
const row = (account: string) => ({ account, subscription: false, answered: [], expected: REF, adds: {} });
const listed = (account: string, priority: number | undefined, adds: Record<string, string> = {}, expected = REF): ListedAccount => ({ account, ...(priority !== undefined ? { priority } : {}), subscription: false, answered: [], expected, adds });
const served = (rows: ListedAccount[] | undefined, marker: string | null, entry: string | null = REF): GatewayServing => ({ model: "model", rows, answer: { marker, entry } });

const cases: Array<[string, Partial<DispatchInput>, string | { ok: true; check?: (quote: any) => void }]> = [
	// The lifetime it names is the one the request reaches the provider with: here the entry's default, 5 minutes.
	["the ordinary case: a quote", {}, { ok: true, check: (q) => assert.deepEqual([q.entry, q.price, q.tier, q.lifetime, q.size], [REF, { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }, { above: null, below: 272_000 }, { value: "5m", seconds: 300 }, 200_000]) }],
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
	["the answer's whole 5-minute write: the 5 minutes", { evidence: "five minutes" }, { ok: true, check: (q) => assert.deepEqual([q.lifetime.value, q.price.cache_write], ["5m", 5]) }],
	["the request carries the hour", { carried: "1h" }, { ok: true, check: (q) => assert.equal(q.price.cache_write, 8) }],
	[
		"the hour's write price not published, the answer on the hour",
		{ evidence: "hour", data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: { lifetime_s?: number }) => rate.lifetime_s !== 3600)))]) },
		REFUSED.price,
	],
	// The size tier (R3).
	["272,000 tokens: the base tier", { size: 272_000 }, { ok: true, check: (q) => assert.deepEqual([q.tier, q.price.input], [{ above: null, below: 272_000 }, 4]) }],
	["272,001 tokens: the tier above 272,000", { size: 272_001 }, { ok: true, check: (q) => assert.deepEqual([q.tier, q.price.input], [{ above: 272_000, below: null }, 8]) }],
	// The route's kind and the accounts.
	["a Pi login matched to two providers, both with the entry", { route: piRoute({ provider: "acme", id: "model" }, true), data: dataOf([entry(), { ...entry(), ref: "acme-login/model", provider: "acme-login" }], { acme: { apiKey: ["acme"], login: ["acme", "acme-login"] } }) }, REFUSED.severalEntries],
	["a gateway's one account", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a" }, { ok: true, check: (q) => assert.equal(q.marker, "a.a") }],
	["a gateway's two accounts naming the entry", { route: accountsRoute({ id: "model" }, [row("a.a"), row("a.b")]) }, REFUSED.severalAccounts],
	["a gateway that names no account", { route: accountsRoute({ id: "model" }, []) }, REFUSED.noEntry],
	// What the action rests on: its entry and account.
	["the same entry and marker as the period's", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a", expected: { entry: REF, marker: "a.a" } }, { ok: true }],
	["another marker than the period's", { route: accountsRoute({ id: "model" }, [row("a.b")]), marker: "a.b", expected: { entry: REF, marker: "a.a" } }, `${REFUSED.routeChanged}: ${REF} (account a.a), now ${REF} (account a.b)`],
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
	["the route narrowed beforehand does not count: the listed pool does", { route: accountsRoute({ id: "model" }, [row("a.a")]), marker: "a.a", gateway: served([listed("a.a", 5), listed("a.b", 5)], "a.a") }, REFUSED.pool],
	["what the top account adds: the hour on its row", { gateway: served([listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1)], "a.a") }, { ok: true, check: (q) => assert.deepEqual([q.lifetime, q.price.cache_write], [{ value: "1h", seconds: 3600 }, 8]) }],
	["the period rests on A, and A still answers", { gateway: served([listed("a.a", 5), listed("a.b", 1)], "a.a"), expected: { entry: REF, marker: "a.a" } }, { ok: true }],
	// The budget (a refresh: 200,000 read at $0.2 and one output token, $0.04002).
	["within the budget", { budget: { spent: 0.9, limit: 0.96 } }, { ok: true }],
	["past the budget", { budget: { spent: 0.93, limit: 0.96 } }, REFUSED.budget],
	["past the budget at the last refresh's cost", { budget: { spent: 0.8, limit: 0.96, last: 0.2 } }, REFUSED.budget],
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

test("the ledger books exactly the quote: the reported usage at its four prices; a miss at its write price", () => {
	const verdict = mayDispatch(BASE);
	assert.ok(verdict.ok);
	if (!verdict.ok) return;
	assert.ok(Math.abs(book(verdict.quote, { input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0 }) - 0.040036) < 1e-12);
	assert.ok(Math.abs(missCostOf(verdict.quote) - 0.96) < 1e-12);
	const hour = mayDispatch({ ...BASE, evidence: "hour" });
	assert.ok(hour.ok && Math.abs(missCostOf(hour.quote) - 1.56) < 1e-12);
	assert.ok(inTier(verdict.quote.tier, 200_000) && inTier(verdict.quote.tier, 272_000) && !inTier(verdict.quote.tier, 272_004));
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
		assert.equal(calls(text, /\bdispatchStream\(/g), 3, "the refresh, the cached summary, the fallback model's summary");
		assert.equal(calls(text, /\bdispatchCompact\(/g), 2, "compacting before expiry, compacting when full");
	}
	// Approved is made by mayDispatch alone.
	const gate = source("dispatch.ts");
	assert.equal(calls(gate, /as Approved/g), 1);
	for (const name of sources.filter((one) => one !== "dispatch.ts")) assert.doesNotMatch(source(name), /as Approved|\[APPROVED\]/, name);
});

// The bound: a paid request whose answer came from the fallback is booked at the answering account's entry, as the write it
// was (its own lifetime: the key adds nothing, 5 minutes), with no rule of which account may serve.
test("a request the fallback answered: re-priced at the answering entry, as the write it was", () => {
	const KEY = "acme-key/model";
	const data = dataOf([entry(), { ...entry(), ref: KEY, provider: "acme-key" }]);
	const rows = [listed("a.a", 5, { "cache.retention": "1h" }), listed("a.b", 1, {}, KEY)];
	const quoted = mayDispatch({ ...BASE, data, gateway: served(rows, "a.a") });
	assert.ok(quoted.ok && quoted.quote.price.cache_write === 8, "quoted at the login's hour");
	const requote = repriceAt({ ...BASE, data, gateway: served(rows, "a.b", KEY), evidence: "five minutes" });
	assert.ok(requote);
	assert.deepEqual([requote?.entry, requote?.marker, requote?.price.cache_write], [KEY, "a.b", 5]);
	// 4 in at $4, 200,000 written at $5, 1 out at $20.
	assert.ok(Math.abs(book(requote!, { input: 4, output: 1, cacheRead: 0, cacheWrite: 200_000 }) - 1.000036) < 1e-12);
	// The gate itself never approves the fallback.
	const gate = mayDispatch({ ...BASE, data, gateway: served(rows, "a.b", KEY) });
	assert.ok(!gate.ok && gate.halt);
});
