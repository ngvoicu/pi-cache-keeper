import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient, type ModelRouteView, type UnattributedReason } from "../bridge-client.ts";
import { cacheState, expiryEvidence, latestWrite } from "../cache-state.ts";
import { createCacheKeeperExtension } from "../index.ts";
import { estimate } from "../ledger.ts";
import { agrees, FIVE_MINUTES_MS, ONE_HOUR_MS, written, writtenMs } from "../lifetime-evidence.ts";
import { PaidGate, withEstimate } from "../paid-gate.ts";
import { ANSWER_ROUTE_TYPE, KeeperState } from "../profile-state.ts";
import * as R from "../readings/index.ts";
import { bindRuntimeRetention, streamRetentionOverride } from "../retention.ts";
import { RouteReader } from "../route-reader.ts";
import { getProfileRuntime } from "../runtime.ts";
import {
	accountsRoute,
	longGains,
	longOption,
	piRoute,
	publishedOverride,
	reached,
	regionFromPayload,
	resolveRegion,
	shownValues,
	valuedModel,
} from "../shown.ts";
import { catalogOf, createFakeProvimuxBridge, resetProcessModelData, summary } from "./data-fixture.ts";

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

const mkAccount = (
	account: string,
	priority: number,
	kind: "oauth" | "apikey",
	entry: R.Ref,
	adds: Record<string, string> | null = {},
) => ({
	provider: entry.split("/")[0]!,
	kind,
	priority,
	host: null,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: "m",
		answered: [entry],
		expected: entry,
		adds,
		billing_mode: kind === "oauth" ? "included" : "per_use",
	},
});

