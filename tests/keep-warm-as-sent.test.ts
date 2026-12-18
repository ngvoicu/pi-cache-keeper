import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	HOUR,
	WITH_WRITE,
	allTraces,
	clock,
	fresh,
	harness,
	traces,
	withPiWarmer,
} from "./keep-warm-harness.ts";
import {
	GPT_DATA,
	GPT_MISTIMED,
	MODELS,
	adapterPayload,
	claude,
	noNetwork,
	ownedRefresh,
	piTools,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";

// --------------------------------------------- R8: the request as sent, never the setting

const FIVE_AND_HOUR = { short: 300, long: 3600 };

// Pi's real warmer beside the extension, keep-warm off and on: what Pi decided, what the handler answered, what the
// extension sent, and what /cache-keeper says.
async function besidePi(make: () => ReturnType<typeof harness>, keepWarmMinutes: number, span: number) {
	clock();
	fresh({ keepWarmMinutes, compactBeforeExpiry: false });
	const h = make();
	const pi = withPiWarmer(h);
	pi.start();
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	const decided = h.decide();
	await pi.advance(span);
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
}

async function leftToPi(make: () => ReturnType<typeof harness>, reason: RegExp, span = 2 * HOUR) {
	const off = await besidePi(make, 0, span);
	const on = await besidePi(make, 120, span);
	assert.equal(on.decided, undefined, "the handler returns nothing");
	assert.ok(on.answers.every((a) => a === undefined));
	assert.deepEqual(on.pi, off.pi, "Pi decides as with keep-warm off");
	assert.equal(on.attempts, 0, "the extension sends nothing");
	assert.match(on.shown, new RegExp(`left to Pi's own warming: ${reason.source}`));
}

// The reviewer's request: 1 hour on the system prompt, Anthropic's default marker (no ttl: 5 minutes) on the conversation.
async function mixedClaude() {
	const sent = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	const last = (sent.messages as { content: { cache_control?: Record<string, unknown> }[] }[]).at(-1)!.content.at(-1)!;
	assert.deepEqual(last.cache_control, { type: "ephemeral", ttl: "1h" });
	last.cache_control = { type: "ephemeral" };
	return sent;
}

const openRouterClaude = (control: Record<string, unknown>) => ({
	...MODELS.openrouter["anthropic/claude-sonnet-5.5"],
	api: "openai-responses",
	baseUrl: "https://openrouter.ai/api/v1",
	compat: { supportsLongCacheRetention: false },
	samplingParams: { cache_control: control },
	promptCache: FIVE_AND_HOUR,
	cost: WITH_WRITE,
});

test("R8: the reviewer's Claude request (1 h on the system prompt, the default marker on the conversation) is Pi's, whatever the answer reports", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const sent = await mixedClaude();
	for (const answer of [{ cacheWrite: 120_000, cacheWrite1h: 8_000 }, {}]) {
		await leftToPi(
			() => harness({ model: { ...claude(), cost: WITH_WRITE }, sent, answer, stream: viaRealAdapter(claude()) }),
			/the request carries more than one cache lifetime/,
		);
	}
});

test("R8: variants of mixed Claude markers are Pi's: the default on the system prompt with 1 h on the conversation; a tools marker", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const flipped = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	(flipped.system as { cache_control?: unknown }[])[0].cache_control = { type: "ephemeral" };
	await leftToPi(
		() => harness({ model: { ...claude(), cost: WITH_WRITE }, sent: flipped, stream: viaRealAdapter(claude()) }),
		/the request carries more than one cache lifetime/,
	);
	const tools = {
		...(await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: "long" }, systemAndUser)),
		tools: [
			{
				name: "read",
				description: "d",
				input_schema: { type: "object" },
				cache_control: { type: "ephemeral", ttl: "5m" },
			},
		],
	};
	await leftToPi(
		() => harness({ model: { ...claude(), cost: WITH_WRITE }, sent: tools, stream: viaRealAdapter(claude()) }),
		/the request carries more than one cache lifetime/,
	);
});

test("R8: the reviewer's OpenRouter Claude on Responses with a top-level default marker is the 5-minute cache, refreshed before it expires; with 1 h it is the 1-hour one", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	for (const [control, at, lifetime] of [
		[{ type: "ephemeral" }, 276_000, 300],
		[{ type: "ephemeral", ttl: "5m" }, 276_000, 300],
		[{ type: "ephemeral", ttl: "1h" }, 3_421_000, 3600],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const model = openRouterClaude(control);
		const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
		assert.deepEqual(sent.cache_control, control, "the adapter put the marker at the top level");
		const h = harness({ model, sent, stream: viaRealAdapter(model) });
		assert.equal(await ownedRefresh(h), at, JSON.stringify(control));
		assert.equal(h.warms.length, 1);
		assert.equal(traces().find((r) => r.event === "warm" && r.action !== "pi-stopped").lifetimeSeconds, lifetime);
	}
});

