import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
	FIVE_MINUTE_SLICE,
	HOUR,
	WITH_WRITE,
	allTraces,
	clock,
	dir,
	flush,
	fresh,
	harness,
	settings,
	traces,
	withPiWarmer,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import {
	GPT_DATA,
	GPT_MISTIMED,
	MODELS,
	adapterPayload,
	noNetwork,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";

// ---------------------------------------------------------------------------------------------------------------- R0

test("R0: with keep-warm off, an idle period beside Pi's own warmer sends and logs what 0.4.1 does; the decision handler returns nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 0 });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, answer: FIVE_MINUTE_SLICE });
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.start();
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	await pi.advance(2 * HOUR);
	// Pi refreshes at 90% of each lifetime until its 30-minute idle limit; then the cache is compacted 20 s before expiry.
	assert.deepEqual(pi.piRefreshes, [271_000, 541_000, 811_000, 1_081_000, 1_351_000, 1_621_000]);
	assert.ok(
		pi.decisions.every((d) => d.answer === undefined),
		"the handler returns nothing",
	);
	assert.deepEqual(h.warms, [], "the extension sends nothing of its own");
	assert.equal(h.state.compacts, 1);
	assert.equal(h.state.compactedAt, 1_901_000);
	// The whole log, as 0.4.1 writes it (no model or lifetime on the expiry record).
	assert.deepEqual(allTraces(), [
		{
			event: "expiry",
			action: "compact",
			secondsLeft: 20,
			contextTokens: 600_000,
			at: new Date(1_901_000).toISOString(),
			session: "s1",
		},
	]);
});

// ---------------------------------------------------------------------------------------------------------------- R1

test("R1: in a period the extension owns, Pi's idle decisions are answered stop and Pi sends nothing; the extension keeps it warm", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.start();
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	await pi.advance(HOUR);
	assert.deepEqual(pi.piRefreshes, [], "Pi sends nothing");
	assert.deepEqual(
		pi.decisions,
		[{ at: 271_000, pi: "warm", answer: { action: "stop" } }],
		"its one idle decision was answered stop, which ends Pi's warming",
	);
	assert.deepEqual(
		h.warms.map((w) => w.at).slice(0, 3),
		[276_000, 551_000, 826_000],
		"the extension refreshes 25 s before each expiry",
	);
	assert.equal(h.warms.length, 11, "until the budget ends it");
	const stopped = traces().find((r) => r.action === "pi-stopped");
	assert.equal(stopped.model, "provimux/sub/claude");
	assert.match(stopped.reason, /^this extension keeps this idle period's cache warm/);

	// Every decision that arrives while idle is answered stop, also once warming ended: it is the period's, not Pi's.
	for (const action of ["warm", "stop"]) assert.deepEqual(h.decide(action), { action: "stop" });
});

test("R1: during a run, and between Pi marking the run active and agent_start, the handler returns nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	// Pi marks the run active (isIdle false) before agent_start reaches the extension.
	h.state.idle = false;
	assert.equal(h.decide(), undefined);
	h.emit("agent_start");
	assert.equal(h.decide(), undefined);
	// Idle again, but agent_start came and agent_settled did not yet: still nothing.
	h.state.idle = true;
	assert.equal(h.decide(), undefined);

	// With Pi's real warmer: a decision during a run stands, and Pi refreshes.
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	h.state.idle = false;
	pi.start();
	await pi.advance(275_000);
	assert.deepEqual(pi.piRefreshes, [271_000]);
	assert.equal(pi.decisions[0].answer, undefined);
	assert.equal(h.warms.length, 0);
	// The run settles with no new answer: the period goes on, and Pi's next idle decision is answered stop.
	h.state.idle = true;
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	await pi.advance(300_000);
	assert.deepEqual(pi.piRefreshes, [271_000]);
	assert.deepEqual(pi.decisions.at(-1)?.answer, { action: "stop" });
	assert.ok(h.warms.length >= 1, "the extension refreshes");
	// The period's expiry comes from its own facts (its answer at 1 s), not Pi's refresh during the run: the refresh due at
	// 276 s goes out as soon as the run settles, a few seconds after Pi's, on the safe side.
	assert.equal(h.warms[0].at, 276_000, "25 s before the expiry counted from the period's answer");
});

