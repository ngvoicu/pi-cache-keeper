// What a gateway adds to a request on an account in Provimux protocol 3 (`adds`): {} (adds nothing),
// { "cache.retention": "1h" | "5m" } (fills in absent/none client cache_hint), or null (unknown rewrite:
// lifetime and write price unknown, and the gate refuses paid actions — EXCEPT on Anthropic Messages when
// the outgoing block has an explicit preserved TTL resolved via `forecastClaudeBlock`).
import assert from "node:assert/strict";
import test from "node:test";
import { toGatewayRouteSnapshot, type ModelRouteView } from "../bridge-client.ts";
import {
	bodyLifetime,
	mayDispatch,
	REFUSED,
	samePriceAt,
	type DispatchInput,
	type ListedAccount,
} from "../dispatch.ts";
import { estimate } from "../ledger.ts";
import type * as R from "../readings/index.ts";
import {
	accountsRoute,
	askedLifetimeFor,
	defaultLifetimeMs,
	piRoute,
	profileOf,
	shownValues,
	tierLifetimes,
} from "../shown.ts";
import { catalogOf, OPENAI_RETENTION, summary } from "./data-fixture.ts";

type Adds = Record<string, string> | null;

const CODEX = "openai-codex/gpt-6.2-sol";
const LOGIN = "claude-subscription/claude-opus-5-5";

const CODEX_ENTRY = summary(CODEX, {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 1800,
	long: 43_200,
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 10 },
	longWrite: 20,
	access: "subscription",
	billing: "reference",
	priceFrom: "openai/gpt-6.2-sol",
	retention: OPENAI_RETENTION,
	apis: {
		responses: {
			effort_default: null,
			effort_updates: null,
			effort_levels: null,
			cache: {
				implicit: { supported: null, min_tokens: null, max_breakpoints: null, targets: null },
				explicit: { supported: null, min_tokens: null, max_breakpoints: null, targets: null },
			},
		},
	},
	recommendedApi: "responses",
});
const LOGIN_ENTRY = summary(LOGIN, {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 300,
	long: 3600,
	cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	longWrite: 8,
	access: "subscription",
	billing: "reference",
	priceFrom: "anthropic/claude-opus-5-5",
});
const DATA = catalogOf([CODEX_ENTRY, LOGIN_ENTRY]);

const ROUTES = [
	{
		name: "Codex",
		ref: CODEX,
		api: "openai-responses",
		reading: CODEX_ENTRY,
		carried: "30m",
		short: { value: "30m", seconds: 1800, write: 10 },
		object: { "cache.retention": "12h" },
		long: { value: "12h", seconds: 43_200, write: 20 },
	},
	{
		name: "Claude",
		ref: LOGIN,
		api: "anthropic-messages",
		reading: LOGIN_ENTRY,
		carried: "5m",
		short: { value: "5m", seconds: 300, write: 5 },
		object: { "cache.retention": "1h" },
		long: { value: "1h", seconds: 3600, write: 8 },
	},
] as const;

const listed = (ref: string, adds: Adds, account = "a.aaaaaaaaaaaaaaaaaaaa", priority = 5): ListedAccount => ({
	account,
	priority,
	subscription: true,
	answered: [],
	expected: ref,
	adds,
});
const input = (ref: string, api: string, adds: Adds, change: Partial<DispatchInput> = {}): DispatchInput => ({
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
	api,
	gateway: { model: "m", rows: [listed(ref, adds)], answer: { marker: "a.aaaaaaaaaaaaaaaaaaaa", entry: ref } },
	...change,
});

test("protocol-3 route snapshot keeps adds null as null, {} as {}, and { cache.retention } intact", () => {
	const view: ModelRouteView = {
		modelId: "a",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [
			{
				provider: "claude-subscription",
				kind: "oauth",
				priority: 10,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: "a.1",
					model: "a",
					answered: [],
					expected: LOGIN as R.Ref,
					adds: null,
					billing_mode: null,
				},
			},
			{
				provider: "claude-subscription",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: "a.2",
					model: "a",
					answered: [],
					expected: LOGIN as R.Ref,
					adds: {},
					billing_mode: "included",
				},
			},
			{
				provider: "claude-subscription",
				kind: "oauth",
				priority: 1,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: "a.3",
					model: "a",
					answered: [],
					expected: LOGIN as R.Ref,
					adds: { "cache.retention": "1h" },
					billing_mode: "usage_credits",
				},
			},
		],
	};
	const snap = toGatewayRouteSnapshot(view);
	assert.deepEqual(
		snap.accounts?.map((one) => one.adds),
		[null, {}, { "cache.retention": "1h" }],
	);
	const route = accountsRoute({ id: "a" }, snap.accounts ?? []);
	assert.deepEqual(route.kind === "provimux" && route.accounts.map((one) => one.adds), [
		null,
		{},
		{ "cache.retention": "1h" },
	]);
});