test("R8: the tier is the one the request asks for, not the setting", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	const cases: [string, string | undefined, string, number][] = [
		["setting long, default markers only", "long", "short", 276_000],
		["setting short, 1-hour markers", undefined, "long", 3_421_000],
	];
	for (const [label, setting, built, at] of cases) {
		withRetention(t, setting);
		clock();
		fresh({ compactBeforeExpiry: false });
		const sent = await adapterPayload(claude(), { maxTokens: 8192, cacheRetention: built }, systemAndUser);
		const h = harness({
			model: { ...claude(), cost: WITH_WRITE, promptCache: FIVE_AND_HOUR },
			sent,
			...(built === "long" ? { answer: CONFIRMING_HOUR } : {}),
			stream: viaRealAdapter(claude()),
		});
		assert.equal(await ownedRefresh(h), at, label);
	}
	// No marker at all, model data for both tiers, the setting long: the default cache.
	withRetention(t, "long");
	clock();
	fresh({ compactBeforeExpiry: false });
	const plain = harness({ lifetime: 300, cost: WITH_WRITE, model: { promptCache: FIVE_AND_HOUR } });
	assert.equal(await ownedRefresh(plain), 276_000, "no marker: short");
});

test("R8: an answer that reports cache writes in both buckets, or a bucket whose lifetime is not the request's, is Pi's", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, "long");
	const oneHour = {
		model: "claude",
		max_tokens: 64_000,
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const cases: [string, Record<string, unknown> | undefined, Record<string, number>, RegExp][] = [
		[
			"both tiers",
			oneHour,
			{ cacheWrite: 120_000, cacheWrite1h: 8_000 },
			/the answer reports cache writes in both tiers/,
		],
	];
	for (const [label, sent, answer, reason] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ cost: WITH_WRITE, model: { promptCache: FIVE_AND_HOUR }, sent, answer });
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, label);
		assert.match(await h.command("cache-keeper"), reason, label);
		await h.idle(2 * HOUR);
		assert.equal(h.state.attempts, 0, label);
	}
	// The same tier reported: owned.
	clock();
	fresh({ compactBeforeExpiry: false });
	const same = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: oneHour,
		answer: { cacheWrite: 120_000, cacheWrite1h: 120_000 },
	});
	assert.equal(await ownedRefresh(same), 3_421_000);
	// Its split not told (Pi's 1-hour count of 0): unconfirmed 1h is refused and stops Pi.
	clock();
	fresh({ compactBeforeExpiry: false });
	const untold = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		sent: oneHour,
		answer: { cacheWrite: 120_000, cacheWrite1h: 0 },
	});
	untold.emit("agent_settled");
	assert.deepEqual(untold.decide(), { action: "stop" }, "the 1-hour request, its split not told: Pi stopped");
	await untold.idle(2 * HOUR);
	assert.equal(untold.state.attempts, 0, "the 1-hour request, its split not told: nothing sent");
	// No reportedMs upgrade on an unadvertised 1h write where route data gives 5 minutes.
	clock();
	fresh({ compactBeforeExpiry: false });
	const unstated = harness({
		cost: WITH_WRITE,
		model: { promptCache: FIVE_AND_HOUR },
		answer: { cacheWrite: 120_000, cacheWrite1h: 120_000 },
	});
	unstated.emit("agent_settled");
	assert.deepEqual(unstated.decide(), { action: "stop" }, "unadvertised 1-hour bucket: Pi stopped");
	await unstated.idle(2 * HOUR);
	assert.equal(unstated.state.attempts, 0, "unadvertised 1-hour bucket: nothing sent");
});

