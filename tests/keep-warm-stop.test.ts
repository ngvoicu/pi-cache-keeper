import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import test, { mock } from "node:test";
import {
	FIVE_MINUTE_SLICE,
	HOUR,
	STOP_FILE,
	WITH_WRITE,
	clock,
	flush,
	fresh,
	harness,
	traces,
	withPiWarmer,
	writeStop,
} from "./keep-warm-harness.ts";
import { HALF_MISS, countOf, hhmm, reloadStopped, stopRecords } from "./keep-warm-cases.ts";

// ------------------------------------------------------------------------------------------------- /cache-keeper-stop
// "Another window" is what it is for the settings: the record written in the test's agent directory, here by writeStop,
// since a window is a process and the record is all that passes between two.

test("stop: from another window, in a period the extension warms: nothing more leaves, one record says so, the spending stays; Pi's real warmer is told to stop", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	await h.idle(0);
	h.emit("agent_settled");
	await h.idle(300_000);
	assert.equal(h.warms.length, 1, "the first refresh, at 276 s");
	// Pi's warmer of the next answer's request, and a stop given in another window at 400 s.
	mock.timers.tick(1000);
	h.run(true);
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.start();
	pi.warmer.onAgentSettled();
	await pi.advance(98_000);
	const given = writeStop(Date.now());
	await pi.advance(2 * HOUR);
	assert.equal(h.warms.length, 1, "nothing leaves after the stop");
	assert.equal(pi.piRefreshes.length, 0, "nor anything of Pi's");
	assert.deepEqual(
		pi.decisions.map((d) => d.answer),
		[{ action: "stop" }],
		"Pi's one idle decision is answered stop",
	);
	const stops = stopRecords();
	assert.deepEqual(
		stops.map((r) => [r.action, r.reason, r.model]),
		[["skip", `given at ${hhmm(given.at)}`, "provimux/sub/claude"]],
		"one record, at the next tick",
	);
	assert.equal(stops[0].at, new Date(given.at + 1000).toISOString());
	assert.deepEqual(
		[stops[0].budget.unit, stops[0].budget.refreshes, stops[0].budget.spent],
		["count", 0, 0],
		"the new period had spent nothing",
	);
	const told = traces().filter((r) => r.action === "pi-stopped");
	assert.deepEqual(
		told.map((r) => r.reason),
		[`/cache-keeper-stop (given at ${hhmm(given.at)}) holds until your next message (Pi would have refreshed)`],
	);
	assert.ok(existsSync(STOP_FILE), "the record stays");
});

test("stop: with keepWarmMinutes 0, Pi's real warmer is answered stop at its idle decision and sends nothing; the record has no budget", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.start();
	h.emit("agent_settled");
	pi.warmer.onAgentSettled();
	const given = writeStop(Date.now());
	await pi.advance(HOUR);
	assert.equal(pi.piRefreshes.length, 0);
	assert.deepEqual(
		pi.decisions.map((d) => [d.at, d.answer]),
		[[271_000, { action: "stop" }]],
	);
	assert.equal(h.warms.length, 0);
	const told = traces().filter((r) => r.action === "pi-stopped");
	assert.equal(told.length, 1);
	assert.equal(told[0].budget, undefined, "no budget: the extension took nothing");
	assert.equal(
		told[0].reason,
		`/cache-keeper-stop (given at ${hhmm(given.at)}) holds until your next message (Pi would have refreshed)`,
	);
	assert.deepEqual(stopRecords(), [], "no end of the extension's warming: it had none");
});

