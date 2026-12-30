import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ProvimuxBridgeClient } from "../src/bridge-client.ts";
import { CatalogSync } from "../src/catalog-sync.ts";
import { saveConfig } from "../src/config.ts";
import { type DispatchInput, mayDispatch, REFUSED, samePriceAt, situationOf } from "../src/dispatch.ts";
import { resolveAzureRegion, resolveAzureTarget } from "../src/route-region.ts";
import { loadWrittenOverrides } from "../src/models-overrides.ts";
import { estimate } from "../src/ledger.ts";
import { PaidGate } from "../src/paid-gate.ts";
import { KeeperState } from "../src/profile-state.ts";
import type * as R from "../readings/index.ts";
import { RouteReader } from "../src/route-reader.ts";
import { getProfileRuntime, resetProfileRuntime } from "../src/runtime.ts";
import { accountsRoute, piRoute, reached, regionFromPayload, resolveRegion, shownValues } from "../src/shown.ts";
import { piApiToReadingsApi } from "../src/shown-routes.ts";
import { catalogOf, type FixtureReading, OPENAI_RETENTION, summary } from "./data-fixture.ts";

const AT = "2026-12-01T12:00:00.000Z";

function withTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeBus() {
	const map = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(ch: string, fn: (data: unknown) => void) {
			const s = map.get(ch) ?? new Set();
			s.add(fn);
			map.set(ch, s);
			return () => s.delete(fn);
		},
		emit(ch: string, data: unknown) {
			for (const fn of [...(map.get(ch) ?? [])]) fn(data);
		},
	};
}

