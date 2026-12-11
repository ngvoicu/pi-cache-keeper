import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { E, HOUR, NO_BREAKDOWN, WITH_WRITE, clock, flush, fresh, harness, traces } from "./keep-warm-harness.ts";
import { countOf } from "./keep-warm-cases.ts";

// ---------------------------------------------------------------------------------------------------------------- R2

test("R2: a 1-hour cache is refreshed twice inside a 2-hour idle window; the time limit is said with the refresh that reaches it; then compacting before expiry is left to Pi (its answers report no write breakdown)", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const { emit, warms, state, sent } = harness({ model: NO_BREAKDOWN, cost: WITH_WRITE });
	emit("agent_settled");

	// Pi's own warming would refresh at 54 min; the extension waits until 3 min before expiry (57 min).
	mock.timers.tick(HOUR - 181_000);
	assert.equal(warms.length, 0);
	mock.timers.tick(2_000);
	assert.equal(warms.length, 1);
	assert.deepEqual(
		warms[0].payload,
		{ ...sent, max_tokens: 1 },
		"the request is re-sent exactly as sent, with a one-token answer",
	);
	assert.equal(warms[0].options.maxTokens, 1);
	assert.equal(warms[0].options.disableContinuation, true);
	await flush();

	// The refresh at ~57 min carries the cache to ~117 min, still inside the 121-min window: one more at ~114 min.
	mock.timers.tick(HOUR - 181_000);
	assert.equal(warms.length, 1);
	mock.timers.tick(2_000);
	assert.equal(warms.length, 2);
	await flush();

	// That one carries it to ~174 min, past the window: no third refresh. 20 s before expiry nothing is compacted: the
	// answer reported no write breakdown, so its lifetime is not evidenced, and compacting is Pi's.
	mock.timers.tick(HOUR - 21_000);
	assert.equal(warms.length, 2);
	mock.timers.tick(2_000);
	assert.equal(state.compacts, 0);
	const records = traces();
	assert.deepEqual(
		records.map((r) => `${r.event}:${r.action}${r.stop ? `:${r.stop}` : ""}`),
		["warm:warm", "warm:warm:limit", "expiry:skip"],
	);
	assert.equal(
		records[2].reason,
		"the last answer wrote nothing to the cache, so it reported no lifetime: compacting is left to Pi",
	);
	assert.equal(records[1].reason, "the cache lasts to the end of the 2 h limit after Pi went idle");
	assert.equal(records[1].budget.unit, "count", "counted in refreshes, at the period's start quote");
	for (const record of records) {
		assert.equal(record.model, "provimux/sub/claude");
		assert.equal(record.lifetimeSeconds, 3600);
		assert.equal(record.lifetimeSource, "providers.dev");
	}
});

test("R2: no size threshold: a 20k-token context is refreshed (minContextTokens applies only to compacting)", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 1440 });
	const h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		cached: 20_000,
		answer: { cacheRead: 19_000, cacheWrite: 1_000, cacheWrite1h: 0 },
	});
	h.emit("agent_settled");
	await h.idle(3 * HOUR);
	assert.equal(h.warms.length, 11, "a $0.0060 refresh against a $0.069 miss");
	assert.equal(h.warms[0].at, 276_000);
	assert.equal(h.state.compacts, 0, "under minContextTokens (100k here) it is not compacted when warming ends");
	const expiry = traces().at(-1);
	assert.equal(expiry.event, "expiry");
	assert.match(expiry.reason, /under minContextTokens/);
});

test("R2: a message queued at the refresh moment that clears before the last safe moment: the refresh still goes out, once", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	// The refresh moment is 276 s (25 s before the 301 s expiry); the last safe moment 288.5 s.
	await h.idle(270_000);
	h.state.pending = true;
	await h.idle(14_000);
	assert.equal(h.warms.length, 0);
	h.state.pending = false;
	await h.idle(3_000);
	assert.deepEqual(
		h.warms.map((w) => w.at),
		[286_000],
	);
	await h.idle(100_000);
	assert.equal(h.warms.length, 1, "once");
	const records = traces();
	assert.deepEqual(
		records.map((r) => `${r.event}:${r.action}`),
		["warm:skip", "expiry:skip", "warm:warm"],
		"the hold-up logged once; compacting before expiry had its one try meanwhile (Pi was busy)",
	);
	assert.match(records[0].reason, /^Pi is busy or has queued messages/);

	// Still queued at the last safe moment: nothing goes out for that expiry.
	fresh();
	clock();
	const late = harness({ lifetime: 300, cost: WITH_WRITE });
	late.emit("agent_settled");
	await late.idle(270_000);
	late.state.pending = true;
	await late.idle(25_000);
	late.state.pending = false;
	await late.idle(60_000);
	assert.equal(late.state.attempts, 0);
	assert.match(
		traces()
			.filter((r) => r.event === "warm")
			.at(-1).reason,
		/^too late/,
	);
});