test("stop: a refresh on its way is not called back; its hit is counted and moves the countdown, and nothing follows it; a miss counts toward two in a row", async (t) => {
	for (const outcome of ["hit", "miss"] as const) {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ compactBeforeExpiry: false });
		const h = harness({
			lifetime: 300,
			cost: WITH_WRITE,
			ui: true,
			hold: (n) => n === 1,
			respond: (n) => (n === 1 && outcome === "miss" ? HALF_MISS : {}),
		});
		h.emit("agent_settled");
		await h.idle(277_000);
		assert.equal(h.warms.length, 1, `${outcome}: out at 276 s`);
		writeStop(Date.now());
		await h.idle(2000);
		assert.equal(stopRecords().length, 1, `${outcome}: warming ended while it was out`);
		assert.equal((h.warms[0].options.signal as AbortSignal).aborted, false, `${outcome}: not cancelled`);
		h.release();
		await flush();
		await flush();
		const settled = traces().find((r) => r.action === (outcome === "hit" ? "warm" : "missed"));
		assert.ok(settled, `${outcome}: its own record`);
		assert.ok(settled.budget.spent > 0, `${outcome}: counted in the period's spending`);
		if (outcome === "hit") {
			// Its hit counts from when it left (276 s): the cache lasts to 576 s, past the answer's 301 s.
			await h.idle(150_000);
			assert.match(h.statuses.at(-1)?.text ?? "", /^cache warm · 2m left/, "the countdown moved");
		} else assert.equal(countOf(), 1, "the miss counts");
		await h.idle(2 * HOUR);
		assert.equal(h.warms.length, 1, `${outcome}: nothing follows it`);
	}
});

test("stop: a refresh being prepared when the stop comes is refused at the last gate: nothing leaves, nothing is reserved", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	h.state.beforePayload = () => {
		h.state.beforePayload = undefined;
		writeStop(Date.now());
	};
	await h.idle(HOUR);
	assert.equal(h.state.attempts, 1, "prepared once");
	assert.equal(h.warms.length, 0, "nothing left");
	const records = traces().filter((r) => r.event === "warm");
	assert.deepEqual(
		records.map((r) => [r.action, r.stop, r.reason]),
		[
			["skip", "stopped", `given at ${hhmm(276_000)}`],
			["skip", undefined, `keep-warm ended: given at ${hhmm(276_000)}`],
		],
	);
	assert.equal(records[0].budget.spent, 0, "nothing reserved");
});

test("stop: a window in a run when it is given: Pi's decision during the run stands; the period the run ends in is stopped, unless the user wrote into the run since", async (t) => {
	for (const steered of [false, true]) {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE });
		h.emit("agent_settled");
		mock.timers.tick(10_000);
		let during: unknown = "not asked";
		h.run(true, () => {
			writeStop(Date.now());
			during = h.decide();
			if (steered) h.input("interactive", "steer");
		});
		assert.equal(during, undefined, "during the run nothing is said to Pi");
		assert.deepEqual(h.decide(), { action: "stop" }, "idle: the extension's, or stopped");
		await h.idle(HOUR);
		if (steered) {
			assert.ok(h.warms.length > 0, "a message typed into the run after the stop: warmed as usual");
			assert.deepEqual(stopRecords(), []);
		} else {
			assert.equal(h.warms.length, 0, "stopped from its start");
			assert.equal(stopRecords().length, 1);
		}
	}
});

test("stop: the user's next message, from any source, and its answer: that period and the ones after it are warmed as usual, the first refresh on time", async (t) => {
	for (const source of ["interactive", "rpc", "extension"]) {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE });
		h.emit("agent_settled");
		writeStop(Date.now());
		await h.idle(300_000);
		assert.equal(h.warms.length, 0, `${source}: stopped`);
		mock.timers.tick(1000);
		h.input(source);
		h.run(true);
		const answeredAt = Date.now();
		await h.idle(280_000);
		assert.deepEqual(
			h.warms.map((w) => w.at),
			[answeredAt + 275_000],
			`${source}: refreshed 25 s before the new answer's expiry`,
		);
		// A later period, after a run no message started (another extension's): warmed too.
		mock.timers.tick(1000);
		h.run(true);
		await h.idle(280_000);
		assert.equal(h.warms.length, 2, `${source}: the period after it as well`);
		assert.equal(stopRecords().length, 1, `${source}: only the first period was stopped`);
	}
});

test("stop: the user's message whose run sends nothing leaves the window stopped; the next real answer, whatever brings it, is warmed as usual", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeStop(Date.now());
	await h.idle(10_000);
	h.input();
	h.run(false);
	await h.idle(HOUR);
	assert.equal(h.warms.length, 0, "still stopped: no new period");
	mock.timers.tick(1000);
	h.run(true);
	await h.idle(280_000);
	assert.equal(h.warms.length, 1, "an answer without a message of its own: warmed as usual");
});

