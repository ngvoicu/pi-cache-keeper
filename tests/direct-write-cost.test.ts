import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";
import type { AssistantMessage, Model, Api } from "@earendil-works/pi-ai";
import { correctWriteCost, directWriteRequest, writeEvidence } from "../direct-write-cost.ts";
import { createReadingsCatalog, type ReadingsCatalog } from "../readings/index.ts";
import { piRoute } from "../shown.ts";
import { catalogOf, OPENAI_RETENTION, summary, store, writeStore, type EntryValues } from "./data-fixture.ts";
import { clock, dir, fresh, harness, near, PMX_ACCOUNT, useGateway, type Options } from "./keep-warm-harness.ts";

const at = Date.parse("2026-12-20T00:00:00Z");
const api = "openai-responses";
const id = "gpt-6.3-astra";
const model: Model<Api> = {
	provider: "openai",
	api,
	id,
	name: id,
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 922000,
	maxTokens: 128000,
	cost: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
};
const body = { model: id, prompt_cache_options: { ttl: "12h" } };
const example = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8"));
const examples = createReadingsCatalog(example, example.providers, true);
const split = (short = 0, long = 7000) => ({ ttl_30m_tokens: short, ttl_12h_tokens: long });
const details = { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: split() };
const usage = { input_tokens: 12000, output_tokens: 100, total_tokens: 12100, input_tokens_details: details };
const terminal = { id: "ordinary", model: id, status: "completed", service_tier: "default", usage };
function raw(response: unknown = terminal, type = "response.completed", modelId = id) {
	return { type: "provider_stream_event" as const, api, provider: "openai", model: modelId, data: { type, response } };
}
const answer = (modelId = id, rate = 10, prompt = 12000): AssistantMessage => {
	const cacheWrite = (7000 * rate) / 1e6;
	return {
		role: "assistant",
		api,
		provider: "openai",
		model: modelId,
		responseId: "ordinary",
		content: [],
		timestamp: at + 1,
		stopReason: "stop",
		usage: {
			input: prompt - 11000,
			output: 100,
			cacheRead: 4000,
			cacheWrite: 7000,
			totalTokens: prompt + 100,
			cost: { input: 0.008, output: 0.004, cacheRead: 0.0016, cacheWrite, total: 0.0136 + cacheWrite },
		},
	};
};
function capture(
	catalog = examples,
	m = model,
	payload: Record<string, unknown> = { ...body, model: m.id },
	time = at,
) {
	return directWriteRequest(catalog, piRoute(m, false), {
		at: time,
		model: m,
		tier: "long",
		transcript: [],
		payload,
		sentSeq: 1,
	});
}
const request = capture()!;
const evidence = writeEvidence(raw(), request)!;
test("normal and mixed writes replace only the estimate, once", () => {
	for (const [short, long, write, total] of [
		[0, 7000, 0.14, 0.1536],
		[3000, 4000, 0.11, 0.1236],
	]) {
		const msg = answer();
		const event = raw({
			...terminal,
			usage: { ...usage, input_tokens_details: { ...details, cache_write_tokens_details: split(short, long) } },
		});
		const original = structuredClone({ msg, event });
		const seen = writeEvidence(event, request)!;
		const result = correctWriteCost(request, seen, msg)!;
		assert.ok(near(result.usage.cost.total, total));
		assert.deepEqual(result, {
			...msg,
			usage: {
				...msg.usage,
				cost: { ...msg.usage.cost, cacheWrite: write, total: result.usage.cost.total, totalFromProvider: false },
			},
		});
		assert.deepEqual({ msg, event }, original);
		assert.equal(correctWriteCost(request, seen, result), undefined);
	}
});

test("served tier and full prompt including reads and writes pick the published size and tier", () => {
	for (const [modelId, prompt, tier, baseline, write] of [
		[id, 272000, "default", 10, 0.14],
		[id, 272001, "default", 20, 0.28],
		[id, 272001, "priority", 40, 0.56],
		[id, 272000, "flex", 5, undefined],
		["gpt-6-sol", 12000, "flex", 1.25, 0.0175],
		["gpt-6-sol", 12000, "default", 2.5, 0.035],
	] as const) {
		const captured = capture(
			examples,
			{ ...model, id: modelId },
			{ ...body, model: modelId, service_tier: "priority" },
		)!;
		const seen = writeEvidence(
			raw(
				{
					...terminal,
					model: modelId,
					service_tier: tier,
					usage: { ...usage, input_tokens: prompt, total_tokens: prompt + 100 },
				},
				"response.completed",
				modelId,
			),
			captured,
		)!;
		const result = correctWriteCost(captured, seen, answer(modelId, baseline, prompt));
		assert.equal(result?.usage.cost.cacheWrite, write, `${modelId} ${prompt} ${tier}`);
	}
});

