import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock, type TestContext } from "node:test";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { GatewayAccountView, ModelRouteView } from "../src/bridge-contract.ts";
import { REFUSED } from "../src/dispatch.ts";
import { PROVIMUX_STREAM_API } from "../src/keeper-pin.ts";
import { checkGuardedEligibility } from "../src/keeper-pin-eligibility.ts";
import { RouteReader } from "../src/route-reader.ts";
import { operationOf } from "../src/shown.ts";
import { catalogOf, type FixtureReading } from "./data-fixture.ts";
import * as h from "./keep-warm-harness.ts";

const google = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")).providers.find(
	(p: { provider: string }) => p.provider === "google",
).readings as FixtureReading[];
const flash = google.find((r) => r.model === "gemini-3.8-flash")!;
const marker = "a.gggggggggggggggggggg";
const host = "generativelanguage.googleapis.com";
const api = PROVIMUX_STREAM_API;
const prefix = [{ role: "user", content: "hi" }];
interface Scenario {
	noOutcomes?: boolean;
	idle?: boolean;
	reading?: FixtureReading;
	account?: Partial<GatewayAccountView>;
	pooled?: boolean;
	ordinaryApi?: string;
	paidApi?: string;
	unproved?: boolean;
	beforeFetch?: (run: ReturnType<typeof h.harness>, route: ModelRouteView) => void;
}

function listedRoute(id: string, s: Scenario): ModelRouteView {
	const entry = `google/${id}` as const;
	const account: GatewayAccountView = {
		provider: "gemini",
		kind: "apikey",
		priority: -16,
		host,
		keeperPin: ["responses"],
		forecast: {
			gateway_protocol: 3,
			account: marker,
			model: id,
			answered: [],
			expected: entry,
			adds: {},
			billing_mode: null,
		},
		...s.account,
	};
	return {
		modelId: id,
		registeredApi: api,
		ownedBy: "google",
		accounts: s.pooled
			? [account, { ...account, forecast: { ...account.forecast!, account: h.PMX_OTHER } }]
			: [account],
	};
}

