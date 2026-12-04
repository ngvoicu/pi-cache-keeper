// What a gateway adds to a request on an account, as Provimux's contract 2 states it (`adds`): {} (it adds nothing), an
// object (what it adds: { "cache.retention": "1h" }), or null (unknown: a payload rule configured on the account can
// reach the request's cache fields, so the lifetime the request gets is unknown, and so is its write price). The review's
// case: a payload rule turned a 30-minute request priced at $10 a million into a 12-hour write at $20 after the client's
// check. null is kept through model data, the stored routes and the reader, and the gate refuses a paid action on it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pck-adds-unknown-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const { bodyLifetime, estimate, mayDispatch, REFUSED, samePriceAt } = await import("../dispatch.ts");
const { emptyStore, loadStore, parseUpstreamsEvent, saveStore } = await import("../model-data.ts");
const { askedLifetime, read } = await import("../reading.ts");
const { accountsRoute, datasetOf, defaultLifetimeMs, piRoute, profileOf, shownValues, tierLifetimes } = await import("../shown.ts");
const { store } = await import("./data-fixture.ts");
import type { DispatchInput, ListedAccount } from "../dispatch.ts";
import type { DataStore } from "../model-data.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Adds = Record<string, string> | null;

const dataset = JSON.parse(readFileSync(new URL("./fixtures/review-dataset.json", import.meta.url), "utf8"));
const OPENAI = "openai/gpt-6.2-sol";
const CODEX = "openai-codex/gpt-6.2-sol";
const LOGIN = "claude-subscription/claude-opus-5-5";
const byRef = (ref: string) => dataset.summaries.find((one: Any) => one.ref === ref);
// The Codex entry of the review's case: Codex's cache control on the plan (prompt_cache_options' retention, 30 minutes
// by default, 12 hours as its long option), written at $10 a million for the 30 minutes and $20 for the 12 hours.
const openai = byRef(OPENAI);
const codex = byRef(CODEX);
const CODEX_ENTRY = {
	...codex,
	request_controls: openai.request_controls,
	safe: { ...codex.safe, cache_short: openai.safe.cache_short, cache_long: openai.safe.cache_long },
	cache_lifetime: openai.cache_lifetime,
	price_at_publication: {
		...codex.price_at_publication,
		rates: codex.price_at_publication.rates.map((rate: Any) => (rate.meter === "text.cache_write" ? { ...rate, amount: rate.lifetime_s === 1800 ? 10 : 20 } : rate)),
	},
};
const summaries = dataset.summaries.map((one: Any) => (one.ref === CODEX ? CODEX_ENTRY : one));
const DATA = datasetOf(store(summaries, { piProviders: dataset.piProviders }) as unknown as DataStore);

// The two gateway routes: Codex (the cache control at prompt_cache_options / prompt_cache_retention) and Claude (at
// cache_control), each with the three forms of `adds`; the object is the long option.
const ROUTES = [
	{ name: "Codex", ref: CODEX, carried: "30m", short: { value: "30m", seconds: 1800, write: 10 }, object: { "cache.retention": "12h" }, long: { value: "12h", seconds: 43200, write: 20 } },
	{ name: "Claude", ref: LOGIN, carried: "5m", short: { value: "5m", seconds: 300, write: 5 }, object: { "cache.retention": "1h" }, long: { value: "1h", seconds: 3600, write: 8 } },
] as const;

const listed = (ref: string, adds: Adds, account = "a.aaaaaaaaaaaaaaaaaaaa", priority = 5): ListedAccount => ({ account, priority, subscription: true, answered: [], expected: ref, adds });
const input = (ref: string, adds: Adds, change: Partial<DispatchInput> = {}): DispatchInput => ({
	kind: "refresh",
	modelDataOn: true,
	data: DATA,
	route: piRoute({ provider: "provimux", id: "m" }, false),
	marker: null,
	size: 200_000,
	carried: null,
	evidence: undefined,
	serviceTier: null,
	at: "2026-12-02T12:00:00.000Z",
	gateway: { model: "m", rows: [listed(ref, adds)], answer: { marker: "a.aaaaaaaaaaaaaaaaaaaa", entry: ref } },
	...change,
});

// ------------------------------------------------------------------------------------- model data and stored routes