test("F-1: RouteReader consumes keeper_paid and active-warm builtin_warm without polluting provenAnswers", (t) => {
	const dir = withTempDir(t, "pck-f1-");
	const bus = makeBus();
	const primary = "claude-subscription/claude-fable-5-2" as R.Ref;
	const fallback = "openrouter/anthropic/claude-fable-5.2" as R.Ref;
	const catalog = catalogOf([
		summary(primary, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		summary(fallback, { short: 300, long: 3600, cost: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 } }),
	]);
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19001",
		catalog,
		routes: {
			"gpt-5": {
				modelId: "gpt-5",
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [mkAccount("acct-a", 10, "oauth", primary), mkAccount("acct-b", 1, "apikey", fallback)],
			},
		},
	});
	t.after(() => bridge.dispose());
	const profile = getProfileRuntime(dir);
	const pi = { events: bus, appendEntry: () => {}, getThinkingLevel: () => "off" } as never;
	const client = new ProvimuxBridgeClient({ pi, profile });
	client.register();
	t.after(() => client.dispose());
	const state = new KeeperState(pi, profile);
	const routes = new RouteReader(state, client);
	const model = { provider: "provimux", id: "gpt-5" };

	// Ordinary turn proves acct-a.
	routes.answers.applyConfirmedOutcome({
		version: 3,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "ordinary",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-1",
			attempt_id: "a-1",
			account: "acct-a",
			entry: primary,
			api: "responses",
			billing_mode: "included",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	const beforeKeeper = routes.answers.order;
	const runLogLen = routes.answers.runLog.length;

	// keeper_paid attributed failover updates answeredBy + paidOutcomes without overwriting provenAnswers or runLog.
	routes.answers.applyKeeperOutcome({
		version: 3,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "keeper_paid",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-2",
			attempt_id: "a-2",
			account: "acct-b",
			entry: fallback,
			api: "responses",
			billing_mode: "per_use",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.liveNamed?.named.upstreams[0]?.account, "acct-a");
	assert.equal(routes.answers.runLog.length, runLogLen);
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.answers.paidOutcomeSince(model, beforeKeeper)?.receipt.account, "acct-b");

	// keeper_paid unattributed outcome clears answeredBy + paidOutcomes without overwriting ordinary provenAnswers.
	routes.answers.applyKeeperOutcome({
		version: 3,
		kind: "unattributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "keeper_paid",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		reason: "no_receipt",
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.answeredFor(model), undefined);
	assert.equal(routes.answers.paidOutcomeSince(model, beforeKeeper), undefined);
	assert.equal(routes.answers.runLog.length, runLogLen);

	// builtin_warm while state.warming is active on matching fixed.model is also tracked as paidOutcome.
	routes.answers.answeredBy.set("provimux/gpt-5", [
		{ provider: "claude-subscription", account: "acct-a", entry: primary },
	]);
	const beforeWarm = routes.answers.order;
	state.warming = new AbortController();
	state.period = { fixed: { model: "provimux/gpt-5", tier: "short", requested: "short" } } as never;
	routes.answers.applyConfirmedOutcome({
		version: 3,
		kind: "attributed",
		agentDir: R.canonicalDir(dir),
		sessionId: "s-1",
		providerId: "provimux",
		modelId: "gpt-5",
		registeredApi: "openai-responses",
		operation: "builtin_warm",
		dispatchAt: AT,
		completedAt: AT,
		sentFacts: {},
		usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: {
			gateway_protocol: 3,
			request_id: "r-3",
			attempt_id: "a-3",
			account: "acct-b",
			entry: fallback,
			api: "responses",
			billing_mode: "per_use",
			block_ttls: null,
			write_tokens: null,
		},
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.answers.paidOutcomeSince(model, beforeWarm)?.receipt.account, "acct-b");
});

test("F-4: endpoint-region-gated providers fail closed while anthropic/openai, Vertex URLs, and inference_geo resolve accurately", (t) => {
	const NULL_PRICE = { input: null, output: null, cache_read: null, cache_write: null };
	const claudeRegimes: R.Table<string | null> = [
		{ when: { cache_hint: "1h" }, value: "long" },
		{ when: {}, value: "short" },
	];
	const anthRates: R.Table<R.Card | null> = [
		{
			when: { region: "global" },
			value: { input: 2, output: 10, cache_read: 0.1, cache_write: { short: 2.5, long: 4 } },
		},
		{
			when: { region: "us" },
			value: { input: 2.2, output: 11, cache_read: 0.11, cache_write: { short: 2.75, long: 4.4 } },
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
				value: { input: 2, output: 10, cache_read: 0.1, cache_write: { short: 2.5, long: 4 } },
			},
		],
		billingRules: [{ when: { billing_mode: "included" }, value: "included" }],
		regimes: claudeRegimes,
	});
	const claudeSub: R.Reading = {
		...baseSub,
		pricing: {
			...baseSub.pricing,
			reference: {
				status: "known",
				ref: "anthropic/claude-sonnet-5-5",
				rates: { text: anthRates, other: [], withheld: [] },
			},
		},
	};
	const vertex = summary("google-vertex/claude-fable-5-2@default", {
		short: 300,
		long: 3600,
		window: 200_000,
		maxOutput: 16_000,
		textRates: [
			{
				when: { region: "global" },
				value: { input: 8, output: 40, cache_read: 0.2, cache_write: { short: 10, long: 16 } },
			},
			{
				when: { region: "regional" },
				value: { input: 8.8, output: 44, cache_read: 0.22, cache_write: { short: 11, long: 17.6 } },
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
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19004",
		catalog: cat,
		routes: {},
	});
	t.after(() => bridge.dispose());
	const profile = getProfileRuntime(dir);
	profile.start.at = AT;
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

test("F-5: publishedOverride omits cost and tiers when cache_read or cache_write is null", () => {
	const ember = summary("meta/muse-ember-1.0", {
		window: 131_072,
		maxOutput: 16_384,
		textRates: [{ when: {}, value: { input: 1.0, output: 3.0, cache_read: null, cache_write: {} } }],
	});
	const partialTier = summary("anthropic/partial-tier", {
		window: 1_000_000,
		maxOutput: 64_000,
		textRates: [
			{ when: { context_tokens_gt: 200_000 }, value: { input: 6, output: 30, cache_read: null, cache_write: {} } },
			{ when: {}, value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "*": 3.75 } } },
		],
	});
	const cat = catalogOf([ember, partialTier]);
	const emberOv = publishedOverride(cat, piRoute({ provider: "meta", id: "muse-ember-1.0" }, false), AT);
	assert.equal(emberOv.cost, undefined);
	assert.equal(emberOv.contextWindow, 131_072);

	const tierOv = publishedOverride(cat, piRoute({ provider: "anthropic", id: "partial-tier" }, false), AT);
	assert.deepEqual(tierOv.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
	assert.equal(tierOv.cost?.tiers, undefined);
});

test("F-6: long-must-gain blocks null and shorter long lifetimes; receipt.write_tokens 5m-only yields 'five'", () => {
	// Real examples.json muse-ember-1.0 has null rely_on_s on both profiles -> longOption must be null!
	const rawEx = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")) as {
		contract_version: 2;
		dataset_version: string;
		generated_at: string;
		directory: R.Meta["directory"];
		providers: R.ProviderReadings[];
	};
	const exCat = R.createReadingsCatalog(
		{
			contract_version: rawEx.contract_version,
			dataset_version: rawEx.dataset_version,
			generated_at: rawEx.generated_at,
			directory: rawEx.directory,
		},
		rawEx.providers,
		true,
	);
	const emberRoute = piRoute({ provider: "meta", id: "muse-ember-1.0" }, false);
	assert.equal(longOption(exCat, emberRoute, "openai-responses"), null);
	assert.equal(publishedOverride(exCat, emberRoute, exCat.snapshot!.generated_at).promptCache?.long, undefined);

	// Synthetic muse-spark-1.3 where long (300s) < short (450s) -> longGains false, longOption null, omitted from valuedModel & publishedOverride.
	const inverted = summary("openai/muse-spark-1.3", {
		short: 450,
		long: 300,
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
	});
	const equal = summary("openai/equal-ttl", {
		short: 3600,
		long: 3600,
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
	});
	const cat = catalogOf([inverted, equal]);
	assert.equal(longGains({ short: 450, long: 300 }), false);
	assert.equal(longGains({ short: 3600, long: 3600 }), false);
	assert.equal(longGains({ short: null, long: 3600 }), false);
	assert.equal(longGains({ short: 300, long: 3600 }), true);

	const invRoute = piRoute({ provider: "openai", id: "muse-spark-1.3" }, false);
	assert.equal(longOption(cat, invRoute, "openai-responses"), null);
	assert.deepEqual(publishedOverride(cat, invRoute, AT, "openai-responses").promptCache, { short: 450 });
	const vm = valuedModel(
		{
			contextWindow: 0,
			maxTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			promptCache: undefined as { short?: number; long?: number } | undefined,
		},
		shownValues(cat, invRoute, { input_tokens: 0, lifetime: null, service_tier: null, at: AT }),
		{ short: 450, long: 300 },
	);
	assert.deepEqual(vm.promptCache, { short: 450 });

	// streamRetentionOverride & bindRuntimeRetention honor allowLong=false / model-aware callback.
	assert.equal(streamRetentionOverride("long", false), undefined);
	const seenOpts: Array<Record<string, unknown> | undefined> = [];
	const registry = {
		runtime: {
			streamSimple: (_m: unknown, _c: unknown, o?: Record<string, unknown>) => {
				seenOpts.push(o);
				return {};
			},
		},
	};
	const unbind = bindRuntimeRetention(
		registry,
		"i1",
		() => "s1",
		(m) => ((m as { id?: string })?.id === "muse-spark-1.3" ? "short" : "long"),
	);
	registry.runtime.streamSimple({ provider: "openai", id: "muse-spark-1.3" }, {}, { sessionId: "s1" });
	registry.runtime.streamSimple({ provider: "anthropic", id: "claude-opus" }, {}, { sessionId: "s1" });
	unbind();
	assert.equal(seenOpts[0]?.cacheRetention, undefined);
	assert.equal(seenOpts[1]?.cacheRetention, "long");

	// Protocol-3 receipt.write_tokens: 5m > 0 && 1h === 0 -> "five" (downgrade detected!).
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }), "no breakdown");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 1000, "1h": 0 } }), "five");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 400, "1h": 600 } }), "both");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 0, "1h": 1000 } }), "hour");
	assert.equal(writtenMs("five"), FIVE_MINUTES_MS);

	const v = agrees(
		{ ms: ONE_HOUR_MS, stated: true, confirm: false },
		{ reports: [{ from: "answer", written: "five" }], routeMs: ONE_HOUR_MS },
		true,
	);
	assert.equal(v.agrees, false);
	if (!v.agrees) assert.equal(v.why, "write");

	const ts = Date.parse(AT);
	const model = {
		provider: "provimux",
		id: "claude-fable-5-2",
		api: "anthropic-messages",
		promptCache: { short: 300, long: 3600 },
	} as Model<Api>;
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: AT,
			message: {
				role: "assistant",
				provider: "provimux",
				model: "claude-fable-5-2",
				api: "anthropic-messages",
				content: [{ type: "text", text: "ok" }],
				timestamp: ts,
				stopReason: "stop",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 2000,
					cacheWrite1h: 0,
					totalTokens: 2015,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		} as unknown as SessionEntry,
	];
	const rec = { at: ts, receipt: { write_tokens: { "5m": 2000, "1h": 0 } } };
	assert.equal(latestWrite(entries, model, rec), "five");
	assert.equal(cacheState(model, entries, undefined, false, "long", "long", rec).lifetime?.ms, FIVE_MINUTES_MS);
	const against = expiryEvidence(model, entries, "long", undefined, rec);
	assert.match(against ?? "", /5-minute cache/);
});

