import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	HOUR,
	NO_PRICES,
	WITH_WRITE,
	cacheKeeper,
	clock,
	clockText,
	flush,
	formatRemaining,
	fresh,
	harness,
	online,
} from "./keep-warm-harness.ts";
import { lastFooter, plainMarker, refreshesOf, withRetention } from "./keep-warm-cases.ts";

// ------------------------------------------------- the footer: only what the extension read, and only for this model

// The retention Pi asks for, for one test: Pi's short default, as the reviewer's cases ran with.
const shortRetention = (t: { after: (fn: () => void) => void }) => {
	const before = process.env.PI_CACHE_RETENTION;
	delete process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (before === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = before;
	});
};

test("footer: a request whose cache markers the extension does not read (Bedrock's cachePoint) says nothing of what was sent", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	fresh();
	// Claude on Bedrock asks for the one-hour cache twice, in Bedrock's own form; the answer reports a one-hour write.
	const cachePoint = { cachePoint: { type: "default", ttl: "1h" } };
	const sent = {
		modelId: "us.anthropic.claude-sonnet-5-5",
		system: [{ text: "s" }, cachePoint],
		messages: [{ role: "user", content: [{ text: "hi" }, cachePoint] }],
		inferenceConfig: { maxTokens: 8192 },
	};
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: {
			provider: "amazon-bedrock",
			id: "us.anthropic.claude-sonnet-5-5",
			api: "bedrock-converse-stream",
			promptCache: { short: 300, long: 3600 },
		},
		sent,
		answer: { cacheWrite: 1, cacheWrite1h: 1 },
	});
	h.emit("agent_settled");
	// It said "⚠ sent default cache" before.
	assert.equal(
		lastFooter(h),
		"cache warm · 60m left · keep-warm: Pi's (bedrock-converse-stream not re-sent) · long 1h (in use) · short 5m · api $3/$15 per M",
	);
});

test("footer: a GPT request counts the conversation's lifetime it asked for, OpenAI's 30-minute default where it asked none, not the 12 hours of the longer retention", async (t) => {
	// The working day through Provimux: providers.dev's openai/gpt-6.2-astra (30 minutes, 12 hours long), Pi asking for
	// the longer cache, and pi-provimux's adapter (Pi's ChatGPT one on Provimux's API) sending no lifetime at all.
	const cases: [string, Record<string, unknown>, Record<string, unknown>, string][] = [
		[
			"through Provimux",
			{ provider: "provimux", id: "gpt-6.2-astra", api: "provimux-codex-responses" },
			{
				model: "gpt-6.2-astra",
				input: [
					{ role: "developer", content: "s" },
					{ role: "user", content: "hi" },
				],
				prompt_cache_key: "s1",
				store: false,
				stream: true,
			},
			// pi-provimux's stream is re-sent where pinned; this request carries no output limit a refresh could cap.
			"cache warm · 30m left · keep-warm: Pi's (no output limit) · short 30m (in use) · long 12h · api $3/$15 per M",
		],
		[
			"through Pi's ChatGPT sign-in",
			{ provider: "openai-codex", id: "gpt-6.2-astra", api: "openai-codex-responses" },
			{
				model: "gpt-6.2-astra",
				input: [
					{ role: "developer", content: "s" },
					{ role: "user", content: "hi" },
				],
				prompt_cache_key: "s1",
				store: false,
				stream: true,
			},
			"cache warm · 30m left · keep-warm: Pi's (openai-codex-responses not re-sent) · short 30m (in use) · long 12h · sent default cache (retention long) · api $3/$15 per M",
		],
		[
			"on OpenAI's API, the conversation's stated 30 minutes",
			{ provider: "openai", id: "gpt-6.2-astra", api: "openai-responses" },
			{
				model: "gpt-6.2-astra",
				input: [
					{ role: "developer", content: "s" },
					{ role: "user", content: "hi" },
				],
				prompt_cache_key: "s1",
				prompt_cache_options: { ttl: "30m" },
				max_output_tokens: 8192,
				store: false,
				stream: true,
			},
			// Kept warm by the extension (one lifetime in this request), at the 30 minutes.
			"cache warm · 30m left · keep-warm 2h until UNTIL, 0 of 11 refreshes · short 30m (in use) · long 12h · sent 30m (retention long) · api $3/$15 per M",
		],
		[
			"on OpenAI's API with a 12-hour breakpoint beside the conversation's 30 minutes (two lifetimes, not this extension's)",
			{ provider: "openai", id: "gpt-6-cyber", api: "openai-responses" },
			{
				model: "gpt-6-cyber",
				input: [
					{
						role: "developer",
						content: [
							{ type: "input_text", text: "s", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } },
						],
					},
					{ role: "user", content: "hi" },
				],
				prompt_cache_key: "pi-project",
				prompt_cache_options: { ttl: "30m" },
				max_output_tokens: 8192,
				store: false,
				stream: true,
			},
			// Pi's (two lifetimes); the countdown is the conversation's, which dies at 30 minutes. It said "12h left" before.
			"cache warm · 30m left · keep-warm: Pi's (several cache lifetimes) · short 30m (in use) · long 12h · ⚠ sent 30m + 12h · api $3/$15 per M",
		],
	];
	for (const [label, model, sent, footer] of cases) {
		clock();
		t.after(() => mock.timers.reset());
		online(t);
		withRetention(t, "long");
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			ui: true,
			cost: WITH_WRITE,
			model: { ...model, promptCache: { short: 1800, long: 43_200 } },
			sent,
		});
		h.emit("agent_settled");
		// It said "cache warm · 12h left · … · long 12h (in use) · short 30m" before: the retention, not the request.
		assert.equal(lastFooter(h), footer.replace("UNTIL", clockText(Date.now() + 2 * HOUR)), label);
		assert.match(await h.command("cache-keeper"), /lifetime 30 min/, label);
		if (footer.includes("UNTIL")) continue;
		// The countdown ends at the 30 minutes: cold once they have passed.
		await h.idle(31 * 60_000);
		assert.match(lastFooter(h) ?? "", /^cache cold/, label);
	}
});

