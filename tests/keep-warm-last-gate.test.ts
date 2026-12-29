import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	HOUR,
	NO_BREAKDOWN,
	REPORTED,
	WITH_WRITE,
	clock,
	flush,
	fresh,
	harness,
	near,
	settings,
	traces,
	withPiWarmer,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import { MODELS, adapterPayload, lastFooter, noNetwork, viaRealAdapter } from "./keep-warm-cases.ts";

// ----------------------------------------------------------------- R7: when in doubt, do not send and do not stop Pi

test("R7/1: at the last moment, a refresh whose payload would not carry the provider-built capped limit is withheld, and warming ends (unable)", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [label, params] of [
		["no known key from the provider", { model: "rebuilt", messages: [], inferenceConfig: { maxTokens: 1 } }],
		["the captured value", { model: "rebuilt", max_tokens: 64_000, messages: [] }],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, params });
		h.emit("agent_settled");
		await h.idle(HOUR);
		assert.equal(h.state.attempts, 1, label);
		assert.equal(h.warms.length, 0, `${label}: nothing went out`);
		const stops = traces().filter((r) => r.stop);
		assert.equal(stops.length, 1);
		assert.equal(stops[0].stop, "unable");
		assert.match(
			stops[0].reason,
			/no output limit the extension knows|above the 1 a refresh of anthropic-messages may/,
		);
		assert.equal(stops[0].budget.spent, 0, "nothing reserved");
	}
});

test("another window saving a changed, unknown, or shorter lifetime on disk stops warming and keeps Pi stopped", async (t) => {
	t.after(() => mock.timers.reset());
	const retention = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (retention === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = retention;
	});
	delete process.env.PI_CACHE_RETENTION;
	for (const seconds of [3600, undefined, 30, 0]) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, model: NO_BREAKDOWN });
		h.emit("agent_settled");
		await h.idle(60_000);
		h.data({ promptCache: seconds === undefined ? undefined : { short: seconds, long: seconds } });
		await h.idle(217_000);
		assert.deepEqual(h.warms, [], `seconds=${String(seconds)}: no refresh leaves after disk lifetime change`);
		assert.deepEqual(h.decide(), { action: "stop" }, `seconds=${String(seconds)}: Pi stays stopped`);
	}
});

test("R7/2: another model's reported tier does not set the lifetime of the period's request", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	// A Claude bridge answer wrote a 1-hour cache; then this model answered, writing its short (5-min) one.
	const bridge = {
		role: "assistant",
		content: [],
		timestamp: 500,
		stopReason: "stop",
		provider: "claude-bridge",
		model: "opus",
		usage: { input: 2, output: 5, cacheRead: 0, cacheWrite: 900, cacheWrite1h: 900 },
	};
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		model: { promptCache: { short: 300, long: 3600 } },
		before: [{ type: "message", id: "b", parentId: null, timestamp: new Date(500).toISOString(), message: bridge }],
	});
	h.emit("agent_settled");
	await h.idle(400_000);
	assert.equal(h.warms[0]?.at, 276_000, "25 s before the 5-minute expiry, not the 1-hour one");
});

test("R7/3: an answer that streamed past its cache's last safe refresh moment: the period is Pi's, so Pi's warmer goes on and the extension sends nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	await h.idle(100_000);
	// A run at 101 s: the answer, stamped when it started streaming (101 s), is appended when it ends, at 420 s. Pi's
	// warmer, started with the request, refreshes it at 371 s while the answer streams.
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	h.state.idle = false;
	h.emit("agent_start");
	pi.start();
	const ask = { role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() };
	const payload = { ...h.sent, messages: [...h.sent.messages, { role: "user", content: "go" }] };
	h.branch.push({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: ask,
	} as never);
	h.emit("context_with_system", { messages: [ask] });
	h.emit("before_provider_request", { payload });
	const answer = {
		role: "assistant",
		content: [{ type: "text", text: "long" }],
		timestamp: Date.now(),
		stopReason: "stop",
		provider: h.model.provider,
		model: h.model.id,
		usage: { input: 2, output: 5, cacheRead: 600_000, cacheWrite: 0 },
	};
	await pi.advance(319_000);
	assert.deepEqual(pi.piRefreshes, [371_000], "Pi refreshed during the run");
	h.emit("message_end", { message: answer });
	h.branch.push({
		type: "message",
		id: "a1",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: answer,
	} as never);
	h.state.idle = true;
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	// The period's own expiry is 101 + 300 = 401 s; its last safe moment, 401 - 12.5 = 388.5 s, passed before Pi went idle
	// at 420 s: not owned.
	assert.match(lastFooter(h) ?? "", /keep-warm: Pi's \(no time to refresh\)/);
	await pi.advance(600_000);
	assert.deepEqual(h.warms, [], "the extension sends nothing in this period");
	assert.deepEqual(
		pi.piRefreshes.slice(0, 3),
		[371_000, 641_000, 911_000],
		"Pi's warmer goes on, as with keep-warm off",
	);
	assert.ok(
		pi.decisions.filter((d) => d.at > 420_000).every((d) => d.answer === undefined),
		"Pi is not told to stop",
	);
});