test("endpoint-region-gated providers fail closed while anthropic/openai, Vertex URLs, and inference_geo resolve accurately", (t) => {
	const NULL_PRICE = { input: null, output: null, cache_read: null, cache_write: null };
	const claudeRegimes: R.Table<string | null> = [
		{ when: { cache_hint: "1h" }, value: "1h" },
		{ when: {}, value: "5m" },
	];
	const anthRates: R.Table<R.Card | null> = [
		{
			when: { region: "global" },
			value: { input: 2, output: 10, cache_read: 0.1, cache_write: { "5m": 2.5, "1h": 4 } },
		},
		{
			when: { region: "us" },
			value: { input: 2.2, output: 11, cache_read: 0.11, cache_write: { "5m": 2.75, "1h": 4.4 } },
		},
	];
	const anthropic = summary("anthropic/claude-sonnet-5-5", {
		short: 300,
		long: 3600,
		window: 1_000_000,
		maxOutput: 128_000,
		textRates: anthRates,
		regimes: claudeRegimes,
	});
	const baseSub = summary("claude-subscription/claude-sonnet-5-5", {
		short: 300,
		long: 3600,
		window: 1_000_000,
		maxOutput: 128_000,
		textRates: [
			{
				when: { service_tier: "standard", batch: false },
				value: { input: 2, output: 10, cache_read: 0.1, cache_write: { "5m": 2.5, "1h": 4 } },
			},
		],
		billingRules: [{ when: { billing_mode: "included" }, value: "included" }],
		regimes: claudeRegimes,
	});
	const claudeSub: FixtureReading = {
		...baseSub,
		price: { ...baseSub.price, reference: { status: "known", ref: "anthropic/claude-sonnet-5-5", text: anthRates } },
	};
	const vertex = summary("google-vertex/claude-fable-5-2@default", {
		short: 300,
		long: 3600,
		window: 200_000,
		maxOutput: 16_000,
		textRates: [
			{
				when: { region: "global" },
				value: { input: 8, output: 40, cache_read: 0.2, cache_write: { "5m": 10, "1h": 16 } },
			},
			{
				when: { region: "regional" },
				value: { input: 8.8, output: 44, cache_read: 0.22, cache_write: { "5m": 11, "1h": 17.6 } },
			},
		],
		regimes: claudeRegimes,
	});
	const azure = summary("azure/deepseek-v4-pro", {
		short: 300,
		window: 128_000,
		maxOutput: 16_000,
		textRates: [
			{ when: { region: "global" }, value: { input: 1, output: 3, cache_read: 0.1, cache_write: { "*": 1 } } },
			{ when: { region: "eu" }, value: { input: 1.1, output: 3.3, cache_read: 0.11, cache_write: { "*": 1.1 } } },
		],
	});
	const openai = summary("openai/gpt-6-astra", {
		short: 300,
		window: 400_000,
		maxOutput: 64_000,
		textRates: [
			{ when: { region: "global" }, value: { input: 10, output: 50, cache_read: 1, cache_write: { "*": 10 } } },
			{ when: { region: "regional" }, value: { input: 11, output: 55, cache_read: 1.1, cache_write: { "*": 11 } } },
		],
	});
	const cat = catalogOf([anthropic, claudeSub, vertex, azure, openai]);
	const sit = (extra: Partial<Parameters<typeof shownValues>[2]> = {}) => ({
		input_tokens: 1000,
		lifetime: "5m",
		service_tier: null,
		at: AT,
		api: "anthropic-messages",
		...extra,
	});

	// Endpoint-region-gated providers without URL fail closed in shownValues.
	const vertexNoUrl = piRoute({ provider: "google-vertex", id: "claude-fable-5-2@default" }, false);
	assert.deepEqual(shownValues(cat, vertexNoUrl, sit()).price, NULL_PRICE);
	assert.equal(shownValues(cat, vertexNoUrl, sit({ region: "regional" })).price.input, 8.8);
	const azureNoUrl = piRoute({ provider: "azure", id: "deepseek-v4-pro" }, false);
	assert.deepEqual(shownValues(cat, azureNoUrl, sit({ api: "openai-responses", lifetime: null })).price, NULL_PRICE);
	assert.equal(
		shownValues(cat, azureNoUrl, sit({ api: "openai-responses", lifetime: null, region: "eu" })).price.input,
		1.1,
	);

	// Direct Vertex URLs follow gateway host/path rules (global path vs regional subdomain vs non-global/template host).
	const vertexGlobal = piRoute(
		{
			provider: "google-vertex",
			id: "claude-fable-5-2@default",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/anthropic/models",
		},
		false,
	);
	const vertexRegional = piRoute(
		{
			provider: "google-vertex",
			id: "claude-fable-5-2@default",
			baseUrl:
				"https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models",
		},
		false,
	);
	const vertexNonGlobalPath = piRoute(
		{
			provider: "google-vertex",
			id: "claude-fable-5-2@default",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models",
		},
		false,
	);
	assert.equal(shownValues(cat, vertexGlobal, sit()).price.input, 8);
	assert.equal(shownValues(cat, vertexRegional, sit()).price.input, 8.8);
	assert.deepEqual(shownValues(cat, vertexNonGlobalPath, sit()).price, NULL_PRICE);

	// Direct Anthropic defaults to global on omitted or canonical HTTPS baseUrl; custom/non-HTTPS hosts fail closed.
	const anthNoUrl = piRoute({ provider: "anthropic", id: "claude-sonnet-5-5" }, false);
	const anthDirect = piRoute(
		{ provider: "anthropic", id: "claude-sonnet-5-5", baseUrl: "https://api.anthropic.com" },
		false,
	);
	const anthProxy = piRoute(
		{ provider: "anthropic", id: "claude-sonnet-5-5", baseUrl: "https://proxy.example.com" },
		false,
	);
	const anthHttp = piRoute(
		{ provider: "anthropic", id: "claude-sonnet-5-5", baseUrl: "http://api.anthropic.com" },
		false,
	);
	assert.equal(shownValues(cat, anthNoUrl, sit()).price.input, 2);
	assert.equal(shownValues(cat, anthDirect, sit()).price.input, 2);
	assert.deepEqual(shownValues(cat, anthProxy, sit()).price, NULL_PRICE);
	assert.deepEqual(shownValues(cat, anthHttp, sit()).price, NULL_PRICE);

	// inference_geo handling: absent/null/undefined -> global; "us" (case-insensitive) -> 1.1x; empty/blank/non-string/unknown -> fail closed.
	assert.equal(regionFromPayload(undefined), undefined);
	assert.equal(regionFromPayload({}), undefined);
	assert.equal(regionFromPayload({ inference_geo: undefined }), undefined);
	assert.equal(regionFromPayload({ inference_geo: null }), undefined);
	assert.equal(
		shownValues(cat, anthDirect, sit({ region: regionFromPayload({ inference_geo: " US " }) })).price.input,
		2.2,
	);
	for (const bad of [
		{ inference_geo: "" },
		{ inference_geo: "   " },
		{ inference_geo: 42 },
		{ inference_geo: true },
		{ inference_geo: {} },
		{ inference_geo: "eu" },
	]) {
		assert.deepEqual(shownValues(cat, anthDirect, sit({ region: regionFromPayload(bad) })).price, NULL_PRICE);
	}

	// OpenAI defaults to global on https://api.openai.com and fails closed on custom host.
	const oaDirect = piRoute({ provider: "openai", id: "gpt-6-astra", baseUrl: "https://api.openai.com" }, false);
	const oaProxy = piRoute({ provider: "openai", id: "gpt-6-astra", baseUrl: "https://proxy.example.com/v1" }, false);
	assert.equal(shownValues(cat, oaDirect, sit({ api: "openai-responses", lifetime: null })).price.input, 10);
	assert.deepEqual(shownValues(cat, oaProxy, sit({ api: "openai-responses", lifetime: null })).price, NULL_PRICE);

	// Mixed claude-subscription + anthropic resolves to global; mixed anthropic + google-vertex fails closed.
	const mixedClaude = accountsRoute({ id: "claude-sonnet-4-6" }, [
		{
			account: "sub-1",
			subscription: true,
			answered: [],
			expected: "claude-subscription/claude-sonnet-5-5",
			adds: {},
		},
		{ account: "api-1", subscription: false, answered: [], expected: "anthropic/claude-sonnet-5-5", adds: {} },
	]);
	const mixedVertex = accountsRoute({ id: "claude-mix" }, [
		{ account: "api-1", subscription: false, answered: [], expected: "anthropic/claude-sonnet-5-5", adds: {} },
		{
			account: "vtx-1",
			subscription: false,
			answered: [],
			expected: "google-vertex/claude-fable-5-2@default",
			adds: {},
		},
	]);
	assert.equal(shownValues(cat, mixedClaude, sit()).price.input, 2);
	assert.deepEqual(shownValues(cat, mixedVertex, sit()).price, NULL_PRICE);

	// dispatch.estimate (exercising settleClaudeWrite with write-only usage) honors explicit region / inference_geo and fails closed.
	const writeOnly = { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 };
	const mkEst = (route: ReturnType<typeof piRoute>, entry: R.Ref, region?: string | null) =>
		estimate(
			{
				kind: "refresh",
				modelDataOn: true,
				data: cat,
				route,
				marker: null,
				size: 1000,
				carried: "5m",
				evidence: undefined,
				serviceTier: null,
				at: AT,
				api: "anthropic-messages",
				...(region !== undefined ? { region } : {}),
				receipt: {
					gateway_protocol: 3,
					request_id: "r",
					attempt_id: "a",
					account: "acct",
					entry,
					api: "messages",
					billing_mode: "per_use",
					block_ttls: null,
					write_tokens: { "5m": 1000, "1h": 0 },
				},
			},
			writeOnly,
		);
	assert.equal(mkEst(vertexNoUrl, "google-vertex/claude-fable-5-2@default"), null);
	assert.equal(mkEst(vertexRegional, "google-vertex/claude-fable-5-2@default")?.cacheWrite, 0.011);
	assert.equal(mkEst(anthDirect, "anthropic/claude-sonnet-5-5")?.cacheWrite, 0.0025);
	assert.equal(mkEst(anthDirect, "anthropic/claude-sonnet-5-5", "us")?.cacheWrite, 0.00275);
	assert.equal(
		mkEst(anthDirect, "anthropic/claude-sonnet-5-5", regionFromPayload({ inference_geo: "us" }))?.cacheWrite,
		0.00275,
	);
	assert.equal(mkEst(anthDirect, "anthropic/claude-sonnet-5-5", regionFromPayload({ inference_geo: "" })), null);
	assert.equal(mkEst(anthDirect, "anthropic/claude-sonnet-5-5", regionFromPayload({ inference_geo: 123 })), null);
	assert.equal(mkEst(anthDirect, "anthropic/claude-sonnet-5-5", ""), null);
	assert.equal(mkEst(anthProxy, "anthropic/claude-sonnet-5-5"), null);

	// End-to-end RouteReader.readFor and PaidGate.ledger extraction of request payload.inference_geo + model.baseUrl.
	const dir = withTempDir(t, "pck-f4-");
	const bus = makeBus();
	const profile = getProfileRuntime(dir);
	profile.start.at = AT;
	// A direct model reads the providers.dev readings this process holds.
	profile.start.heldCatalog = cat;
	t.after(() => resetProfileRuntime(dir));
	const pi = { events: bus, appendEntry: () => {}, getThinkingLevel: () => "off" } as never;
	const client = new ProvimuxBridgeClient({ pi, profile });
	client.register();
	t.after(() => client.dispose());
	const state = new KeeperState(pi, profile);
	const routes = new RouteReader(state, client);
	const gate = new PaidGate(state, routes);
	const directModel = {
		provider: "anthropic",
		id: "claude-sonnet-5-5",
		name: "Sonnet",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	} as Model<Api>;
	assert.equal(
		routes.readFor(directModel, undefined, { request: { tier: "short", payload: {} } }).values.price.input,
		2,
	);
	assert.equal(
		routes.readFor(directModel, undefined, { request: { tier: "short", payload: { inference_geo: "us" } } }).values
			.price.input,
		2.2,
	);
	assert.deepEqual(
		routes.readFor(directModel, undefined, { request: { tier: "short", payload: { inference_geo: "" } } }).values
			.price,
		NULL_PRICE,
	);
	assert.deepEqual(
		routes.readFor(directModel, undefined, { request: { tier: "short", payload: { inference_geo: 7 } } }).values
			.price,
		NULL_PRICE,
	);
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 1000,
		totalTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	assert.equal(gate.ledger("refresh", undefined, directModel, usage, { payload: {} })?.cacheWrite, 0.0025);
	assert.equal(
		gate.ledger("refresh", undefined, directModel, usage, { payload: { inference_geo: "us" } })?.cacheWrite,
		0.00275,
	);
	assert.equal(gate.ledger("refresh", undefined, directModel, usage, { payload: { inference_geo: "" } }), null);
	assert.equal(gate.ledger("refresh", undefined, directModel, usage, { payload: { inference_geo: 7 } }), null);
	assert.equal(
		gate.ledger("refresh", undefined, { ...directModel, baseUrl: "https://proxy.example.com" }, usage, {
			payload: {},
		}),
		null,
	);

	// Vertex global path without a trailing slash resolves to "global"; prefix collisions stay fail-closed.
	const vertexGlobalNoSlash = piRoute(
		{
			provider: "google-vertex",
			id: "claude-fable-5-2@default",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/p/locations/global",
		},
		false,
	);
	const vertexGlobalPrefix = piRoute(
		{
			provider: "google-vertex",
			id: "claude-fable-5-2@default",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/p/locations/global-2",
		},
		false,
	);
	assert.equal(shownValues(cat, vertexGlobalNoSlash, sit()).price.input, 8);
	assert.deepEqual(shownValues(cat, vertexGlobalPrefix, sit()).price, NULL_PRICE);

	// payload.inference_geo is strictly scoped to first-party anthropic routes (explicit situation.region/input.region still overrides).
	const anthPort = piRoute(
		{ provider: "anthropic", id: "claude-sonnet-5-5", baseUrl: "https://api.anthropic.com:8443" },
		false,
	);
	const anthCreds = piRoute(
		{ provider: "anthropic", id: "claude-sonnet-5-5", baseUrl: "https://user:pass@api.anthropic.com" },
		false,
	);
	for (const nonCanonical of [anthProxy, anthHttp, anthPort, anthCreds]) {
		assert.deepEqual(shownValues(cat, nonCanonical, sit({ payload_region: "global" })).price, NULL_PRICE);
		assert.deepEqual(shownValues(cat, nonCanonical, sit({ payload_region: "us" })).price, NULL_PRICE);
	}
	assert.equal(shownValues(cat, anthProxy, sit({ region: "global" })).price.input, 2);
	assert.equal(shownValues(cat, vertexRegional, sit({ payload_region: "global" })).price.input, 8.8);
	assert.equal(shownValues(cat, vertexRegional, sit({ payload_region: null })).price.input, 8.8);
	assert.equal(
		shownValues(cat, oaDirect, sit({ api: "openai-responses", lifetime: null, payload_region: "regional" })).price
			.input,
		10,
	);
	assert.equal(
		shownValues(cat, oaDirect, sit({ api: "openai-responses", lifetime: null, payload_region: null })).price.input,
		10,
	);
	assert.deepEqual(
		shownValues(cat, azureNoUrl, sit({ api: "openai-responses", lifetime: null, payload_region: "global" })).price,
		NULL_PRICE,
	);
	assert.deepEqual(shownValues(cat, mixedVertex, sit({ payload_region: "global" })).price, NULL_PRICE);
	assert.deepEqual(shownValues(cat, mixedVertex, sit({ payload_region: "us" })).price, NULL_PRICE);

	const provimuxAnth = accountsRoute({ id: "claude-sonnet-5-5" }, [
		{ account: "api-1", subscription: false, answered: ["anthropic/claude-sonnet-5-5"], expected: null, adds: {} },
	]);
	for (const firstParty of [anthDirect, anthNoUrl, provimuxAnth, mixedClaude]) {
		assert.equal(
			resolveRegion(
				cat,
				firstParty,
				reached(cat, firstParty),
				undefined,
				regionFromPayload({ inference_geo: "us" }),
			),
			"us",
		);
		assert.equal(
			shownValues(cat, firstParty, sit({ payload_region: regionFromPayload({ inference_geo: "us" }) })).price.input,
			2.2,
		);
		assert.equal(
			resolveRegion(
				cat,
				firstParty,
				reached(cat, firstParty),
				undefined,
				regionFromPayload({ inference_geo: "mars" }),
			),
			"mars",
		);
		assert.equal(
			resolveRegion(cat, firstParty, reached(cat, firstParty), undefined, regionFromPayload({ inference_geo: "" })),
			undefined,
		);
		assert.equal(
			resolveRegion(cat, firstParty, reached(cat, firstParty), undefined, regionFromPayload({ inference_geo: 123 })),
			undefined,
		);
	}
	assert.deepEqual(
		shownValues(cat, anthDirect, sit({ payload_region: regionFromPayload({ inference_geo: "mars" }) })).price,
		NULL_PRICE,
	);
	assert.deepEqual(
		shownValues(cat, provimuxAnth, sit({ payload_region: regionFromPayload({ inference_geo: "" }) })).price,
		NULL_PRICE,
	);
	assert.deepEqual(
		shownValues(cat, provimuxAnth, sit({ payload_region: regionFromPayload({ inference_geo: 123 }) })).price,
		NULL_PRICE,
	);

	// End-to-end RouteReader.readFor, PaidGate.ledger, and dispatch.estimate ignore payload.inference_geo off first-party anthropic.
	const proxyModel = { ...directModel, baseUrl: "https://proxy.example.com" } as Model<Api>;
	const vertexRegionalModel = {
		...directModel,
		provider: "google-vertex",
		id: "claude-fable-5-2@default",
		baseUrl:
			"https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models",
	} as Model<Api>;
	const openaiModel = {
		...directModel,
		provider: "openai",
		id: "gpt-6-astra",
		api: "openai-responses",
		baseUrl: "https://api.openai.com",
	} as Model<Api>;
	assert.deepEqual(
		routes.readFor(proxyModel, undefined, { request: { tier: "short", payload: { inference_geo: "global" } } }).values
			.price,
		NULL_PRICE,
	);
	assert.equal(gate.ledger("refresh", undefined, proxyModel, usage, { payload: { inference_geo: "global" } }), null);
	assert.equal(
		routes.readFor(vertexRegionalModel, undefined, {
			request: { tier: "short", payload: { inference_geo: "global" } },
		}).values.price.input,
		8.8,
	);
	assert.equal(
		gate.ledger("refresh", undefined, vertexRegionalModel, usage, { payload: { inference_geo: "global" } })
			?.cacheWrite,
		0.011,
	);
	assert.equal(
		routes.readFor(openaiModel, undefined, { request: { tier: "short", payload: { inference_geo: "regional" } } })
			.values.price.input,
		10,
	);
	assert.equal(
		gate.ledger("refresh", undefined, openaiModel, usage, { payload: { inference_geo: "regional" } })?.cacheWrite,
		0.01,
	);
	const mkPayloadEst = (route: ReturnType<typeof piRoute>, entry: R.Ref, payloadRegion?: string | null) =>
		estimate(
			{
				kind: "refresh",
				modelDataOn: true,
				data: cat,
				route,
				marker: null,
				size: 1000,
				carried: "5m",
				evidence: undefined,
				serviceTier: null,
				at: AT,
				api: "anthropic-messages",
				...(payloadRegion !== undefined ? { payloadRegion } : {}),
				receipt: {
					gateway_protocol: 3,
					request_id: "r",
					attempt_id: "a",
					account: "acct",
					entry,
					api: "messages",
					billing_mode: "per_use",
					block_ttls: null,
					write_tokens: { "5m": 1000, "1h": 0 },
				},
			},
			writeOnly,
		);
	assert.equal(mkPayloadEst(anthProxy, "anthropic/claude-sonnet-5-5", "global"), null);
	assert.equal(mkPayloadEst(vertexRegional, "google-vertex/claude-fable-5-2@default", "global")?.cacheWrite, 0.011);
	assert.equal(mkPayloadEst(anthDirect, "anthropic/claude-sonnet-5-5", "us")?.cacheWrite, 0.00275);
	assert.equal(mkPayloadEst(anthDirect, "anthropic/claude-sonnet-5-5", null), null);
});

