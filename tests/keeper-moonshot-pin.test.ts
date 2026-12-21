import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock, type TestContext } from "node:test";
import type { GatewayAccountView, ModelRouteView } from "../bridge-contract.ts";
import { checkGuardedEligibility, PROVIMUX_STREAM_API } from "../keeper-pin.ts";
import type { AccountForecast, Ref } from "../readings/index.ts";
import type { FixtureReading } from "./data-fixture.ts";
import * as h from "./keep-warm-harness.ts";

const readings = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")).providers.find(
	(p: { provider: string }) => p.provider === "moonshotai",
).readings as FixtureReading[];
const marker = h.PMX_ACCOUNT;
const api = PROVIMUX_STREAM_API;
const operation = "chat-completions";
const host = "api.moonshot.ai";
const defaultId = "kimi-k3.1-pro";

interface Scenario {
	id?: string;
	account?: Partial<GatewayAccountView>;
	forecast?: Partial<AccountForecast>;
	entry?: Ref;
	pooled?: boolean;
	noOutcomes?: boolean;
	noPin?: boolean;
	long?: "setting" | "environment";
	noChatReading?: boolean;
	ordinaryApi?: string;
	ordinaryBilling?: string;
	paidApi?: string;
	paidBilling?: string;
	omitReceipt?: boolean;
	ordinaryBody?: Record<string, unknown>;
	wireBody?: Record<string, unknown>;
	beforeFetch?: (run: ReturnType<typeof h.harness>, route: ModelRouteView) => void;
}

function listed(id: string, entry: Ref, s: Scenario): ModelRouteView {
	const account: GatewayAccountView = {
		provider: "my-configured-name",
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
			...s.forecast,
		},
		...s.account,
	};
	return {
		modelId: id,
		registeredApi: api,
		ownedBy: null,
		accounts: s.pooled
			? [account, { ...account, forecast: { ...account.forecast!, account: h.PMX_OTHER } }]
			: [account],
	};
}

async function refresh(t: TestContext, s: Scenario = {}) {
	h.clock();
	h.fresh({
		compactBeforeExpiry: false,
		cacheRetention: s.long === "environment" ? undefined : s.long ? "long" : "short",
	});
	const id = s.id ?? defaultId;
	const entry: Ref = s.entry ?? `moonshotai/${id}`;
	const route = listed(id, entry, s);
	const reading = readings.find((r) => r.model === id)!;
	h.useGateway(t, {
		readings: [{ ...reading, provider: entry.split("/")[0]!, ...(s.noChatReading ? { apis: ["responses"] } : {}) }],
		keeperPinFormats: s.noPin ? [] : ["responses"],
		keeperOutcomesSupported: !s.noOutcomes,
		keeperFetchSupportedApis: [api],
		report: {
			model: id,
			api: s.ordinaryApi ?? operation,
			upstreams: [{ account: marker, entry, billingMode: s.ordinaryBilling ?? null }],
		},
		routes: { [id]: route },
	});
	const sent = {
		model: id,
		store: false,
		stream: true,
		instructions: "s",
		input: [{ role: "user", content: "hi" }],
		prompt_cache_key: "s1",
		max_output_tokens: 32_000,
		...s.ordinaryBody,
	};
	const wire: h.WireRequest[] = [];
	const run = h.harness({
		model: { provider: "provimux", id, api },
		started: true,
		ui: !!s.long,
		sent,
		registered: { api, streamSimple: () => undefined },
		stream: (options) => ({
			result: async () => {
				const payload = await options.onPayload({ ...sent, max_output_tokens: 16 });
				s.beforeFetch?.(run, route);
				await h.viaCaller(options.fetch as typeof fetch, async (url, init) => {
					wire.push({
						url: String(url),
						headers: new Headers(init?.headers),
						body: JSON.parse(String(init?.body)),
					});
					if (!s.omitReceipt)
						run.gateway!.emitKeeperOutcome({
							modelId: id,
							account: marker,
							entry,
							billingMode: s.paidBilling ?? null,
							api: s.paidApi ?? operation,
							usage: { input: 2, output: 1, cacheRead: 600_000 },
						});
					return new Response("{}");
				})(`${h.GATEWAY_ORIGIN}/backend-api/codex/responses`, {
					method: "POST",
					headers: { "x-provimux-protocol": "3", "x-client-request-id": "s1", "session-id": "s1" },
					body: JSON.stringify({ ...(payload as object), ...s.wireBody }),
				});
				return { stopReason: "stop", content: [], usage: run.usage() };
			},
		}),
	});
	run.emit("agent_settled");
	const footer = run.statuses.at(-1)?.text;
	const status = s.long ? await run.command("cache-keeper") : undefined;
	await run.idle(s.long ? h.HOUR : 305_000);
	const traces = h.traces();
	mock.timers.reset();
	return { wire, traces, firstPayload: run.firstPayload, footer, status, registered: run.gateway!.registeredFetches };
}