test("R7/5: a refresh cancelled while it was being prepared reserves nothing and is tried again; every one the budget allows really goes out", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	// An empty run starts while the tenth refresh is being prepared: the adapter calls the payload hook with the
	// refresh's signal already aborted.
	h.state.beforePayload = () => {
		if (h.state.attempts !== 10) return;
		h.state.idle = false;
		h.emit("agent_start");
	};
	h.emit("agent_settled");
	for (let i = 0; i < 5000 && h.state.attempts < 10; i++) await h.idle(1000);
	await flush();
	assert.equal(h.warms.length, 9);
	h.state.idle = true;
	h.emit("agent_settled");
	await h.idle(HOUR);
	assert.equal(h.warms.length, 11, "the tenth went out after the run, and the budget's eleventh after it");
	assert.equal(traces().filter((r) => r.action === "cancelled").length, 0, "nothing went out, nothing was counted");
	const stop = traces().find((r) => r.stop);
	assert.deepEqual([stop.stop, stop.budget.unit], ["budget", "count"]);
});

test("R7/5: a message queued while the refresh was being prepared: withheld, then sent once the queue clears", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.state.beforePayload = () => {
		if (h.state.attempts === 1) h.state.pending = true;
	};
	h.emit("agent_settled");
	await h.idle(278_000);
	assert.equal(h.state.attempts, 1);
	assert.equal(h.warms.length, 0, "withheld with the message queued");
	h.state.pending = false;
	await h.idle(5_000);
	assert.deepEqual(
		h.warms.map((w) => w.at),
		[280_000],
		"sent on the first tick the queue was clear",
	);
	const records = traces().filter((r) => r.event === "warm");
	assert.match(records[0].reason, /^Pi got busy or a message was queued while the refresh was being prepared/);
	assert.ok(near(records[1].budget.spent, REPORTED), "only what went out is counted");
});

for (const [provider, id, key, capped] of [
	["anthropic", "claude-sonnet-4-6", "max_tokens", 1],
	["moonshotai", "kimi-k3", "max_tokens", 1],
	["cerebras", "gpt-oss-120b", "max_completion_tokens", 1],
	["openai", "gpt-6.1-sol", "max_output_tokens", 16],
] as const) {
	test(`R7/1 allow-list: pi 1.5.2's ${provider}/${id} adapter builds the refresh's limit in ${key}, and it goes out capped (${capped})`, async (t) => {
		clock();
		t.after(() => mock.timers.reset());
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new Error("no network in tests");
		}) as typeof fetch;
		t.after(() => (globalThis.fetch = realFetch));
		fresh({ compactBeforeExpiry: false });
		const real = MODELS[provider]?.[id];
		assert.ok(real, `${provider}/${id} in pi's catalog`);
		const sent = await adapterPayload(real, { maxTokens: 8192, reasoning: "high" });
		assert.equal(sent[key], 8192);
		// The catalog's prices may have no cache discount (a miss then costs nothing to avoid): priced as Claude here.
		const h = harness({
			lifetime: 300,
			model: { ...real, cost: WITH_WRITE, promptCache: { short: 300, long: 300 } },
			sent,
			stream: viaRealAdapter(real),
		});
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, `${real.api} is owned`);
		await h.idle(280_000);
		await flush();
		assert.equal(h.warms.length, 1);
		const out = h.warms[0].payload as Record<string, unknown>;
		assert.equal(out[key], capped);
		assert.deepEqual(out, { ...sent, [key]: capped }, "otherwise exactly the captured request");
	});
}

test("R7/1: a refresh is built with the thinking level its request was sent with, so a level raised since does not lift the limit", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => {
		throw new Error("no network in tests");
	}) as typeof fetch;
	t.after(() => (globalThis.fetch = realFetch));
	fresh({ compactBeforeExpiry: false });
	// Claude with budget-based thinking: with thinking on, the adapter builds 16,385 tokens for a "1-token" answer.
	const real = MODELS.anthropic["claude-opus-4-5"];
	assert.equal((await adapterPayload(real, { maxTokens: 1, reasoning: "high" })).max_tokens, 16_385);
	const sent = await adapterPayload(real, { maxTokens: 8192 });
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		level: "off",
		model: { ...real, promptCache: { short: 300, long: 300 } },
		sent,
		stream: viaRealAdapter(real),
	});
	h.emit("agent_settled");
	h.thinkingLevel.value = "high";
	await h.idle(280_000);
	await flush();
	assert.equal(h.warms.length, 1);
	assert.equal((h.warms[0].payload as Record<string, unknown>).max_tokens, 1);
});