test("model data: an account's adds as told: null stays null (unknown), {} and an object as they are; absent adds nothing", () => {
	const row = (adds: unknown) => ({ account: "a.aaaaaaaaaaaaaaaaaaaa", priority: 5, subscription: true, answered: [], expected: CODEX, ...(adds === undefined ? {} : { adds }) });
	const told = parseUpstreamsEvent({ provider: "provimux", models: { a: { upstreams: [], accounts: [row(null), row({}), row({ "cache.retention": "12h" }), row(undefined)] } } });
	assert.deepEqual(
		told?.models.a?.accounts?.map((one) => one.adds),
		[null, {}, { "cache.retention": "12h" }, {}],
	);
});

test("the stored routes: an account's null adds is saved and loaded as null, never as {}", () => {
	const routes = parseUpstreamsEvent({ provider: "provimux", models: { a: { upstreams: [], accounts: [listed(CODEX, null), listed(LOGIN, {}, "b.bbbbbbbbbbbbbbbbbbbb", 1)] } } });
	assert.ok(routes);
	saveStore(dir, { ...emptyStore(), upstreams: { provimux: routes.models } });
	assert.deepEqual(
		loadStore(dir).upstreams.provimux?.a?.accounts?.map((one) => one.adds),
		[null, {}],
	);
	// The route the reader is given keeps it.
	const route = accountsRoute({ id: "a" }, loadStore(dir).upstreams.provimux?.a?.accounts ?? []);
	assert.deepEqual(route.kind === "provimux" && route.accounts.map((one) => one.adds), [null, {}]);
});

// ---------------------------------------------------------------------------------------------- the reader (R5, R8)

test("R5: adds null makes the lifetime asked unknown, whatever the request carries; {} leaves the client's value; an object comes first", () => {
	for (const r of ROUTES) {
		const entry = summaries.find((one: Any) => one.ref === r.ref);
		assert.deepEqual(askedLifetime(entry, { lifetime: r.carried }, null), { value: null, selected: false, retention_s: null, profile: null }, `${r.name}: null`);
		assert.deepEqual(askedLifetime(entry, { lifetime: null }, null), { value: null, selected: false, retention_s: null, profile: null }, `${r.name}: null, nothing carried`);
		assert.deepEqual([askedLifetime(entry, { lifetime: r.carried }, {}).value, askedLifetime(entry, { lifetime: r.carried }, {}).retention_s], [r.short.value, r.short.seconds], `${r.name}: {}`);
		assert.deepEqual([askedLifetime(entry, { lifetime: r.carried }, r.object).value, askedLifetime(entry, { lifetime: r.carried }, r.object).retention_s], [r.long.value, r.long.seconds], `${r.name}: an object`);
	}
});

test("the reader on a gateway route: with adds null no lifetime and no cache-write price; the rest of the price stands", () => {
	for (const r of ROUTES) {
		const at = (adds: Adds) => read(DATA, accountsRoute({ id: "m" }, [listed(r.ref, adds)]), { input_tokens: 200_000, lifetime: r.carried, service_tier: null, at: "2026-12-02T12:00:00.000Z" });
		const unknown = at(null);
		assert.deepEqual([unknown.lifetime_s, unknown.price.cache_write], [null, null], `${r.name}: null`);
		assert.ok(unknown.price.input !== null && unknown.price.cache_read !== null, `${r.name}: the input and read prices are still published`);
		assert.deepEqual([at({}).lifetime_s, at({}).price.cache_write], [r.short.seconds, r.short.write], `${r.name}: {}`);
		assert.deepEqual([at(r.object).lifetime_s, at(r.object).price.cache_write], [r.long.seconds, r.long.write], `${r.name}: an object`);
	}
});

test("R8: one entry two accounts name, one adding nothing and one unknown: the write price is unknown, never the known one", () => {
	for (const r of ROUTES) {
		const route = accountsRoute({ id: "m" }, [listed(r.ref, {}), listed(r.ref, null, "b.bbbbbbbbbbbbbbbbbbbb", 1)]);
		const values = shownValues(DATA, route, { input_tokens: 200_000, lifetime: null, service_tier: null, at: "2026-12-02T12:00:00.000Z" });
		assert.deepEqual([values.entries, values.lifetime_s, values.price.cache_write], [[r.ref], null, null], r.name);
	}
});

