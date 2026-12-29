import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	E,
	NO_BREAKDOWN,
	WITH_WRITE,
	clock,
	flush,
	fresh,
	harness,
	newProcess,
	online,
	readSettings,
	settings,
	traces,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import {
	GPT_DATA,
	HALF_MISS,
	MODELS,
	MODEL_KEY,
	RULE,
	adapterPayload,
	claude,
	countOf,
	inMemory,
	keepWarmLineOf,
	misses,
	nextPeriod,
	noNetwork,
	sse,
	systemAndUser,
	withRetention,
} from "./keep-warm-cases.ts";

// --------------------------------------------- R9: two misses in a row, then Pi, with a warning and a way back

const warningFor = (kinds: string) =>
	`Two refreshes in a row without a hit for ${MODEL_KEY} (${kinds}), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`;

const WARNING = warningFor("both missed the cache");

const FALLBACK_STATUS = "⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)";

const fallbackLineAt = (at: number, model = MODEL_KEY, kinds = "both missed the cache") =>
	`two refreshes in a row without a hit for ${model} (the last at ${new Date(at).toTimeString().slice(0, 5)}): ${kinds}, so it is left to Pi's own warming; /cache-keeper-warm starts keeping it warm again`;

test("R9: one miss ends only its period; the next period is owned and refreshes, and a hit sets the count back to zero", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: (n) => (n === 1 ? HALF_MISS : {}) });
	assert.deepEqual(await nextPeriod(h, true), { decided: { action: "stop" }, refreshed: 1 });
	assert.deepEqual(
		traces()
			.filter((r) => r.stop)
			.map((r) => [r.action, r.stop]),
		[["missed", "missed"]],
	);
	assert.equal(countOf(), 1);
	// The miss keeps its own line in the transcript, a saved entry, with what it read and cost.
	assert.deepEqual(
		h.entries.map((e) => [e.customType, e.data.level, e.data.text]),
		[
			[
				"cache-keeper-refresh",
				"warning",
				`Keeping the cache warm read only 50% of 600k from the cache, so it wrote the context again: $1.22; 1 of 11 refreshes, $1.22 spent ${E}, a miss costs $2.07. Stopped until your next message.`,
			],
		],
	);
	assert.deepEqual(
		await nextPeriod(h),
		{ decided: { action: "stop" }, refreshed: 1 },
		"the next period is owned and refreshes",
	);
	assert.equal(countOf(), 0, "a hit sets it back to zero");
	assert.ok(!h.notes.includes(WARNING));
});

test("R9: miss, hit, miss: still owned", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: (n) => (n === 2 ? {} : HALF_MISS) });
	await nextPeriod(h, true);
	await nextPeriod(h);
	await nextPeriod(h);
	assert.equal(countOf(), 1);
	assert.ok(!h.notes.includes(WARNING));
	mock.timers.tick(1000);
	h.run(true);
	assert.deepEqual(h.decide(), { action: "stop" }, "owned after miss, hit, miss");
});

