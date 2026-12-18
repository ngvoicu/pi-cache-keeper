// The two timed sends on one clock: keep-warm's refresh (keepWarmMinutes) and the summary before expiry
// (compactBeforeExpiry), each independent of the other and of the cached compaction /compact takes. A fake clock, the
// session's answer at 1 s, and the POSTs that leave counted by kind: refreshes and summaries.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	FIVE_MINUTE_SLICE,
	HOUR,
	NO_BREAKDOWN,
	WITH_WRITE,
	allTraces,
	clock,
	flush,
	fresh,
	harness,
} from "./keep-warm-harness.ts";
import { refreshesOf, saveStamped, withCompaction } from "./keep-warm-cases.ts";

const FIVE_MINUTES = { lifetime: 300, cost: WITH_WRITE, answer: FIVE_MINUTE_SLICE };
type Run = ReturnType<typeof withCompaction>;

/** What left so far: the refreshes and the summaries, by the time they left. */
const posts = (run: Run) => ({
	refreshes: refreshesOf(run.h).map((one) => one.at),
	summaries: run.summaries.map((one) => one.at),
});

/** The clock moved on to `until`, a second at a time, each send landing before the next tick, as it would in Pi. */
async function pass(_run: Run | ReturnType<typeof harness>, until: number) {
	await flush();
	while (Date.now() < until) {
		mock.timers.tick(1000);
		await flush();
	}
}

/** A session idle after its answer at 1 s, with these settings over keep-warm off and compacting before expiry on. */
function idleSession(settings: Record<string, unknown>, options = {}, standIn = {}) {
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true, ...settings });
	const run = withCompaction({ ...FIVE_MINUTES, ...options }, standIn);
	run.h.emit("agent_settled");
	return run;
}

test("keep-warm on, within its limit: one refresh 25 s before expiry and no summary; the expiry moves 300 s on", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 10 });
	await pass(run, 300_000);
	assert.deepEqual(posts(run), { refreshes: [276_000], summaries: [] });
	await pass(run, 560_000);
	assert.deepEqual(posts(run), { refreshes: [276_000, 551_000], summaries: [] }, "the next one 300 s on");
});

test("keep-warm on, the refresh answers after the old expiry: no summary while it is out, none for the old expiry", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ keepWarmMinutes: 10, compactBeforeExpiry: true });
	const h = harness({ ...FIVE_MINUTES, hold: (n) => n === 1 });
	h.emit("agent_settled");
	await pass(h, 330_000);
	assert.equal(h.warms.length, 1, "the refresh left at 25 s left");
	assert.equal(h.state.compacts, 0, "no summary while it is out, nor at the old expiry");
	h.release();
	await pass(h, 600_000);
	assert.equal(h.state.compacts, 0, "none for the old expiry once it answered");
	assert.ok(!allTraces().some((r) => r.event === "expiry" && r.action === "compact"));
});

test("keep-warm on, the refresh reads nothing from the cache: no summary starts while the period's warm phase is out, one once it lands", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ keepWarmMinutes: 10, compactBeforeExpiry: true });
	const h = harness({
		...FIVE_MINUTES,
		hold: (n) => n === 1,
		respond: (n) => (n === 1 ? { usage: { cacheRead: 0, cacheWrite: 600_000 } } : {}),
	});
	h.emit("agent_settled");
	await pass(h, 290_000);
	assert.equal(h.warms.length, 1);
	await pass(h, 300_000);
	assert.equal(h.state.compacts, 0, "the refresh is out: no summary");
	// Once the miss lands, warming ends and the summary takes over at once, still timed by the period's own expiry.
	h.release();
	await flush();
	assert.equal(h.state.compacts, 1);
	assert.deepEqual(
		allTraces().map((r) => `${r.event}:${r.action}:${r.secondsLeft}`),
		["warm:missed:25", "expiry:compact:1"],
		"the summary only after the refresh answered",
	);
});

test("keep-warm's limit already reached: no refresh, exactly one summary 20 s before expiry", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 1 });
	await pass(run, HOUR);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [281_000] });
});

test("Pi busy from 25 s to 12 s before expiry: the refresh is skipped as too late, the summary waits, then one leaves", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 10 });
	await pass(run, 275_000);
	run.h.state.idle = false;
	await pass(run, 289_000);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [] }, "busy: nothing");
	run.h.state.idle = true;
	await pass(run, HOUR);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [290_000] });
	assert.ok(allTraces().some((r) => r.event === "warm" && r.hold === "late"));
});

