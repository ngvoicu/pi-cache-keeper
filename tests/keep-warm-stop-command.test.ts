import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import test, { mock } from "node:test";
import {
	E,
	FIVE_MINUTE_SLICE,
	HOUR,
	STOP_FILE,
	WITH_WRITE,
	canonicalDir,
	clock,
	dir,
	flush,
	fresh,
	harness,
	online,
	writeStop,
} from "./keep-warm-harness.ts";
import {
	HALF_MISS,
	MODEL_KEY,
	RULE,
	hhmm,
	keepWarmLineOf,
	misses,
	nextPeriod,
	reloadStopped,
	stopRecords,
} from "./keep-warm-cases.ts";

const commandText = async (h: ReturnType<typeof harness>) => h.command("cache-keeper-stop");

const THEN = [
	"Other windows: each reads the stop before it sends a cache refresh, and its footer says \"warming stopped\" within about a second where it shows a countdown. How many there are can't be known from here, and a window that has not loaded this version (no /reload since the update) doesn't read it.",
	"A refresh already on its way is not called back. A stop can't be taken back: a window warms again as usual after the answer to the next message you send it.",
];

const EXPIRY_LINE =
	"Compacting before the cache expires still runs where it is on and the model's answers confirm the cache's lifetime (compactBeforeExpiry); it starts no warming again.";

test("stop, the command: the record on disk, the same effects at once, the second line by the window's state, the last line only with compactBeforeExpiry on", async (t) => {
	const canonDir = canonicalDir(dir);
	const label = canonDir.startsWith(homedir()) ? `~${canonDir.slice(homedir().length)}` : canonDir;
	const first = `Warming is stopped in every Pi window that uses ${label}, until each window's next message.`;
	// Idle, the extension keeping the period warm, after one refresh.
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	await h.idle(300_000);
	assert.equal(h.warms.length, 1);
	const text = await commandText(h);
	const saidSoFar = h.said.length;
	assert.ok(existsSync(STOP_FILE), "the record");
	assert.equal(
		text,
		[
			first,
			`This window: the extension was keeping this idle period warm, and that has ended (1 of 11 refreshes, $0.18 spent ${E}, a miss costs $2.07).`,
			...THEN,
		].join("\n"),
	);
	assert.equal(h.said.at(-1)?.level, "info");
	assert.equal(stopRecords().length, 1, "ended at once");
	await h.idle(HOUR);
	assert.equal(h.warms.length, 1, "nothing more leaves");
	assert.equal(h.said.length, saidSoFar, "this window says nothing more of the stop: the command said it");
	// Given again: already stopped, since the first.
	const firstAt = Date.now() - HOUR;
	assert.equal((await commandText(h)).split("\n")[1], `This window: already stopped, since ${hhmm(firstAt)}.`);

	// Idle, Pi's own warming (keep-warm off), with compactBeforeExpiry on and confirming write evidence.
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true });
	const off = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, answer: FIVE_MINUTE_SLICE });
	off.emit("agent_settled");
	assert.equal(
		await commandText(off),
		[
			first,
			"This window: the extension was not keeping anything warm; Pi's own warming is told to stop the next time it asks.",
			...THEN,
			EXPIRY_LINE,
		].join("\n"),
	);
	assert.deepEqual(off.decide(), { action: "stop" });

	// In a run: the period it ends in is stopped.
	clock();
	fresh({ compactBeforeExpiry: false });
	const busy = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	busy.emit("agent_settled");
	mock.timers.tick(1000);
	let during = "";
	busy.run(true, () => {
		void commandText(busy).then((said) => (during = said));
	});
	await flush();
	assert.equal(
		during.split("\n")[1],
		"This window: a run is going on; the idle period it ends in is stopped too, unless you send it a message first.",
	);
	await busy.idle(HOUR);
	assert.equal(busy.warms.length, 0, "the period the run ended in is stopped");

	// The stop file can't be replaced (a directory sits in its place): this window keeps warming.
	clock();
	fresh({ compactBeforeExpiry: false });
	const failing = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	failing.emit("agent_settled");
	mkdirSync(STOP_FILE);
	let failed: string;
	try {
		failed = await commandText(failing);
	} finally {
		rmdirSync(STOP_FILE);
	}
	assert.match(failed, /^pi-cache-keeper could not write .*cache-keeper-stop\.json: .+\. Nothing was stopped\.$/);
	assert.equal(failing.said.at(-1)?.level, "error");
	await failing.idle(280_000);
	assert.equal(failing.warms.length, 1, "this window keeps warming");
});