test("R8: without declared data, no published lifetime is never warmed", async (t) => {
	t.after(() => mock.timers.reset());
	withRetention(t, "long");
	const marked = (control: Record<string, unknown>) => ({
		model: "claude",
		max_tokens: 64_000,
		system: [{ type: "text", text: "s", cache_control: control }],
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	});
	for (const [control, answer] of [
		[
			{ type: "ephemeral", ttl: "1h" },
			{ cacheWrite: 120_000, cacheWrite1h: 120_000 },
		],
		[{ type: "ephemeral" }, { cacheWrite: 120_000, cacheWrite1h: 120_000 }],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			cost: WITH_WRITE,
			model: { provider: "gateway", promptCache: undefined },
			sent: marked(control),
			answer,
		});
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" });
		await h.idle(2 * HOUR);
		assert.equal(h.state.attempts, 0);
	}
	// A marker without ttl whose answer's split was not told (Pi's 0): no lifetime from it, and none declared: Pi's.
	clock();
	fresh({ compactBeforeExpiry: false });
	const untold = harness({
		cost: WITH_WRITE,
		model: { provider: "gateway", promptCache: undefined },
		sent: marked({ type: "ephemeral" }),
		answer: { cacheWrite: 120_000, cacheWrite1h: 0 },
	});
	untold.emit("agent_settled");
	assert.equal(untold.decide(), undefined, "a split not told is never five minutes");
});

test("R8: no lifetime is assumed for a model family: GPT-6.1 Sol with no published lifetime is Pi's on OpenAI's API and elsewhere; with providers.dev's 30 minutes it is owned on both", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	const real = MODELS.openai["gpt-6.1-sol"];
	for (const baseUrl of ["https://gateway.example/v1", real.baseUrl]) {
		for (const promptCache of [undefined, GPT_DATA]) {
			clock();
			fresh({ compactBeforeExpiry: false });
			const model = { ...real, baseUrl, promptCache, cost: WITH_WRITE };
			const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
			const h = harness({ model, sent, stream: viaRealAdapter(model) });
			if (promptCache) {
				assert.equal(await ownedRefresh(h), 1_711_000, baseUrl);
				continue;
			}
			h.emit("agent_settled");
			assert.equal(h.decide(), undefined, baseUrl);
			assert.match(
				await h.command("cache-keeper"),
				/left to Pi's own warming: the cache lifetime is unknown/,
				baseUrl,
			);
			await h.idle(HOUR);
			assert.equal(h.state.attempts, 0, baseUrl);
		}
	}
});

test("a period left to Pi reads its cache as with keep-warm off: GPT-6.1 Sol asking for 12 hours is not compacted at 29m40s, with or without tools", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	// The reviewer's request: a model option asks for 12 hours on the conversation; providers.dev's 30 min and 12 h.
	const model = {
		...MODELS.openai["gpt-6.1-sol"],
		samplingParams: { prompt_cache_options: { ttl: "12h" } },
		promptCache: GPT_DATA,
		cost: WITH_WRITE,
	};
	for (const tools of [[], piTools]) {
		const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser, tools);
		assert.deepEqual(sent.prompt_cache_options, { ttl: "12h" });
		const runOnce = async (keepWarmMinutes: number, ms: number) => {
			clock();
			fresh({ keepWarmMinutes, compactBeforeExpiry: true, minContextTokens: 140_000 });
			const h = harness({ model, sent, cached: 180_000, stream: viaRealAdapter(model) });
			h.emit("agent_settled");
			const decided = h.decide();
			await h.idle(ms);
			const shown = (await h.command("cache-keeper")).split("\n").find((l) => l.startsWith("cache:"));
			// The record that the session is left to Pi (keep-warm on only) is the one difference, said once.
			const all = allTraces();
			assert.ok(all.filter((r) => r.action === "left").length <= 1);
			return {
				decided,
				compacts: h.state.compacts,
				compactedAt: h.state.compactedAt,
				attempts: h.state.attempts,
				traces: all.filter((r) => r.action !== "left"),
				shown,
			};
		};
		const label = tools.length ? "with tools" : "as the reviewer built it, without tools";
		const on = await runOnce(120, 35 * 60_000);
		const off = await runOnce(0, 35 * 60_000);
		// Without tools the shared prefix gives the request two lifetimes: Pi's. With tools it carries 12h alone, which
		// providers.dev's control names as the long option: the extension takes the period on its 12 hours (it sends
		// nothing: the cache outlasts the 2-hour window).
		assert.deepEqual(on.decided, tools.length ? { action: "stop" } : undefined, label);
		assert.match(on.shown ?? "", /lifetime 720 min/, `${label}: the countdown follows 12 hours`);
		assert.deepEqual([on.compacts, on.attempts], [0, 0], `${label}: no summary at 29m40s, nothing sent`);
		assert.deepEqual(
			[off.compacts, off.attempts, off.shown],
			[0, 0, on.shown],
			`${label}: the same as with keep-warm off`,
		);
		// To the end of the 12 hours: OpenAI's answers show only that the cache was used, so compacting before expiry times
		// its summary by the 12 hours providers.dev publishes, 20 s before they end, the same with keep-warm off.
		const onLong = await runOnce(120, 12 * HOUR);
		const offLong = await runOnce(0, 12 * HOUR);
		assert.deepEqual([onLong.compacts, onLong.compactedAt], [1, 1_000 + 12 * HOUR - 20_000], label);
		assert.deepEqual(
			[onLong.compacts, onLong.compactedAt, onLong.attempts],
			[offLong.compacts, offLong.compactedAt, offLong.attempts],
			`${label}: as with keep-warm off`,
		);
		mock.timers.reset();
	}
});