test("R9: two misses in a row: left to Pi from the next period's start, warned once, shown in the footer and /cache-keeper, logged once; another model is unaffected; /cache-keeper-warm starts it again", async (t) => {
	online(t);
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		ui: true,
		respond: () => HALF_MISS,
		moreModels: [
			{
				provider: "direct",
				id: "sub/other",
				contextWindow: 1_000_000,
				maxTokens: 64_000,
				promptCache: { short: 300, long: 300 },
				cost: WITH_WRITE,
			},
		],
	});
	// Every notification, also those a command's output would clear from the harness's notes.
	const said: string[] = [];
	const notify = h.ctx.ui.notify;
	h.ctx.ui.notify = (text: string) => {
		said.push(text);
		notify(text);
	};
	await nextPeriod(h, true);
	assert.equal(countOf(), 1);
	assert.deepEqual(
		await nextPeriod(h),
		{ decided: { action: "stop" }, refreshed: 1 },
		"one miss: the next period is still owned",
	);
	const secondAt = h.warms[1].at;
	const line = fallbackLineAt(secondAt);
	assert.equal(said.filter((n) => n === WARNING).length, 1, "the warning");
	assert.deepEqual(
		traces()
			.filter((r) => r.leftToPi)
			.map((r) => [r.action, r.stop, r.leftToPi]),
		[["missed", "missed", line]],
		"logged once",
	);
	// From that moment the period reads as left to Pi (the decision handler returns nothing).
	assert.equal(await keepWarmLineOf(h), `${RULE}; ${line}`);
	assert.equal(h.decide(), undefined, "the period of the second miss: Pi's from then on");
	// The next period: Pi's from its start.
	const third = await nextPeriod(h);
	assert.deepEqual(third, { decided: undefined, refreshed: 0 }, "the handler returns nothing, nothing is sent");
	assert.equal(await keepWarmLineOf(h), `${RULE}; ${line}`);
	// The footer says it right after the countdown, also once the cache has gone cold and no countdown runs.
	assert.ok(
		h.statuses.some((s) => s.text?.startsWith(`cache warm · 4m left · ${FALLBACK_STATUS} · `)),
		"the footer, with the countdown",
	);
	assert.equal(
		h.statuses.at(-1)?.text,
		`cache cold · next message full price · ${FALLBACK_STATUS} · short 5m (in use) · long 5m · sent default cache · api $3/$15 per M`,
		"and without one",
	);
	assert.ok((await h.command("cache-keeper-settings")).includes(line), "the settings line");
	assert.deepEqual(await nextPeriod(h), { decided: undefined, refreshed: 0 }, "and the next");
	assert.equal(said.filter((n) => n === WARNING).length, 1, "warned once");
	assert.equal(traces().filter((r) => r.leftToPi).length, 1);
	// Another model in the same process: unaffected.
	h.ctx.model = { ...h.model, id: "sub/other" };
	assert.deepEqual((await nextPeriod(h)).decided, { action: "stop" }, "another model");
	assert.equal(await keepWarmLineOf(h).then((l) => l?.includes("two refreshes in a row")), false);
	h.ctx.model = h.model;
	// /cache-keeper-warm: cleared for every model; nothing sent, nothing else changed.
	const attempts = h.state.attempts;
	assert.equal(
		await h.command("cache-keeper-warm"),
		`pi-cache-keeper no longer leaves ${MODEL_KEY} to Pi's own warming: it can keep it warm again after your next answer, or in this break if its warming had not ended, where the usual conditions allow. The count of refreshes in a row without a hit is set back to zero for direct/sub/other too.`,
	);
	assert.equal(h.state.attempts, attempts, "the command sends nothing");
	assert.deepEqual([misses()?.fallback.size, misses()?.counts.size], [0, 0]);
	assert.ok(!h.statuses.at(-1)?.text?.includes(FALLBACK_STATUS), "the footer no longer says it");
	assert.deepEqual((await nextPeriod(h)).decided, { action: "stop" }, "owned again from the next period");
	assert.equal(countOf(), 1, "counted from zero: one miss");
	assert.deepEqual((await nextPeriod(h)).decided, { action: "stop" }, "still owned after one miss");
	assert.equal(
		await h.command("cache-keeper-warm"),
		`pi-cache-keeper no longer leaves ${MODEL_KEY} to Pi's own warming: it can keep it warm again after your next answer, or in this break if its warming had not ended, where the usual conditions allow.`,
	);
	assert.equal(
		await h.command("cache-keeper-warm"),
		"Nothing to do: no model had been left to Pi's own warming, and no refresh without a hit was counted.",
	);
	settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false });
	assert.equal(
		await h.command("cache-keeper-warm"),
		"Nothing to do: no model had been left to Pi's own warming, and no refresh without a hit was counted. Keep-warm itself is off (keepWarmMinutes: 0), so this extension keeps nothing warm until you turn it on in /cache-keeper-settings (Keep the cache warm when idle); Pi's own warming is not affected.",
		"it does not turn keep-warm on",
	);
	assert.equal(readSettings().cacheKeeper.keepWarmMinutes, 0);
});