test("stop: a run no message of the user's started brings a new answer: the period is stopped from its start, with its own record; Pi's real warmer, started by that run's request, is told to stop", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeStop(Date.now());
	await h.idle(10_000);
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	for (const n of [1, 2]) {
		mock.timers.tick(1000);
		h.run(true);
		pi.start();
		pi.warmer.onAgentSettled();
		await pi.advance(300_000);
		assert.equal(h.warms.length, 0, `run ${n}: nothing of the extension's`);
		assert.equal(pi.piRefreshes.length, 0, `run ${n}: nothing of Pi's`);
		assert.deepEqual(pi.decisions.at(-1)?.answer, { action: "stop" }, `run ${n}: Pi told to stop`);
		assert.equal(stopRecords().length, n + 1, `run ${n}: its period's own record`);
	}
});

test("stop: a record already on disk when the extension loads stops nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	writeStop(500);
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	await h.idle(280_000);
	assert.equal(h.warms.length, 1);
	assert.deepEqual(stopRecords(), []);
});

test("stop: /reload keeps it, and Pi's warmer, which the reload does not touch, is told to stop; /new is stopped until its first message", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeStop(Date.now());
	await h.idle(10_000);
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.start();
	pi.warmer.onAgentSettled();
	reloadStopped(h, t);
	await pi.advance(HOUR);
	assert.equal(h.warms.length, 0, "nothing of the reloaded instance's");
	assert.equal(pi.piRefreshes.length, 0);
	assert.deepEqual(
		pi.decisions.map((d) => d.answer),
		[{ action: "stop" }],
		"a period the reloaded instance did not take (it never saw the request) is stopped all the same",
	);
	assert.equal(stopRecords().length, 1, "only the period the extension had taken records an end of its warming");

	// /new: another session of the same process, which has had no message yet.
	clock();
	const other = harness({ lifetime: 300, cost: WITH_WRITE, session: "s2", model: { id: "sub/new" } });
	other.emit("agent_settled");
	await other.idle(300_000);
	assert.equal(other.warms.length, 0, "/new: stopped");
	mock.timers.tick(1000);
	other.input();
	other.run(true);
	await other.idle(280_000);
	assert.equal(other.warms.length, 1, "/new: warmed after its first message");
});

test("stop: an unreadable record: no refresh leaves and the period's warming ends as unable; with keep-warm off the handler adds nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeFileSync(STOP_FILE, "{");
	await h.idle(HOUR);
	assert.equal(h.warms.length, 0);
	assert.deepEqual(
		traces()
			.filter((r) => r.stop)
			.map((r) => [r.stop, r.reason]),
		[["unable", "the stop record could not be read"]],
	);
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const off = harness({ lifetime: 300, cost: WITH_WRITE });
	off.emit("agent_settled");
	writeFileSync(STOP_FILE, "{");
	assert.equal(off.decide(), undefined, "Pi's decision stands");
});

test("stop: compacting before expiry still runs in a stopped period, and starts nothing again: no refresh, no hand-over; Pi's warmer of a replaced transcript asks nothing", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: true });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, answer: FIVE_MINUTE_SLICE });
	h.emit("agent_settled");
	writeStop(Date.now());
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 1, "the summary");
	assert.equal(h.state.compactedAt, 281_000, "20 s before the period's expiry");
	assert.equal(h.warms.length, 0);
	// Pi's compaction lands: the transcript is replaced, and a warmer's run tied to the old one is no longer current.
	let current = true;
	const pi = withPiWarmer(h);
	t.after(() => pi.warmer.cancel());
	pi.warmer.start({ model: h.model, context: { messages: [] }, options: {} }, () => current);
	pi.warmer.onAgentSettled();
	h.branch.push({
		type: "compaction",
		id: "k",
		parentId: null,
		timestamp: new Date().toISOString(),
		summary: "s",
		firstKeptEntryId: "a",
		tokensBefore: 600_000,
	} as never);
	current = false;
	h.emit("session_compact", {
		compactionEntry: { id: "k", summary: "s", tokensBefore: 600_000 },
		fromExtension: true,
		reason: "manual",
	});
	h.state.compacts = 0;
	await pi.advance(4 * 300_000);
	assert.equal(h.warms.length, 0, "no refresh of the extension's through four lifetimes");
	assert.equal(pi.piRefreshes.length, 0, "nor of Pi's");
	assert.equal(pi.decisions.length, 0, "Pi's warmer asked nothing");
	assert.equal(pi.warmer.status.reason, "conversation context changed");
	assert.deepEqual(h.decide(), { action: "stop" }, "not handed over: still stopped");
	assert.equal(h.state.compacts, 0, "and no second summary");
	// The user's message and its answer: warmed as usual.
	mock.timers.tick(1000);
	h.input();
	h.run(true);
	await h.idle(280_000);
	assert.equal(h.warms.length, 1);
});