// ------------------------------------------------- R7, second look: money is safe by construction at the door

test("R7b/1: Shift+Tab while the request awaited credentials: the refresh is built with the thinking its payload shows, and leaves capped at 1", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	noNetwork(t);
	fresh({ compactBeforeExpiry: false });
	// Claude Opus 4.5 (budget-based thinking): the request went out with thinking off, but Pi's level read "minimal"
	// when the extension captured it.
	const real = MODELS.anthropic["claude-opus-4-5"];
	const sent = await adapterPayload(real, { maxTokens: 64_000 });
	assert.deepEqual(sent.thinking, { type: "disabled" });
	const h = harness({
		lifetime: 300,
		level: "minimal",
		model: { ...real, cost: WITH_WRITE, promptCache: { short: 300, long: 300 } },
		sent,
		stream: viaRealAdapter(real),
	});
	h.emit("agent_settled");
	await h.idle(280_000);
	await flush();
	assert.equal(h.warms.length, 1);
	const out = h.warms[0].payload as Record<string, unknown>;
	assert.equal(out.max_tokens, 1, "not 1,025");
	assert.deepEqual(out.thinking, { type: "disabled" });
});

test("R7b/1: a limit of 1,025 or 16,385 never leaves: withheld at the door, warming ends (unable), nothing reserved", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	const real = MODELS.anthropic["claude-opus-4-5"];
	const cases: [string, Options][] = [
		["the provider built 1,025", { params: { model: "rebuilt", max_tokens: 1025, messages: [] } }],
		["the provider built 16,385", { params: { model: "rebuilt", max_tokens: 16_385, messages: [] } }],
		[
			"pi's real adapter built 16,385 (thinking read as high from the payload)",
			{
				model: { ...real, promptCache: { short: 300, long: 300 } },
				sent: {
					model: real.id,
					max_tokens: 8192,
					thinking: { type: "adaptive" },
					output_config: { effort: "high" },
					messages: [{ role: "user", content: "hi" }],
				},
				stream: viaRealAdapter(real),
			},
		],
	];
	for (const [label, options] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, ...options, model: { ...(options.model ?? {}), cost: WITH_WRITE } });
		h.emit("agent_settled");
		await h.idle(280_000);
		await flush();
		assert.equal(h.state.attempts, 1, label);
		assert.equal(h.warms.length, 0, `${label}: nothing reached the transport`);
		const stop = traces().find((r) => r.stop);
		assert.equal(stop?.stop, "unable", label);
		assert.match(stop.reason, /above the 1 a refresh of anthropic-messages may/);
		assert.equal(stop.budget.spent, 0, "nothing reserved");
		await h.idle(HOUR);
		assert.equal(h.state.attempts, 1, "never tried again");
	}
});

test("R7b/1: an OpenAI Responses request already at 16 output tokens is refreshed", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	noNetwork(t);
	fresh({ compactBeforeExpiry: false });
	const real = MODELS.openai["gpt-6.1-sol"];
	const sent = await adapterPayload(real, { maxTokens: 16 });
	assert.equal(sent.max_output_tokens, 16);
	const h = harness({
		lifetime: 300,
		model: { ...real, cost: WITH_WRITE, promptCache: { short: 300, long: 300 } },
		sent,
		stream: viaRealAdapter(real),
	});
	h.emit("agent_settled");
	await h.idle(280_000);
	await flush();
	assert.equal(h.warms.length, 1);
	assert.deepEqual(h.warms[0].payload, sent);
});

test("R7b/2: retention switched to long while the answer streamed: the request was sent for 5 min, and is refreshed at that lifetime", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	delete process.env.PI_CACHE_RETENTION;
	fresh({ compactBeforeExpiry: false });
	// The harness sends the request (retention short) and its answer lands; the switch comes before the run settles.
	const h = harness({ lifetime: 300, cost: WITH_WRITE, model: { promptCache: { short: 300, long: 3600 } } });
	process.env.PI_CACHE_RETENTION = "long";
	h.emit("agent_settled");
	await h.idle(400_000);
	assert.equal(h.warms[0]?.at, 276_000, "25 s before the 5-minute expiry, not the 1-hour one");
	assert.equal(traces().find((r) => r.event === "warm" && r.action === "warm").lifetimeSeconds, 300);
	// Later in the period the setting moves no fact of the request: warming goes on at 5 min.
	await h.idle(HOUR);
	assert.deepEqual(
		h.warms.slice(0, 3).map((w) => w.at),
		[276_000, 551_000, 826_000],
	);
	assert.equal(traces().filter((r) => r.stop === "unable").length, 0);
});