// The regions providers.dev's readings state for Google's Gemini API (`global`), Mistral (`global`, `eu`, `us`) and xAI
// (`global`, `us`), read from the provider's own API host; a route without one: Google's only region, the others none.
test("Gemini, Mistral and xAI: the region of the provider's own API host; without a host, only Google's is known", () => {
	const card = (input: number) => ({ input, output: input * 5, cache_read: input / 10, cache_write: { "*": input } });
	const gemini = summary("google/gemini-3-flash", {
		short: 300,
		window: 1_000_000,
		maxOutput: 64_000,
		textRates: [{ when: { region: "global" }, value: card(1) }],
	});
	const mistral = summary("mistral/mistral-large-4", {
		short: 300,
		window: 256_000,
		maxOutput: 32_000,
		textRates: [
			{ when: { region: "global" }, value: card(2) },
			{ when: { region: "eu" }, value: card(2.2) },
			{ when: { region: "us" }, value: card(2.4) },
		],
	});
	const grok = summary("xai/grok-5", {
		short: 300,
		window: 256_000,
		maxOutput: 32_000,
		textRates: [
			{ when: { region: "global" }, value: card(3) },
			{ when: { region: "us" }, value: card(3.3) },
		],
	});
	const cat = catalogOf([gemini, mistral, grok]);
	const region = (provider: string, id: string, baseUrl?: string) => {
		const route = piRoute({ provider, id, ...(baseUrl ? { baseUrl } : {}) }, false);
		return resolveRegion(cat, route, reached(cat, route));
	};
	assert.equal(region("google", "gemini-3-flash", "https://generativelanguage.googleapis.com/v1beta"), "global");
	assert.equal(region("google", "gemini-3-flash"), "global", "Google states no other region for its own API");
	assert.equal(region("google", "gemini-3-flash", "https://proxy.example.com/v1beta"), undefined);
	assert.equal(region("mistral", "mistral-large-4", "https://api.mistral.ai"), "global");
	assert.equal(region("mistral", "mistral-large-4", "https://api.eu.mistral.ai/v1"), "eu");
	assert.equal(region("mistral", "mistral-large-4", "https://api.us.mistral.ai"), "us");
	for (const host of ["eu.api.mistral.ai", "us.api.mistral.ai"])
		assert.equal(
			region("mistral", "mistral-large-4", `https://${host}/v1`),
			undefined,
			`${host}: not a host Mistral names`,
		);
	assert.equal(region("mistral", "mistral-large-4"), undefined, "which of Mistral's regions is not known");
	assert.equal(region("mistral", "mistral-large-4", "http://api.mistral.ai"), undefined, "HTTPS only");
	assert.equal(region("xai", "grok-5", "https://api.x.ai/v1"), "global");
	assert.equal(region("xai", "grok-5", "https://api.grok.com/v1"), "global");
	assert.equal(region("xai", "grok-5", "https://us.api.grok.com/v1"), "us");
	assert.equal(region("xai", "grok-5", "https://us.api.x.ai/v1"), "us");
	for (const host of ["us-east-1.api.x.ai", "eu-west-1.api.x.ai"])
		assert.equal(region("xai", "grok-5", `https://${host}/v1`), undefined, `${host}: not a host xAI names`);
	assert.equal(region("xai", "grok-5"), undefined);
});