test("Pi's own warmer answered 10 s before the last 20 s: no summary within its 30 s, keep-warm off or on", async (t) => {
	t.after(() => mock.timers.reset());
	// Keep-warm off: the period is Pi's, and its warmer refreshes as Pi goes idle.
	const off = idleSession({ keepWarmMinutes: 0 });
	await pass(off, 271_000);
	assert.equal(off.h.decide("warm"), undefined, "Pi warms");
	await pass(off, 301_000);
	assert.deepEqual(posts(off), { refreshes: [], summaries: [] }, "keep-warm off");
	mock.timers.reset();
	// Keep-warm on, its 1-minute limit spent: the period is the extension's, so Pi's warmer only refreshes during a run
	// (as in keep-warm-ownership.test.ts's R1). The run settles with no new answer at 275 s, and the period's own clock goes on.
	const on = idleSession({ keepWarmMinutes: 1 });
	await pass(on, 265_000);
	on.h.state.idle = false;
	on.h.emit("agent_start");
	await pass(on, 271_000);
	assert.equal(on.h.decide("warm"), undefined, "Pi warms during the run");
	await pass(on, 275_000);
	on.h.state.idle = true;
	on.h.emit("agent_settled");
	await pass(on, 301_000);
	assert.deepEqual(posts(on), { refreshes: [], summaries: [] }, "keep-warm on");
});

test("both timed switches off: nothing timed leaves in a full lifetime, and /compact still takes the cached path", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	await pass(run, 200_000);
	run.h.ctx.compact();
	await pass(run, 201_000);
	await pass(run, HOUR);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [200_000] });
	const record = allTraces().find((r) => r.event === "compact");
	assert.deepEqual([record.trigger, record.outcome], ["manual", "cached"]);
	assert.ok(!allTraces().some((r) => r.event === "expiry" || r.event === "warm"));
});

test("cached compaction needs no lifetime: /compact with none published takes the cached path; a published 0 (no cache) is Pi's", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [short, expected] of [
		[null, ["manual", "cached", undefined]],
		[0, ["manual", "fallback", "the prompt cache has expired"]],
	] as const) {
		clock();
		fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
		saveStamped({ promptCache: { short, long: short } });
		const run = withCompaction({ ...FIVE_MINUTES, model: { promptCache: undefined } });
		run.h.emit("agent_settled");
		await pass(run, 100_000);
		run.h.ctx.compact();
		await pass(run, 101_000);
		await run.compaction();
		const record = allTraces().find((r) => r.event === "compact");
		assert.deepEqual([record.trigger, record.outcome, record.reason], expected, String(short));
		assert.equal(run.summaries.length, short === null ? 1 : 0, String(short));
		mock.timers.reset();
	}
});

test("keep-warm on, compactBeforeExpiry off: refreshes only, and no summary when its limit ends", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 10, compactBeforeExpiry: false });
	await pass(run, HOUR);
	assert.deepEqual(posts(run), { refreshes: [276_000, 551_000], summaries: [] });
});

test("a compaction running when the last 20 s are reached: the summary before expiry waits, and none follows for that expiry", async (t) => {
	t.after(() => mock.timers.reset());
	let settle = () => {};
	const held = new Promise<void>((resolve) => (settle = resolve));
	const run = idleSession({ keepWarmMinutes: 0 }, {}, { held, land: true });
	await pass(run, 270_000);
	// Pi compacts (its threshold, or /compact): not idle until it lands.
	run.h.ctx.compact();
	run.h.state.idle = false;
	await pass(run, 295_000);
	assert.deepEqual(posts(run).summaries, [270_000], "only the compaction already running");
	settle();
	run.h.state.idle = true;
	await pass(run, HOUR);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [270_000] }, "no second summary for the old expiry");
});

test("no lifetime, or a lifetime of 0: nothing timed leaves, the period is never taken, and the status says blocked", async (t) => {
	t.after(() => mock.timers.reset());
	for (const short of [null, 0]) {
		clock();
		fresh({ keepWarmMinutes: 10, compactBeforeExpiry: true });
		saveStamped({ promptCache: { short, long: short } });
		const run = withCompaction({ ...FIVE_MINUTES, model: { promptCache: undefined } });
		run.h.emit("agent_settled");
		// Never the extension's: with none, Pi warms as it would; with 0, there is no cache to keep warm, so Pi is told to stop.
		assert.deepEqual(run.h.decide("warm"), short === null ? undefined : { action: "stop" }, String(short));
		assert.deepEqual(
			allTraces().map((r) => r.action),
			short === null ? ["left"] : ["declined", "pi-stopped"],
			`${short}: the period is never taken`,
		);
		await pass(run, HOUR);
		assert.deepEqual(posts(run), { refreshes: [], summaries: [] }, String(short));
		assert.match(
			await run.h.command("cache-keeper"),
			/\ncompact before expiry: on, but not on provimux\/sub\/claude: providers\.dev publishes (no cache lifetime|a cache lifetime of 0 seconds) for this request/,
			String(short),
		);
		mock.timers.reset();
	}
});