test("R7b/2: an Anthropic payload shows its tier: a 1-hour cache_control is refreshed at the 1-hour lifetime whatever the setting", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	delete process.env.PI_CACHE_RETENTION;
	fresh({ compactBeforeExpiry: false });
	const sent = {
		model: "claude",
		max_tokens: 64_000,
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		messages: [{ role: "user", content: "hi" }],
	};
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		model: { promptCache: { short: 300, long: 3600 } },
		sent,
		answer: CONFIRMING_HOUR,
	});
	h.emit("agent_settled");
	await h.idle(2 * HOUR);
	assert.equal(h.warms[0]?.at, 3_421_000, "3 min before the 1-hour expiry");
});

test("R7b/3: keepWarmMinutes turned off while the refresh was being prepared: nothing leaves, nothing is reserved, warming ends", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: [string, (h: ReturnType<typeof harness>) => void, RegExp][] = [
		[
			"keepWarmMinutes set to 0",
			() => settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false }),
			/^keep-warm was turned off$/,
		],
	];
	for (const [label, change, reason] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, model: NO_BREAKDOWN });
		h.state.beforePayload = () => {
			if (h.state.attempts === 1) change(h);
		};
		h.emit("agent_settled");
		await h.idle(280_000);
		await flush();
		assert.equal(h.state.attempts, 1, label);
		assert.equal(h.warms.length, 0, `${label}: nothing reached the transport`);
		const stop = traces().find((r) => r.stop);
		assert.equal(stop?.stop, "unable", label);
		assert.match(stop.reason, reason);
		assert.equal(stop.budget.spent, 0, "nothing reserved");
		await h.idle(HOUR);
		assert.equal(h.state.attempts, 1, `${label}: not tried again`);
	}
});

test("R7b/3: retention switched while the refresh was being prepared changes nothing the period reads: the 5-minute request leaves, capped", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	delete process.env.PI_CACHE_RETENTION;
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, model: { promptCache: { short: 300, long: 3600 } } });
	h.state.beforePayload = () => {
		if (h.state.attempts === 1) process.env.PI_CACHE_RETENTION = "long";
	};
	h.emit("agent_settled");
	await h.idle(280_000);
	assert.deepEqual(
		h.warms.map((w) => w.at),
		[276_000],
	);
	assert.equal((h.warms[0].payload as Record<string, unknown>).max_tokens, 1);
});