for (const [label, options] of [
	["a 30-second lifetime", { lifetime: 30 }],
	["a request without a payload (pi-claude-bridge)", { lifetime: 300, bridge: true }],
	[
		"a request that cannot be replayed (budget-based thinking)",
		{ lifetime: 300, thinking: { type: "enabled", budget_tokens: 8000 } },
	],
	// Bedrock leaves through the AWS SDK, which takes no custom fetch: a refresh would leave unchecked, with the captured
	// 8,192 output tokens.
	[
		"Amazon Bedrock: inferenceConfig.maxTokens",
		{
			lifetime: 300,
			model: { api: "bedrock-converse-stream" },
			sent: {
				modelId: "m",
				messages: [{ role: "user", content: [{ text: "hi" }] }],
				inferenceConfig: { maxTokens: 8192 },
			},
			params: { inferenceConfig: { maxTokens: 1 } },
		},
	],
	// Codex sends no output limit at all.
	[
		"Codex: no output limit",
		{
			lifetime: 300,
			model: { api: "openai-codex-responses" },
			sent: { model: "c", instructions: "s", input: [{ role: "user", content: "hi" }] },
			params: {},
		},
	],
	// An API the extension re-sends, whose request carried no limit (OpenAI Responses without supportsMaxOutputTokens).
	[
		"OpenAI Responses without an output limit",
		{
			lifetime: 300,
			model: { api: "openai-responses" },
			sent: { model: "o", input: [{ role: "user", content: "hi" }] },
			params: {},
		},
	],
] as Array<readonly [string, Options]>) {
	test(`R1: a period the extension cannot own (${label}) is Pi's: the handler returns nothing, the extension sends nothing, Pi refreshes as with keep-warm off`, async (t) => {
		const runOnce = async (keepWarmMinutes: number) => {
			clock();
			fresh({ keepWarmMinutes, compactBeforeExpiry: false });
			const h = harness({ ...options, cost: WITH_WRITE });
			const pi = withPiWarmer(h);
			pi.start();
			h.emit("agent_settled");
			pi.warmer.onAgentSettled();
			await pi.advance(40 * 60_000);
			pi.warmer.cancel();
			mock.timers.reset();
			return { pi: pi.piRefreshes, answers: pi.decisions.map((d) => d.answer), warms: h.warms.length };
		};
		t.after(() => mock.timers.reset());
		const off = await runOnce(0);
		const on = await runOnce(120);
		assert.ok(on.pi.length > 0, "Pi refreshes");
		assert.deepEqual(on.pi, off.pi, "exactly as with keep-warm off");
		assert.ok(on.answers.every((a) => a === undefined));
		assert.equal(on.warms, 0);
		// Only that the session is left to Pi, said once, with why.
		assert.deepEqual(
			traces()
				.filter((r) => r.event === "warm")
				.map((r) => r.action),
			["left"],
			"and logs no refresh of its own",
		);
	});
}

// Mistral's `maxTokens` and Gemini's `config.maxOutputTokens`, where their formats' rows say: the period is the
// extension's, Pi is told to stop, and each refresh is the turn's request asking for one output token.
for (const [label, options, limitOf] of [
	[
		"Mistral: maxTokens",
		{
			lifetime: 300,
			model: { api: "mistral-conversations" },
			sent: { model: "m", stream: true, messages: [{ role: "user", content: "hi" }], maxTokens: 8192 },
			params: { maxTokens: 1 },
		},
		(payload: Record<string, unknown>) => payload.maxTokens,
	],
	[
		"Gemini: config.maxOutputTokens",
		{
			lifetime: 300,
			model: { api: "google-generative-ai" },
			sent: {
				model: "g",
				contents: [{ role: "user", parts: [{ text: "hi" }] }],
				config: { maxOutputTokens: 8192, abortSignal: new AbortController().signal },
			},
			params: { config: { maxOutputTokens: 1, abortSignal: new AbortController().signal } },
		},
		(payload: Record<string, unknown>) => (payload.config as Record<string, unknown>).maxOutputTokens,
	],
] as Array<readonly [string, Options, (payload: Record<string, unknown>) => unknown]>) {
	test(`R1: a period the extension owns (${label}): Pi is told to stop, and each refresh asks for one output token`, async (t) => {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false });
		const h = harness({ ...options, cost: WITH_WRITE });
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(20 * 60_000);
		pi.warmer.cancel();
		assert.deepEqual(pi.piRefreshes, [], "Pi sends none");
		assert.ok(h.warms.length > 0, "the extension refreshes");
		for (const warm of h.warms) assert.equal(limitOf(warm.payload as Record<string, unknown>), 1);
	});
}