test("Pi's formats read under the API names providers.dev's readings use", () => {
	for (const [api, name] of [
		["anthropic-messages", "messages"],
		["openai-responses", "responses"],
		["azure-openai-responses", "responses"],
		["openai-completions", "chat-completions"],
		["mistral-conversations", "chat-completions"],
		["google-generative-ai", "generate-content"],
		["google-vertex", "generate-content"],
		["google-interactions", "interactions"],
		["generate-content", "generate-content"],
	])
		assert.equal(piApiToReadingsApi(api), name, api);
});

const AZURE = {
	api: "azure-openai-responses",
	provider: "azure",
	id: "gpt-6-astra",
	baseUrl: "https://fallback.openai.azure.com/openai/v1",
} as Model<Api>;
const azureKey = "https://res.openai.azure.com/prod-eu";
const env = {
	AZURE_OPENAI_RESOURCE_NAME: "Res",
	AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-6-astra=old,unused=skip, gpt-6-astra = prod-eu ",
};

test("Azure uses Pi's mapped deployment and endpoint, never a resource name hint or locale", () => {
	for (const resource of ["my-global", "my-us-east", "my-eu-west", "my-apac"]) {
		assert.equal(
			resolveAzureRegion(
				AZURE,
				undefined,
				{},
				{ AZURE_OPENAI_RESOURCE_NAME: resource, TZ: "US/Pacific", LC_ALL: "en_US" },
			).kind,
			"unspecified",
		);
	}
	assert.equal(resolveAzureRegion(AZURE, undefined, { [azureKey]: "us" }, env).kind, "bound");
	assert.equal(
		resolveAzureRegion({ ...AZURE, provider: "provimux" }, undefined, { [azureKey]: "us" }, env).kind,
		"unspecified",
	);
	assert.equal(
		resolveAzureRegion({ ...AZURE, api: "openai-responses" }, undefined, { [azureKey]: "us" }, env).kind,
		"unspecified",
	);
	assert.equal(resolveAzureRegion(AZURE, { model: "other" }, { [azureKey]: "eu" }, env).kind, "conflict");
	assert.equal(
		resolveAzureRegion(AZURE, undefined, { [azureKey]: "eu", [azureKey.replace("res.", "Res.")]: "eu" }, env).kind,
		"conflict",
	);
	const base = "https://override.ai.azure.com";
	assert.deepEqual(resolveAzureTarget(AZURE, {}, { ...env, AZURE_OPENAI_BASE_URL: ` ${base}/openai/v1 ` }), {
		kind: "target",
		target: { origin: base, key: `${base}/prod-eu`, deployment: "prod-eu" },
	});
	assert.equal(
		resolveAzureRegion(AZURE, undefined, { "https://fallback.openai.azure.com/gpt-6-astra": "global" }, {}).kind,
		"bound",
	);
	for (const url of ["https://user@res/", "https://res:81/", "http://res/", "oops"])
		assert.equal(resolveAzureTarget(AZURE, {}, { AZURE_OPENAI_BASE_URL: url }).kind, "unspecified");
});