const reading = (name = id, extra: EntryValues = {}) =>
	summary("openai/" + name, {
		short: 1800,
		long: 43200,
		cost: model.cost,
		longWrite: 20,
		retention: OPENAI_RETENTION,
		...extra,
	});
test("a renamed model, scheduled non-double rates, equal, zero and unavailable prices, and snapshot floor", () => {
	const renamed = { ...model, id: "new-model" };
	const card = (price: number | null) => ({
		input: 8,
		output: 40,
		cache_read: 0.4,
		cache_write: { "30m": 10, "12h": price },
	});
	const quote = (rate: number | null, time = at) => {
		const data = catalogOf(
			[
				reading(renamed.id, {
					textRates: [
						{ when: { date_range: { from: "2026-12-20", until: null } }, value: card(rate) },
						{ when: {}, value: card(17) },
					],
				}),
			],
			{ generatedAt: "2026-12-19T00:00:00Z" },
		);
		const captured = capture(data, renamed, undefined, time)!;
		const seen = writeEvidence(raw({ ...terminal, model: renamed.id }, "response.completed", renamed.id), captured)!;
		return correctWriteCost(captured, seen, answer(renamed.id))?.usage.cost.cacheWrite;
	};
	assert.equal(quote(23), 0.161);
	assert.equal(quote(23, at - 1), 0.119);
	assert.equal(quote(23, at - 2 * 86400000), undefined);
	assert.equal(quote(10), undefined);
	assert.equal(quote(0), 0);
	assert.equal(quote(null), undefined);
});

test("requires matching, complete, safe counts and an explicit served tier", () => {
	for (const wrong of [
		undefined,
		{},
		split(1),
		split(7000, 0),
		split(-1, 7001),
		split(0.5, 6999.5),
		split(0, Number.MAX_SAFE_INTEGER + 1),
		{ ttl_12h_tokens: 7000 },
		{ ...split(), future: 1 },
	]) {
		const bad = { ...details, cache_write_tokens_details: wrong };
		assert.equal(
			writeEvidence(raw({ ...terminal, usage: { ...usage, input_tokens_details: bad } }), request),
			undefined,
		);
	}
	for (const change of [
		{ cache_write_tokens: undefined },
		{ cache_write_tokens: 0, cached_tokens: 12000 },
		{ cached_tokens: 6000 },
		{ cached_tokens: undefined },
		{ cache_write_tokens: NaN },
	]) {
		assert.equal(
			writeEvidence(
				raw({ ...terminal, usage: { ...usage, input_tokens_details: { ...details, ...change } } }),
				request,
			),
			undefined,
		);
	}
	for (const change of [
		{ model: "other" },
		{ id: " " },
		{ error: {} },
		{ status: "failed" },
		{ status: "incomplete" },
		{ usage: { ...usage, total_tokens: 12101 } },
		...[undefined, "auto", "standard", "fast", "scale"].map((service_tier) => ({ service_tier })),
	]) {
		assert.equal(writeEvidence(raw({ ...terminal, ...change }), request), undefined);
	}
	for (const change of [{ provider: "provimux" }, { model: "other" }, { api: "openai-codex-responses" }])
		assert.equal(writeEvidence({ ...raw(), ...change }, request), undefined);
});