test("F-8, F-10, F-14: foreign payload.model untouched; timer clears on missing sendBy; piCost returns null for unpriced card", async (t) => {
	const dir = withTempDir(t, "pck-f8-");
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({ cacheKeeper: { cacheRetention: "long", keepWarmMinutes: 0, modelData: true } }),
	);
	resetProcessModelData();
	const bus = makeBus();
	const pricedRef = "openai/gpt-5" as R.Ref;
	const unpricedRef = "meta/muse-unpriced" as R.Ref;
	const catalog = catalogOf([
		summary(pricedRef, {
			short: 300,
			long: 86_400,
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
			longWrite: 2,
		}),
		summary(unpricedRef, {
			textRates: [{ when: {}, value: { input: null, output: null, cache_read: null, cache_write: {} } }],
		}),
	]);
	const routes: Record<string, ModelRouteView> = {
		"gpt-5": {
			modelId: "gpt-5",
			ownedBy: "openai",
			registeredApi: "openai-responses",
			accounts: [mkAccount("acct-a", 10, "apikey", pricedRef, {})],
		},
		"muse-unpriced": {
			modelId: "muse-unpriced",
			ownedBy: "meta",
			registeredApi: "openai-responses",
			accounts: [mkAccount("acct-m", 10, "apikey", unpricedRef, {})],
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
	const statuses: Array<string | undefined> = [];
	createCacheKeeperExtension({ agentDir: dir })({
		on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, fn),
		registerEntryRenderer: () => {},
		events: bus,
		registerCommand: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const fableModel = {
		provider: "provimux",
		id: "gpt-5",
		api: "openai-responses",
		baseUrl: "http://127.0.0.1:19002",
		contextWindow: 200_000,
		maxTokens: 16_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const unpricedModel = { ...fableModel, id: "muse-unpriced", api: "openai-responses" };
	const now = Date.now();
	const branch: SessionEntry[] = [];
	const ctx: Record<string, unknown> = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model: fableModel,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		ui: {
			setStatus: (k: string, v: string | undefined) => {
				if (k === "cache-keeper") statuses.push(v);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "sess-f8",
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			getAvailable: () => [fableModel, unpricedModel],
			find: (_p: string, id: string) => (id === fableModel.id ? fableModel : unpricedModel),
			isUsingOAuth: () => false,
			getProvider: () => ({}),
		},
	};
	handlers.get("session_start")!({ reason: "startup" }, ctx);
	t.after(() => handlers.get("session_shutdown")!({}, ctx));

	// F-2: with keepWarmMinutes: 0, keeperActive must remain false (never set to true).
	assert.deepEqual(bridge.keeperActiveHistory, []);
	assert.equal(handlers.get("cache_warming_decision")!({ action: "warm" }, ctx), undefined);

	// F-8: foreign payload.model must NOT be mutated and must NOT steal pendingTranscript.
	handlers.get("context_with_system")!({ messages: [{ role: "user", content: "hello" }] }, ctx);
	const foreignPayload: Record<string, unknown> = {
		model: "auxiliary-classifier",
		prompt_cache_retention: "24h",
		input: [{ role: "user", content: "hi" }],
	};
	const foreignOut = handlers.get("before_provider_request")!({ payload: foreignPayload }, ctx);
	assert.equal(foreignOut, undefined);
	assert.equal(foreignPayload.prompt_cache_options, undefined);

	// Subsequent matching request still receives long retention injection.
	const ownPayload: Record<string, unknown> = {
		model: "gpt-5",
		prompt_cache_retention: "24h",
		input: [{ role: "user", content: "hi" }],
	};
	const ownOut = handlers.get("before_provider_request")!({ payload: ownPayload }, ctx) as
		| { prompt_cache_options?: { ttl?: string } }
		| undefined;
	assert.equal(ownOut?.prompt_cache_options?.ttl, "12h");

	// F-10: after a cached answer produces a warm countdown, a startup update introducing adds: null clears countdown (no contradictory footer!).
	const reply = {
		type: "message",
		id: "m-1",
		parentId: null,
		timestamp: new Date(now).toISOString(),
		message: {
			role: "assistant",
			provider: "provimux",
			model: "gpt-5",
			api: "openai-responses",
			content: [{ type: "text", text: "ok" }],
			timestamp: now,
			stopReason: "stop",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 2000,
				cacheWrite: 0,
				totalTokens: 2110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	} as unknown as SessionEntry;
	branch.push(reply);
	bridge.emitAttributed({ modelId: "gpt-5", account: "acct-a", entry: pricedRef });
	handlers.get("message_end")!({ message: (reply as { message: unknown }).message }, ctx);
	handlers.get("agent_settled")!({ aborted: false }, ctx);
	assert.match(statuses.at(-1) ?? "", /cache warm/);

	bridge.setRoutes({
		"gpt-5": {
			modelId: "gpt-5",
			ownedBy: "openai",
			registeredApi: "openai-responses",
			accounts: [mkAccount("acct-a", 10, "apikey", pricedRef, null)],
		},
	});
	bridge.emitStartupUpdate();
	const afterUnknown = statuses.at(-1) ?? "";
	assert.doesNotMatch(afterUnknown, /cache warm|cache cold/);

	// F-14: fallback Pi compaction trace writes costUnknown: true when card.input/output are null.
	ctx.model = unpricedModel;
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

test("F-11: ReadingsClient preserves prior shards across rollover, flushes uncommitted disk cache within TTL, and guards latest on abort", async (t) => {
	const dir = withTempDir(t, "pck-f11-");
	let gen = "2026-12-01";
	let hangShard = false;
	const fetchedShards: string[] = [];
	const shardBody = (provider: string, dv: string) => ({
		meta: { contract_version: 2, dataset_version: dv, generated_at: `${dv}T00:00:00Z` },
		data: {
			provider,
			listing: null,
			readings: [
				summary(`${provider}/m1`, { short: 300, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 } }),
			],
		},
	});
	const client = new R.ReadingsClient({
		agentDir: dir,
		now: () => Date.parse(`${gen}T00:05:00Z`),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/meta")) {
				return new Response(
					JSON.stringify({
						contract_version: 2,
						dataset_version: gen,
						generated_at: `${gen}T00:00:00Z`,
						directory: { providers: ["openai", "anthropic"], pi_routes: [] },
					}),
					{ status: 200, headers: { etag: `"m-${gen}"` } },
				);
			}
			if (hangShard) {
				return await new Promise<Response>((_res, rej) => {
					init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
				});
			}
			const prov = url.includes("anthropic") ? "anthropic" : "openai";
			fetchedShards.push(`${gen}:${prov}`);
			return new Response(JSON.stringify(shardBody(prov, gen)), {
				status: 200,
				headers: { etag: `"${prov}-${gen}"` },
			});
		}) as typeof fetch,
	});

	// Populate memory only (shouldCommit: false), then flush within TTL with missing.length === 0.
	await client.ensureProviders(["openai"], { shouldCommit: () => false });
	assert.equal(existsSync(client.cachePath), false);
	await client.ensureProviders(["openai"], { shouldCommit: () => true });
	assert.equal(existsSync(client.cachePath), true);

	// Generation rollover asking only for "anthropic" must preserve already-held "openai" shard!
	gen = "2026-12-02";
	const rolled = await client.ensureProviders(["anthropic"], { force: true });
	assert.equal(rolled.hasProvider("anthropic"), true);
	assert.equal(rolled.hasProvider("openai"), true);
	assert.ok(fetchedShards.includes("2026-12-02:openai"));
	assert.ok(fetchedShards.includes("2026-12-02:anthropic"));

	// Aborted refresh on a newer generation must NOT flip catalog.latest to false.
	gen = "2026-12-03";
	hangShard = true;
	const ac = new AbortController();
	const pending = client.ensureProviders(["openai"], { force: true, signal: ac.signal });
	await new Promise((r) => setTimeout(r, 15));
	ac.abort();
	assert.equal((await pending).latest, true);
});

async function runResponsesKeeperScenario(
	t: { after: (fn: () => void) => void },
	opts: {
		keeperOutcomesSupported?: boolean;
		onRefresh: (bridge: ReturnType<typeof createFakeProvimuxBridge>, sessionId: string) => void;
		onSummary?: (bridge: ReturnType<typeof createFakeProvimuxBridge>, sessionId: string) => void;
		hasUI?: boolean;
		compactFirst?: boolean;
		untilSec?: number;
	},
) {
	const dir = withTempDir(t, "pck-f1-e2e-");
	const start = 10_000;
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "short",
				compactAtPercent: 0,
				minContextTokens: 1000,
				keepWarmMinutes: 30,
				modelData: true,
				compactBeforeExpiry: false,
			},
		}),
	);
	writeFileSync(join(dir, "cache-keeper.jsonl"), "");
	resetProcessModelData();
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: start - 100 });
	t.after(() => mock.timers.reset());

	const entryA = "openai-codex/gpt-6" as R.Ref;
	const entryB = "openrouter/openai/gpt-6" as R.Ref;
	const acctA = "a.aaaaaaaaaaaaaaaaaaaa";
	const acctB = "a.bbbbbbbbbbbbbbbbbbbb";
	const mkRespAcc = (account: string, priority: number, kind: "oauth" | "apikey", entry: R.Ref) => ({
		provider: entry.split("/")[0]!,
		kind,
		priority,
		host: null,
		forecast: {
			gateway_protocol: 3 as const,
			account,
			model: "gpt-6",
			answered: [entry],
			expected: entry,
			adds: {},
			billing_mode: null,
		},
	});
	const catalog = catalogOf([
		summary(entryA, {
			short: 300,
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
			window: 400_000,
			maxOutput: 32_000,
		}),
		summary(entryB, {
			short: 300,
			cost: { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 10 },
			window: 400_000,
			maxOutput: 32_000,
		}),
	]);
	const bus = makeBus();
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19111",
		catalog,
		...(opts.keeperOutcomesSupported !== undefined ? { keeperOutcomesSupported: opts.keeperOutcomesSupported } : {}),
		routes: {
			"gpt-6": {
				modelId: "gpt-6",
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [mkRespAcc(acctA, 10, "oauth", entryA), mkRespAcc(acctB, 1, "apikey", entryB)],
			},
		},
	});
	t.after(() => bridge.dispose());

	const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: (n: string, cmd: { handler: (a: string, c: unknown) => unknown }) =>
			commands.set(n, cmd.handler),
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		getThinkingLevel: () => "off",
	};
	createCacheKeeperExtension({ agentDir: dir })(pi as never);

	const model: Model<Api> = {
		id: "gpt-6",
		name: "GPT-6",
		api: "openai-responses",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:19111/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 32_000,
	};
	const sessionId = "sess-f1";
	const userMsg = {
		role: "user",
		content: [{ type: "text", text: "Explain module layout." }],
		timestamp: start - 100,
	};
	const replyMsg = {
		role: "assistant",
		content: [{ type: "text", text: "Layout ok." }],
		timestamp: start,
		stopReason: "stop",
		provider: "provimux",
		model: "gpt-6",
		api: "openai-responses",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 100_000,
			cacheWrite: 0,
			cacheWrite1h: 0,
			totalTokens: 100_120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const branch: SessionEntry[] = [];
	const statuses: string[] = [];
	let sends = 0;
	let summariesSent = 0;
	const ctx: any = {
		hasUI: opts.hasUI ?? true,
		mode: opts.hasUI === false ? "rpc" : "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 100_100 }),
		ui: {
			setStatus: (k: string, s: string) => {
				if (k === "cache-keeper") statuses.push(s);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			appendUsage: () => {},
		},
		compact: () => {},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getAvailable: () => [model],
			streamSimple: (_m: Model<Api>, _c: unknown, options: any) => {
				const isSummary = options.maxTokens !== 1;
				const p = (async () => {
					const payload = {
						model: "gpt-6",
						max_output_tokens: options.maxTokens,
						input: isSummary
							? [
									{ role: "user", content: "Explain module layout." },
									{ role: "assistant", content: "Layout ok." },
									{ role: "user", content: "Summarize." },
								]
							: [{ role: "user", content: "Explain module layout." }],
					};
					options.onPayload?.(payload);
					const prevFetch = globalThis.fetch;
					globalThis.fetch = (async () => {
						if (isSummary) {
							summariesSent += 1;
							opts.onSummary?.(bridge, sessionId);
						} else {
							sends += 1;
							opts.onRefresh(bridge, sessionId);
						}
						return new Response("{}");
					}) as typeof fetch;
					try {
						await options.fetch?.("http://127.0.0.1:19111/v1/responses", { method: "POST" });
					} finally {
						globalThis.fetch = prevFetch;
					}
					return {
						role: "assistant",
						content: [{ type: "text", text: isSummary ? "Summary text." : "." }],
						api: "openai-responses",
						provider: "provimux",
						model: "gpt-6",
						timestamp: Date.now(),
						stopReason: "stop",
						usage: {
							input: 40,
							output: 1,
							cacheRead: 100_000,
							cacheWrite: 0,
							cacheWrite1h: 0,
							totalTokens: 100_041,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				})();
				return { result: () => p };
			},
		},
	};
	const emit = (ev: string, payload: unknown = {}) => handlers.get(ev)?.(payload, ctx);
	const flush = () => new Promise<void>((r) => setImmediate(r));
	const until = async (sec: number) => {
		while ((Date.now() - start) / 1000 < sec) {
			mock.timers.tick(5_000);
			await flush();
			await flush();
		}
	};
	const tryCompact = () =>
		emit("session_before_compact", {
			preparation: {
				messagesToSummarize: [userMsg, replyMsg],
				turnPrefixMessages: [],
				firstKeptEntryId: "a1",
				tokensBefore: 100_100,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				previousSummary: undefined,
			},
			branchEntries: [...branch],
			signal: new AbortController().signal,
		});

	emit("session_start");
	emit("agent_start");
	emit("context_with_system", { messages: [userMsg] });
	emit("before_provider_request", {
		payload: {
			model: "gpt-6",
			max_output_tokens: 32_000,
			input: [{ role: "user", content: "Explain module layout." }],
		},
	});
	mock.timers.setTime(start);
	bridge.emitAttributed({
		modelId: "gpt-6",
		account: acctA,
		entry: entryA,
		api: "responses",
		registeredApi: "openai-responses",
		sessionId,
	});
	emit("message_end", { message: replyMsg });
	branch.push({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date(start - 100).toISOString(),
		message: userMsg,
	} as SessionEntry);
	branch.push({
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(start).toISOString(),
		message: replyMsg,
	} as SessionEntry);
	emit("agent_settled", { aborted: false });

	let compact1: unknown;
	let compact2: unknown;
	if (opts.compactFirst) {
		compact1 = await tryCompact();
		await flush();
		compact2 = await tryCompact();
		await until(opts.untilSec ?? 600);
	} else {
		await until(opts.untilSec ?? 600);
		compact1 = await tryCompact();
		await commands.get("cache-keeper-warm")?.("", ctx);
		await until((opts.untilSec ?? 600) + 320);
	}
	const traces = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	emit("session_shutdown");
	return {
		sends,
		summariesSent,
		statuses,
		traces,
		appended,
		compact1,
		compact2,
		bridge,
		acctA,
		acctB,
		entryA,
		entryB,
	};
}

test("F-1 attributed keeper_paid failover (A -> B) halts after 1 refresh, books cost at B, warns footer, blocks compaction", async (t) => {
	const res = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		onRefresh: (bridge, sessionId) => {
			assert.equal(
				bridge.emitKeeperOutcome({
					kind: "attributed",
					modelId: "gpt-6",
					account: "a.bbbbbbbbbbbbbbbbbbbb",
					entry: "openrouter/openai/gpt-6" as R.Ref,
					sessionId,
				}),
				1,
			);
		},
	});
	assert.equal(res.sends, 1, "at most one refresh on fallback");
	assert.equal(res.summariesSent, 0, "compaction blocked after fallback refresh");
	assert.equal(res.compact1, undefined, "compaction returns undefined (halted)");
	const warm = res.traces.find((r) => r.event === "warm" && r.usage);
	assert.ok(warm, "refresh trace recorded");
	assert.equal(warm.usage.costUnknown, undefined);
	assert.ok(Math.abs(warm.usage.cost - 0.10045) < 1e-9, `expected B rate 0.10045, got ${warm.usage.cost}`);
	assert.ok(
		res.statuses.some((s) => s.includes("⚠ answered by")),
		"footer warns on fallback",
	);
	const persisted = res.appended.find((a) => a.customType === ANSWER_ROUTE_TYPE);
	assert.equal((persisted?.data as { upstreams?: Array<{ account?: string }> })?.upstreams?.[0]?.account, res.acctA);
});