test("a single native Moonshot listing previews Chat Completions without authorizing a send", () => {
	const model = { provider: "provimux", id: defaultId, api };
	const entry = `moonshotai/${defaultId}` as const;
	const preview = (scenario: Scenario) =>
		checkGuardedEligibility(
			model,
			{
				providerId: () => model.provider,
				getCapabilities: () => ({
					protocol: { supported: true, version: 3 },
					keeperPinFormats: ["responses"],
					keeperFetchSupportedApis: [api],
					keeperOutcomesSupported: true,
					keeperResponsesUrl: h.KEEPER_RESPONSES_URL,
					keeperMessagesUrl: null,
					endpoints: null,
					rebindPending: false,
					sessionRouteSupported: true,
					getAuthHeaders: () => null,
				}),
				getModelRoute: () => listed(defaultId, entry, scenario),
			},
			undefined,
		);
	for (const scenario of [{}, { account: { provider: "gemini" } }]) {
		const pin = preview(scenario);
		assert.ok(pin.mode === "guarded_responses" && !pin.ok);
		assert.deepEqual(pin.preview, { entry, operation });
	}
	for (const scenario of [{ pooled: true }, { account: { host: "openrouter.ai" } }, { forecast: { adds: null } }]) {
		const pin = preview(scenario);
		assert.ok(pin.mode === "guarded_responses" && !pin.ok);
		assert.equal(pin.preview, undefined);
	}
});

test("Moonshot API keys keep the implicit five-minute cache on the pinned Responses wire", async (t) => {
	for (const id of ["kimi-k3", defaultId, "kimi-k3.1-pro-highspeed"]) {
		const out = await refresh(
			t,
			id === defaultId ? { id, account: { provider: "gemini" }, wireBody: { n: 1 } } : { id },
		);
		assert.equal(out.wire.length, 1, JSON.stringify(out.traces));
		const request = out.wire[0]!;
		assert.equal(request.url, h.KEEPER_RESPONSES_URL);
		assert.equal(request.headers.get("x-provimux-keeper-pin"), `${marker}; entry="moonshotai/${id}"`);
		assert.equal(request.headers.get("session-id"), "s1");
		assert.equal(request.headers.get("x-client-request-id"), "s1");
		assert.equal(request.headers.get("x-provimux-protocol"), "3");
		assert.equal(request.body.prompt_cache_key, "s1");
		assert.equal(request.body.model, id);
		for (const key of ["prompt_cache_options", "prompt_cache_retention", "cache_control", "service_tier"])
			assert.ok(!Object.hasOwn(request.body, key));
		assert.deepEqual(
			out.registered.map((r) => [r.mode, r.active]),
			[["guarded_responses", false]],
		);
		const warm = out.traces.find((r) => r.action === "warm");
		assert.equal(warm?.verdict, "hit", JSON.stringify(out.traces));
		assert.equal(warm.lifetimeSeconds, 300);
		assert.equal(warm.billing, "per_use");
	}
});