test("stop, /cache-keeper-warm in a stopped window: the counts are cleared, its text says it does not lift the stop, and the window stays stopped, also for a model left to Pi", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: () => HALF_MISS });
	await nextPeriod(h, true);
	await nextPeriod(h);
	assert.ok(misses()?.fallback.has(MODEL_KEY), "left to Pi after two misses");
	mock.timers.tick(1000);
	h.run(true);
	writeStop(Date.now());
	const [learnt, text] = (await h.command("cache-keeper-warm")).split("\n");
	assert.match(
		learnt,
		/^Warming is stopped in this window until your next message/,
		"the window learns of the stop here, and says it first",
	);
	assert.match(text, /^pi-cache-keeper no longer leaves provimux\/sub\/claude to Pi's own warming/);
	assert.ok(
		text.endsWith(
			" A /cache-keeper-stop holds in this window until your next message; this command does not lift it.",
		),
		text,
	);
	assert.equal(misses()?.fallback.size, 0, "cleared");
	const before = h.warms.length;
	await h.idle(HOUR);
	assert.equal(h.warms.length, before, "still stopped: nothing sent");
	assert.deepEqual(h.decide(), { action: "stop" });
});

test("stop, after warming ended on a miss: /cache-keeper keeps its keep warm line, and says the stop below it", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: () => HALF_MISS });
	h.emit("agent_settled");
	await h.idle(300_000);
	const before = await keepWarmLineOf(h);
	assert.match(before ?? "", /keep-warm ended \(a refresh missed the cache\)/);
	const given = writeStop(Date.now());
	const shown = await h.command("cache-keeper");
	assert.equal(
		shown.split("\n").find((l) => l.startsWith("keep warm while you are away:")),
		before,
		"unchanged",
	);
	assert.equal(
		shown.split("\n").find((l) => l.startsWith("stopped:")),
		`stopped: by /cache-keeper-stop at ${hhmm(given.at)}, until your next message: nothing is sent to keep this window's cache warm, and Pi's own warming is told to stop when it asks; this idle period's refreshes: 1 of 11 refreshes, $1.22 spent ${E}, a miss costs $2.07`,
	);
	// A period warming as usual: the rule alone, and the stopped line says compacting before expiry still runs only
	// when the current cache actually has confirming write evidence (not when the last answer wrote nothing).
	clock();
	fresh({ compactBeforeExpiry: true });
	const unconfirmed = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	unconfirmed.emit("agent_settled");
	const atUnconfirmed = writeStop(Date.now());
	const unconfirmedLines = (await unconfirmed.command("cache-keeper")).split("\n");
	assert.equal(
		unconfirmedLines.find((l) => l.startsWith("stopped:")),
		`stopped: by /cache-keeper-stop at ${hhmm(atUnconfirmed.at)}, until your next message: nothing is sent to keep this window's cache warm, and Pi's own warming is told to stop when it asks; this idle period's refreshes: 0 of 11 refreshes, $0 spent ${E}, a miss costs $2.07`,
	);
	clock();
	fresh({ compactBeforeExpiry: true });
	const ok = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, answer: FIVE_MINUTE_SLICE });
	ok.emit("agent_settled");
	const at = writeStop(Date.now());
	const lines = (await ok.command("cache-keeper")).split("\n");
	assert.equal(
		lines.find((l) => l.startsWith("keep warm while you are away:")),
		RULE,
	);
	assert.equal(
		lines.find((l) => l.startsWith("stopped:")),
		`stopped: by /cache-keeper-stop at ${hhmm(at.at)}, until your next message: nothing is sent to keep this window's cache warm, and Pi's own warming is told to stop when it asks; compacting before expiry still runs; this idle period's refreshes: 0 of 11 refreshes, $0 spent ${E}, a miss costs $2.07`,
	);
});

test("stop, an unreadable record: /cache-keeper says it, and the command writes a good one", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	writeFileSync(STOP_FILE, "{");
	assert.match(
		await h.command("cache-keeper"),
		/\nstopped: the stop record \(.*cache-keeper-stop\.json\) can't be read: it is not JSON; the extension sends no refresh while that lasts, and \/cache-keeper-stop writes it again\n/,
	);
	await commandText(h);
	assert.match(await h.command("cache-keeper"), /\nstopped: by \/cache-keeper-stop at /);
});