test("nothing is timed on adds null: no tier lifetime, no default lifetime, no profile; {} and an object keep theirs", () => {
	for (const r of ROUTES) {
		const route = (adds: Adds) => accountsRoute({ id: "m" }, [listed(r.ref, adds)]);
		assert.deepEqual(tierLifetimes(DATA, route(null), "2026-12-02T12:00:00.000Z"), { short: null, long: null }, `${r.name}: null`);
		assert.equal(defaultLifetimeMs(DATA, route(null)), undefined, `${r.name}: null`);
		assert.equal(profileOf(DATA, route(null), r.carried), undefined, `${r.name}: null`);
		assert.deepEqual(tierLifetimes(DATA, route({}), "2026-12-02T12:00:00.000Z"), { short: r.short.seconds, long: r.long.seconds }, `${r.name}: {}`);
		assert.equal(defaultLifetimeMs(DATA, route({})), r.short.seconds * 1000, `${r.name}: {}`);
		assert.equal(defaultLifetimeMs(DATA, route(r.object)), r.long.seconds * 1000, `${r.name}: an object`);
		assert.equal(profileOf(DATA, route(r.object), r.carried), "long", `${r.name}: an object`);
	}
});

// ------------------------------------------------------------------------------------------------------- the gate

test("the gate on a gateway Codex route and a gateway Claude route: {} quotes the request's own lifetime, an object the one added, null nothing", () => {
	for (const r of ROUTES) {
		for (const kind of ["refresh", "summary"] as const) {
			const label = `${r.name}, ${kind}`;
			const plain = mayDispatch(input(r.ref, {}, { kind, carried: r.carried }));
			assert.ok(plain.ok, `${label}, {}: ${JSON.stringify(plain)}`);
			assert.deepEqual([plain.quote.lifetime, plain.quote.price.cache_write], [{ value: r.short.value, seconds: r.short.seconds }, r.short.write], `${label}, {}`);
			const added = mayDispatch(input(r.ref, r.object, { kind, carried: r.carried }));
			assert.ok(added.ok, `${label}, an object: ${JSON.stringify(added)}`);
			assert.deepEqual([added.quote.lifetime, added.quote.price.cache_write], [{ value: r.long.value, seconds: r.long.seconds }, r.long.write], `${label}, an object`);
			// The review's case: before, null was read as {} and the request was quoted at its own 30 minutes ($10) while the
			// gateway's rule could send it on the 12 hours ($20). Now: no quote, whatever it carries or the answer showed.
			for (const carried of [r.carried, null]) {
				for (const evidence of [undefined, "hour", "no breakdown"] as const) {
					const unknown = mayDispatch(input(r.ref, null, { kind, carried, evidence }));
					assert.deepEqual(unknown, { ok: false, reason: REFUSED.addsUnknown, halt: true }, `${label}, null, carried ${carried}, evidence ${evidence}`);
				}
			}
		}
	}
});

test("adds null on the answering account: the lifetime the request as built reaches the provider with, the ledger and the price check are unknown", () => {
	for (const r of ROUTES) {
		const unknown = input(r.ref, null, { carried: r.carried });
		assert.equal(bodyLifetime(unknown, r.ref), undefined, `${r.name}: body lifetime`);
		assert.equal(estimate(unknown, { input: 4, output: 1, cacheRead: 199_000, cacheWrite: 1000 }), null, `${r.name}: the ledger`);
		const quoted = mayDispatch(input(r.ref, {}, { carried: r.carried }));
		assert.ok(quoted.ok);
		assert.equal(samePriceAt(unknown, quoted.quote, 200_000), false, `${r.name}: the price at a settled size`);
		// {}: known, the request's own.
		assert.equal(bodyLifetime(input(r.ref, {}, { carried: r.carried }), r.ref), r.short.value, `${r.name}: {}`);
		assert.equal(bodyLifetime(input(r.ref, r.object, { carried: r.carried }), r.ref), r.long.value, `${r.name}: an object`);
	}
});

test("adds null on another account than the answering one does not stop the answering one's quote", () => {
	for (const r of ROUTES) {
		const rows = [listed(r.ref, {}), listed(r.ref, null, "b.bbbbbbbbbbbbbbbbbbbb", 1)];
		const top = mayDispatch(input(r.ref, {}, { carried: r.carried, gateway: { model: "m", rows, answer: { marker: "a.aaaaaaaaaaaaaaaaaaaa", entry: r.ref } } }));
		assert.ok(top.ok, `${r.name}: ${JSON.stringify(top)}`);
		// The fallback with the unknown adds answering: refused (as a fallback, before its adds are read).
		const fallback = mayDispatch(input(r.ref, {}, { carried: r.carried, gateway: { model: "m", rows, answer: { marker: "b.bbbbbbbbbbbbbbbbbbbb", entry: r.ref } } }));
		assert.equal(fallback.ok, false, r.name);
	}
});
