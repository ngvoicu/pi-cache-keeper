// The one gate of every paid action (dispatch.ts): a table over its inputs, and a check of the source that no request
// leaves any other way.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { estimate, inTier, mayDispatch, missCostOf, REFUSED, refreshLimitOf, TIER_MARGIN, writeLimitOf, type DispatchInput, type GatewayServing, type ListedAccount } from "../dispatch.ts";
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
	["a summary of 272,000 tokens: the base tier", { kind: "summary", size: 272_000 }, { ok: true, check: (q) => assert.deepEqual([q.tier, q.price.input], [{ above: null, below: 272_000 }, 4]) }],
	["272,001 tokens: the tier above 272,000", { size: 272_001 }, { ok: true, check: (q) => assert.deepEqual([q.tier, q.price.input], [{ above: 272_000, below: null }, 8]) }],
	// Near a boundary (TIER_MARGIN, 1%: 2,720 tokens under 272,000). The review's case: a refresh quoted at 272,000 whose
	// re-sent request reported 272,004, in the tier above.
	["a refresh 1% under the boundary (269,280): the base tier", { size: 269_280 }, { ok: true, check: (q) => assert.equal(q.price.input, 4) }],
	["a refresh within 1% under the boundary (269,281)", { size: 269_281 }, REFUSED.nearTier],
	["a refresh at the boundary (272,000, the review's 272,004 case)", { size: 272_000 }, REFUSED.nearTier],
	["a summary within 1% under the boundary, the tier above fully priced", { kind: "summary", size: 271_000 }, { ok: true, check: (q) => assert.equal(q.price.input, 4) }],
	["a summary within 1% under the boundary, the tier above without a write price for its lifetime", { kind: "summary", size: 271_000, data: dataOf([entry((one) => Object.assign(one.price_at_publication.tiers[0], { cache_write: null, cache_write_lifetimes: [{ lifetime_s: 3600, lifetime_value: null, price: 16 }] }))]) }, REFUSED.nextTier],
	["a summary further under the boundary needs nothing of the tier above", { kind: "summary", size: 200_000, data: dataOf([entry((one) => Object.assign(one.price_at_publication.tiers[0], { cache_write: null, cache_write_lifetimes: [{ lifetime_s: 3600, lifetime_value: null, price: 16 }] }))]) }, { ok: true }],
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
	const sol = mayDispatch({ ...BASE, kind: "summary", size: 272_000, data: dataOf([entry((one) => (one.price_at_publication.rates = one.price_at_publication.rates.map((rate: { meter: string; lifetime_s?: number }) => ({ ...rate, price: { "text.input": 2, "text.output": 10, "text.cache_read": 0.1, "text.cache_write": 2.5 }[rate.meter] }))))]) });
	assert.ok(sol.ok);
	if (sol.ok) assert.equal(refreshLimitOf(sol.quote), 23);
	assert.ok(inTier(verdict.quote.tier, 200_000) && inTier(verdict.quote.tier, 272_000) && !inTier(verdict.quote.tier, 272_004));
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
		assert.equal(calls(text, /\bdispatchStream\(/g), 3, "the refresh, the cached summary, the fallback model's summary");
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
	assert.equal(sends.length, 3, "the refresh, the cached summary, the fallback model's summary");
	const quoter = (name: string) => new RegExp(`const ${name} = \\([^)]*\\)(: \\w+)? => quoteFor\\("(summary|refresh)"`);
	for (const call of sends) {
		assert.match(call, /\bfetch: /, `a transport at the send: ${call.slice(0, 120)}`);
		const at = call.slice(call.indexOf("fetch: "));
		// The refresh quotes inline; the summaries through `ask` and `quote`, both quoteFor.
		assert.match(at, /quoteFor\("refresh"|\bask\(\)|\bquote\(\)/, "the gate again at the send");
		assert.match(at, /reject\(|return again\.reason/, "refused at the send, the request does not leave");
	}
	assert.match(text, quoter("ask"));
	assert.match(text, quoter("quote"));
	assert.match(source("index.ts"), /const sendChecked = [^\n]*\n[\s\S]{0,400}if \(why\) return Promise\.reject\(new Error\(why\)\);\n\t\tsent\(\);\n\t\treturn \(own \?\? globalThis\.fetch\)\(input, init\);/);
	// Only on APIs whose adapters take the transport; pi-claude-bridge is not one, and its fork header is gone.
	const apis = text.slice(text.indexOf("const FETCH_APIS"), text.indexOf("]);", text.indexOf("const FETCH_APIS")));
	assert.doesNotMatch(apis, /claude-bridge|bedrock/);
	assert.doesNotMatch(text, /x-claude-bridge-fork|FORK_REQUEST_HEADER/);
	assert.match(text, /if \(!FETCH_APIS\.has\(model\.api\)\) return skip\(unsentApi\(model\.api\)\);/, "the fallback model");
	assert.match(text, /if \(!prefix \|\| !FETCH_APIS\.has\(request\.model\.api\)\) return fallBack\(unsentApi\(request\.model\.api\)\);/, "the cached summary");
	// One exit for a compaction the extension started: in the compaction handler and the fallback model's summary, no
	// bare `return undefined`; each refusal or failure is `ownStarted ? { cancel: true } : undefined` or a cancel.
	const handler = text.slice(text.indexOf("const fallbackSummary = async"), text.indexOf("const percentLabel = "));
	// (The check at the send returns undefined for "passed": not an exit of the compaction.)
	assert.doesNotMatch(handler.replaceAll("if (again.ok) return undefined;", ""), /return undefined;/);
	for (const exit of handler.replaceAll("if (again.ok) return undefined;", "").matchAll(/return ([^;]*undefined[^;]*);/g)) assert.equal(exit[1], "ownStarted ? { cancel: true } : undefined");
});