test("askedLifetimeFor: adds null makes lifetime unknown unless Claude block has an explicit preserved TTL", () => {
	for (const r of ROUTES) {
		assert.equal(askedLifetimeFor(r.reading, r.carried, null, { api: r.api }).unknown, true, `${r.name}: null`);
		assert.equal(
			askedLifetimeFor(r.reading, null, null, { api: r.api }).unknown,
			true,
			`${r.name}: null, nothing carried`,
		);
		assert.deepEqual(
			[
				askedLifetimeFor(r.reading, r.carried, {}, { api: r.api }).value,
				askedLifetimeFor(r.reading, r.carried, {}, { api: r.api }).retention_s,
			],
			[r.short.value, r.short.seconds],
			`${r.name}: {}`,
		);
		// v2 protocol 3: `adds["cache.retention"]` applies when client omits cache_hint (null / "none").
		assert.deepEqual(
			[
				askedLifetimeFor(r.reading, null, r.object, { api: r.api }).value,
				askedLifetimeFor(r.reading, null, r.object, { api: r.api }).retention_s,
			],
			[r.long.value, r.long.seconds],
			`${r.name}: an object with no carried hint`,
		);
		// Explicit client cache_hint is preserved over `adds`.
		assert.equal(
			askedLifetimeFor(r.reading, r.carried, r.object, { api: r.api }).value,
			r.short.value,
			`${r.name}: explicit client hint`,
		);
	}
	// Claude preserved explicit 5m survives `adds: null` via forecastClaudeBlock.
	const preserved5m: R.ClaudeBlock = { ttl: "5m", preserved: true, eligible: true, client_default: null };
	const resolved = askedLifetimeFor(LOGIN_ENTRY, "5m", null, { api: "anthropic-messages", claude_block: preserved5m });
	assert.equal(resolved.unknown, undefined);
	assert.deepEqual([resolved.value, resolved.profile, resolved.retention_s], ["5m", "short", 300]);
	// Implicit Claude block (ttl: null) remains unknown under `adds: null`.
	const implicit: R.ClaudeBlock = { ttl: null, preserved: true, eligible: true, client_default: null };
	assert.equal(
		askedLifetimeFor(LOGIN_ENTRY, null, null, { api: "anthropic-messages", claude_block: implicit }).unknown,
		true,
	);
});

test("shownValues on a gateway route: adds null hides lifetime and write price while keeping input and cache_read", () => {
	for (const r of ROUTES) {
		const at = (adds: Adds, lifetime: string | null = null) =>
			shownValues(DATA, accountsRoute({ id: "m" }, [listed(r.ref, adds)]), {
				input_tokens: 200_000,
				lifetime,
				service_tier: null,
				at: "2026-12-02T12:00:00.000Z",
				api: r.api,
			});
		const unknown = at(null, r.carried);
		assert.deepEqual([unknown.lifetime_s, unknown.price.cache_write], [null, null], `${r.name}: null`);
		assert.ok(unknown.price.input !== null && unknown.price.cache_read !== null, `${r.name}: input and read stand`);
		assert.deepEqual(
			[at({}, r.carried).lifetime_s, at({}, r.carried).price.cache_write],
			[r.short.seconds, r.short.write],
			`${r.name}: {}`,
		);
		assert.deepEqual(
			[at(r.object, null).lifetime_s, at(r.object, null).price.cache_write],
			[r.long.seconds, r.long.write],
			`${r.name}: object adds`,
		);
	}
});

test("mixed accounts naming one entry, one {} and one adds null: lifetime and write price stay unknown", () => {
	for (const r of ROUTES) {
		const route = accountsRoute({ id: "m" }, [listed(r.ref, {}), listed(r.ref, null, "b.bbbbbbbbbbbbbbbbbbbb", 1)]);
		const values = shownValues(DATA, route, {
			input_tokens: 200_000,
			lifetime: null,
			service_tier: null,
			at: "2026-12-02T12:00:00.000Z",
			api: r.api,
		});
		assert.deepEqual([values.entries, values.lifetime_s, values.price.cache_write], [[r.ref], null, null], r.name);
	}
});

test("nothing is timed on adds null (without preserved Claude TTL); {} and an object keep theirs", () => {
	for (const r of ROUTES) {
		const route = (adds: Adds) => accountsRoute({ id: "m" }, [listed(r.ref, adds)]);
		assert.deepEqual(
			tierLifetimes(DATA, route(null), "2026-12-02T12:00:00.000Z", undefined, { api: r.api }),
			{ short: null, long: null },
			`${r.name}: null`,
		);
		assert.equal(defaultLifetimeMs(DATA, route(null), { api: r.api }), undefined, `${r.name}: null`);
		assert.equal(profileOf(DATA, route(null), r.carried, { api: r.api }), undefined, `${r.name}: null`);
		assert.deepEqual(
			tierLifetimes(DATA, route({}), "2026-12-02T12:00:00.000Z", undefined, { api: r.api }),
			{ short: r.short.seconds, long: r.long.seconds },
			`${r.name}: {}`,
		);
		assert.equal(defaultLifetimeMs(DATA, route({}), { api: r.api }), r.short.seconds * 1000, `${r.name}: {}`);
		assert.equal(
			defaultLifetimeMs(DATA, route(r.object), { api: r.api }),
			r.long.seconds * 1000,
			`${r.name}: an object`,
		);
		assert.equal(
			profileOf(DATA, route(r.object), null, { api: r.api }),
			"long",
			`${r.name}: an object (no carried hint)`,
		);
	}
});