test("/cache-keeper-warm takes effect at the latest from the next message: a period already running whose warming had not ended is kept warm again at once", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	// Pi times its refreshes by the hour the running period's request states (else it is told to stop for its timing).
	withRetention(t, "long");
	fresh({ compactBeforeExpiry: false });
	// Another session's period, on the same model at the 1-hour cache (its request states the hour), owned and not ended.
	const tiers = { promptCache: { short: 300, long: 3600 } };
	const hourSent = {
		model: "claude",
		max_tokens: 64_000,
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		messages: [{ role: "user", content: "hi" }],
		thinking: { type: "adaptive" },
	};
	const running = harness({ cost: WITH_WRITE, model: tiers, sent: hourSent, answer: CONFIRMING_HOUR });
	running.emit("agent_settled");
	assert.deepEqual(running.decide(), { action: "stop" });
	// This session's two misses in a row on its 5-minute requests leave the model to Pi: the running period too.
	const missing = harness({ cost: WITH_WRITE, model: tiers, respond: () => HALF_MISS });
	await nextPeriod(missing, true);
	await nextPeriod(missing);
	assert.equal(running.decide(), undefined, "left to Pi");
	await missing.command("cache-keeper-warm");
	assert.deepEqual(running.decide(), { action: "stop" }, "kept warm again at once");
	await running.idle(3_000_000);
	await flush();
	assert.equal(running.warms.length, 1, "and refreshed before its cache expires");
});

test("R9: the count is of refreshes in a row without a hit: unreported ones count as misses do; a hit resets; one cancelled before it reported does not count", async (t) => {
	t.after(() => mock.timers.reset());
	const UNREPORTED = { usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 } };
	const run = async (
		_label: string,
		respond: (n: number) => Record<string, unknown>,
		periods: number,
		options: Partial<Options> = {},
	) => {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: respond as never, ...options });
		const said: string[] = [];
		const notify = h.ctx.ui.notify;
		h.ctx.ui.notify = (text: string) => {
			said.push(text);
			notify(text);
		};
		for (let i = 0; i < periods; i++) await nextPeriod(h, i === 0);
		mock.timers.tick(1000);
		h.run(true);
		await flush();
		return { h, said, decided: h.decide(), line: await keepWarmLineOf(h) };
	};
	// Unreported, unreported: left to Pi, warned once.
	let r = await run("unreported twice", () => UNREPORTED, 2);
	assert.equal(r.decided, undefined, "left to Pi");
	assert.equal(r.said.filter((n) => n === warningFor("neither reported what it cost")).length, 1, "warned once");
	assert.match(
		r.line ?? "",
		/two refreshes in a row without a hit for direct\/sub\/claude \(the last at \d\d:\d\d\): neither reported what it cost, so it is left to Pi's own warming; \/cache-keeper-warm starts keeping it warm again$/,
	);
	assert.deepEqual(
		traces()
			.filter((x) => x.leftToPi)
			.map((x) => [x.action, x.stop]),
		[["warm", "unknown"]],
		"logged once",
	);
	// Unreported, hit, unreported: still owned.
	r = await run("unreported, hit, unreported", (n) => (n === 2 ? {} : UNREPORTED), 3);
	assert.deepEqual(r.decided, { action: "stop" }, "still owned");
	assert.equal(countOf(), 1);
	// Miss, unreported: left to Pi, and said what the two were.
	r = await run("miss, unreported", (n) => (n === 1 ? HALF_MISS : UNREPORTED), 2);
	assert.equal(r.decided, undefined);
	assert.equal(
		r.said.filter((n) => n === warningFor("one missed the cache, one did not report what it cost")).length,
		1,
	);
	// Cancelled before it reported usage, twice (the user's next message): not counted, still owned.
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, hold: () => true });
	h.state.abortReports = false;
	await nextPeriod(h, true);
	await nextPeriod(h);
	await nextPeriod(h);
	assert.equal(h.warms.length, 3, "three went out, two of them cancelled by the next message");
	assert.equal(traces().filter((x) => x.action === "cancelled").length, 2);
	assert.equal(countOf(), 0, "not counted");
	assert.deepEqual(h.decide(), { action: "stop" }, "still owned");
});

