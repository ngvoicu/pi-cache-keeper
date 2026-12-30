// OpenRouter through Provimux: the gateway translates a pinned Responses request to OpenRouter's Chat Completions.
// Keep-warm, /compact and compact before expiry through the whole extension, on published OpenRouter readings (explicit
// 5m and 30m writes; an implicit cache with no write rate and a Google model, on which only /compact is sent). Pi's own Codex adapter, which pi-provimux's stream copies,
// builds every body. Gemini and Moonshot, translated too, run through the same session. Offline: the fake bridge.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock, type TestContext } from "node:test";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import type { GatewayAccountView, ModelRouteView } from "../src/bridge-contract.ts";
import { OPENROUTER_PIN } from "../src/chat-pin.ts";
import { REFUSED } from "../src/dispatch.ts";
import { deriveResponsesPinCache, KEEPER_PIN_HEADER, PROVIMUX_STREAM_API } from "../src/keeper-pin.ts";
import type { AccountForecast, Ref } from "../readings/index.ts";
import type { FixtureReading } from "./data-fixture.ts";
import * as h from "./keep-warm-harness.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const published: FixtureReading[] = [
	...fixture("openrouter-entries.json").readings,
	...fixture("examples.json").providers.flatMap((p: { provider: string; readings: FixtureReading[] }) =>
		["google", "moonshotai", "openai"].includes(p.provider)
			? p.readings.map((reading) => ({ ...reading, provider: p.provider }))
			: [],
	),
];
const HAIKU = "openrouter/anthropic/claude-haiku-5.5";
const SOL = "openrouter/openai/gpt-6.2-sol";
const SOLAR = "openrouter/upstage/solar-mini-4-5";
const GEMINI = "openrouter/google/gemini-3.1-pro-preview";
const KIMI = "moonshotai/kimi-k3.1-pro";
const FLASH = "google/gemini-3.8-flash";
const SOL_DIRECT = "openai/gpt-6.2-sol";
/** What the default cache of each entry whose cache may time a request is relied on for. */
const TIMED = [
	{ entry: HAIKU, seconds: 300 },
	{ entry: SOL, seconds: 600 },
] as const;
/** No published write rate, and one of Google's: nothing is timed on their cache. */
const UNTIMED = [SOLAR, GEMINI] as const;

const api = PROVIMUX_STREAM_API;
const marker = h.PMX_ACCOUNT;
const CACHED = 50_000;
const JWT = `x.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }))}.x`;
const said = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const TOOLS = [
	// A tool can name an argument as OpenRouter's routing fields are named.
	{
		name: "pick",
		description: "Pick a route.",
		parameters: { type: "object", properties: { provider: {}, route: {} } },
	},
	{ name: "read", description: "Read a file.", parameters: { type: "object", properties: { path: {} } } },
];

type Feature = "warm" | "expiry" | "compact";
interface Scenario {
	entry?: Ref;
	feature?: Feature;
	/** Keep-warm and compact before expiry both on, whatever the feature exercised. */
	allOn?: true;
	account?: Partial<GatewayAccountView>;
	forecast?: Partial<AccountForecast>;
	pooled?: boolean;
	long?: "setting" | "environment";
	/** The first answer's effort (medium unless given; the last one's is high), and the level set after the last. */
	firstEffort?: string;
	levelAfter?: string;
	/** The ordinary answer's receipt, and the paid one's. */
	ordinary?: { api?: string; billingMode?: string };
	paid?: { api?: string; billingMode?: string; entry?: Ref; none?: true };
	/** Fields on the ordinary request, and on the paid one after Keeper approved it. */
	ordinaryBody?: Record<string, unknown>;
	wireBody?: Record<string, unknown>;
	beforeFetch?: (run: ReturnType<typeof h.harness>, route: ModelRouteView) => void;
}

/** The request Pi's Codex adapter builds from a call, stopped before any send. */
async function builtByPi(model: Record<string, unknown>, messages: unknown[], options: object) {
	let body: Record<string, unknown> | undefined;
	await codexStream(model as never, { messages } as never, {
		...options,
		apiKey: JWT,
		transport: "sse",
		onPayload: (payload: unknown) => {
			body = payload as Record<string, unknown>;
			throw new Error("built");
		},
	}).result();
	return body!;
}

const upstreamOf = (entry: string) => {
	if (entry.startsWith("google/"))
		return { host: "generativelanguage.googleapis.com", provider: "gemini", operation: "generate-content" };
	const host = entry.startsWith("moonshotai/") ? "api.moonshot.ai" : "openrouter.ai";
	return { host, provider: "my-configured-name", operation: "chat-completions" };
};