test("Azure quotes, displays, writes and settles each configured region and refuses missing or unsupported prices", (t) => {
	const dir = withTempDir(t, "pck-azure-");
	const old = process.env;
	process.env = { ...old, ...env, AZURE_OPENAI_BASE_URL: "" };
	t.after(() => {
		process.env = old;
		resetProfileRuntime(dir);
	});
	const rates = [
		["global", 10, 50, 1, 12.5],
		["us", 11, 55, 1.1, 13.75],
		["eu", 12, 60, 1.2, 15],
		["apac", 12, 60, 1.2, 15],
	] as const;
	const reading = (id: string, apac: boolean) =>
		summary(`azure/${id}`, {
			window: 922000,
			maxOutput: 128000,
			short: 1800,
			long: 43200,
			retention: OPENAI_RETENTION,
			apis: ["responses"],
			textRates: rates
				.filter(([region]) => apac || region !== "apac")
				.map(([region, input, output, cache_read, write]) => ({
					when: { region },
					value: { input, output, cache_read, cache_write: { "30m": write, "12h": write * 2 } },
				})),
		});
	const cat = catalogOf([reading(AZURE.id, true), reading("gpt-6-luna", false)]);
	const profile = getProfileRuntime(dir);
	profile.start.at = AT;
	profile.start.heldCatalog = cat;
	const pi = { events: makeBus(), appendEntry: () => {} } as never;
	const bridge = new ProvimuxBridgeClient({ pi, profile });
	const state = new KeeperState(pi, profile);
	const routes = new RouteReader(state, bridge);
	const gate = new PaidGate(state, routes);
	const sync = new CatalogSync(state, bridge, routes, () => {});
	const request = { payload: { model: "prod-eu" }, tier: "short" } as const;
	const ask = { model: AZURE, request, size: 1000 };
	const usage = { input: 1000, cacheWrite: 1000, output: 1000, cacheRead: 1000 } as never;
	const overrides = () => {
		sync.writeOverrides(cat, [{ model: AZURE, subscribed: false }], AT);
		return loadWrittenOverrides(dir).azure?.[AZURE.id]?.cost;
	};
	assert.equal(routes.readFor(AZURE).values.price.input, null);
	assert.equal(gate.preview("refresh", undefined, ask).ok, false);
	assert.equal(gate.ledger("refresh", undefined, AZURE, usage, request), null);
	for (const [region, input, output, cache_read, cache_write] of rates) {
		saveConfig({ azureRegions: { [azureKey]: region } }, dir);
		const verdict = gate.preview("refresh", undefined, ask);
		assert.ok(verdict.ok, JSON.stringify(verdict));
		const { quote } = verdict;
		assert.deepEqual([quote.region, quote.azureBindingKey], [region, azureKey]);
		assert.deepEqual(quote.price, { input, output, cache_read, cache_write });
		assert.deepEqual(routes.readFor(AZURE, undefined, { request }).values.price, quote.price);
		assert.deepEqual(shownValues(cat, piRoute(AZURE, false), situationOf(quote, AT)).price, quote.price);
		assert.equal(gate.ledger("refresh", undefined, AZURE, usage, request)?.cacheWrite, cache_write / 1000);
		assert.deepEqual(overrides(), { input, output, cacheRead: cache_read, cacheWrite: cache_write });
		const current = gate.dispatchInput("refresh", undefined, ask);
		saveConfig({ azureRegions: {} }, dir);
		assert.equal(
			gate.ledger("refresh", undefined, AZURE, usage, request, undefined, undefined, quote)?.cacheWrite,
			cache_write / 1000,
		);
		assert.ok(!("ok" in current));
		for (const changed of [{ region: region === "eu" ? "apac" : "eu" }, { azureBindingKey: `${azureKey}2` }]) {
			const drift: DispatchInput = { ...current, ...changed, expected: quote };
			assert.deepEqual(mayDispatch(drift), { ok: false, halt: false, reason: REFUSED.regionChanged });
			assert.equal(samePriceAt(drift, quote, ask.size), false);
		}
	}
	saveConfig({ azureRegions: { [azureKey]: "global" } }, dir);
	const bad = { payload: { model: "wrong" }, tier: "short" } as const;
	assert.equal(routes.readFor(AZURE, undefined, { request: bad }).values.price.input, null);
	assert.equal(gate.preview("summary", undefined, { ...ask, request: bad }).ok, false);
	assert.equal(gate.ledger("summary", undefined, AZURE, usage, bad), null);
	const luna = { ...AZURE, id: "gpt-6-luna" };
	saveConfig({ azureRegions: { "https://res.openai.azure.com/gpt-6-luna": "apac" } }, dir);
	assert.equal(routes.readFor(luna).values.price.input, null);
	assert.equal(gate.preview("summary", undefined, { model: luna, size: 1000 }).ok, false);
	assert.equal(overrides(), undefined);
});