test("R9: one miss counted, then the command with only a count to clear", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, respond: () => HALF_MISS });
	await nextPeriod(h, true);
	assert.equal(
		await h.command("cache-keeper-warm"),
		`No model had been left to Pi's own warming. The count of refreshes in a row without a hit is set back to zero for ${MODEL_KEY}.`,
	);
	assert.equal(countOf(), 0);
});

test("R9: the state belongs to the Pi process: a new extension instance (/new, /reload) finds it, a new process does not", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, respond: () => HALF_MISS });
	await nextPeriod(h, true);
	await nextPeriod(h);
	const line = fallbackLineAt(h.warms[1].at);
	for (const n of [1, 2]) {
		clock();
		const again = harness({ lifetime: 300, cost: WITH_WRITE, respond: () => HALF_MISS });
		assert.deepEqual(await nextPeriod(again, true), { decided: undefined, refreshed: 0 }, `instance ${n}`);
		assert.equal(await keepWarmLineOf(again), `${RULE}; ${line}`);
		clock();
		const other = harness({ lifetime: 300, cost: WITH_WRITE, model: { id: "sub/other" } });
		other.emit("agent_settled");
		assert.deepEqual(other.decide(), { action: "stop" }, `instance ${n}: another model`);
	}
	newProcess();
	clock();
	const restarted = harness({ lifetime: 300, cost: WITH_WRITE });
	restarted.emit("agent_settled");
	assert.deepEqual(restarted.decide(), { action: "stop" }, "a new process");
});

test("R9: an interrupted refresh that reported a miss counts; one that reported no usage neither counts nor resets", async (t) => {
	t.after(() => mock.timers.reset());
	const none = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const cases: [string, Partial<Options>, boolean][] = [
		[
			"error after usage",
			{
				respond: (n) =>
					n === 2 ? { stopReason: "error", errorMessage: "stream failed", ...HALF_MISS } : HALF_MISS,
			},
			true,
		],
		["abort after usage", { respond: () => HALF_MISS, hold: (n) => n === 2 }, true],
		[
			"error without usage",
			{ respond: (n) => (n === 2 ? { stopReason: "error", errorMessage: "stream failed", ...none } : HALF_MISS) },
			false,
		],
		["abort without usage", { respond: () => HALF_MISS, hold: (n) => n === 2 }, false],
	];
	for (const [label, options, counts] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, ...options });
		if (label === "abort without usage") h.state.abortReports = false;
		await nextPeriod(h, true);
		assert.equal(countOf(), 1, label);
		await nextPeriod(h);
		assert.equal(h.warms.length, 2, label);
		// An abort settles when the next real request starts; that run's period began before the settlement was known.
		if (options.hold) {
			mock.timers.tick(1000);
			h.run(true);
			await flush();
		}
		assert.equal(countOf(), counts ? 2 : 1, `${label}: the count`);
		assert.equal(misses()?.fallback.has(MODEL_KEY), counts, label);
		if (options.hold && counts) {
			// The period that started before the second miss was reported is Pi's from then on: Pi is not stopped for a
			// refresh the extension will not send, and nothing more leaves.
			assert.equal(h.decide("warm"), undefined, `${label}: the running period's handler returns nothing`);
			assert.match((await keepWarmLineOf(h)) ?? "", /two refreshes in a row without a hit for /, label);
			await h.idle(300_000);
			await flush();
			assert.equal(h.warms.length, 2, `${label}: nothing more leaves`);
		}
		mock.timers.tick(1000);
		h.run(true);
		assert.deepEqual(h.decide(), counts ? undefined : { action: "stop" }, `${label}: the next period`);
		if (!counts) {
			// Not reset either: the next miss is the second in a row.
			await h.idle(300_000);
			await flush();
			assert.equal(misses()?.fallback.has(MODEL_KEY), true, `${label}: the next miss makes two`);
		}
	}
});