test("a refresh whose answer reports output far above its one-token limit (thinking the provider counted past it) ends warming for the period, its cost booked", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false });
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		model: { api: "google-generative-ai" },
		sent: { model: "g", contents: [{ role: "user", parts: [{ text: "hi" }] }], config: { maxOutputTokens: 8192 } },
		params: { config: { maxOutputTokens: 1 } },
		respond: () => ({ usage: { output: 2_048 } }),
	});
	h.emit("agent_settled");
	await h.idle(20 * 60_000);
	assert.equal(h.warms.length, 1, "one refresh, none after");
	const warm = traces().filter((r) => r.event === "warm" && r.action === "warm");
	assert.deepEqual(
		warm.map((r) => [r.verdict, r.stop, r.reason]),
		[["hit", "unable", "the last refresh returned 2048 output tokens, above its cap of 1"]],
	);
	assert.equal(typeof warm[0]?.budget?.spent, "number", "what it cost is booked");
});

test("R1: /cache-keeper says why a period is left to Pi's own warming", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	let h = harness({ lifetime: 30, cost: WITH_WRITE });
	h.emit("agent_settled");
	assert.match(
		await h.command("cache-keeper"),
		/keep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for \(the miss's cost divided by a refresh's expected cost, at providers\.dev's prices for the request\) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier; this session is left to Pi's own warming: the cache lifetime \(30 s\) is under a minute/,
	);
	h = harness({ lifetime: 300, bridge: true, cost: WITH_WRITE });
	h.emit("agent_settled");
	assert.match(await h.command("cache-keeper"), /left to Pi's own warming: claude-bridge requests cannot be re-sent/);
	h = harness({ lifetime: 300, thinking: { type: "enabled", budget_tokens: 8000 } });
	h.emit("agent_settled");
	assert.match(
		await h.command("cache-keeper"),
		/sends none for this model and leaves keeping it warm to Pi \(providers.dev publishes no price for this model, so the cost of a miss is unknown\); this session is left to Pi's own warming: the request turns thinking on \(thinking: \{ type: "enabled" \} with a budget of 8000 tokens\)/,
	);
	h = harness({
		lifetime: 300,
		model: { api: "bedrock-converse-stream" },
		sent: { modelId: "m", messages: [], inferenceConfig: { maxTokens: 8192 } },
	});
	h.emit("agent_settled");
	assert.match(
		await h.command("cache-keeper"),
		/left to Pi's own warming: this API's requests are not re-sent by the extension \(bedrock-converse-stream\)/,
	);
	h = harness({ lifetime: 300, model: { api: "openai-responses" }, sent: { model: "o", input: [] } });
	h.emit("agent_settled");
	assert.match(
		await h.command("cache-keeper"),
		/left to Pi's own warming: the request carries no output limit the extension can cap/,
	);
});

test("R1: a run whose last request failed before using the cache: the period is its earlier answer's, owned, and that request is re-sent", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	await h.idle(100_000);
	// One run, two requests: the first is answered from the cache (a tool call), the second fails before using it.
	h.state.idle = false;
	h.emit("agent_start");
	const ask = { role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() };
	const turn = {
		role: "assistant",
		content: [{ type: "text", text: "calling" }],
		timestamp: Date.now(),
		stopReason: "toolUse",
		usage: { input: 2, output: 5, cacheRead: 600_000, cacheWrite: 0 },
	};
	const tool = {
		role: "toolResult",
		toolCallId: "t",
		toolName: "x",
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: Date.now(),
	};
	const failed = {
		role: "assistant",
		content: [],
		timestamp: Date.now() + 1,
		stopReason: "error",
		errorMessage: "overloaded",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const first = { ...h.sent, messages: [...h.sent.messages, { role: "user", content: "go" }] };
	h.emit("context_with_system", { messages: [ask] });
	h.emit("before_provider_request", { payload: first });
	h.emit("message_end", { message: turn });
	h.emit("context_with_system", { messages: [ask, turn, tool] });
	h.emit("before_provider_request", {
		payload: {
			...first,
			messages: [...first.messages, { role: "assistant", content: "calling" }, { role: "user", content: "done" }],
		},
	});
	h.emit("message_end", { message: failed });
	for (const [id, message] of [
		["u1", ask],
		["a1", turn],
		["t1", tool],
		["e1", failed],
	] as const) {
		h.branch.push({ type: "message", id, parentId: null, timestamp: new Date().toISOString(), message } as never);
	}
	h.state.idle = true;
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "owned");
	await h.idle(300_000);
	assert.equal(h.warms.length, 1);
	assert.deepEqual(
		h.warms[0].payload,
		{ ...first, max_tokens: 1 },
		"the request of the real answer, not the failed one",
	);
});

