import assert from "node:assert/strict";
import test from "node:test";
import { KEEP_WARM_CHOICES } from "../src/config.ts";
import { catalogOf, summary } from "./data-fixture.ts";
import { piRoute } from "../src/shown.ts";
import { REFUSED, mayDispatch, missCostOf, refreshLimitOf, writeLimitOf } from "../src/dispatch.ts";
import {
	budgetReached,
	cachedShare,
	canReplay,
	formatUsd,
	gateAllows,
	keepWarmLabel,
	keepWarmRule,
	limitWithinCap,
	outputLimitPath,
	payloadThinking,
	payloadTier,
	WARM_LIMIT_RULE,
	refreshOutputOverrun,
	requestCache,
	whyNotReplayable,
	ttlMs,
	wantsWarm,
	warmLeadMs,
	warmPayload,
} from "../src/keep-warm.ts";
import { spendingText } from "../src/warm-notice.ts";

test("the extension refreshes after Pi's own warming would (10% of the lifetime) and before compacting before expiry", () => {
	assert.equal(warmLeadMs(3_600_000, 20_000), 180_000, "1-hour cache: 3 min before expiry; Pi refreshes at 6 min");
	assert.equal(warmLeadMs(1_800_000, 20_000), 90_000);
	assert.equal(
		warmLeadMs(300_000, 20_000),
		25_000,
		"5-minute cache: 25 s before expiry; Pi refreshes at 30 s, compaction runs at 20 s",
	);
});

function refreshQuote(input: number, output: number, cacheRead: number, cacheWrite: number, size = 600_000) {
	const reading = summary("acme/model", {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 300,
		textRates: [{ when: {}, value: { input, output, cache_read: cacheRead, cache_write: { "*": cacheWrite } } }],
	});
	const verdict = mayDispatch({
		kind: "refresh",
		modelDataOn: true,
		data: catalogOf([reading]),
		route: piRoute({ provider: "acme", id: "model" }, false),
		marker: null,
		size,
		carried: null,
		evidence: undefined,
		serviceTier: null,
		at: "2026-12-01T12:00:00Z",
	});
	assert.ok(verdict.ok, JSON.stringify(verdict));
	return verdict.quote;
}

test("a refresh needs savings on the published write price after the read and one output token", () => {
	for (const quote of [
		refreshQuote(0, 0, 0, 0),
		refreshQuote(0, 15, 0, 0),
		refreshQuote(3, 15, 0.3, 0.1),
		refreshQuote(1, 15, 1, 1),
		refreshQuote(2, 0, 2, 4),
		refreshQuote(3, 15, 0.3, 3.75, 0),
	]) {
		assert.equal(refreshLimitOf(quote), 0);
		assert.ok(missCostOf(quote) >= 0);
	}
	const gpt = refreshQuote(2, 8, 0.2, 2);
	assert.equal(missCostOf(gpt), 1.08);
	assert.equal(refreshLimitOf(gpt), 8);
});

test("one miss funds the idle period and a tenth of the context caps writes regardless of ledger spending", () => {
	const quote = refreshQuote(3, 15, 0.3, 3.75);
	const budget = {
		priced: true,
		refreshCost: quote.expected,
		missCost: missCostOf(quote),
		refreshLimit: refreshLimitOf(quote),
		writeLimit: writeLimitOf(quote.size),
	};
	assert.equal(budget.refreshCost, 0.180015);
	assert.equal(budget.missCost, 2.07);
	assert.equal(gateAllows(budget, { spent: 1000, refreshes: 10, written: 0 }), true);
	assert.deepEqual([budget.refreshLimit, budget.writeLimit], [11, 60_000]);
	// The token rule: writes that hits add up to end it at a tenth of the context.
	assert.equal(gateAllows(budget, { spent: 0, refreshes: 2, written: 59_999 }), true);
	assert.equal(gateAllows(budget, { spent: 0, refreshes: 2, written: 60_000 }), false);
	// After a settlement: at a limit, warming ends.
	assert.equal(budgetReached(budget, { spent: 0, refreshes: 10, written: 0 }), false);
	assert.equal(budgetReached(budget, { spent: 0, refreshes: 11, written: 0 }), true);
	assert.equal(budgetReached(budget, { spent: 0, refreshes: 1, written: 60_000 }), true);
	// The amounts are money only where the period is billed per use.
	const perUse = { ...budget, billing: "per_use" as const };
	assert.equal(
		spendingText(perUse, { spent: 1.98, refreshes: 11, written: 0 }),
		"11 of 11 refreshes, $1.98 spent (estimated at providers.dev's published prices), a miss costs $2.07",
	);
	assert.equal(
		spendingText(perUse, { spent: 0.5, unknown: true, refreshes: 3, written: 0 }),
		"3 of 11 refreshes, cost unknown (a refresh reported no usage, or a price it needs is not published), a miss costs $2.07",
	);
	assert.equal(
		spendingText({ ...budget, billing: "included" }, { spent: 1.98, refreshes: 11, written: 0 }),
		"11 of 11 refreshes, on a plan, quota rather than money",
	);
	for (const billing of [null, undefined])
		assert.equal(
			spendingText({ ...budget, billing }, { spent: 1.98, refreshes: 11, written: 0 }),
			"11 of 11 refreshes, billing not known",
		);
});