test("footer: after a model switch, the new model's lifetimes and price, and nothing in use or sent until it makes a request", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	fresh();
	// Claude with the one-hour cache, kept warm by the extension.
	const sent = {
		model: "claude",
		max_tokens: 64_000,
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const gemini = {
		provider: "google",
		id: "gemini-3.8-pro",
		api: "google-generative-ai",
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
	};
	const geminiCached = { ...gemini, id: "gemini-3.8-cached", promptCache: { short: 300, long: 3600 } };
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		sent,
		answer: CONFIRMING_HOUR,
		moreModels: [gemini, geminiCached],
	});
	h.emit("agent_settled");
	// The retention in force is Pi's short default, so the request's hour is said against it.
	// Kept warm by the extension (keep-warm 2 h): the goal, until when, and its budget.
	assert.equal(
		lastFooter(h),
		`cache warm · 60m left · keep-warm 2h until ${clockText(Date.now() + 2 * HOUR)}, 0 of 11 refreshes · long 1h (in use) · short 1h · sent 1h (retention short) · api $3/$15 per M`,
	);
	h.ctx.model = gemini as never;
	h.emit("model_select");
	// It said "long 1h (in use) · short unknown · api $1.25/$10 per M" before.
	// Keep-warm is still on and set to 2 h: said as the setting, nothing about a period this model has not started.
	assert.equal(lastFooter(h), "keep-warm 2h · cache lifetime unknown · api $1.25/$10 per M");
	// A model with lifetimes of its own: both shown, neither in use.
	h.ctx.model = geminiCached as never;
	h.emit("model_select");
	assert.equal(lastFooter(h), "keep-warm 2h · short 5m · long 1h · api $1.25/$10 per M");
	// Back on Claude, which has answered in this session: the request was forgotten with the switch, so the extension
	// can't refresh the period any more: it is Pi's, and the tier in use is still the one the period's request asked for
	// (the stated hour), with the lifetime its clock counts.
	h.ctx.model = h.model as never;
	h.emit("model_select");
	assert.equal(
		lastFooter(h),
		"keep-warm: Pi's (you switched model or branch, or compacted) · long 1h (in use) · short 1h · api $3/$15 per M",
	);
	assert.equal(h.decide(), undefined, "Pi's warming decides");

	// A period left to Pi is said for its own model only.
	fresh();
	const left = harness({
		ui: true,
		lifetime: 300,
		cost: WITH_WRITE,
		thinking: { type: "enabled", budget_tokens: 1024 },
		moreModels: [gemini],
	});
	left.emit("agent_settled");
	assert.match(lastFooter(left)!, /^cache warm · 5m left · keep-warm: Pi's \(thinking on\) · /);
	left.ctx.model = gemini as never;
	left.emit("model_select");
	assert.equal(lastFooter(left), "keep-warm 2h · cache lifetime unknown · api $1.25/$10 per M");
});