test("stop: in a period handed over to Pi, Pi is told to stop; the period is not handed over again, and the countdown shows the time Pi's last refresh gives", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	await h.idle(100_000);
	// The request let go (a branch move): the period is Pi's from now; Pi refreshes at 271 s.
	h.emit("session_tree");
	await h.idle(170_000);
	h.ctx.sessionManager.appendUsage("cache_warm", h.model.provider, h.model.id, h.usage());
	await h.idle(29_000);
	assert.equal(h.decide(), undefined, "handed over, Pi's cache alive: Pi decides");
	writeStop(Date.now());
	await h.idle(2000);
	assert.deepEqual(h.decide(), { action: "stop" }, "stopped");
	await h.idle(100_000);
	assert.match(h.statuses.at(-1)?.text ?? "", /^cache warm/, "Pi's refresh at 271 s keeps it warm past 301 s");
	assert.match(await h.command("cache-keeper"), /left by Pi's own warming/);
	assert.equal(h.warms.length, 0);
	assert.deepEqual(stopRecords(), [], "its warming had ended at the hand-over");
});

test("stop: a second stop stops again a window that had a message since the first", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	writeStop(Date.now());
	await h.idle(10_000);
	h.input();
	h.run(true);
	await h.idle(10_000);
	assert.equal(stopRecords().length, 1);
	writeStop(Date.now());
	await h.idle(HOUR);
	assert.equal(h.warms.length, 0, "stopped again");
	assert.equal(stopRecords().length, 2);
});

test("stop: two sessions in one process: a message in one does not lift the stop in the other", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const a = harness({ lifetime: 300, cost: WITH_WRITE, session: "a" });
	const b = harness({ lifetime: 300, cost: WITH_WRITE, session: "b", model: { id: "sub/other" } });
	a.input();
	b.input();
	a.emit("agent_settled");
	b.emit("agent_settled");
	writeStop(Date.now());
	mock.timers.tick(1000);
	a.input();
	a.run(true);
	b.run(true);
	await a.idle(0);
	await b.idle(280_000);
	assert.equal(a.warms.length, 1, "the session written to: warmed");
	assert.equal(b.warms.length, 0, "the other: still stopped");
});

// The review's probe: the stop is written while the refresh is being prepared; the last gate's reading sees it, and any
// further read of the record fails (EIO). One reading decides at the gate, so nothing leaves either way.
test("stop, the last gate: the one reading that sees a new stop decides; a failing read after it lets nothing out", async (t) => {
	const fs = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	for (const failLater of [false, true]) {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE });
		h.emit("agent_settled");
		let armed = false;
		let reads = 0;
		const realRead = fs.readFileSync;
		const recording = mock.method(fs, "readFileSync", function (this: unknown, path: unknown, ...args: unknown[]) {
			if (armed && path === STOP_FILE && failLater && ++reads >= 2)
				throw Object.assign(new Error("fixture: intermittent read error"), { code: "EIO" });
			return (realRead as (...a: unknown[]) => unknown).call(fs, path, ...args);
		});
		syncBuiltinESMExports();
		try {
			h.state.beforePayload = () => {
				h.state.beforePayload = undefined;
				writeStop(Date.now());
				armed = true;
			};
			await h.idle(280_000);
			assert.equal(h.warms.length, 0, `${failLater ? "a failing read after the gate's" : "readable"}: nothing left`);
			assert.equal(stopRecords().length, 1, "the period obeyed the stop the gate read");
		} finally {
			recording.mock.restore();
			syncBuiltinESMExports();
		}
	}
});