test("the rule as the settings say it", () => {
	assert.equal(
		keepWarmRule(120, true),
		`re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; ${WARM_LIMIT_RULE}`,
	);
	assert.match(WARM_LIMIT_RULE, /how many refreshes one cache miss pays for .* a tenth of the context/);
	assert.equal(
		keepWarmRule(120, false),
		"re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; sends none for this model and leaves keeping it warm to Pi (providers.dev publishes no price for this model, so the cost of a miss is unknown)",
	);
	assert.equal(keepWarmRule(0, true), "off");
	// The gateway stops warming (a payload rule it cannot rule out, or not confirmed): its reason, priced or not.
	for (const priced of [false, true])
		assert.equal(
			keepWarmRule(120, priced, false, REFUSED.gatewayUnconfirmed),
			`re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; sends none for this model and stops idle warming (${REFUSED.gatewayUnconfirmed})`,
		);
	assert.equal(
		keepWarmRule(120, false, false, undefined, true),
		"re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; sends none for this model (providers.dev publishes no price for this model, so the cost of a miss is unknown)",
	);
	// A priced model no refresh is timed on: that reason, and Pi may keep it warm.
	assert.equal(
		keepWarmRule(120, true, false, undefined, false, REFUSED.openRouterTimed),
		`re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; sends none for this model and leaves keeping it warm to Pi (${REFUSED.openRouterTimed})`,
	);
	assert.deepEqual([0, 0.0031, 0.14, 2.0700069].map(formatUsd), ["$0", "$0.0031", "$0.14", "$2.07"]);
});

test("the cache is kept warm only while it would otherwise cool inside the window after Pi went idle", () => {
	const idle = 0;
	assert.equal(wantsWarm(54 * 60_000, idle, 120), true);
	assert.equal(wantsWarm(119 * 60_000, idle, 120), true);
	assert.equal(wantsWarm(120 * 60_000, idle, 120), false, "the cache already lasts to the end of the window");
	assert.equal(wantsWarm(5 * 60_000, idle, 0), false, "off");
});

test("a request with Claude's budget-based thinking cannot be re-sent with a one-token answer; adaptive thinking and other APIs can", () => {
	assert.equal(canReplay({ model: "claude", thinking: { type: "enabled", budget_tokens: 8000 } }), false);
	assert.equal(canReplay({ model: "claude", thinking: { type: "adaptive" } }), true);
	assert.equal(canReplay({ model: "gpt", reasoning: { effort: "high" } }), true);
});