test("footer: a countdown counted from another model's answer is said to be so, also where the current model has made no request yet, after a switch and after /reload; not for the same model, nor during a run", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	withRetention(t, "long");
	const kimi = {
		provider: "moonshotai",
		id: "kimi-k3",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.ai/v1",
		promptCache: { short: 300, long: 3600 },
		cost: WITH_WRITE,
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	};
	for (const keepWarmMinutes of [0, 120]) {
		clock();
		fresh({ keepWarmMinutes });
		// A Claude answer at the 1-hour cache; then a switch to Kimi K3, which has made no request.
		const h = harness({
			ui: true,
			cost: WITH_WRITE,
			model: { provider: "anthropic", id: "claude-sonnet-4-6", promptCache: { short: 300, long: 3600 } },
			moreModels: [kimi],
		});
		h.emit("agent_settled");
		assert.doesNotMatch(lastFooter(h) ?? "", /another model's/, `${keepWarmMinutes}: the same model`);
		h.ctx.model = kimi as never;
		h.emit("model_select");
		mock.timers.tick(1000);
		// The switch itself stops the countdown; where one is shown, it says whose it is.
		assert.ok(
			!/^cache warm/.test(lastFooter(h) ?? "") || /another model's/.test(lastFooter(h) ?? ""),
			`${keepWarmMinutes}: after the switch`,
		);
		// /reload, /resume, /fork: the extension starts the session again with the same branch.
		h.emit("session_start", { reason: "reload" });
		mock.timers.tick(1000);
		const pi = keepWarmMinutes > 0 ? " · keep-warm: Pi's (request not seen)" : "";
		assert.equal(
			lastFooter(h),
			`cache warm · 59m left · ⚠ countdown on another model's long tier${pi} · short 5m · long 1h · api $3/$15 per M`,
			`${keepWarmMinutes}: after /reload`,
		);
		// During a run, no countdown is said, nor the warning.
		h.state.idle = false;
		h.emit("agent_start");
		assert.doesNotMatch(lastFooter(h) ?? "", /another model's/, `${keepWarmMinutes}: during a run`);
		h.state.idle = true;
		mock.timers.reset();
	}
});

test("footer: an aborted answer that read the cache is not the one the countdown counts from, so the other-model warning follows the answer it does count from", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	const kimi = {
		provider: "moonshotai",
		id: "kimi-k3",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.ai/v1",
		promptCache: { short: 300, long: 3600 },
	};
	const claude = {
		provider: "anthropic",
		id: "claude-sonnet-4-6",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		promptCache: { short: 300, long: 3600 },
		cost: WITH_WRITE,
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	};
	for (const keepWarmMinutes of [0, 120]) {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: false });
		// A Kimi answer at the short cache; then Claude, whose answer read the cache and was interrupted.
		const h = harness({ ui: true, cost: WITH_WRITE, model: kimi, cached: 120_000, moreModels: [claude] });
		h.emit("agent_settled");
		mock.timers.tick(10_000);
		h.ctx.model = claude as never;
		h.emit("model_select");
		const aborted = {
			role: "assistant",
			content: [],
			timestamp: Date.now(),
			stopReason: "aborted",
			provider: claude.provider,
			model: claude.id,
			usage: { input: 2, output: 0, cacheRead: 120_000, cacheWrite: 0 },
		};
		h.branch.push({
			type: "message",
			id: "claude-aborted",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: aborted,
		} as never);
		h.emit("session_start", { reason: "reload" });
		mock.timers.tick(1000);
		// The countdown is Kimi's answer's: said beside it while Claude is selected.
		assert.match(
			lastFooter(h) ?? "",
			/^cache warm · \d+m left · ⚠ countdown on another model's \w+ tier · /,
			`${keepWarmMinutes}: Claude selected`,
		);
		h.ctx.model = { ...h.model } as never;
		h.emit("model_select");
		h.emit("session_start", { reason: "reload" });
		mock.timers.tick(1000);
		assert.match(lastFooter(h) ?? "", /^cache warm · \d+m left · /, `${keepWarmMinutes}: back on Kimi`);
		assert.doesNotMatch(
			lastFooter(h) ?? "",
			/another model's/,
			`${keepWarmMinutes}: back on Kimi, its own answer's countdown`,
		);
		mock.timers.reset();
	}
});