async function manual(t: TestContext, s: Scenario = {}) {
	h.clock();
	h.fresh({ keepWarmMinutes: s.idle ? 60 : 0, compactBeforeExpiry: !!s.idle, minContextTokens: 40_000 });
	const reading = s.reading ?? flash;
	const id = reading.model;
	const entry = `google/${id}` as const;
	const route = listedRoute(id, s);
	h.useGateway(t, {
		readings: [{ ...reading, provider: "google" }],
		keeperPinFormats: ["responses"],
		keeperOutcomesSupported: !s.noOutcomes,
		keeperFetchSupportedApis: s.unproved ? [] : [api],
		report: {
			model: id,
			api: s.ordinaryApi ?? "generate-content",
			upstreams: [{ account: marker, entry, billingMode: null }],
		},
		routes: { [id]: route },
	});
	const sent = {
		model: id,
		stream: true,
		store: false,
		instructions: "s",
		input: prefix,
		prompt_cache_key: "s1",
		max_output_tokens: 32_000,
	};
	const wire: h.WireRequest[] = [];
	const run = h.harness({
		model: { provider: "provimux", id, api },
		sent,
		registered: { api, streamSimple: () => undefined },
		cached: 80_000,
		stream: (options) => ({
			result: async () => {
				const payload = await options.onPayload({
					...sent,
					input: [...prefix, { role: "user", content: "Summarize." }],
					max_output_tokens: options.maxTokens,
				});
				s.beforeFetch?.(run, route);
				await h.viaCaller(options.fetch as typeof fetch, async (url, init) => {
					wire.push({
						url: String(url),
						headers: new Headers(init?.headers),
						body: JSON.parse(String(init?.body)),
					});
					run.gateway!.emitKeeperOutcome({
						modelId: id,
						account: marker,
						entry,
						billingMode: null,
						api: s.paidApi ?? "generate-content",
						usage: { input: 2, output: 1, cacheRead: 80_000 },
					});
					return new Response("{}");
				})(`${h.GATEWAY_ORIGIN}/backend-api/codex/responses`, {
					method: "POST",
					headers: { "x-provimux-protocol": "3", "x-client-request-id": "s1", "session-id": "s1" },
					body: JSON.stringify(payload),
				});
				return { stopReason: "stop", content: [{ type: "text", text: "Summary" }], usage: run.usage() };
			},
		}),
	});
	run.emit("agent_settled");
	if (s.idle) await run.idle(h.HOUR);
	const status = await run.command("cache-keeper");
	const result = await run.emit("session_before_compact", {
		reason: "manual",
		branchEntries: [...run.branch],
		signal: new AbortController().signal,
		preparation: {
			tokensBefore: 80_000,
			firstKeptEntryId: "u",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
	});
	const record = h.allTraces().find((r) => r.event === "compact");
	mock.timers.reset();
	return { result, status, wire, record, compacts: run.state.compacts, registered: run.gateway!.registeredFetches };
}

test("a native Gemini summary priced on GenerateContent keeps the Responses prefix, limit, permit and receipt", async (t) => {
	const readings = google.filter(
		(r) => r.apis?.includes("generate-content") && r.price?.text?.some((row) => row.value?.cache_read != null),
	);
	assert.ok(readings.length >= 14);
	for (const reading of readings) {
		const out = await manual(t, { reading });
		assert.equal(out.record?.outcome, "cached", JSON.stringify(out.record));
		assert.match(out.status, /next compaction: from the cache/);
		assert.equal(out.record.cache.lifetimeSeconds, undefined);
		assert.ok(out.record.response.usage.cost > 0);
		assert.equal(out.wire.length, 1, reading.model);
		const request = out.wire[0]!;
		assert.equal(request.url, h.KEEPER_RESPONSES_URL);
		assert.equal(request.headers.get("x-provimux-keeper-pin"), `${marker}; entry="google/${reading.model}"`);
		assert.deepEqual((request.body.input as unknown[]).slice(0, 1), prefix);
		assert.ok(Number(request.body.max_output_tokens) >= 16_000);
		assert.equal(request.body.contents, undefined);
		assert.deepEqual(
			out.registered.map((r) => [r.mode, r.active]),
			[["guarded_responses", false]],
		);
	}
});

test("no Gemini transformation on an unproved account, operation, provider, bridge, host or pool", async (t) => {
	const cases: Scenario[] = [
		{ account: { provider: "gemini-interactions" } },
		{ account: { provider: "google-ai-ultra", kind: "oauth" } },
		{ account: { provider: "vertex" } },
		{ account: { host: "relay.example" } },
		{ account: { kind: "oauth" } },
		{ account: { keeperPin: [] } },
		{ pooled: true },
		{ unproved: true },
		{ noOutcomes: true },
		{ ordinaryApi: "interactions" },
		...google.filter((r) => r.model.startsWith("deep-research")).map((reading) => ({ reading })),
	];
	for (const s of cases) {
		const out = await manual(t, s);
		assert.equal(out.wire.length, 0, JSON.stringify(s));
		assert.equal(out.registered.length, 0);
		if (s.reading) assert.match(out.record.reason, new RegExp(`${REFUSED.operationMismatch} generate-content`));
	}
});

test("changing account, alias, or host after preview invalidates the approved summary before it leaves", async (t) => {
	for (const change of ["account", "alias", "host"]) {
		const out = await manual(t, {
			beforeFetch(run, route) {
				const account = route.accounts[0]!;
				const forecast = { ...account.forecast! };
				if (change === "alias") forecast.expected = "google/another";
				if (change === "account") {
					forecast.account = h.PMX_OTHER;
					run.gateway!.emitAttributed({
						modelId: route.modelId,
						account: h.PMX_OTHER,
						entry: forecast.expected,
						api: "generate-content",
					});
				}
				run.gateway!.setRoutes({
					[route.modelId]: {
						...route,
						accounts: [{ ...account, forecast, host: change === "host" ? "relay.example" : host }],
					},
				});
			},
		});
		assert.equal(out.wire.length, 0, change);
		assert.deepEqual(
			out.registered.map((r) => r.active),
			[false],
			change,
		);
	}
	const wrong = await manual(t, { paidApi: "interactions" });
	assert.equal(wrong.wire.length, 1);
	assert.match(wrong.record.reason, /receipt.*GenerateContent/);
});

test("the native default endpoint uses GenerateContent tiers, lifetime and ledger rates even when Responses rules differ", async (t) => {
	const card = { input: 2, output: 8, cache_read: 0.2, cache_write: { "*": 2 } };
	const reading = h.summary(`google/${flash.model}`, {
		window: 1_000_000,
		maxOutput: 65_536,
		apis: ["generate-content", "interactions"],
		textRates: [
			{ when: { api: "responses", context_tokens_gt: 80_000 }, value: null },
			{ when: { api: "generate-content" }, value: card },
		],
		short: 300,
		retention: null,
		regimes: [{ when: { api: "generate-content" }, value: "short" }],
	});
	const out = await manual(t, { reading, account: { host: null } });
	assert.equal(out.record.outcome, "cached", JSON.stringify(out.record));
	assert.equal(out.record.cache.lifetimeSeconds, 300);
	assert.ok(h.near(out.record.response.usage.cost, (80_000 * 0.2 + 2 * 2 + 8) / 1_000_000));
});

test("an unknown Gemini lifetime keeps refresh and expiry idle and leaves a manual summary available", async (t) => {
	const out = await manual(t, { idle: true });
	assert.equal(out.compacts, 0);
	assert.equal(out.record.trigger, "manual");
	assert.equal(out.record.outcome, "cached");
	assert.equal(out.wire.length, 1);
	assert.ok(Number(out.wire[0]?.body.max_output_tokens) >= 16_000);
});

test("before the first answer only an eligible Gemini listing previews GenerateContent prices and controls, never a permit", () => {
	const reading = h.summary(`google/${flash.model}`, {
		apis: ["generate-content", "interactions"],
		textRates: [
			{
				when: { api: "generate-content" },
				value: { input: 2, output: 8, cache_read: 0.2, cache_write: { "*": 2 } },
			},
		],
		short: 300,
		regimes: [{ when: { api: "generate-content" }, value: "short" }],
		retention: { options: [{ profile: "short", when: { api: "generate-content" }, settings: [] }] },
	});
	const model = { provider: "provimux", id: flash.model, api } as Model<Api>;
	let catalog = catalogOf([reading]);
	let route = listedRoute(model.id, {});
	const bridge = {
		providerId: () => model.provider,
		getCapabilities: () => ({
			protocol: { supported: true, version: 3 },
			keeperPinFormats: ["responses"],
			keeperFetchSupportedApis: [api],
			keeperOutcomesSupported: true,
			keeperResponsesUrl: h.KEEPER_RESPONSES_URL,
			rebindPending: false,
		}),
		getModelRoute: () => route,
		gatewayReadings: () => catalog,
		isUnconfirmed: () => false,
		isConnected: () => true,
		mismatch: () => undefined,
	};
	const routes = new RouteReader(
		{ config: { modelData: true }, profile: { start: { at: "2026-12-21T12:00:00Z" } } } as never,
		bridge as never,
	);
	for (const endpoint of [null, host]) {
		route = listedRoute(model.id, { account: { host: endpoint } });
		const preview = routes.readFor(model);
		assert.equal(operationOf(preview.route), "generate-content");
		assert.equal(preview.values.price.input, 2);
		assert.equal(preview.values.lifetime_s, 300);
		assert.equal(routes.wireFor(model, "short")?.profile, "short");
		const pin = checkGuardedEligibility(model, bridge as never, undefined);
		assert.ok(pin.mode === "guarded_responses" && !pin.ok && /no confirmed ordinary/.test(pin.reason));
	}
	for (const scenario of [{ account: { host: "relay.example" } }, { pooled: true }, { account: { keeperPin: [] } }]) {
		route = listedRoute(model.id, scenario);
		assert.equal(operationOf(routes.routeOf(model)), undefined);
		assert.equal(routes.wireFor(model, "short"), null);
	}
	route = listedRoute(model.id, {});
	catalog = catalogOf([{ ...reading, apis: ["interactions"] }]);
	assert.equal(operationOf(routes.routeOf(model)), undefined, "Interactions-only reading");
	assert.equal(routes.wireFor(model, "short"), null);
});