test("contradictory normalized usage, failed replies, custom estimates, and reported totals stay untouched", () => {
	const msg = answer();
	const unchanged = (value: AssistantMessage) => assert.equal(correctWriteCost(request, evidence, value), undefined);
	for (const change of [
		{ responseId: "other" },
		{ responseModel: "other" },
		{ provider: "provimux" },
		{ api: "anthropic-messages" },
		{ model: "other" },
	])
		unchanged({ ...msg, ...change });
	for (const stopReason of ["pending", "length", "error", "aborted", "deferred"] as const)
		unchanged({ ...msg, stopReason });
	for (const change of [
		{ cacheWrite1h: 0 },
		{ cacheWrite1h: 100 },
		{ input: 8000, cacheWrite: 0 },
		{ cacheRead: 1 },
		{ cacheWrite: 1 },
		{ output: 101 },
		{ totalTokens: 0 },
		{ reasoning: 1 },
	])
		unchanged({ ...msg, usage: { ...msg.usage, ...change } });
	for (const change of [
		{ totalFromProvider: true },
		{ cacheWrite: 0.21, total: 0.2236 },
		{ total: 0.09 },
		{ output: Infinity },
		{ input: NaN },
	])
		unchanged({ ...msg, usage: { ...msg.usage, cost: { ...msg.usage.cost, ...change } } });
});

test("only the native direct key route, one per-use entry, and compatible request TTLs qualify", () => {
	for (const change of [
		{ provider: "provimux" },
		{ provider: "openai-codex" },
		{ api: "pi-virtual" },
		{ api: "anthropic-messages" },
		{ baseUrl: "https://proxy.example/v1" },
	])
		assert.equal(capture(examples, { ...model, ...change }), undefined);
	const breakpoint = { prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } };
	const short = { prompt_cache_options: { ttl: "30m" } };
	assert.ok(capture(examples, model, { ...body, ...short, input: [{ content: [breakpoint] }] }));
	for (const change of [
		{ ...short, tools: [{ parameters: { default: breakpoint } }] },
		{ prompt_cache_retention: "24h" },
		{ prompt_cache_options: undefined },
		{ prompt_cache_options: { ttl: "24h" } },
		{ model: "other" },
		{ input: [{ prompt_cache_breakpoint: { ttl: "1h" } }] },
	])
		assert.equal(capture(examples, model, { ...body, ...change }), undefined);
	assert.equal(capture(catalogOf([reading(id, { retention: null })])), undefined);
	const piProviders = { openai: { apiKey: ["openai", "proxy"], login: null } };
	for (const rows of [[reading()], [reading(), summary("proxy/" + id, { piRef: "openai/" + id })]])
		assert.equal(capture(catalogOf(rows, { piProviders })), undefined);
	for (const billing of ["reference", "unknown"] as const) {
		const req = capture(catalogOf([reading(id, { billing, priceFrom: "other/model" })]));
		if (req) assert.equal(correctWriteCost(req, evidence, answer()), undefined);
	}
});

type Session = ReturnType<typeof harness>;
function startup(options: Options = {}, modelData = true) {
	clock(at);
	fresh({ modelData, keepWarmMinutes: 0, compactBeforeExpiry: false, compactAtPercent: 0 });
	writeStore(dir, store([reading()]));
	return harness({ model: { ...model }, started: true, ...options });
}
function begin(h: Session, payload: unknown = body) {
	h.emit("context_with_system", { messages: [] });
	h.emit("before_provider_request", { payload });
}
const observe = (h: Session, event = raw()) => h.emit("provider_stream_event", event);
const end = (h: Session, message = answer()) =>
	(h.emit("message_end", { message }) as { message: AssistantMessage } | undefined)?.message;
test.afterEach(() => mock.timers.reset());