test("long retention leaves Moonshot turns implicit, shows five minutes and refuses refreshes", async (t) => {
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	for (const long of ["setting", "environment"] as const) {
		process.env.PI_CACHE_RETENTION = long === "environment" ? "long" : "short";
		const out = await refresh(t, { long });
		assert.ok(out.firstPayload && typeof out.firstPayload === "object");
		assert.ok(!Object.hasOwn(out.firstPayload, "prompt_cache_options"));
		assert.match(out.footer ?? "", /^cache warm · 5m left/);
		assert.match(out.status ?? "", /cache: 5m left \(lifetime 5 min/);
		assert.match(out.status ?? "", /cache write \$2 /);
		assert.match(out.status ?? "", /Moonshot keeper pins require/);
		assert.equal(out.wire.length, 0);
		assert.equal(out.registered.length, 0);
	}
});

test("caller-supplied retention on Moonshot survives unchanged and blocks refreshes", async (t) => {
	const prompt_cache_options = { mode: "implicit", ttl: "5m" };
	const out = await refresh(t, { long: "setting", ordinaryBody: { prompt_cache_options } });
	assert.ok(out.firstPayload && typeof out.firstPayload === "object" && "prompt_cache_options" in out.firstPayload);
	assert.deepEqual(out.firstPayload.prompt_cache_options, prompt_cache_options);
	assert.equal(out.wire.length, 0);
	assert.equal(out.registered.length, 0);
});

test("Moonshot requires a single native API key, advertised pin, Chat Completions reading and ordinary receipt", async (t) => {
	const cases: Scenario[] = [
		...["api.moonshot.cn", "api.kimi.com", "openrouter.ai", "relay.example", "api.moonshot.ai:443", null].map(
			(host) => ({ account: { provider: "moonshotai", host } }),
		),
		{ account: { kind: "oauth" } },
		{ account: { keeperPin: ["messages"] } },
		{ noPin: true },
		{ noOutcomes: true },
		{ entry: "openrouter/kimi-k3.1-pro" },
		{ account: { host: "openrouter.ai" }, entry: "openrouter/kimi-k3.1-pro" },
		{ forecast: { expected: null } },
		{ forecast: { adds: null } },
		{ forecast: { adds: { "cache.retention": "5m" } } },
		{ forecast: { billing_mode: "included" } },
		{ pooled: true },
		{ noChatReading: true },
		{ ordinaryApi: "responses" },
		{ ordinaryBilling: "per_use" },
		{ ordinaryBody: { prompt_cache_options: { mode: "implicit", ttl: "1h" } } },
		{ ordinaryBody: { prompt_cache_options: { mode: "implicit", ttl: "5m" } } },
		{ ordinaryBody: { service_tier: "auto" } },
		{ ordinaryBody: { prompt_cache_options: { mode: "implicit" } } },
	];
	for (const scenario of cases) {
		const out = await refresh(t, scenario);
		assert.equal(out.wire.length, 0, JSON.stringify(scenario));
		assert.equal(out.registered.length, 0, JSON.stringify(scenario));
	}
});

test("changes after quote approval refuse the Moonshot refresh before any fetch", async (t) => {
	for (const wireBody of [
		{ prompt_cache_options: { mode: "implicit", ttl: "5m" } },
		{ prompt_cache_options: { ttl: "1h" } },
		{ prompt_cache_retention: "24h" },
		{ cache_control: null },
		{ input: [{ content: [{ cache_control: { type: "ephemeral" } }] }] },
		{ input: [{ type: "compaction_trigger" }] },
		{ input: [{ type: "compaction" }] },
		{ previous_response_id: "old" },
		{ service_tier: null },
		{ n: 2 },
	]) {
		const out = await refresh(t, { wireBody });
		assert.equal(out.wire.length, 0, JSON.stringify(wireBody));
		assert.deepEqual(
			out.registered.map((r) => r.active),
			[false],
		);
	}
	for (const change of ["host", "api", "billing"]) {
		const out = await refresh(t, {
			beforeFetch(run, route) {
				if (change === "host") {
					run.gateway!.setRoutes({
						[route.modelId]: { ...route, accounts: [{ ...route.accounts[0]!, host: "relay.example" }] },
					});
				} else {
					run.gateway!.emitAttributed({
						modelId: route.modelId,
						account: marker,
						entry: route.accounts[0]!.forecast!.expected,
						api: change === "api" ? "responses" : operation,
						billingMode: change === "billing" ? "included" : null,
					});
				}
			},
		});
		assert.equal(out.wire.length, 0, change);
		assert.deepEqual(
			out.registered.map((r) => r.active),
			[false],
		);
	}
});

test("a missing or mismatched Moonshot settlement receipt never counts as a hit", async (t) => {
	for (const [scenario, reason] of [
		[{ paidApi: "responses" }, /receipt.*Chat Completions/],
		[{ paidBilling: "included" }, /receipt billing mode/],
		[{ omitReceipt: true }, /receipt/],
	] as const) {
		const out = await refresh(t, scenario);
		assert.equal(out.wire.length, 1);
		assert.ok(!out.traces.some((r) => r.verdict === "hit"));
		assert.match(JSON.stringify(out.traces), reason);
	}
});