test("the gate on Codex and Claude routes: {} uses client/default, adds fills absent hint, null refuses unless preserved Claude block", () => {
	for (const r of ROUTES) {
		for (const kind of ["refresh", "summary"] as const) {
			const label = `${r.name}, ${kind}`;
			const plain = mayDispatch(input(r.ref, r.api, {}, { kind, carried: r.carried }));
			assert.ok(plain.ok, `${label}, {}: ${JSON.stringify(plain)}`);
			assert.deepEqual(
				[plain.quote.lifetime, plain.quote.price.cache_write],
				[{ value: r.short.value, seconds: r.short.seconds }, r.short.write],
				`${label}, {}`,
			);
			const added = mayDispatch(input(r.ref, r.api, r.object, { kind, carried: null }));
			assert.ok(added.ok, `${label}, adds object: ${JSON.stringify(added)}`);
			assert.deepEqual(
				[added.quote.lifetime, added.quote.price.cache_write],
				[{ value: r.long.value, seconds: r.long.seconds }, r.long.write],
				`${label}, adds object`,
			);
			for (const carried of [r.carried, null]) {
				for (const evidence of [undefined, "hour", "no breakdown"] as const) {
					const unknown = mayDispatch(input(r.ref, r.api, null, { kind, carried, evidence }));
					assert.deepEqual(
						unknown,
						{ ok: false, reason: REFUSED.addsUnknown, halt: true },
						`${label}, null, carried ${carried}, evidence ${evidence}`,
					);
				}
			}
		}
	}
	// Explicit preserved 5m on Claude Messages succeeds even with `adds: null`.
	const preserved5m: R.ClaudeBlock = { ttl: "5m", preserved: true, eligible: true, client_default: null };
	const ok = mayDispatch(input(LOGIN, "anthropic-messages", null, { carried: "5m", claudeBlock: preserved5m }));
	assert.ok(ok.ok, `preserved Claude 5m should pass under adds:null: ${JSON.stringify(ok)}`);
	assert.deepEqual([ok.quote.lifetime, ok.quote.price.cache_write], [{ value: "5m", seconds: 300 }, 5]);
});

test("adds null on the answering account: bodyLifetime, ledger and samePriceAt are unknown; preserved 5m resolves", () => {
	for (const r of ROUTES) {
		const unknown = input(r.ref, r.api, null, { carried: r.carried });
		assert.equal(bodyLifetime(unknown, r.ref), undefined, `${r.name}: body lifetime`);
		assert.equal(
			estimate(unknown, { input: 4, output: 1, cacheRead: 199_000, cacheWrite: 1000 }),
			null,
			`${r.name}: the ledger`,
		);
		const quoted = mayDispatch(input(r.ref, r.api, {}, { carried: r.carried }));
		assert.ok(quoted.ok);
		assert.equal(samePriceAt(unknown, quoted.quote, 200_000), false, `${r.name}: samePriceAt`);
		assert.equal(
			bodyLifetime(input(r.ref, r.api, {}, { carried: r.carried }), r.ref),
			r.short.value,
			`${r.name}: {}`,
		);
		assert.equal(
			bodyLifetime(input(r.ref, r.api, r.object, { carried: null }), r.ref),
			r.long.value,
			`${r.name}: object adds`,
		);
	}
});

test("adds null on another account than the answering one does not stop the answering one's quote", () => {
	for (const r of ROUTES) {
		const rows = [listed(r.ref, {}), listed(r.ref, null, "b.bbbbbbbbbbbbbbbbbbbb", 1)];
		const top = mayDispatch(
			input(
				r.ref,
				r.api,
				{},
				{
					carried: r.carried,
					gateway: { model: "m", rows, answer: { marker: "a.aaaaaaaaaaaaaaaaaaaa", entry: r.ref } },
				},
			),
		);
		assert.ok(top.ok, `${r.name}: ${JSON.stringify(top)}`);
		const fallback = mayDispatch(
			input(
				r.ref,
				r.api,
				{},
				{
					carried: r.carried,
					gateway: { model: "m", rows, answer: { marker: "b.bbbbbbbbbbbbbbbbbbbb", entry: r.ref } },
				},
			),
		);
		assert.equal(fallback.ok, false, r.name);
	}
});