/** One ordinary answer, then an idle hour (keep-warm or compact before expiry) or a /compact. */
async function session(t: TestContext, s: Scenario = {}) {
	const entry: Ref = s.entry ?? HAIKU;
	const feature = s.feature ?? "warm";
	const upstream = upstreamOf(entry);
	const id = entry.slice(entry.indexOf("/") + 1);
	const reading = published.find((one) => `${one.provider}/${one.model}` === entry)!;
	h.clock();
	h.fresh({
		keepWarmMinutes: s.allOn || feature === "warm" ? 60 : 0,
		compactBeforeExpiry: s.allOn ?? feature === "expiry",
		minContextTokens: 40_000,
		cacheRetention: s.long === "environment" ? undefined : s.long ? "long" : "short",
	});
	const account: GatewayAccountView = {
		provider: upstream.provider,
		kind: "apikey",
		priority: 0,
		host: upstream.host,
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
	const other = { ...account, forecast: { ...account.forecast!, account: h.PMX_OTHER } };
	const route: ModelRouteView = {
		modelId: id,
		registeredApi: api,
		ownedBy: null,
		accounts: s.pooled ? [account, other] : [account],
	};
	h.useGateway(t, {
		readings: [reading],
		keeperPinFormats: ["responses"],
		keeperOutcomesSupported: true,
		keeperFetchSupportedApis: [api],
		report: {
			model: id,
			api: s.ordinary?.api ?? upstream.operation,
			upstreams: [{ account: marker, entry, billingMode: s.ordinary?.billingMode ?? null }],
		},
		routes: { [id]: route },
	});
	const model = {
		provider: "provimux",
		id,
		api,
		baseUrl: h.GATEWAY_ORIGIN,
		reasoning: true,
		input: ["text"],
		contextWindow: reading.limits!.input_window!.value,
		maxTokens: reading.limits!.max_output!.value,
		compat: { supportsMidConvoEffort: true },
	};
	// Answered at medium, then moved to high: Pi keeps the first effort in `reasoning` and adds a configuration_update.
	const answered = (effort: string) => ({
		role: "assistant",
		content: [{ type: "text", text: "Hello." }],
		provider: "provimux",
		api,
		model: id,
		providerThinkingLevel: effort,
		stopReason: "stop",
		usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
		timestamp: 0,
	});
	const system = { role: "system", content: "You are Pi.", toolsAdded: TOOLS, timestamp: 0 };
	const turn = [system, said("hi"), answered(s.firstEffort ?? "medium"), said("Go on.")];
	const ordinary = {
		...(await builtByPi(model, turn, { reasoning: "high", maxTokens: 32_000, sessionId: "s1" })),
		...s.ordinaryBody,
	};
	const wire: h.WireRequest[] = [];
	const sentAt: number[] = [];
	const run = h.harness({
		model,
		level: "high",
		started: true,
		// The retention setting is an interactive session's.
		ui: !!s.long,
		sent: ordinary,
		cached: CACHED,
		registered: { api, streamSimple: () => undefined },
		stream: (options) => ({
			result: async () => {
				const messages = options.maxTokens === 1 ? turn : [...turn, answered("high"), said("Summarize.")];
				const built = await builtByPi(model, messages, options);
				let payload: unknown;
				try {
					payload = await options.onPayload(built);
				} catch (error) {
					// As Pi's adapters answer when their payload hook throws.
					const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
					return { stopReason: "error", errorMessage: String(error), content: [], usage };
				}
				s.beforeFetch?.(run, route);
				await h.viaCaller(options.fetch as typeof fetch, async (url, init) => {
					sentAt.push(Date.now());
					wire.push({
						url: String(url),
						headers: new Headers(init?.headers),
						body: JSON.parse(String(init?.body)),
					});
					if (!s.paid?.none)
						run.gateway!.emitKeeperOutcome({
							modelId: id,
							account: marker,
							entry: s.paid?.entry ?? entry,
							billingMode: s.paid?.billingMode ?? null,
							api: s.paid?.api ?? upstream.operation,
							usage: { input: 2, output: 1, cacheRead: CACHED },
						});
					return new Response("{}");
				})(`${h.GATEWAY_ORIGIN}/backend-api/codex/responses`, {
					method: "POST",
					headers: { "x-provimux-protocol": "3", "x-client-request-id": "s1", "session-id": "s1" },
					body: JSON.stringify({ ...(payload as object), ...s.wireBody }),
				});
				return { stopReason: "stop", content: [{ type: "text", text: "Summary" }], usage: run.usage() };
			},
		}),
	});
	let compaction: unknown;
	const compact = () => {
		compaction = run.emit("session_before_compact", {
			reason: "manual",
			branchEntries: [...run.branch],
			signal: new AbortController().signal,
			preparation: {
				tokensBefore: CACHED,
				firstKeptEntryId: "u",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				isSplitTurn: false,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
		});
	};
	run.ctx.compact = compact;
	run.emit("agent_settled");
	if (s.levelAfter) run.thinkingLevel.value = s.levelAfter;
	const status = await run.command("cache-keeper");
	if (feature === "compact") compact();
	else await run.idle(feature === "warm" ? 700_000 : h.HOUR);
	await compaction;
	await h.flush();
	const traces = h.allTraces();
	run.emit("session_shutdown");
	mock.timers.reset();
	return {
		ordinary: JSON.parse(JSON.stringify(ordinary)) as Record<string, unknown>,
		firstPayload: run.firstPayload as Record<string, unknown>,
		status,
		wire,
		sentAt,
		traces,
		warms: traces.filter((r) => r.action === "warm"),
		record: traces.find((r) => r.event === "compact"),
		permits: run.gateway!.registeredFetches.map((r) => [r.mode, r.active]),
	};
}

/** The pin the gateway parses, on a body that states no lifetime and keeps the ordinary request's own fields. */
function assertPinned(out: Awaited<ReturnType<typeof session>>, entry: string) {
	for (const { url, headers, body } of out.wire) {
		assert.equal(url, h.KEEPER_RESPONSES_URL);
		assert.equal(headers.get(KEEPER_PIN_HEADER), `${marker}; entry="${entry}"`, "no cache term");
		assert.equal(headers.get("x-client-request-id"), "s1");
		assert.ok(OPENROUTER_PIN.pinnable(body), JSON.stringify(body));
		for (const field of ["model", "prompt_cache_key", "tools", "tool_choice", "reasoning"])
			assert.deepEqual(body[field], out.ordinary[field], field);
		const cached = out.ordinary.input as unknown[];
		const input = body.input as { type?: string }[];
		assert.deepEqual(input.slice(0, cached.length), cached, "the cached prefix");
		// The gateway folds the last one into the translated request's effort.
		assert.deepEqual(
			input.filter((item) => item.type === "configuration_update"),
			[{ type: "configuration_update", reasoning: { effort: "high" } }],
			"the session's effort, unchanged",
		);
	}
	assert.ok(out.permits.every(([mode, active]) => mode === "guarded_responses" && active === false));
}

test("OpenRouter is kept warm on its default lifetime where its entry publishes a cache write rate", async (t) => {
	for (const { entry, seconds } of TIMED) {
		const out = await session(t, { entry });
		const margin = Math.max(25, seconds * 0.05);
		const refreshes = Math.floor(700 / (seconds - margin));
		assert.equal(out.wire.length, refreshes, `${entry}: ${JSON.stringify(out.traces)}`);
		assertPinned(out, entry);
		assert.ok(out.wire.every(({ body }) => body.max_output_tokens === 16));
		for (const warm of out.warms)
			assert.deepEqual([warm.verdict, warm.lifetimeSeconds, warm.billing], ["hit", seconds, "per_use"], entry);
	}
});

test("without a published write rate, or on Google's models, OpenRouter is only compacted on request", async (t) => {
	for (const entry of UNTIMED) {
		for (const feature of ["warm", "expiry"] as const) {
			const out = await session(t, { entry, feature });
			assert.deepEqual([out.wire.length, out.permits.length, out.warms.length], [0, 0, 0], `${feature} ${entry}`);
			const said =
				feature === "warm"
					? `sends none for this model and leaves keeping it warm to Pi (${REFUSED.openRouterTimed})`
					: `but not on provimux/${entry.slice("openrouter/".length)}: ${REFUSED.openRouterTimed}, so`;
			assert.ok(out.status.includes(said), `${feature} ${entry}: ${out.status}`);
		}
		// The refusal is not a halt: with both timed features on, `/compact` still leaves in the same idle period.
		const out = await session(t, { entry, feature: "compact", allOn: true });
		assert.equal(out.record?.outcome, "cached", `${entry}: ${JSON.stringify(out.record)}`);
		assert.equal(out.wire.length, 1, entry);
		assertPinned(out, entry);
	}
});

test("an OpenRouter summary asks for tool_choice auto beside the tools and effort its cache was written with", async (t) => {
	for (const feature of ["compact", "expiry"] as const) {
		for (const { entry, seconds } of TIMED) {
			const out = await session(t, { entry, feature });
			const label = `${feature} ${entry}: ${JSON.stringify(out.record)}`;
			assert.equal(out.record?.outcome, "cached", label);
			assert.equal(out.record.request.toolChoiceNone, false, label);
			assert.equal(out.record.response.stamped, undefined);
			assert.equal(out.wire.length, 1, label);
			assertPinned(out, entry);
			const { body } = out.wire[0]!;
			assert.equal(body.tool_choice, "auto", label);
			assert.deepEqual(
				(body.tools as { name: string }[]).map((tool) => tool.name),
				["pick", "read"],
			);
			assert.ok(Number(body.max_output_tokens) >= 16_000);
			if (feature === "expiry") assert.deepEqual(out.sentAt, [1_000 + (seconds - 20) * 1000], label);
		}
	}
});

test("an OpenRouter summary is not sent once the thinking level differs from the last answer's", async (t) => {
	// The answered effort stands in `reasoning` alone, or in an update after a lower one.
	for (const feature of ["compact", "expiry"] as const)
		for (const firstEffort of ["high", "medium"])
			for (const levelAfter of ["high", "medium", "low", "off"]) {
				const out = await session(t, { feature, firstEffort, levelAfter });
				const label = `${feature} ${firstEffort} ${levelAfter}: ${JSON.stringify(out.record)}`;
				assert.deepEqual(out.permits, [["guarded_responses", false]], label);
				if (levelAfter === "high") {
					assert.equal(out.record?.outcome, "cached", label);
					assert.equal(out.wire.length, 1, label);
					continue;
				}
				assert.equal(out.wire.length, 0, label);
				// `/compact` is left to Pi's own compaction; one Keeper started is cancelled.
				assert.equal(out.record?.outcome, feature === "compact" ? "fallback" : "cancelled", label);
				assert.equal(out.record.reason, 'request field "reasoning.effort" differs', label);
				const rebuilt = levelAfter === "off" ? "none" : levelAfter;
				assert.deepEqual(out.record.mismatch, { captured: "high", rebuilt }, label);
			}
});

test("Gemini summaries keep tool_choice none, and Moonshot stays refresh-only", async (t) => {
	const gemini = await session(t, { entry: FLASH, feature: "compact" });
	assert.equal(gemini.record?.outcome, "cached", JSON.stringify(gemini.record));
	assert.equal(gemini.record.request.toolChoiceNone, true);
	assert.equal(gemini.wire[0]?.body.tool_choice, "none");
	assert.deepEqual(gemini.wire[0].body.tools, gemini.ordinary.tools);

	const warm = await session(t, { entry: KIMI });
	assert.deepEqual(
		warm.warms.map((r) => [r.verdict, r.lifetimeSeconds]),
		[
			["hit", 300],
			["hit", 300],
		],
	);
	for (const feature of ["compact", "expiry"] as const) {
		const out = await session(t, { entry: KIMI, feature });
		assert.equal(out.wire.length, 0, feature);
		if (feature === "compact") assert.equal(out.record.reason, REFUSED.moonshot);
	}
	const long = await session(t, { entry: KIMI, long: "setting" });
	assert.equal(long.wire.length, 0);
	assert.ok(long.status.includes(REFUSED.moonshot), long.status);
});

test("long retention is lowered to the default lifetime on OpenRouter, and no request states a retention option", async (t) => {
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	for (const long of ["setting", "environment"] as const) {
		process.env.PI_CACHE_RETENTION = long === "environment" ? "long" : "short";
		for (const { entry, seconds } of TIMED) {
			for (const feature of ["warm", "compact"] as const) {
				const out = await session(t, { entry, long, feature });
				assert.ok(OPENROUTER_PIN.pinnable(out.firstPayload), `${entry}: ${JSON.stringify(out.firstPayload)}`);
				assert.ok(out.wire.length > 0, `${feature} ${entry}: ${JSON.stringify(out.traces)}`);
				assertPinned(out, entry);
				assert.match(out.status, /cache retention: long: .*so none is asked/, "long is what the session asks for");
				for (const record of out.warms) assert.equal(record.lifetimeSeconds, seconds, entry);
			}
		}
	}
});

test("OpenRouter needs a single API key on its exact host, its own entry, an advertised pin and a Chat Completions receipt", async (t) => {
	const cases: Scenario[] = [
		...["eu.openrouter.ai", "openrouter.ai:443", "api.moonshot.ai", "relay.example", null].map((host) => ({
			account: { host },
		})),
		{ entry: KIMI, account: { host: "openrouter.ai" } },
		// Another provider's entry, which on its own host is an ordinary Responses pin.
		{ entry: SOL_DIRECT, ordinary: { api: "responses" } },
		{ account: { kind: "oauth" } },
		{ account: { keeperPin: [] } },
		{ pooled: true },
		{ forecast: { expected: null } },
		{ forecast: { adds: null } },
		{ forecast: { adds: { "cache.retention": "5m" } } },
		{ forecast: { billing_mode: "per_use" } },
		{ ordinary: { api: "responses" } },
		{ ordinary: { billingMode: "per_use" } },
	];
	for (const scenario of cases)
		for (const feature of ["warm", "expiry", "compact"] as const) {
			const out = await session(t, { ...scenario, feature });
			assert.deepEqual([out.wire.length, out.permits], [0, []], `${feature} ${JSON.stringify(scenario)}`);
		}
});

// The fields of the gateway's own test of the requests it pins to OpenRouter.
const REFUSED_FIELDS: Record<string, unknown>[] = [
	{ prompt_cache_options: { ttl: "12h" } },
	{ prompt_cache_options: { ttl: "30m" } },
	{ prompt_cache_options: {} },
	{ prompt_cache_retention: "24h" },
	{ metadata: { prompt_cache_breakpoint: {} } },
	{ previous_response_id: "old" },
	{ service_tier: "auto" },
	{ n: 0 },
	{ n: 2 },
	{ n: "1" },
	{ n: null },
	{ provider: { order: ["openai"] } },
	{ provider: {} },
	{ provider: null },
	{ models: ["other/model"] },
	{ plugins: [{ id: "web" }] },
	{ preset: "@preset/fixture" },
	{ preset: null },
	{ route: "sort" },
	{ session_id: "other" },
	{ session_id: null },
	{ input: [{ role: "user", content: [{ type: "input_text", text: "hi", cache_control: { type: "ephemeral" } }] }] },
	{ input: [{ type: "compaction" }] },
	{ input: [{ type: "compaction_trigger" }] },
];

test("a request the gateway cannot pin to OpenRouter is refused, as answered or as it leaves", async (t) => {
	const quote = { operation: "chat-completions", entry: HAIKU, lifetime: { value: "5m", seconds: 300 } } as const;
	const plain = { model: "alias", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] };
	for (const body of [plain, { ...plain, n: 1 }, { ...plain, tools: TOOLS }])
		assert.deepEqual(deriveResponsesPinCache(body, quote, true), { ok: true, cache: null });
	for (const fields of REFUSED_FIELDS) {
		const label = JSON.stringify(fields);
		assert.deepEqual(
			deriveResponsesPinCache({ ...plain, ...fields }, quote, true),
			{ ok: false, reason: REFUSED.openRouter },
			label,
		);
		for (const feature of ["warm", "compact"] as const) {
			const answered = await session(t, { feature, ordinaryBody: fields });
			assert.deepEqual([answered.wire.length, answered.permits], [0, []], `${feature} answered ${label}`);
			const leaving = await session(t, { feature, wireBody: fields });
			assert.deepEqual([leaving.wire.length, leaving.permits], [0, [["guarded_responses", false]]], label);
		}
	}
});

test("a changed host, receipt or billing after approval refuses the OpenRouter send", async (t) => {
	for (const change of ["host", "api", "billing"])
		for (const feature of ["warm", "compact"] as const) {
			const out = await session(t, {
				feature,
				beforeFetch(run, route) {
					const account = route.accounts[0]!;
					if (change === "host")
						run.gateway!.setRoutes({
							[route.modelId]: { ...route, accounts: [{ ...account, host: "api.moonshot.ai" }] },
						});
					else
						run.gateway!.emitAttributed({
							modelId: route.modelId,
							account: marker,
							entry: account.forecast!.expected,
							api: change === "api" ? "responses" : "chat-completions",
							billingMode: change === "billing" ? "included" : null,
						});
				},
			});
			assert.deepEqual([out.wire.length, out.permits], [0, [["guarded_responses", false]]], `${feature} ${change}`);
		}
});

test("an OpenRouter send settles only on its own Chat Completions receipt", async (t) => {
	for (const [paid, reason] of [
		[{ api: "responses" }, /did not confirm the quoted Chat Completions operation/],
		[{ billingMode: "included" }, /receipt billing mode/],
		[{ entry: "moonshotai/claude-haiku-5.5" }, /receipt entry/],
		[{ none: true }, /receipt/],
	] as const)
		for (const feature of ["warm", "compact"] as const) {
			const out = await session(t, { feature, paid });
			assert.equal(out.wire.length, 1, `${feature} ${JSON.stringify(paid)}`);
			assert.ok(!out.traces.some((r) => r.verdict === "hit" || r.outcome === "cached"), JSON.stringify(out.traces));
			assert.match(JSON.stringify(out.traces), reason);
		}
});