test("footer: with keep-warm off, a countdown on another model's tier is said to be so, beside the model's own tier", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	fresh({ keepWarmMinutes: 0 });
	// An earlier model wrote the one-hour cache; then Kimi K3, whose answers report no tier, at the short tier Pi asks for.
	const earlier = {
		type: "message",
		id: "e",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "assistant",
			content: [],
			provider: "claude-bridge",
			model: "bridge-claude",
			timestamp: 0,
			stopReason: "stop",
			usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 },
		},
	};
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		before: [earlier],
		model: {
			provider: "moonshotai",
			id: "kimi-k3",
			api: "openai-completions",
			baseUrl: "https://api.moonshot.ai/v1",
			promptCache: { short: 300, long: 3600 },
		},
		sent: { model: "kimi-k3", max_tokens: 8192, messages: [{ role: "user", content: "hi" }] },
	});
	h.emit("agent_settled");
	// The countdown itself is unchanged (it counts the long tier the earlier model reported, as the released version
	// does); the footer no longer puts it beside Kimi's short tier as if they were one. It said
	// "cache warm · 60m left · short 5m (in use) · long 1h · sent default cache · api $3/$15 per M" before.
	assert.equal(
		lastFooter(h),
		"cache warm · 60m left · ⚠ countdown on another model's long tier · short 5m (in use) · long 1h · sent default cache · api $3/$15 per M",
	);
	// Without the earlier model's write, the same session reads as one.
	fresh({ keepWarmMinutes: 0 });
	const alone = harness({
		ui: true,
		cost: WITH_WRITE,
		model: {
			provider: "moonshotai",
			id: "kimi-k3",
			api: "openai-completions",
			baseUrl: "https://api.moonshot.ai/v1",
			promptCache: { short: 300, long: 3600 },
		},
		sent: { model: "kimi-k3", max_tokens: 8192, messages: [{ role: "user", content: "hi" }] },
	});
	alone.emit("agent_settled");
	assert.equal(
		lastFooter(alone),
		"cache warm · 5m left · short 5m (in use) · long 1h · sent default cache · api $3/$15 per M",
	);
});

// ---------------------------------------------------- the footer: "sent" says what the request stated, and warns only on a difference

const retentionFor = (t: { after: (fn: () => void) => void }, value: "short" | "long") => {
	const before = process.env.PI_CACHE_RETENTION;
	if (value === "long") process.env.PI_CACHE_RETENTION = "long";
	else delete process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (before === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = before;
	});
};

// A Claude request with one cache_control, with or without a stated ttl.
const claudeSent = (ttl?: string) => ({
	model: "claude",
	max_tokens: 64_000,
	system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }],
	messages: [{ role: "user", content: "hi" }],
	thinking: { type: "adaptive" },
});

const anthropicApi = { provider: "anthropic", id: "claude-sonnet-5-5", promptCache: { short: 300, long: 3600 } };

// /reload (or /resume, /fork) as Pi does it: the old instance shuts down and a new one starts the session on the same
// branch, without the request the old one saw. Pi's retention marker, which the new instance sets, is restored after.
function reload(h: ReturnType<typeof harness>, t: { after: (fn: () => void) => void }) {
	const marker = process.env.PI_CACHE_KEEPER_RETENTION;
	t.after(() => {
		if (marker === undefined) delete process.env.PI_CACHE_KEEPER_RETENTION;
		else process.env.PI_CACHE_KEEPER_RETENTION = marker;
	});
	h.emit("session_shutdown");
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	cacheKeeper({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerEntryRenderer: () => {},
		events: { on: () => () => {}, emit: () => {} },
		registerCommand: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "high",
	} as never);
	handlers.get("session_start")?.({ reason: "reload" }, h.ctx);
	t.after(() => handlers.get("session_shutdown")?.({}, h.ctx));
}

test("footer: a route whose short tier lasts an hour, the request asking for the short tier: short is in use, no warning, also after /reload", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	retentionFor(t, "short");
	fresh({ keepWarmMinutes: 0, cacheRetention: "short" });
	// The request states no lifetime; the answer reports the one-hour write, which is this route's short tier.
	const h = harness({ ui: true, sent: claudeSent(), answer: { cacheWrite: 1, cacheWrite1h: 1 } });
	Object.assign(h.ctx.modelRegistry, {
		isUsingOAuth: () => true,
		getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
	});
	h.emit("agent_settled");
	// 0.5.1 said "cache warm · 60m left · long 1h (in use) · short 1h · sent short · sub, no per-token price".
	assert.equal(
		lastFooter(h),
		"cache warm · 60m left · short 1h (in use) · long 1h · sent short · sub, no per-token price",
	);
	h.state.idle = false;
	h.emit("agent_start");
	// 0.5.0 said "cache in use · long 1h (in use) · short 1h · ⚠ sent 5m · sub, no per-token price".
	assert.equal(lastFooter(h), "cache in use · short 1h (in use) · long 1h · sent short · sub, no per-token price");
	h.state.idle = true;
	h.emit("agent_settled");
	// /reload: the request is gone; both tiers last an hour here, so the retention in force (short) is the one in use.
	reload(h, t);
	assert.equal(lastFooter(h), "cache warm · 60m left · short 1h (in use) · long 1h · sub, no per-token price");
});