test("the warm-up re-sends the captured request unchanged except for the output limit the provider built", () => {
	const captured = {
		model: "claude",
		max_tokens: 64_000,
		system: "s",
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const built = warmPayload("anthropic-messages", { model: "other", max_tokens: 1, messages: [] }, captured);
	assert.deepEqual(built, { payload: { ...captured, max_tokens: 1 } });
	assert.equal(captured.max_tokens, 64_000, "the captured request is not changed");
	// Building takes the provider's limit keys as they are; whether they may leave is the last gate's check.
	assert.deepEqual(
		warmPayload("openai-responses", { input: [] }, { input: ["x"], max_output_tokens: 32_000 }),
		{ payload: { input: ["x"] } },
		"a limit the provider leaves out is dropped",
	);
	assert.deepEqual(warmPayload("openai-responses", { max_output_tokens: 16 }, { input: ["x"] }), {
		payload: { input: ["x"], max_output_tokens: 16 },
	});
	assert.deepEqual(warmPayload("anthropic-messages", "nope", captured), {
		reason: "the provider payload is not an object",
	});
	assert.deepEqual(warmPayload("bedrock-converse-stream", {}, captured), {
		reason: "this API's requests are not re-sent by the extension (bedrock-converse-stream)",
	});
});

test("a nested limit and a per-request value are taken from the refresh's own request; the rest, and the captured request, stay as they were", () => {
	const sentSignal = new AbortController().signal;
	const freshSignal = new AbortController().signal;
	const captured = {
		model: "gemini",
		contents: [{ role: "user", parts: [{ text: "hi" }] }],
		config: { temperature: 1, maxOutputTokens: 64_000, abortSignal: sentSignal, systemInstruction: "s" },
	};
	const built = warmPayload(
		"google-generative-ai",
		{ model: "gemini", contents: [], config: { maxOutputTokens: 1, abortSignal: freshSignal } },
		captured,
	) as { payload: typeof captured };
	assert.deepEqual(built.payload, { ...captured, config: { ...captured.config, maxOutputTokens: 1 } });
	assert.equal(built.payload.config.abortSignal, freshSignal, "the refresh is aborted by its own signal");
	assert.equal(captured.config.maxOutputTokens, 64_000, "the captured request is not changed");
	assert.equal(captured.config.abortSignal, sentSignal);
	const interactions = {
		model: "g",
		input: [],
		generation_config: { thinking_level: "low", max_output_tokens: 8192 },
	};
	assert.deepEqual(warmPayload("google-interactions", { generation_config: { max_output_tokens: 1 } }, interactions), {
		payload: { ...interactions, generation_config: { thinking_level: "low", max_output_tokens: 1 } },
	});
	assert.deepEqual(
		warmPayload("mistral-conversations", { maxTokens: 1 }, { model: "m", messages: [], maxTokens: 8192 }),
		{ payload: { model: "m", messages: [], maxTokens: 1 } },
	);
});

test("the absolute cap: a refresh payload carries its limit where its format's row says, at most the limit Pi's adapter builds for one token", () => {
	assert.deepEqual(limitWithinCap("anthropic-messages", { max_tokens: 1 }), { ok: true });
	assert.deepEqual(limitWithinCap("openai-completions", { max_completion_tokens: 1 }), { ok: true });
	assert.deepEqual(
		limitWithinCap("openai-responses", { max_output_tokens: 16 }),
		{ ok: true },
		"16 is the minimum OpenAI Responses accepts",
	);
	assert.deepEqual(limitWithinCap("anthropic-messages", { max_tokens: 1025 }), {
		reason:
			"the refresh would ask for up to 1025 output tokens (max_tokens), above the 1 a refresh of anthropic-messages may",
	});
	assert.match((limitWithinCap("anthropic-messages", { max_tokens: 16_385 }) as { reason: string }).reason, /16385/);
	assert.match(
		(limitWithinCap("openai-responses", { max_output_tokens: 17 }) as { reason: string }).reason,
		/above the 16/,
	);
	assert.match(
		(limitWithinCap("openai-completions", { max_tokens: 1, max_completion_tokens: 8192 }) as { reason: string })
			.reason,
		/8192/,
		"every known key",
	);
	assert.match(
		(limitWithinCap("anthropic-messages", { max_tokens: "1" }) as { reason: string }).reason,
		/above the 1/,
		"not a number",
	);
	for (const value of [-1, 0, 0.5])
		assert.ok(
			"reason" in limitWithinCap("anthropic-messages", { max_tokens: value }),
			`${value}: a positive integer only`,
		);
	assert.deepEqual(limitWithinCap("anthropic-messages", { inferenceConfig: { maxTokens: 1 } }), {
		reason: "the refresh carries no output limit the extension knows, so it could generate a full answer",
	});
	assert.deepEqual(limitWithinCap("bedrock-converse-stream", { max_tokens: 1 }), {
		reason: "this API's requests are not re-sent by the extension (bedrock-converse-stream)",
	});
	// Nested and renamed limits.
	assert.deepEqual(limitWithinCap("google-generative-ai", { config: { maxOutputTokens: 1 } }), { ok: true });
	assert.deepEqual(limitWithinCap("google-vertex", { config: { maxOutputTokens: 2 } }), {
		reason:
			"the refresh would ask for up to 2 output tokens (config.maxOutputTokens), above the 1 a refresh of google-vertex may",
	});
	assert.deepEqual(limitWithinCap("google-generative-ai", { maxOutputTokens: 1, config: {} }), {
		reason: "the refresh carries no output limit the extension knows, so it could generate a full answer",
	});
	assert.deepEqual(limitWithinCap("google-interactions", { generation_config: { max_output_tokens: 1 } }), {
		ok: true,
	});
	assert.match(
		(limitWithinCap("mistral-conversations", { maxTokens: 8192 }) as { reason: string }).reason,
		/8192 output tokens \(maxTokens\)/,
	);
	assert.deepEqual(limitWithinCap("mistral-conversations", { max_tokens: 1 }), {
		reason: "the refresh carries no output limit the extension knows, so it could generate a full answer",
	});
	assert.deepEqual(limitWithinCap("azure-openai-responses", { max_output_tokens: 16 }), { ok: true });
	// A Responses model whose compat sends no output limit (supportsMaxOutputTokens false): no refresh leaves.
	assert.deepEqual(limitWithinCap("openai-responses", { model: "gpt-6.3-astra", input: [] }), {
		reason: "the refresh carries no output limit the extension knows, so it could generate a full answer",
	});
	assert.equal(outputLimitPath("openai-responses", { model: "gpt-6.3-astra", input: [] }), undefined);
	assert.equal(outputLimitPath("google-vertex", { config: { maxOutputTokens: 8192 } }), "config.maxOutputTokens");
	assert.equal(outputLimitPath("openai-codex-responses", { max_output_tokens: 8192 }), "max_output_tokens");
});

test("the thinking level of a refresh is read from the captured payload", () => {
	assert.equal(payloadThinking("anthropic-messages", { thinking: { type: "disabled" }, max_tokens: 64_000 }), "off");
	assert.equal(payloadThinking("anthropic-messages", { max_tokens: 64_000 }), "off");
	assert.equal(
		payloadThinking("anthropic-messages", { thinking: { type: "adaptive" }, output_config: { effort: "high" } }),
		"high",
	);
	assert.equal(
		payloadThinking("anthropic-messages", { thinking: { type: "adaptive" }, output_config: { effort: "max" } }),
		"off",
		"no Pi level: off, the smallest limit",
	);
	assert.equal(payloadThinking("openai-completions", { reasoning_effort: "low" }), "low");
	assert.equal(payloadThinking("openai-completions", {}), "off");
	assert.equal(payloadThinking("openai-responses", { reasoning: { effort: "medium" } }), "medium");
	const raised = { type: "configuration_update", reasoning: { effort: "high" } };
	const codex = (input: unknown[]) =>
		payloadThinking("openai-codex-responses", { reasoning: { effort: "low" }, input });
	assert.deepEqual([codex([]), codex([raised, { role: "user" }])], ["low", "high"], "the last effort the session set");
});

test("the cache a request asks for, from every marker wherever it sits (R8)", () => {
	assert.deepEqual(
		[ttlMs("30m"), ttlMs("1h"), ttlMs("12h"), ttlMs("300s"), ttlMs("1d"), ttlMs(30)],
		[1_800_000, 3_600_000, 43_200_000, 300_000, null, null],
	);
	const read = (payload: Record<string, unknown>) => {
		const r = requestCache(payload);
		return {
			tier: r.tier,
			mixed: r.mixed,
			unreadable: r.unreadable,
			markers: r.markers.map((m) => `${m.at}=${m.tier ?? "-"}/${m.ms ?? "-"}`),
		};
	};
	const one = { type: "ephemeral", ttl: "1h" };
	const five = { type: "ephemeral" };
	assert.deepEqual(
		read({ input: [] }),
		{ tier: "short", mixed: false, unreadable: undefined, markers: [] },
		"no marker: the default cache",
	);
	// Anthropic: top level, system, tools, message content; without ttl it states no lifetime: the route's default holds
	// (providers.dev's), which this reading does not know.
	assert.deepEqual(read({ cache_control: five }).markers, ["cache_control=short/-"]);
	assert.deepEqual(read({ cache_control: { type: "ephemeral", ttl: "5m" } }).markers, ["cache_control=short/300000"]);
	const stock = {
		system: [{ type: "text", text: "s", cache_control: one }],
		tools: [{ name: "t", cache_control: one }],
		messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: one }] }],
	};
	assert.deepEqual(read(stock), {
		tier: "long",
		mixed: false,
		unreadable: undefined,
		markers: [
			"system[0].cache_control=long/3600000",
			"tools[0].cache_control=long/3600000",
			"messages[0].content[0].cache_control=long/3600000",
		],
	});
	const mixed = read({
		system: [{ type: "text", text: "s", cache_control: one }],
		messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: five }] }],
	});
	assert.deepEqual(
		[mixed.mixed, mixed.markers.length],
		[true, 2],
		"the reviewer's request: 1 h on the system prompt, the default on the conversation",
	);
	assert.equal(
		read({ tools: [{ name: "t", cache_control: five }], cache_control: one }).mixed,
		true,
		"a tools marker counts",
	);
	assert.match(read({ cache_control: { type: "ephemeral", ttl: "2h" } }).unreadable ?? "", /cache_control/);
	assert.match(read({ cache_control: "ephemeral" }).unreadable ?? "", /cache_control/);
	// OpenAI and Kimi.
	assert.deepEqual(read({ prompt_cache_retention: "24h" }).markers, ["prompt_cache_retention=long/-"]);
	assert.deepEqual(read({ prompt_cache_retention: "in_memory" }).tier, "short");
	assert.match(read({ prompt_cache_retention: "7d" }).unreadable ?? "", /prompt_cache_retention/);
	assert.deepEqual(
		read({ prompt_cache_retention: "24h", prompt_cache_options: { mode: "implicit", ttl: "1h" } }),
		{
			tier: "long",
			mixed: false,
			unreadable: undefined,
			markers: ["prompt_cache_retention=long/-", "prompt_cache_options.ttl=long/3600000"],
		},
		"Kimi's long option",
	);
	assert.deepEqual(
		read({ prompt_cache_options: { ttl: "30m" } }).markers,
		["prompt_cache_options.ttl=short/1800000"],
		"OpenAI's explicit mode: the default cache, 30 minutes",
	);
	const gpt = read({
		prompt_cache_options: { ttl: "30m" },
		input: [
			{
				role: "developer",
				content: [{ type: "input_text", text: "s", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }],
			},
		],
	});
	assert.deepEqual(
		[gpt.mixed, gpt.markers],
		[true, ["prompt_cache_options.ttl=short/1800000", "input[0].content[0].prompt_cache_breakpoint=-/43200000"]],
	);
	assert.deepEqual(
		read({ input: [{ prompt_cache_breakpoint: { mode: "explicit" } }] }).markers,
		[],
		"a breakpoint without its own ttl states nothing",
	);
	assert.match(read({ prompt_cache_options: { ttl: "1d" } }).unreadable ?? "", /prompt_cache_options/);
	assert.equal(
		read({ prompt_cache_retention: "24h", cache_control: five }).mixed,
		true,
		"an extended and a default marker",
	);
	// An unknown type or mode is not read as the default cache.
	assert.match(read({ cache_control: { type: "future-type" } }).unreadable ?? "", /future-type/);
	assert.match(read({ cache_control: { type: "future-type", ttl: "1h" } }).unreadable ?? "", /future-type/);
	assert.match(read({ prompt_cache_options: { mode: "future-mode" } }).unreadable ?? "", /future-mode/);
	assert.match(
		read({ input: [{ prompt_cache_breakpoint: { mode: "future-mode" } }] }).unreadable ?? "",
		/future-mode/,
	);
	assert.deepEqual(
		read({ prompt_cache_options: { mode: "explicit" } }).markers,
		[],
		"a known mode without a ttl states nothing",
	);
});