test("raw events before message_start, concurrent warmer, tool continuation, length and separate sessions", () => {
	const a = startup();
	const b = harness({ session: "other", model: { ...model }, started: true });
	begin(a);
	begin(b);
	observe(a);
	observe(
		b,
		raw({
			...terminal,
			usage: { ...usage, input_tokens_details: { ...details, cache_write_tokens_details: split(3000, 4000) } },
		}),
	);
	a.emit("message_start", { message: answer() });
	a.emit("before_provider_request", { payload: body });
	observe(a, raw({ ...terminal, id: "warmer" }));
	assert.equal(end(a, { ...answer(), stopReason: "toolUse" })?.usage.cost.cacheWrite, 0.14);
	assert.equal(end(a), undefined);
	assert.equal(end(b)?.usage.cost.cacheWrite, 0.11);
	begin(a);
	observe(
		a,
		raw(
			{ ...terminal, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			"response.incomplete",
		),
	);
	assert.equal(end(a, { ...answer(), stopReason: "length" })?.usage.cost.cacheWrite, 0.14);
	assert.ok(!a.branch.some((entry) => entry.type === "usage"));
	a.emit("session_shutdown");
	b.emit("session_shutdown");
});

test("lifecycle clears evidence on failed, ambiguous or stale turns and requires a fresh transcript", () => {
	const h = startup();
	h.emit("before_provider_request", { payload: body });
	observe(h);
	assert.equal(end(h), undefined);
	begin(h);
	observe(h);
	observe(h);
	assert.equal(end(h), undefined);
	begin(h);
	observe(h, raw({ ...terminal, id: "warm" }));
	assert.equal(end(h), undefined);
	begin(h);
	observe(h);
	assert.equal(end(h, { ...answer(), stopReason: "error" }), undefined);
	begin(h);
	assert.equal(end(h), undefined);
	begin(h);
	observe(h);
	assert.equal(end(h)?.usage.cost.cacheWrite, 0.14);
	for (const event of [
		"context_with_system",
		"agent_settled",
		"model_select",
		"session_tree",
		"session_start",
		"session_shutdown",
	]) {
		begin(h);
		observe(h);
		h.emit(event, { messages: [], reason: "reload" });
		assert.equal(end(h), undefined, event);
	}
});
test("disabled model data, sign-ins, registered providers and uncertain auth preserve Pi costs", () => {
	for (const h of [
		startup({}, false),
		startup({ login: true }),
		startup({ registered: { streamSimple: () => {} } }),
	]) {
		begin(h);
		observe(h);
		assert.equal(end(h), undefined);
		h.emit("session_shutdown");
	}
	const h = startup();
	begin(h);
	observe(h);
	h.ctx.modelRegistry.isUsingOAuth = () => true;
	assert.equal(end(h), undefined);
	h.ctx.modelRegistry.isUsingOAuth = () => {
		throw new Error("no auth state");
	};
	begin(h);
	observe(h);
	assert.equal(end(h), undefined);
	h.emit("session_shutdown");
});

const pmx = new URL("../../pi-provimux/extensions/settle.ts", import.meta.url);
test("pi-provimux alone settles gateway attempts before or after Keeper, including unknown and missing receipts", {
	skip: !existsSync(pmx) && "requires sibling pi-provimux",
}, async (t) => {
	const { registerAnswerSettlement } = await import(pmx.href);
	const { attachConfirmedAttempt } = await import(new URL("attempt-tracker.ts", pmx).href);
	let settle!: (e: { message: AssistantMessage }) => { message: AssistantMessage } | undefined;
	registerAnswerSettlement(
		{
			on: (_: string, callback: typeof settle) => {
				settle = callback;
			},
		},
		{ providerId: "provimux", catalog: () => examples, adds: () => ({}) },
	);
	const direct = startup();
	begin(direct);
	observe(direct);
	assert.equal(settle({ message: answer() }), undefined);
	assert.equal(settle({ message: end(direct)! }), undefined);
	direct.emit("session_shutdown");
	for (const bridge of ["disconnected", "rebinding", "connected"]) {
		fresh();
		if (bridge !== "disconnected")
			useGateway(t, { readings: [reading()], routes: {}, report: undefined, rebindPending: bridge === "rebinding" });
		const h = harness({ model: { ...model, provider: "provimux" }, started: true });
		for (const entry of ["openai/" + id, null, undefined]) {
			for (const keeperFirst of [true, false]) {
				begin(h);
				observe(h, { ...raw(), provider: "provimux" });
				const msg = { ...answer(), provider: "provimux" };
				if (entry !== undefined)
					attachConfirmedAttempt(msg, {
						dispatchAt: new Date(at).toISOString(),
						sentBody: body,
						usage: msg.usage,
						receipt: {
							account: PMX_ACCOUNT,
							entry,
							api: "responses",
							billing_mode: null,
							block_ttls: null,
							write_tokens: null,
						},
					});
				if (keeperFirst) assert.equal(end(h, msg), undefined);
				const result = settle({ message: msg })?.message;
				if (!keeperFirst) assert.equal(end(h, result ?? msg), undefined);
				assert.equal(result?.usage.cost.cacheWrite, entry === undefined ? undefined : entry === null ? 0 : 0.14);
			}
		}
		h.emit("session_shutdown");
	}
});