test("R1: an answer that used the cache, then a successful one that used none: the new period is Pi's, as with keep-warm off", async (t) => {
	const runOnce = async (keepWarmMinutes: number) => {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE });
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(100_000);
		// Pi starts its warmer with the new request; it settles after the answer.
		h.run("uncached", () => pi.start());
		pi.warmer.onAgentSettled();
		await pi.advance(40 * 60_000);
		const shown = await h.command("cache-keeper");
		pi.warmer.cancel();
		mock.timers.reset();
		return { pi: pi.piRefreshes, decisions: pi.decisions, warms: h.warms.length, shown, traces: traces() };
	};
	t.after(() => mock.timers.reset());
	const off = await runOnce(0);
	const on = await runOnce(120);
	assert.ok(on.decisions.length > 0, "Pi decided");
	assert.ok(
		on.decisions.every((d) => d.answer === undefined),
		"the handler returns nothing",
	);
	assert.deepEqual(on.pi, off.pi, "Pi refreshes exactly as with keep-warm off");
	assert.deepEqual(
		on.decisions.map((d) => [d.at, d.pi]),
		off.decisions.map((d) => [d.at, d.pi]),
	);
	assert.equal(on.warms, 0, "the extension sends nothing");
	assert.deepEqual(
		on.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.reason]),
		[["left", "the last answer did not use the prompt cache"]],
		"only that it is left to Pi, said once",
	);
	assert.match(on.shown, /this session is left to Pi's own warming: the last answer did not use the prompt cache/);
});

// --------------------------------------------- R7, third look: narrower, never more (one lifetime; one setting)