test("whether the request carries thinking that prevents a one-token refresh", () => {
	assert.equal(whyNotReplayable({ thinking: { type: "adaptive" } }), undefined);
	assert.equal(whyNotReplayable({ messages: [] }), undefined);
	assert.equal(
		whyNotReplayable({ thinking: { type: "enabled" } }),
		'the request turns thinking on (thinking: { type: "enabled" }), which a refresh capped at one output token cannot re-send as it was',
	);
	assert.match(
		whyNotReplayable({ thinking: { type: "enabled", budget_tokens: 1024 } }) ?? "",
		/with a budget of 1024 tokens/,
	);
});

test("the cache tier a payload shows it was sent for", () => {
	const block = (ttl?: string) => ({
		type: "text",
		text: "s",
		cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) },
	});
	assert.equal(payloadTier("anthropic-messages", { system: [block("1h")], messages: [] }), "long");
	assert.equal(
		payloadTier("anthropic-messages", { system: [block()], messages: [{ role: "user", content: [block()] }] }),
		"short",
	);
	assert.equal(payloadTier("anthropic-messages", { messages: [] }), undefined, "no cache_control: not shown");
	assert.equal(payloadTier("openai-completions", { prompt_cache_retention: "24h" }), "long");
	assert.equal(
		payloadTier("openai-completions", { prompt_cache_options: { mode: "implicit", ttl: "1h" } }),
		"long",
		"Kimi's long cache",
	);
	// A request in OpenAI's formats that asks for no longer cache asks for the default (short) tier, whatever Pi's retention.
	assert.equal(payloadTier("openai-completions", { messages: [] }), "short");
	assert.equal(
		payloadTier("openai-codex-responses", { model: "gpt-6.2-astra", input: [], prompt_cache_key: "s" }),
		"short",
		"Pi's ChatGPT sign-in sends no lifetime",
	);
	assert.equal(
		payloadTier("provimux-codex-responses", { model: "gpt-6.2-astra", input: [], prompt_cache_key: "s" }),
		"short",
		"a proxy's own API on the Responses format",
	);
	const developer = {
		role: "developer",
		content: [{ type: "input_text", text: "s", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }],
	};
	assert.equal(
		payloadTier("openai-responses", { input: [developer], prompt_cache_options: { ttl: "30m" } }),
		"short",
		"the conversation's 30 minutes; the 12 hours are the prefix's",
	);
	// Which tier "12h" names is the route's data (the profile of the option with that value), not this reading: by its
	// markers alone it is the short tier.
	assert.equal(
		payloadTier("openai-responses", { input: [], prompt_cache_options: { ttl: "12h" } }),
		"short",
		"the markers alone",
	);
	assert.equal(
		payloadTier("openai-completions", {
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }] },
			],
		}),
		"long",
		"Claude through Chat Completions",
	);
	// Other formats show no tier without a marker the extension reads.
	assert.equal(payloadTier("google-generative-ai", { contents: [] }), undefined);
});