// The third review's footer: a route whose short tier lasts an hour, kept warm by the extension; its refresh at 3,421 s
// reads 95% and writes the rest into the five-minute cache (the gateway fell back to an API key), so the period is Pi's
// and its cache counts five minutes from that refresh. The countdown, the lifetime in use and "sent" say the same five
// minutes (it said "short 1h (in use)" beside "4m left").
test("footer: after a hand-over to a five-minute write, the countdown, the lifetime in use, what was sent and /cache-keeper say five minutes", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	fresh({ compactBeforeExpiry: false, keepWarmMinutes: 240 });
	const h = harness({
		lifetime: 3600,
		cost: WITH_WRITE,
		ui: true,
		sent: plainMarker,
		answer: CONFIRMING_HOUR,
		respond: () => ({ usage: { cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 } }),
	});
	h.emit("agent_settled");
	await h.idle(3_430_000);
	await flush();
	assert.deepEqual(
		refreshesOf(h).map((w) => w.at),
		[3_421_000],
	);
	const left = formatRemaining(3_721_000 - Date.now());
	assert.equal(
		lastFooter(h),
		`cache warm · ${left} left · ⚠ keep-warm ended (the request can't be re-sent): 1 of 11 refreshes, $0.28 spent (estimated at providers.dev's published prices), a miss costs $2.07 · short 5m (in use) · long 1h · ⚠ sent short · api $3/$15 per M`,
	);
	assert.match(
		await h.command("cache-keeper"),
		new RegExp(`\ncache: ${left} left \\(lifetime 5 min, the shortest lifetime read since\\)\n`),
	);
});

test("footer, sent: Anthropic's API, retention short (the short tier, 5 minutes on the route) and long (the stated hour)", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	retentionFor(t, "short");
	fresh({ keepWarmMinutes: 0, cacheRetention: "short" });
	const short = harness({
		ui: true,
		cost: WITH_WRITE,
		model: anthropicApi,
		sent: claudeSent(),
		answer: { cacheWrite: 1, cacheWrite1h: 0 },
	});
	short.emit("agent_settled");
	// 0.5.0 said "sent 5m": a lifetime the request does not state.
	assert.equal(
		lastFooter(short),
		"cache warm · 5m left · short 5m (in use) · long 1h · sent short · api $3/$15 per M",
	);
	// After /reload only the 5 minutes the countdown runs on tell the tier: the short one, as before.
	reload(short, t);
	assert.equal(lastFooter(short), "cache warm · 5m left · short 5m (in use) · long 1h · api $3/$15 per M");
	// Restored after the test by the retentionFor above.
	process.env.PI_CACHE_RETENTION = "long";
	fresh({ keepWarmMinutes: 0 });
	const long = harness({
		ui: true,
		cost: WITH_WRITE,
		model: anthropicApi,
		sent: claudeSent("1h"),
		answer: { cacheWrite: 1, cacheWrite1h: 1 },
	});
	long.emit("agent_settled");
	assert.equal(lastFooter(long), "cache warm · 60m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M");
	reload(long, t);
	assert.equal(lastFooter(long), "cache warm · 60m left · long 1h (in use) · short 5m · api $3/$15 per M");
});

test("footer, sent: a stated hour whose answer's split was not told (Pi's 0, never five minutes) is the hour in use, with nothing to warn about", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	retentionFor(t, "long");
	fresh({ keepWarmMinutes: 0 });
	// The request states an hour; the answer's 1-hour count is 0, which Pi also reports for a split the provider left out:
	// not told, so the hour the request states (R5's next source) is what the countdown runs on.
	const h = harness({
		ui: true,
		cost: WITH_WRITE,
		model: anthropicApi,
		sent: claudeSent("1h"),
		answer: { cacheWrite: 1, cacheWrite1h: 0 },
	});
	h.emit("agent_settled");
	assert.equal(lastFooter(h), "cache warm · 60m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M");
});