test("R9: with Pi's real Anthropic adapter, a refresh whose stream fails after reporting 120,000 written and none read is a miss", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	fresh({ compactBeforeExpiry: false });
	const real = claude();
	const sent = await adapterPayload(real, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	const events = [
		{
			type: "message_start",
			message: {
				id: "m",
				type: "message",
				role: "assistant",
				model: real.id,
				content: [],
				stop_reason: null,
				usage: {
					input_tokens: 2,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 120_000,
					output_tokens: 1,
				},
			},
		},
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
	];
	const h = harness({
		model: { ...real, cost: WITH_WRITE },
		sent,
		answer: { cacheRead: 0, cacheWrite: 120_000, cacheWrite1h: 120_000 },
		stream: inMemory(real, "long", () => sse(events)),
		cached: 120_000,
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	await h.idle(3_420_000);
	await flush();
	const record = traces().find((r) => r.action === "failed");
	assert.ok(record?.usage, JSON.stringify(traces()));
	assert.deepEqual([record.usage.cacheRead, record.usage.cacheWrite], [0, 120_000]);
	// Writing 120,000 tokens read none from the cache: warming ends as a miss (its writes are past the token rule too).
	assert.equal(record.stop, "missed");
	assert.equal(countOf("anthropic/claude-sonnet-4-6"), 1);
});

test("a successful refresh whose usage shows no prompt (omitted, or output only), through Pi's real Chat Completions and Responses adapters: what it cost is unknown, so warming ends for the period and it counts as a refresh without a hit; two in a row leave the model to Pi", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	const completion = (usage?: Record<string, number>) =>
		sse([
			{
				id: "c",
				object: "chat.completion.chunk",
				created: 1,
				model: "m",
				choices: [{ index: 0, delta: { role: "assistant", content: "o" }, finish_reason: null }],
			},
			{
				id: "c",
				object: "chat.completion.chunk",
				created: 1,
				model: "m",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				...(usage ? { usage } : {}),
			},
			"[DONE]",
		]);
	const responses = (usage?: Record<string, number>) => {
		const item = {
			id: "m",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "o", annotations: [] }],
		};
		return sse([
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "o" },
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: {
					id: "r",
					object: "response",
					model: "m",
					status: "completed",
					output: [item],
					...(usage ? { usage } : {}),
				},
			},
		]);
	};
	const cases: [string, string, string, () => Response][] = [
		["Kimi K3, usage omitted", "moonshotai", "kimi-k3", () => completion()],
		["Kimi K3, output only", "moonshotai", "kimi-k3", () => completion({ completion_tokens: 1 })],
		["GPT-6.1 Sol, usage omitted", "openai", "gpt-6.1-sol", () => responses()],
		["GPT-6.1 Sol, output only", "openai", "gpt-6.1-sol", () => responses({ output_tokens: 1 })],
	];
	for (const [label, provider, id, reply] of cases) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const real = MODELS[provider][id];
		// providers.dev's lifetimes: Kimi K3's 5 minutes and hour, OpenAI's 30 minutes and 12 hours.
		const model = {
			...real,
			promptCache: provider === "openai" ? GPT_DATA : { short: 300, long: 3600 },
			cost: WITH_WRITE,
		};
		const key = `${provider}/${id}`;
		misses(); // the store exists once a harness is made
		const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "short" }, systemAndUser);
		// A context that fits the window, so compacting when full stays out of it.
		const h = harness({ model, sent, stream: inMemory(model, "short", reply), ui: true, cached: 100_000 });
		const lifetime = provider === "openai" ? 1_800_000 : 300_000;
		h.emit("agent_settled");
		assert.deepEqual(h.decide(), { action: "stop" }, label);
		await h.idle(2 * lifetime);
		await flush();
		assert.equal(h.warms.length, 1, `${label}: no refresh after one whose cost is unknown`);
		const stops = traces().filter((r) => r.stop);
		assert.deepEqual(
			stops.map((r) => [r.action, r.stop, r.reason]),
			[["warm", "unknown", "the refresh reported no usage, so what it cost is unknown"]],
			label,
		);
		assert.match(
			await h.command("cache-keeper"),
			/keep-warm ended \(a refresh reported no usage\): .*\(the refresh reported no usage, so what it cost is unknown\)/,
			label,
		);
		assert.equal(countOf(key), 1, `${label}: counted as a refresh without a hit`);
		assert.equal(misses()?.fallback.size, 0, label);
		// The next period after a new real answer is owned again; its refresh also reports no usage: two in a row.
		mock.timers.tick(1000);
		h.run(true);
		assert.deepEqual(h.decide(), { action: "stop" }, `${label}: the next period`);
		await h.idle(lifetime);
		await flush();
		assert.equal(h.warms.length, 2, label);
		assert.equal(misses()?.fallback.has(key), true, `${label}: left to Pi`);
		assert.ok(
			h.notes.includes(
				`Two refreshes in a row without a hit for ${key} (neither reported what it cost), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`,
			),
			`${label}: warned`,
		);
		mock.timers.tick(1000);
		h.run(true);
		assert.equal(h.decide(), undefined, `${label}: the period after is Pi's`);
		mock.timers.reset();
	}
});