test("cached share and labels", () => {
	assert.equal(cachedShare({ input: 2, cacheRead: 692_000, cacheWrite: 0 }) > 0.99, true);
	assert.equal(cachedShare({ input: 0, cacheRead: 0, cacheWrite: 692_000 }), 0);
	assert.equal(cachedShare({ input: 0, cacheRead: 0, cacheWrite: 0 }), 0);
	assert.deepEqual([0, 30, 60, 90, 120, 480].map(keepWarmLabel), ["off", "30 min", "1 h", "1.5 h", "2 h", "8 h"]);
	assert.deepEqual(KEEP_WARM_CHOICES.map(keepWarmLabel), [
		"off",
		"30 min",
		"1 h",
		"2 h",
		"3 h",
		"4 h",
		"6 h",
		"8 h",
		"12 h",
		"24 h",
	]);
	// A value from the settings file that is not offered takes its place in the cycle, as the menu builds it.
	const withOwn = [...new Set([...KEEP_WARM_CHOICES, 90])].sort((a, b) => a - b).map(keepWarmLabel);
	assert.deepEqual(withOwn.slice(0, 5), ["off", "30 min", "1 h", "1.5 h", "2 h"]);
	assert.equal(new Set(withOwn).size, withOwn.length, "every label names one value");
});

test("the rule explains why an unknown cache price prevents a refresh", () => {
	assert.match(
		keepWarmRule(120, false, true),
		/sends none for this model and leaves keeping it warm to Pi \(providers.dev publishes no cache-read or cache-write price for this model, so what a refresh or a miss costs is unknown\)$/,
	);
});

test("a refresh's answer overruns its output limit above twice its format's cap and 64 tokens; a format without a row has none", () => {
	for (const [api, cap] of [
		["anthropic-messages", 1],
		["openai-responses", 16],
		["google-generative-ai", 1],
	] as const) {
		assert.equal(refreshOutputOverrun(api, cap), undefined, api);
		assert.equal(refreshOutputOverrun(api, 64), undefined, api);
		assert.equal(
			refreshOutputOverrun(api, 65),
			`the last refresh returned 65 output tokens, above its cap of ${cap}`,
			api,
		);
	}
	assert.equal(refreshOutputOverrun("bedrock-converse-stream", 10_000), undefined);
});