test("an imported 300 s lifetime on a format whose answers show only the cache's use: keep-warm off, one summary at 20 s; on, one refresh at 25 s", async (t) => {
	t.after(() => mock.timers.reset());
	for (const keepWarmMinutes of [0, 10]) {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: true });
		saveStamped({ api: NO_BREAKDOWN.api, promptCache: { short: 300, long: 300 } }, "models.dev");
		const run = withCompaction({ ...FIVE_MINUTES, model: NO_BREAKDOWN, answer: { cacheRead: 600_000 } });
		run.h.emit("agent_settled");
		await pass(run, 300_000);
		assert.deepEqual(
			posts(run),
			keepWarmMinutes ? { refreshes: [276_000], summaries: [] } : { refreshes: [], summaries: [281_000] },
			`keep-warm ${keepWarmMinutes}`,
		);
		mock.timers.reset();
	}
});

// Gemini as Pi's adapter sends it: its messages under `contents`, its limit and the turn's abort signal in `config`.
const GEMINI = {
	model: { api: "google-generative-ai" },
	sent: {
		model: "g",
		contents: [{ role: "user", parts: [{ text: "hi" }] }],
		config: { systemInstruction: "s", maxOutputTokens: 8192, abortSignal: new AbortController().signal },
	},
	answer: { cacheRead: 600_000 },
};

test("Gemini, its abort signal in config: /compact sends its summary on the cached request; a timed summary leaves 20 s before expiry, keep-warm off; on, a refresh with its own signal", async (t) => {
	t.after(() => mock.timers.reset());
	for (const keepWarmMinutes of [0, 10]) {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: true });
		const run = withCompaction({ ...FIVE_MINUTES, ...GEMINI });
		run.h.emit("agent_settled");
		await pass(run, 300_000);
		assert.deepEqual(
			posts(run),
			keepWarmMinutes ? { refreshes: [276_000], summaries: [] } : { refreshes: [], summaries: [281_000] },
			`keep-warm ${keepWarmMinutes}`,
		);
		if (keepWarmMinutes) {
			const refresh = run.h.warms[0]!.payload as typeof GEMINI.sent;
			assert.equal(refresh.config.maxOutputTokens, 1);
			assert.notEqual(refresh.config.abortSignal, GEMINI.sent.config.abortSignal, "the refresh's own signal");
			assert.deepEqual(refresh.contents, GEMINI.sent.contents);
		} else {
			await run.compaction();
			assert.equal(allTraces().find((r) => r.event === "compact")?.outcome, "cached");
		}
		mock.timers.reset();
	}
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const run = withCompaction({ ...FIVE_MINUTES, ...GEMINI });
	run.h.emit("agent_settled");
	await pass(run, 100_000);
	run.h.ctx.compact();
	await pass(run, 101_000);
	await run.compaction();
	const record = allTraces().find((r) => r.event === "compact");
	assert.deepEqual([record?.trigger, record?.outcome], ["manual", "cached"]);
	const summary = run.summaries[0]!.payload as typeof GEMINI.sent;
	assert.equal(summary.contents.length, 2);
	assert.equal(summary.config.systemInstruction, "s");
});

test("a 1-hour lifetime with keep-warm on: the refresh 180 s before expiry, and no summary between 180 s and 20 s", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession(
		{ keepWarmMinutes: 120 },
		{ lifetime: 3600, answer: { cacheRead: 599_000, cacheWrite: 1_000, cacheWrite1h: 1_000 } },
	);
	await pass(run, HOUR + 1_000);
	assert.deepEqual(posts(run), { refreshes: [HOUR + 1_000 - 180_000], summaries: [] });
});

test("a summary in flight when the warm lead is reached: no refresh while it runs", async (t) => {
	t.after(() => mock.timers.reset());
	let settle = () => {};
	const held = new Promise<void>((resolve) => (settle = resolve));
	const run = idleSession({ keepWarmMinutes: 10 }, {}, { held, land: true });
	await pass(run, 270_000);
	run.h.ctx.compact();
	run.h.state.idle = false;
	await pass(run, 295_000);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [270_000] });
	settle();
	run.h.state.idle = true;
	await pass(run, 300_000);
	assert.deepEqual(posts(run), { refreshes: [], summaries: [270_000] });
});

test("after a timed summary: nothing timed leaves until the next answer", async (t) => {
	t.after(() => mock.timers.reset());
	const run = idleSession({ keepWarmMinutes: 10 }, {}, { land: true });
	// Keep-warm's limit (10 min) passes first: then the summary 20 s before expiry.
	await pass(run, 2 * HOUR);
	const { refreshes, summaries } = posts(run);
	assert.equal(summaries.length, 1);
	assert.ok(
		refreshes.every((at) => at < summaries[0]!),
		"no refresh after it",
	);
	const before = refreshes.length;
	await pass(run, 4 * HOUR);
	assert.deepEqual(posts(run), { refreshes: refreshes.slice(0, before), summaries }, "nothing more until an answer");
});