test("F-1 unattributed keeper_paid fails closed on every reason (refresh + summary) and missing outcome when supported", async (t) => {
	const reasons: UnattributedReason[] = ["no_receipt", "invalid_receipt", "uncorrelated", "protocol_unnegotiated"];
	for (const reason of reasons) {
		const res = await runResponsesKeeperScenario(t, {
			keeperOutcomesSupported: true,
			onRefresh: (bridge, sessionId) => {
				assert.equal(bridge.emitKeeperOutcome({ kind: "unattributed", modelId: "gpt-6", reason, sessionId }), 1);
			},
		});
		assert.equal(res.sends, 1, `${reason}: repeat refresh blocked even with 99.96% cacheRead`);
		assert.equal(res.summariesSent, 0, `${reason}: subsequent compaction blocked`);
		assert.equal(res.compact1, undefined, `${reason}: compaction returns undefined (halted)`);
		const warmFailed = res.traces.find((r) => r.event === "warm" && r.action === "failed");
		assert.ok(warmFailed, `${reason}: refresh traced as failed`);
		assert.match(String(warmFailed.reason), new RegExp(reason));
		assert.equal(warmFailed.usage?.costUnknown, true, `${reason}: cost booked as unknown (null), not stale A`);
		assert.equal(warmFailed.budget?.spent, null, `${reason}: spending.unknown renders budget.spent as null`);
		const compactRefused = res.traces.find(
			(r) => r.event === "compact" && r.outcome === "fallback" && String(r.reason).includes(reason),
		);
		assert.ok(compactRefused, `${reason}: compaction halted due to paidHalted`);
		const persisted = res.appended.find((a) => a.customType === ANSWER_ROUTE_TYPE);
		assert.equal(
			(persisted?.data as { upstreams?: Array<{ account?: string }> })?.upstreams?.[0]?.account,
			res.acctA,
		);
	}

	// Missing onOutcome when keeperOutcomesSupported === true also fails closed (`no_outcome`).
	const missing = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		onRefresh: () => {},
	});
	assert.equal(missing.sends, 1, "missing outcome blocks repeat refresh");
	assert.equal(missing.summariesSent, 0, "missing outcome blocks subsequent compaction");
	const missingTrace = missing.traces.find((r) => r.event === "warm" && r.action === "failed");
	assert.ok(missingTrace && String(missingTrace.reason).includes("no_outcome"));
	assert.equal(missingTrace.usage?.costUnknown, true);

	// Unattributed compaction fails closed: unknown cost, repeat compaction + refresh blocked.
	const comp = await runResponsesKeeperScenario(t, {
		keeperOutcomesSupported: true,
		compactFirst: true,
		onRefresh: () => {},
		onSummary: (bridge, sessionId) => {
			assert.equal(
				bridge.emitKeeperOutcome({ kind: "unattributed", modelId: "gpt-6", reason: "no_receipt", sessionId }),
				1,
			);
		},
	});
	assert.equal(comp.summariesSent, 1, "at most one unattributed summary");
	assert.equal(comp.compact2, undefined, "repeat summary blocked");
	assert.equal(comp.sends, 0, "refresh after unattributed summary blocked");
	const compTrace = comp.traces.find((r) => r.event === "compact" && r.response?.usage);
	assert.equal(compTrace?.response?.usage?.costUnknown, true);
});