test("footer: a subscription login shows the prices the extension counts with; without any, no per-token price", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	retentionFor(t, "long");
	fresh({ keepWarmMinutes: 0 });
	const login = { isUsingOAuth: () => true, getProvider: () => ({ auth: { oauth: { isSubscription: true } } }) };
	// Claude on a subscription login, with the model's prices (Pi's catalog, providers.dev or your own).
	const priced = harness({
		ui: true,
		cost: WITH_WRITE,
		model: anthropicApi,
		sent: claudeSent("1h"),
		answer: { cacheWrite: 1, cacheWrite1h: 1 },
	});
	Object.assign(priced.ctx.modelRegistry, login);
	priced.emit("agent_settled");
	// 0.5.1 said "… · sent 1h · sub, no per-token price".
	assert.equal(
		lastFooter(priced),
		"cache warm · 60m left · long 1h (in use) · short 5m · sent 1h · sub, counted at $3/$15 per M",
	);
	// A model priced at $0 has none.
	fresh({ keepWarmMinutes: 0 });
	const free = harness({
		ui: true,
		cost: NO_PRICES,
		model: anthropicApi,
		sent: claudeSent("1h"),
		answer: { cacheWrite: 1, cacheWrite1h: 1 },
	});
	Object.assign(free.ctx.modelRegistry, login);
	free.emit("agent_settled");
	assert.equal(
		lastFooter(free),
		"cache warm · 60m left · long 1h (in use) · short 5m · sent 1h · sub, no per-token price",
	);
});

// ------------------------------------------------------------------------------- the footer: the keep-warm goal

test("footer: keep-warm's goal, with the time it runs to and the budget, while the extension keeps the period warm; nothing with keep-warm off", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	const values = " · short 5m (in use) · long 5m · sent default cache · api $3/$15 per M";
	// Keep-warm off: nothing about it.
	fresh({ keepWarmMinutes: 0 });
	const off = harness({ ui: true, lifetime: 300, cost: WITH_WRITE });
	off.emit("agent_settled");
	assert.equal(lastFooter(off), `cache warm · 5m left${values}`);
	// On (2 h), waiting for the first refresh: the goal, until when (Pi went idle at the answer), nothing spent yet. The
	// model data shows the model's published cache-read price, so the budget is in dollars.
	clock();
	fresh();
	const h = harness({ ui: true, lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	const until = clockText(Date.now() + 2 * HOUR);
	assert.equal(lastFooter(h), `cache warm · 5m left · keep-warm 2h until ${until}, 0 of 11 refreshes${values}`);
	// After a refresh: what it cost, and the countdown starts again.
	await h.idle(280_000);
	await flush();
	assert.equal(h.warms.length, 1);
	// The refresh went out 25 s before expiry, 5 s ago: the countdown started again from it.
	assert.equal(lastFooter(h), `cache warm · 4m left · keep-warm 2h until ${until}, 1 of 11 refreshes${values}`);
	// During a run the extension keeps nothing warm: the setting only.
	h.state.idle = false;
	h.emit("agent_start");
	assert.equal(lastFooter(h), `cache in use · keep-warm 2h${values}`);
});

test("footer: on a model without published prices keep-warm is Pi's, and the footer says why; a period left to Pi still says so, without the goal", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	online(t);
	shortRetention(t);
	fresh({});
	const h = harness({ ui: true, lifetime: 300, cost: NO_PRICES });
	h.emit("agent_settled");
	const values = " · short 5m (in use) · long 5m · sent default cache · api, price unknown";
	assert.equal(lastFooter(h), `cache warm · 5m left · keep-warm: Pi's (price unknown)${values}`);
	await h.idle(280_000);
	await flush();
	assert.equal(h.warms.length, 0, "a refresh is paid: none on an unknown price");
	assert.equal(lastFooter(h), `cache warm · 0:20 left · keep-warm: Pi's (price unknown)${values}`);
	// Left to Pi (a request with thinking on): the existing text, no goal.
	clock();
	fresh({});
	const left = harness({
		ui: true,
		lifetime: 300,
		cost: WITH_WRITE,
		thinking: { type: "enabled", budget_tokens: 1024 },
	});
	left.emit("agent_settled");
	assert.equal(
		lastFooter(left),
		"cache warm · 5m left · keep-warm: Pi's (thinking on) · short 5m (in use) · long 5m · sent default cache · api $3/$15 per M",
	);
});