test("never a third paid miss: while a refresh of the model is on its way, from any session of the process, no other leaves; a slow one is never cancelled nor sent again; it stops holding back after 10 min", async (t) => {
	t.after(() => mock.timers.reset());
	// Another session's refresh of this model, sent 1 s ago and still open: this one is held until the last safe moment.
	clock();
	fresh({ compactBeforeExpiry: false });
	const held = harness({ lifetime: 300, cost: WITH_WRITE });
	misses()?.inFlight.set(MODEL_KEY, new Map([[-1, Date.now() - 1000]]));
	held.emit("agent_settled");
	assert.deepEqual(held.decide(), { action: "stop" });
	await held.idle(300_000);
	assert.equal(held.state.attempts, 0, "nothing leaves while it is open");
	assert.ok(
		traces().some(
			(r) => r.action === "skip" && /an earlier refresh of this model has not settled yet/.test(r.reason),
		),
	);
	assert.ok(
		traces().some((r) => r.action === "skip" && /^too late/.test(r.reason)),
		"then too late, as for any hold-up",
	);
	// One sent more than 10 min ago no longer holds the model back.
	clock();
	fresh({ compactBeforeExpiry: false });
	const stale = harness({ lifetime: 300, cost: WITH_WRITE });
	misses()?.inFlight.set(MODEL_KEY, new Map([[-1, Date.now() - 10 * 60_000]]));
	stale.emit("agent_settled");
	await stale.idle(300_000);
	await flush();
	assert.equal(stale.warms.length, 1, "after 10 min it is no longer waited for");
	// A slow refresh settles when it settles: not cancelled, not sent again; once it reports a hit, the next one follows.
	clock();
	fresh({ compactBeforeExpiry: false });
	const slow = harness({ lifetime: 3600, cost: WITH_WRITE, hold: (n) => n === 1, model: NO_BREAKDOWN });
	slow.emit("agent_settled");
	await slow.idle(3_421_000);
	assert.equal(slow.warms.length, 1);
	for (let i = 0; i < 65; i++) {
		mock.timers.tick(1000);
		await flush();
	}
	assert.equal(slow.warms.length, 1, "nothing sent again while it is on its way");
	assert.equal(misses()?.inFlight.get(MODEL_KEY)?.size, 1, "still on its way after 65 s");
	assert.equal(traces().filter((r) => r.action === "cancelled").length, 0, "never cancelled for being slow");
	slow.release();
	await flush();
	assert.equal(misses()?.inFlight.has(MODEL_KEY), false, "settled");
	assert.equal(traces().filter((r) => r.action === "warm").length, 1, "it reported a hit");
	await slow.idle(3_600_000);
	await flush();
	assert.equal(slow.warms.length, 2, "the next refresh followed the hit");
});