for (const windowMinutes of [120, 1440]) {
	test(`R7c/1: a GPT Responses request that carries two lifetimes of its own (a 12-hour breakpoint beside Pi's 30 minutes) is Pi's, with a ${windowMinutes / 60} h window`, async (t) => {
		t.after(() => mock.timers.reset());
		noNetwork(t);
		withRetention(t, "long");
		// Pi's request on a model that starts with the system prompt, gpt-5.6-cyber; this extension adds no 12-hour prefix
		// beside Pi's 30 minutes (cached-request.ts), so the breakpoint here is one the request already carries.
		const real = MODELS.openai["gpt-5.6-cyber"];
		const piSent = await adapterPayload(real, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
		assert.deepEqual(piSent.prompt_cache_options, { ttl: "30m" }, "the conversation: 30 minutes");
		const [system, ...turns] = piSent.input as { role?: string; content?: unknown }[];
		assert.equal(system!.role, "developer", "the request starts with the system prompt");
		const breakpoint = { mode: "explicit", ttl: "12h" };
		const sent = {
			...piSent,
			input: [
				{
					...system,
					content: [{ type: "input_text", text: system!.content, prompt_cache_breakpoint: breakpoint }],
				},
				...turns,
			],
		};
		const runOnce = async (keepWarmMinutes: number) => {
			clock();
			fresh({ keepWarmMinutes, compactBeforeExpiry: false });
			const h = harness({
				model: { ...real, cost: WITH_WRITE, promptCache: GPT_DATA },
				sent,
				stream: viaRealAdapter(real),
			});
			const pi = withPiWarmer(h);
			pi.start();
			h.emit("agent_settled");
			pi.warmer.onAgentSettled();
			const decided = h.decide();
			// 13 h covers the 2-hour window and the 11 h 24 min at which a 12-hour lifetime would be refreshed.
			await pi.advance(Math.min(windowMinutes * 60_000 + HOUR, 13 * HOUR));
			const shown = await h.command("cache-keeper");
			pi.warmer.cancel();
			mock.timers.reset();
			return {
				pi: pi.piRefreshes,
				answers: pi.decisions.map((d) => d.answer),
				decided,
				attempts: h.state.attempts,
				shown,
			};
		};
		const off = await runOnce(0);
		const on = await runOnce(windowMinutes);
		// Pi's warming times by the long tier's 12 hours; the conversation's cache is the 30-minute one: told to stop.
		assert.deepEqual(on.decided, { action: "stop" }, "the handler stops only Pi's mistimed warming");
		assert.match(on.shown, GPT_MISTIMED);
		assert.ok(on.answers.every((a) => a === undefined));
		assert.deepEqual(on.pi, off.pi, "Pi decides as with keep-warm off");
		assert.equal(on.attempts, 0, "the extension sends nothing");
		assert.match(on.shown, /left to Pi's own warming: the request carries more than one cache lifetime/);
	});
}

test("R7c/1: with the default settings (long retention) and Pi's tools, Claude on the Anthropic API, Kimi K3 on Moonshot, GPT-6.1 Sol and system-first GPT-5.6 Cyber on OpenAI are kept warm", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const cases: [string, string, unknown, string][] = [
		["anthropic", "claude-sonnet-4-6", { action: "stop" }, "lifetime 60 min"],
		["moonshotai", "kimi-k3", { action: "stop" }, "lifetime 60 min"],
		// With tools first in its request, no shared prefix: the conversation's 30 minutes only.
		["openai", "gpt-6.1-sol", { action: "stop" }, "lifetime 30 min, providers.dev"],
		// System prompt first and Pi's 30 minutes stated: no 12-hour prefix beside them, one lifetime, kept warm too.
		["openai", "gpt-5.6-cyber", { action: "stop" }, "lifetime 30 min, providers.dev"],
	];
	for (const [provider, id, decision, source] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const real = MODELS[provider][id];
		const sent = await adapterPayload(real, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
		// The write price providers.dev publishes (Kimi K3: $3, its input price), where Pi's catalog has none: a published 0
		// would be a miss that costs nothing more.
		const cost = { ...real.cost, cacheWrite: real.cost.cacheWrite || real.cost.input };
		const h = harness({
			model: {
				...real,
				cost,
				promptCache: real.promptCache ?? (provider === "openai" ? GPT_DATA : { short: 300, long: 3600 }),
			},
			sent,
			...(provider === "anthropic"
				? { answer: { cacheRead: 480_000, cacheWrite: 120_000, cacheWrite1h: 120_000 } }
				: {}),
			stream: viaRealAdapter(real),
		});
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), decision, id);
		const shown = await h.command("cache-keeper");
		assert.match(shown, new RegExp(source), id);
		assert.doesNotMatch(shown, /left to Pi's own warming/, id);
	}
});

test("R7c/1: GPT Responses with short retention states no lifetime: owned at 30 min, refreshed before the conversation's cache expires", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	fresh({ compactBeforeExpiry: false });
	const real = MODELS.openai["gpt-6.1-sol"];
	const sent = await adapterPayload(real, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
	assert.equal(sent.prompt_cache_options, undefined, "the payload states no lifetime");
	assert.ok(!JSON.stringify(sent).includes("prompt_cache_breakpoint"), "and has no shared prefix");
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({
		model: { ...real, cost: WITH_WRITE, promptCache: GPT_DATA },
		sent,
		stream: viaRealAdapter(real),
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "owned");
	await h.idle(1_800_000);
	await flush();
	assert.equal(h.warms[0]?.at, 1_711_000, "90 s before the 30-minute expiry at 1,801 s");
	const warm = traces().find((r) => r.event === "warm" && r.action !== "pi-stopped");
	assert.equal(warm.lifetimeSeconds, 1800);
	assert.equal(warm.lifetimeSource, "providers.dev");
	// No lifetime published: none is assumed for OpenAI (0.11.5 assumed its 30 minutes): the period is Pi's.
	clock();
	fresh({ compactBeforeExpiry: false });
	const unknown = harness({
		model: { ...real, cost: WITH_WRITE, promptCache: undefined },
		sent,
		stream: viaRealAdapter(real),
	});
	unknown.emit("agent_settled");
	assert.equal(unknown.decide(), undefined, "no lifetime: Pi's");
	assert.match(await unknown.command("cache-keeper"), /left to Pi's own warming: the cache lifetime is unknown/);
});

test("R7c/1: a payload that states its own lifetime: owned only where it matches the period's", async (t) => {
	t.after(() => mock.timers.reset());
	const cases: [string, Record<string, unknown>, { short: number; long: number }, RegExp | undefined][] = [
		[
			"the conversation's lifetime differs from the model data",
			{ prompt_cache_options: { ttl: "30m" } },
			{ short: 3600, long: 3600 },
			/the request's cache lifetime does not match the model data/,
		],
		[
			"the conversation's lifetime matches",
			{ prompt_cache_options: { ttl: "60m" } },
			{ short: 3600, long: 3600 },
			undefined,
		],
		[
			"a part with its own lifetime",
			{
				prompt_cache_options: { ttl: "60m" },
				input: [
					{
						role: "developer",
						content: [
							{ type: "input_text", text: "s", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } },
						],
					},
					{ role: "user", content: "hi" },
				],
			},
			{ short: 3600, long: 3600 },
			/the request carries more than one cache lifetime/,
		],
		[
			"a lifetime the extension does not read",
			{ prompt_cache_options: { ttl: "1d" } },
			{ short: 3600, long: 3600 },
			/carries a cache marker the extension does not read \(prompt_cache_options/,
		],
	];
	for (const [label, extra, promptCache, reason] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const sent = { model: "o", input: [{ role: "user", content: "hi" }], max_output_tokens: 8192, ...extra };
		const h = harness({
			cost: WITH_WRITE,
			model: { api: "openai-responses", promptCache },
			sent,
			params: { max_output_tokens: 16 },
		});
		h.emit("agent_settled");
		if (reason) {
			const mismatch = label === "the conversation's lifetime differs from the model data";
			assert.deepEqual(h.decide(), mismatch ? { action: "stop" } : undefined, label);
			assert.match(await h.command("cache-keeper"), reason, label);
		} else assert.deepEqual(h.decide(), { action: "stop" }, label);
	}
});

test("R7c/2: keep-warm saved off in another window before the request: the handler returns nothing, Pi refreshes as on main, the extension sends nothing", async (t) => {
	t.after(() => mock.timers.reset());
	const runOnce = async (otherWindow: boolean) => {
		clock();
		fresh({ keepWarmMinutes: otherWindow ? 1440 : 0, compactBeforeExpiry: false });
		// Window A loaded its settings with keep-warm on; window B then saved it off.
		const h = harness({ lifetime: 300, cost: WITH_WRITE });
		if (otherWindow) settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false });
		const pi = withPiWarmer(h);
		pi.start();
		h.emit("agent_settled");
		pi.warmer.onAgentSettled();
		await pi.advance(40 * 60_000);
		pi.warmer.cancel();
		mock.timers.reset();
		return { pi: pi.piRefreshes, answers: pi.decisions.map((d) => d.answer), attempts: h.state.attempts };
	};
	const main = await runOnce(false);
	const twoWindows = await runOnce(true);
	assert.equal(twoWindows.pi[0], 271_000, "Pi refreshes at 270 s after the request");
	assert.deepEqual(twoWindows.pi, main.pi);
	assert.ok(twoWindows.answers.length > 0 && twoWindows.answers.every((a) => a === undefined));
	assert.equal(twoWindows.attempts, 0);
	assert.deepEqual(traces(), []);
});

test("R7c/2: keep-warm saved off in another window during a period it owns: warming ends there, the handler returns nothing from then on", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	await h.idle(100_000);
	settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false });
	assert.equal(h.decide(), undefined, "from the next decision on");
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 0);
	const stops = traces().filter((r) => r.stop);
	assert.deepEqual(
		stops.map((r) => [r.stop, r.reason]),
		[["unable", "keep-warm was turned off"]],
		"said once",
	);
	// Back on: the period started while it read on, but warming ended; a period started while it read off is never owned.
	settings({ keepWarmMinutes: 1440, minContextTokens: 100_000, compactBeforeExpiry: false });
	assert.deepEqual(h.decide(), { action: "stop" }, "the period's own facts, as decided for after forget()");
	settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false });
	h.run(true);
	settings({ keepWarmMinutes: 1440, minContextTokens: 100_000, compactBeforeExpiry: false });
	assert.equal(h.decide(), undefined, "started while off: never owned");
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 0);
});

test("R7c/2: settings that cannot be read: no refresh is sent and the handler returns nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeFileSync(join(dir, "settings.json"), "{ not json");
	assert.equal(h.decide(), undefined);
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 0);
	assert.ok(traces().some((r) => r.reason === "the settings could not be read"));
});

test("R7c/3: a refresh limit must be a positive integer: -1 never leaves", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, params: { model: "rebuilt", max_tokens: -1, messages: [] } });
	h.emit("agent_settled");
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 1);
	assert.equal(h.warms.length, 0);
	const stop = traces().find((r) => r.stop);
	assert.deepEqual([stop.stop, stop.budget.spent], ["unable", 0]);
	assert.match(stop.reason, /up to -1 output tokens/);
});