// ---------------------------------------------------------------------------------------------------------------- R5

test("R5: never after expiry: a payload held up past the last safe moment is withheld; a countdown past expiry sends nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());

	// The request was slow to go out (a login being renewed): at onPayload less than half the lead is left.
	fresh({ compactBeforeExpiry: false });
	let h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.state.beforePayload = () => mock.timers.setTime(Date.now() + 20_000);
	h.emit("agent_settled");
	mock.timers.tick(276_000);
	await flush();
	assert.equal(h.state.attempts, 1);
	assert.equal(h.warms.length, 0, "the payload was never released");
	mock.timers.tick(60_000);
	assert.equal(h.state.attempts, 1, "not tried again for that expiry");
	let records = traces();
	assert.deepEqual(
		records.map((r) => `${r.action}:${r.stop ?? ""}`),
		["skip:"],
		"no end reason: the period is not over",
	);
	assert.match(records[0].reason, /^too late: the cache was about to expire before the refresh went out/);

	// The computer slept through the expiry: the countdown wakes after it and stops, with nothing sent or compacted.
	fresh();
	clock();
	h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	mock.timers.setTime(1_000 + 305_000);
	mock.timers.tick(1000);
	mock.timers.tick(60_000);
	assert.equal(h.state.attempts, 0);
	assert.equal(h.state.compacts, 0);
	assert.deepEqual(traces(), []);

	// It woke 5 s before expiry, past half the 25-s lead: too late to refresh.
	fresh({ compactBeforeExpiry: false });
	clock();
	h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	mock.timers.setTime(1_000 + 295_000);
	mock.timers.tick(1000);
	assert.equal(h.state.attempts, 0);
	records = traces();
	assert.match(records.at(-1).reason, /^too late: less than half the warm lead is left/);
});

test("the period's rule: while its refresh is out nothing else leaves, also after Pi's own refresh moved the expiry, a run that sent nothing cancelled it, and the 10-minute hold released (the reviewer's second sequence)", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	// GPT-like 30-minute cache; the refresh's transport does not pass a cancellation on, so it never settles.
	const h = harness({ lifetime: 1800, cost: WITH_WRITE, hold: () => true, model: NO_BREAKDOWN });
	h.state.ignoresAbort = true;
	h.emit("agent_settled");
	for (let s = 0; s < 1800 && h.warms.length === 0; s += 10) await h.idle(10_000);
	assert.equal(h.warms.length, 1, "the period's refresh went out");
	const sentAt = h.warms[0].at;
	// Pi's own refresh from the run before lands: the expiry moves 30 minutes on.
	mock.timers.tick(30_000);
	h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, h.usage());
	// A run that sends nothing cancels the refresh; the transport keeps it open.
	mock.timers.tick(10_000);
	h.run(false);
	await flush();
	// Past the 10-minute release of the model's hold and past the moved expiry's refresh time.
	await h.idle(2 * HOUR);
	assert.deepEqual(
		h.warms.map((w) => w.at),
		[sentAt],
		"one request in the period: it is out until it settles",
	);
	assert.deepEqual(h.decide(), { action: "stop" }, "the period is still the extension's");
	// It settles at last, having reported a hit: waiting again, and the next one goes out.
	h.release();
	await flush();
	assert.equal(traces().filter((r) => r.action === "warm" || r.action === "cancelled").length, 1);
});

test('the period\'s rule: a refresh that fails before it leaves ends warming ("failed") with its notice once; nothing was sent, so nothing is spent or counted', async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	// The adapter fails before it builds the payload (credentials, say): onPayload never runs.
	const h = harness({
		ui: true,
		lifetime: 300,
		cost: WITH_WRITE,
		stream: () => ({
			result: () =>
				Promise.resolve({
					stopReason: "error",
					errorMessage: "no API key for provimux",
					usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
				}),
		}),
	});
	h.emit("agent_settled");
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 1, "tried once, not again");
	assert.equal(h.warms.length, 0, "nothing sent");
	const records = traces().filter((r) => r.event === "warm" && r.stop);
	assert.deepEqual(
		records.map((r) => [r.action, r.stop, r.reason]),
		[["failed", "failed", "no API key for provimux"]],
	);
	assert.equal(records[0].budget.spent, 0, "nothing spent");
	assert.equal(countOf(), 0, "nothing counted toward two in a row");
	assert.deepEqual(
		h.said.filter((n) => n.text.includes("could not keep the cache warm")),
		[
			{
				level: "warning",
				text: `pi-cache-keeper could not keep the cache warm: no API key for provimux (nothing was sent); 0 of 11 refreshes, $0 spent ${E}, a miss costs $2.07. Stopped until your next message.`,
			},
		],
	);
	assert.deepEqual(h.entries, [], "nothing was sent: a notice, not a refresh's line");
});