test("owned or left alone: where one refresh costs as much as the miss it avoids, the period is Pi's from its start", async (t) => {
	t.after(() => mock.timers.reset());
	// A cached read priced almost like a write: a miss costs less than a refresh.
	const flat = { input: 1, output: 1, cacheRead: 0.9, cacheWrite: 1 };
	await leftToPi(
		() => harness({ lifetime: 300, cost: flat }),
		/at this model's prices a refresh costs as much as a miss/,
	);
	// A published zero write price (never the input price in its place): a miss costs nothing more.
	await leftToPi(
		() => harness({ lifetime: 300, cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 0 } }),
		/providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read, so there is nothing to keep warm/,
	);
	// A real discount: owned, and the refresh goes out.
	clock();
	fresh({ compactBeforeExpiry: false });
	assert.equal(await ownedRefresh(harness({ lifetime: 300, cost: WITH_WRITE })), 276_000);
});

test("the reason for thinking names what the request carries, for any provider: DeepSeek on Chat Completions with thinking on", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	noNetwork(t);
	fresh({ compactBeforeExpiry: false });
	const real = MODELS.deepseek["deepseek-v4-pro"];
	const sent = await adapterPayload(real, { maxTokens: 8192, reasoning: "high" }, systemAndUser);
	assert.equal(
		(sent.thinking as { type?: string } | undefined)?.type,
		"enabled",
		"the real adapter turns thinking on",
	);
	const h = harness({ model: { ...real, cost: WITH_WRITE }, sent, stream: viaRealAdapter(real) });
	h.emit("agent_settled");
	assert.equal(h.decide(), undefined);
	const shown = await h.command("cache-keeper");
	assert.match(
		shown,
		/left to Pi's own warming: the request turns thinking on \(thinking: \{ type: "enabled" \}\), which a refresh capped at one output token cannot re-send as it was/,
	);
	assert.doesNotMatch(shown, /Claude/);
});

test("R8: the ordinary cases with Pi's real adapters and tools: Claude and Kimi K3, long and short; GPT-6.1 Sol owned at 30 min with either retention; GPT with the shared prefix left to Pi", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	const cases: [string, string, "long" | "short", number | undefined][] = [
		["anthropic", "claude-sonnet-4-6", "long", 3_421_000],
		["anthropic", "claude-sonnet-4-6", "short", 276_000],
		["moonshotai", "kimi-k3", "long", 3_421_000],
		["moonshotai", "kimi-k3", "short", 276_000],
		["openai", "gpt-6.1-sol", "short", 1_711_000],
		// With Pi's tools first in the request, GPT-6.1 Sol gets no shared prefix: owned at 30 min (without tools: Pi's).
		["openai", "gpt-6.1-sol", "long", 1_711_000],
		["openai", "gpt-5.6-cyber", "long", undefined],
	];
	for (const [provider, id, retention, at] of cases) {
		withRetention(t, retention === "long" ? "long" : undefined);
		clock();
		fresh({ compactBeforeExpiry: false });
		const real = MODELS[provider][id];
		// providers.dev's lifetimes for each: Pi's catalog's where it has them, Kimi K3's 5 minutes and hour, OpenAI's 30
		// minutes and 12 hours.
		const model = {
			...real,
			promptCache: real.promptCache ?? (provider === "openai" ? GPT_DATA : { short: 300, long: 3600 }),
			cost: WITH_WRITE,
		};
		const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: retention }, systemAndUser);
		const h = harness({
			model,
			sent,
			...(provider === "anthropic" && retention === "long" ? { answer: CONFIRMING_HOUR } : {}),
			stream: viaRealAdapter(model),
		});
		const label = `${id} ${retention}`;
		if (at === undefined) {
			h.emit("agent_settled");
			// Left to Pi, whose warming times by the long tier's 12 hours: the conversation's cache is the 30-minute one.
			assert.deepEqual(h.decide(), { action: "stop" }, label);
			const shown = await h.command("cache-keeper");
			assert.match(shown, /the request carries more than one cache lifetime/, label);
			assert.match(shown, GPT_MISTIMED, label);
		} else assert.equal(await ownedRefresh(h), at, label);
	}
});