test("R7b/3: the last gate is the only path: with each single condition broken, the hook makes no transport call and reserves nothing", async (t) => {
	t.after(() => mock.timers.reset());
	const own = (h: ReturnType<typeof harness>, usage: Record<string, number>) => ({
		role: "assistant",
		content: [],
		timestamp: 1_000,
		stopReason: "stop",
		provider: h.model.provider,
		model: h.model.id,
		usage,
	});
	const cases: [string, (h: ReturnType<typeof harness>) => void, Options?][] = [
		[
			"the refresh was cancelled",
			(h) => {
				h.state.idle = false;
				h.emit("agent_start");
			},
		],
		["keep-warm is off in the current settings", () => settings({ keepWarmMinutes: 0 })],
		["the period is not the one the refresh was started for", (h) => h.emit("session_start")],
		["the model changed", (h) => (h.ctx.model = { ...h.model, id: "another" })],
		// An answer of the model's now reports a 1-hour write; both tiers last 5 min by the data, so it lasts otherwise.
		[
			"a write of another lifetime",
			(h) =>
				h.branch.splice(1, 0, {
					type: "message",
					id: "x",
					parentId: null,
					timestamp: new Date(500).toISOString(),
					message: own(h, { input: 1, output: 1, cacheRead: 0, cacheWrite: 10, cacheWrite1h: 10 }),
				} as never),
		],
		// Pi's refresh reports a write of another lifetime (an hour, for the five-minute request) while the refresh
		// is being prepared.
		[
			"Pi's refresh wrote otherwise",
			(h) =>
				h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 10,
					cacheWrite1h: 10,
				}),
		],
		["Pi is busy", (h) => (h.state.idle = false)],
		["a message is queued", (h) => (h.state.pending = true)],
		["the last safe moment passed", () => mock.timers.setTime(Date.now() + 20_000)],
		["the limit is above the cap", () => {}, { params: { model: "rebuilt", max_tokens: 2, messages: [] } }],
	];
	for (const [label, breakIt, options] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, ...options });
		h.state.beforePayload = () => {
			if (h.state.attempts === 1) breakIt(h);
		};
		h.emit("agent_settled");
		await h.idle(276_000);
		await flush();
		assert.ok(h.state.attempts >= 1, `${label}: the hook was reached`);
		assert.ok(!h.warms.some((w) => w.attempt === 1), `${label}: no transport call`);
		if (label === "the period is not the one the refresh was started for") {
			// The old period ends there, with nothing reserved; the new one (session_start) refreshes for itself.
			const ended = traces().find((r) => r.reason === "a new idle period started");
			assert.equal(ended?.budget.spent, 0, `${label}: nothing reserved`);
			continue;
		}
		assert.equal(h.state.attempts, 1, label);
		assert.ok(
			traces().every((r) => (r.budget?.spent ?? 0) === 0 && r.action !== "cancelled"),
			`${label}: nothing reserved`,
		);
		// While a run is active /cache-keeper shows no amounts; otherwise it shows what the period has spent, or, where the
		// period's facts no longer hold (model, lifetime, a write of another lifetime), that the period is Pi's from then on.
		if (label !== "the refresh was cancelled") {
			const modelChanged = label === "the model changed";
			const evidenceDrift = [
				"the lifetime changed",
				"a write of another lifetime",
				"Pi's refresh wrote otherwise",
			].includes(label);
			assert.match(
				(await h.command("cache-keeper")).match(/keep warm while you are away: .*/)?.[0] ?? "",
				modelChanged ? /left to Pi's own warming: / : /^keep warm while you are away: (off.*|.*\$0 spent.*)$/,
				`${label}: nothing counted`,
			);
			// Model switch leaves Pi free to decide; mid-idle lifetime/write evidence invalidation keeps Pi stopped.
			if (modelChanged || evidenceDrift)
				assert.deepEqual(h.decide(), evidenceDrift ? { action: "stop" } : undefined, `${label}: Pi's decision`);
		}
	}
});

test("Azure refresh checks the current binding, URL and serialized deployment immediately before fetch", async (t) => {
	const { viaCaller } = await import("./data-fixture.ts");
	const origin = "https://my-us-east.openai.azure.com";
	const model = { api: "azure-openai-responses", provider: "azure", id: "gpt-6-astra" };
	const key = `${origin}/${model.id}`;
	const sent = { model: model.id, max_output_tokens: 64_000, input: [{ role: "user", content: "hi" }] };
	const old = process.env;
	t.after(() => {
		mock.timers.reset();
		process.env = old;
	});
	for (const scenario of ["ok", "unbound", "remove", "region", "base", "map", "body", "missing model", "url"]) {
		process.env = { ...old, AZURE_OPENAI_BASE_URL: origin, AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "" };
		clock();
		const config = {
			keepWarmMinutes: 120,
			compactBeforeExpiry: false,
			azureRegions: scenario === "unbound" ? {} : { [key]: "global" },
		};
		fresh(config);
		let calls = 0;
		let redirect: RequestRedirect | undefined;
		const run = harness({
			model,
			cost: WITH_WRITE,
			lifetime: 300,
			sent,
			stream: (options) => ({
				result: async () => {
					const body = (await options.onPayload({ ...sent, max_output_tokens: 16 })) as Record<string, unknown>;
					if (scenario === "remove") settings({ ...config, azureRegions: {} });
					if (scenario === "region") settings({ ...config, azureRegions: { [key]: "eu" } });
					if (scenario === "base") process.env.AZURE_OPENAI_BASE_URL = "https://other.invalid";
					if (scenario === "map") process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP = `${model.id}=other`;
					const url = scenario === "url" ? "https://other.invalid" : origin;
					if (scenario === "body") body.model = "other";
					if (scenario === "missing model") delete body.model;
					await viaCaller(options.fetch as typeof fetch, async (_url, init) => {
						calls++;
						redirect = init?.redirect;
						return new Response("{}");
					})(new URL(`${url}/openai/v1/responses?api-version=v1`), { method: "POST", body: JSON.stringify(body) });
					return { stopReason: "stop", usage: run.usage() };
				},
			}),
		});
		run.emit("agent_settled");
		await run.idle(280_000);
		assert.equal(run.state.attempts, scenario === "unbound" ? 0 : 1, scenario);
		assert.equal(calls, scenario === "ok" ? 1 : 0, scenario);
		if (scenario === "ok") assert.equal(redirect, "error");
	}
});