test("stop, its notice: said once in a window another stopped, with the period's amounts where the extension had taken it; not again after /reload nor for a later period; again for a second stop after a message; nothing without an interface", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	await h.idle(300_000);
	const given = writeStop(Date.now());
	await h.idle(2000);
	const notice = (at: number, amounts?: string) =>
		`Warming is stopped in this window until your next message: /cache-keeper-stop was given at ${hhmm(at)}.${amounts ? ` This idle period's refreshes: ${amounts}.` : ""}`;
	const stopsSaid = () => h.said.filter((n) => n.text.startsWith("Warming is stopped in this window"));
	assert.deepEqual(stopsSaid(), [
		{ text: notice(given.at, `1 of 11 refreshes, $0.18 spent ${E}, a miss costs $2.07`), level: "info" },
	]);
	// A later period that starts stopped (a run without a message), and /reload: nothing more.
	mock.timers.tick(1000);
	h.run(true);
	reloadStopped(h, t);
	await h.idle(10_000);
	assert.equal(stopsSaid().length, 1);
	// A message, then a second stop: said again.
	h.input();
	mock.timers.tick(1000);
	h.run(true);
	const second = writeStop(Date.now());
	await h.idle(5000);
	assert.equal(stopsSaid().length, 2);
	// A period the extension did not take: without the amounts.
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const pis = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	pis.emit("agent_settled");
	const third = writeStop(Date.now());
	pis.decide();
	assert.deepEqual(
		pis.said.map((n) => n.text),
		[
			notice(third.at),
			`Told Pi's own idle warming to stop: /cache-keeper-stop (given at ${hhmm(third.at)}) holds until your next message (Pi would have refreshed)`,
		],
	);
	void second;
	// No interface: nothing.
	clock();
	fresh({ compactBeforeExpiry: false });
	const quiet = harness({ lifetime: 300, cost: WITH_WRITE });
	quiet.emit("agent_settled");
	writeStop(Date.now());
	await quiet.idle(5000);
	assert.equal(quiet.said.length, 0);
});

test("stop, the footer: within a second in a window with a countdown; not during a run; after the summary before expiry it stands first; gone with the next message's answer", async (t) => {
	online(t);
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: true });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, answer: FIVE_MINUTE_SLICE });
	h.emit("agent_settled");
	await h.idle(10_000);
	assert.match(h.statuses.at(-1)?.text ?? "", /keep-warm 2h until/);
	writeStop(Date.now());
	await h.idle(1000);
	const line = h.statuses.at(-1)?.text ?? "";
	assert.match(line, /^cache warm · 4m left · warming stopped until your next message · /);
	assert.doesNotMatch(line, /keep-warm/);
	// Compacting before expiry: the summary, then no countdown, and the stop stands first.
	await h.idle(HOUR);
	assert.equal(h.state.compacts, 1);
	h.branch.push({
		type: "compaction",
		id: "k",
		parentId: null,
		timestamp: new Date().toISOString(),
		summary: "s",
		firstKeptEntryId: "a",
		tokensBefore: 600_000,
	} as never);
	h.emit("session_compact", {
		compactionEntry: { id: "k", summary: "s", tokensBefore: 600_000 },
		fromExtension: true,
		reason: "manual",
	});
	assert.match(h.statuses.at(-1)?.text ?? "", /^warming stopped until your next message · /);
	// A run no message started: not during it, and again after it.
	h.state.compacts = 0;
	mock.timers.tick(1000);
	let during = "";
	h.run(true, () => (during = h.statuses.at(-1)?.text ?? ""));
	assert.doesNotMatch(during, /warming stopped/);
	assert.match(h.statuses.at(-1)?.text ?? "", /warming stopped until your next message/);
	// The user's message and its answer: keep-warm's own note again.
	mock.timers.tick(1000);
	h.input();
	h.run(true);
	assert.doesNotMatch(h.statuses.at(-1)?.text ?? "", /warming stopped/);
	assert.match(h.statuses.at(-1)?.text ?? "", /keep-warm 2h until/);

	// Keep-warm off: the only thing the footer says about warming.
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const off = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	off.emit("agent_settled");
	writeStop(Date.now());
	await off.idle(2000);
	assert.match(off.statuses.at(-1)?.text ?? "", /^cache warm · 4m left · warming stopped until your next message · /);
});