test("F-1 mixed-version legacy pi-provimux (keeperOutcomesSupported absent/false) does not falsely halt", async (t) => {
	for (const cap of [undefined, false] as const) {
		const res = await runResponsesKeeperScenario(t, {
			...(cap !== undefined ? { keeperOutcomesSupported: cap } : {}),
			untilSec: 650,
			onRefresh: () => {},
		});
		assert.ok(res.sends >= 2, `cap=${String(cap)}: legacy gateway continues refreshing cleanly (got ${res.sends})`);
		assert.equal(
			res.traces.some((r) => r.event === "warm" && r.action === "failed"),
			false,
		);
	}
});

test("Follow-up cleanups: headless syncKeeperActive, session_tree clears answeredBy/paidOutcomes, and namedAnswers preserves prior write_tokens", async (t) => {
	// Headless (hasUI: false) still updates warmGuard.setKeeperActive immediately.
	const headless = await runResponsesKeeperScenario(t, {
		hasUI: false,
		keeperOutcomesSupported: false,
		untilSec: 30,
		onRefresh: () => {},
	});
	assert.ok(
		headless.bridge.keeperActiveHistory.includes(true),
		"headless showData sets keeperActive=true while idle period is owned",
	);
	assert.equal(headless.bridge.keeperActiveHistory.at(-1), false, "shutdown releases keeperActive");

	// session_tree clears answeredBy/paidOutcomes; early onConfirmedTurnOutcome does not clobber prior turn's namedAnswers.
	const dir = withTempDir(t, "pck-cleanups-");
	const bus = makeBus();
	const entry = "anthropic/claude-fable-5-2" as R.Ref;
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19112",
		catalog: catalogOf([
			summary(entry, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		]),
		routes: {
			"claude-5": {
				modelId: "claude-5",
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [mkAccount("a.11111111111111111111", 10, "apikey", entry)],
			},
		},
	});
	t.after(() => bridge.dispose());
	const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
	const appended: Array<{ customType: string; data: any }> = [];
	createCacheKeeperExtension({ agentDir: dir })({
		events: bus,
		on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => handlers.set(ev, fn),
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		getThinkingLevel: () => "off",
	} as never);
	const model: Model<Api> = {
		id: "claude-5",
		name: "C5",
		api: "anthropic-messages",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:19112",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	};
	const statuses: string[] = [];
	const branch: SessionEntry[] = [];
	const ctx: any = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		ui: {
			setStatus: (k: string, s: string) => {
				if (k === "cache-keeper") statuses.push(s);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "s-clean",
			getSessionFile: () => undefined,
		},
		compact: () => {},
		modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined, getAvailable: () => [model] },
	};
	handlers.get("session_start")?.({}, ctx);
	const t1 = {
		role: "assistant",
		content: [{ type: "text", text: "1" }],
		timestamp: 5000,
		stopReason: "stop",
		provider: "provimux",
		model: "claude-5",
		api: "anthropic-messages",
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 100,
			cacheWrite1h: 100,
			totalTokens: 111,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	bridge.emitAttributed({
		modelId: "claude-5",
		account: "a.11111111111111111111",
		entry,
		writeTokens: { "5m": 0, "1h": 100 },
		billingMode: "usage_credits",
		sessionId: "s-clean",
	});
	branch.push({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(5000).toISOString(),
		message: t1,
	} as SessionEntry);
	handlers.get("message_end")?.({ message: t1 }, ctx);
	// Turn 2's confirmed outcome arrives BEFORE turn 2's message_end while branch still ends at t1 (timestamp 5000).
	bridge.emitAttributed({
		modelId: "claude-5",
		account: "a.22222222222222222222",
		entry,
		writeTokens: { "5m": 50, "1h": 0 },
		billingMode: "included",
		sessionId: "s-clean",
	});
	// Persisting at agent_settled must keep turn 1's entry (not turn 2's early outcome).
	handlers.get("agent_settled")?.({ aborted: false }, ctx);
	const persistedT1 = appended.filter((e) => e.customType === ANSWER_ROUTE_TYPE && e.data?.at === 5000);
	assert.equal(persistedT1.length, 1);
	assert.equal(persistedT1[0]!.data.upstreams[0].account, "a.11111111111111111111");
	assert.equal(persistedT1[0]!.data.billingMode, "usage_credits");
	// Before session_tree, transient answeredBy reflects unlisted a.2222...; session_tree clears it cleanly.
	assert.ok(
		statuses.some((s) => s.includes("⚠ answered by")),
		"fallback warning shown before session_tree",
	);
	branch.length = 0;
	statuses.length = 0;
	handlers.get("session_tree")?.({}, ctx);
	assert.equal(statuses.at(-1)?.includes("⚠ answered by"), false, "session_tree clears transient answeredBy");
	handlers.get("session_shutdown")?.({}, ctx);
});
