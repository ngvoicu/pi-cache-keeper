import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
	E,
	FIVE_MINUTE_SLICE,
	HOUR,
	NO_BREAKDOWN,
	NO_PRICES,
	REPORTED,
	WITHOUT_WRITE,
	WITH_WRITE,
	clock,
	dir,
	flush,
	fresh,
	harness,
	near,
	online,
	readingsCachePath,
	store,
	summary,
	traces,
	writeStore,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import { lastFooter } from "./keep-warm-cases.ts";

function implicitSession(read: number, write?: number) {
	clock();
	fresh({ keepWarmMinutes: 60, compactBeforeExpiry: false });
	const model = { provider: "openai", id: "chat-latest", ...NO_BREAKDOWN };
	const reading = summary("openai/chat-latest", {
		window: 1_000_000,
		maxOutput: 64_000,
		short: 1800,
		retention: null,
		textRates: [
			{
				when: {},
				value: {
					input: 2,
					output: 8,
					cache_read: read,
					...(write === undefined ? {} : { cache_write: { "*": write } }),
				},
			},
		],
	});
	writeStore(dir, store([reading]));
	return harness({ model, ui: true, lifetime: 1800 });
}

test("an implicit write is priced before idle and two refreshes settle without halting paid actions", async (t) => {
	t.after(() => mock.timers.reset());
	const h = implicitSession(0.2);
	for (const command of ["cache-keeper", "cache-keeper-settings"]) {
		const note = await h.command(command);
		assert.match(note, /it counts how many refreshes one cache miss pays for/);
		assert.doesNotMatch(note, /sends none for this model/);
	}
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" });
	await h.idle(HOUR);
	assert.equal(h.warms.length, 2);
	const status = await h.command("cache-keeper");
	assert.match(status, /2 of 8 refreshes/);
	assert.match(status, /next compaction: from the cache, as far as can be told now/);
});

test("an implicit write still needs a miss worth more than a refresh and a published zero wins", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [read, write, reason] of [
		[2, undefined, "a miss costs nothing"],
		[1, undefined, "a refresh costs a miss"],
		[1.2, undefined, "a refresh costs a miss"],
		[0.2, 0, "a miss costs nothing"],
	] as const) {
		const h = implicitSession(read, write);
		h.emit("agent_settled");
		assert.equal(h.decide(), undefined);
		assert.ok(lastFooter(h)?.includes(`keep-warm: Pi's (${reason})`), lastFooter(h));
		await h.idle(HOUR);
		assert.equal(h.state.attempts, 0);
	}
});

// ---------------------------------------------------------------------------------------------------------------- R3

// A published zero write price is a miss that costs nothing more (never the input price in its place): nothing is kept
// warm, whatever the lifetime, and the period is Pi's from its start (the review's case: 18 refreshes on a $0.76 miss).
for (const lifetime of [150, 300, 1800, 3600]) {
	test(`R3: with a published zero cache-write price, a ${lifetime} s cache is not refreshed: a miss costs nothing more`, async (t) => {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
		const h = harness({
			ui: true,
			lifetime,
			cost: WITHOUT_WRITE,
			...(lifetime === 300 ? { answer: FIVE_MINUTE_SLICE } : { model: NO_BREAKDOWN }),
		});
		h.emit("agent_settled");
		await h.idle(24 * HOUR);
		assert.equal(h.warms.length, 0);
		assert.match(lastFooter(h) ?? "", /keep-warm: Pi's \(a miss costs nothing\)/);
		assert.match(
			await h.command("cache-keeper"),
			/this session is left to Pi's own warming: providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read, so there is nothing to keep warm/,
		);
	});
}

for (const [label, cost, allowed] of [["a cache-write price", WITH_WRITE, 11]] as const) {
	for (const lifetime of [150, 300, 1800, 3600]) {
		// Compacting before expiry takes over only on the 5-minute route, whose answer reported its whole write in the
		// 5-minute cache; on routes whose answers report no breakdown it is left to Pi.
		test(`R3: with ${label}, a ${lifetime} s cache is refreshed ${allowed} times, then the budget ends it and compacting before expiry takes over, the last answer confirming the cache (its write on Claude Messages, its use on Chat Completions)`, async (t) => {
			clock();
			t.after(() => mock.timers.reset());
			fresh({ keepWarmMinutes: 1440 });
			const { emit, idle, warms, state } = harness({
				lifetime,
				cost,
				...(lifetime === 300 ? { answer: FIVE_MINUTE_SLICE } : { model: NO_BREAKDOWN }),
			});
			emit("agent_settled");
			await idle(24 * HOUR);
			assert.equal(warms.length, allowed);
			assert.equal(state.compacts, 1);
			const records = traces();
			const stops = records.filter((r) => r.stop);
			assert.equal(stops.length, 1, "said once");
			const [stop] = stops;
			assert.equal(stop.stop, "budget");
			// Ends with the refresh that reaches the count one miss pays for (miss ÷ refresh at the period's start quote).
			assert.equal(stop.action, "warm");
			assert.equal(stop.budget.unit, "count");
			assert.deepEqual([stop.budget.refreshes, stop.budget.limit], [allowed, allowed]);
			assert.ok(
				near(stop.budget.spent, allowed * REPORTED),
				"what the refreshes cost, estimated at providers.dev's prices (display only)",
			);
			assert.match(
				stop.reason,
				new RegExp(
					`^${allowed} refreshes since the last answer, as many as one cache miss \\(\\$\\d\\.\\d\\d\\) pays for at \\$0\\.18 a refresh; the limit is reached$`,
				),
			);
			assert.deepEqual(records.at(-1).event, "expiry");
		});
	}
}

// A refresh is paid: where providers.dev publishes no price for the model, the extension sends none and keeping the
// cache warm is Pi's from the period's start (no allowance of refreshes counted in number), whatever the lifetime.
for (const lifetime of [150, 300, 1800, 3600]) {
	test(`R3: with no prices, a ${lifetime} s cache is not refreshed by the extension: the period is Pi's, and the footer and /cache-keeper say why`, async (t) => {
		clock();
		t.after(() => mock.timers.reset());
		fresh({ keepWarmMinutes: 1440 });
		const h = harness({
			ui: true,
			lifetime,
			cost: NO_PRICES,
			...(lifetime === 300 ? { answer: FIVE_MINUTE_SLICE } : { model: NO_BREAKDOWN }),
		});
		h.emit("agent_settled");
		await h.idle(24 * HOUR);
		assert.equal(h.warms.length, 0);
		assert.equal(h.state.compacts, 0, "no summary on an unknown price either");
		assert.equal(traces().filter((r) => r.stop).length, 0);
		assert.match(lastFooter(h) ?? "", /keep-warm: Pi's \(price unknown\)/);
		assert.match(
			await h.command("cache-keeper"),
			/sends none for this model and leaves keeping it warm to Pi \(providers\.dev publishes no price for this model, so the cost of a miss is unknown\); this session is left to Pi's own warming: providers\.dev publishes no complete price for this request/,
		);
	});
}

test("R3: what a refresh cost moves nothing; the writes hits report add up to the token rule, a tenth of the context", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	// Each of the first two read 95% and wrote 31,000 (5%): together 62,000, past a tenth of the 600,002-token context,
	// so warming ends with the second, whatever they cost.
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	let h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: (n) => (n <= 2 ? { usage: { cacheRead: 569_000, cacheWrite: 31_000 } } : {}),
	});
	h.emit("agent_settled");
	await h.idle(3 * HOUR);
	assert.equal(h.warms.length, 2);
	const stop = traces().find((r) => r.stop);
	assert.deepEqual([stop.action, stop.stop], ["warm", "budget"]);
	assert.equal(
		stop.reason,
		"the refreshes since the last answer wrote 62k tokens to the cache, a tenth of the context (600k) or more; the limit is reached",
	);
	assert.deepEqual([stop.budget.written, stop.budget.writeLimit], [62_000, 60_000.2]);
	// 6 in at $3, 569,000 read at $0.3, 31,000 written at $3.75, 1 out at $15: each.
	assert.ok(near(stop.budget.spent, 2 * 0.286971), `${stop.budget.spent}`);

	// One that cost more (the 10th, 95% read) leaves the count as it was: the 11th still goes out.
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	clock();
	h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: (n) => (n === 10 ? { usage: { cacheRead: 570_000, cacheWrite: 30_000 } } : {}),
	});
	h.emit("agent_settled");
	await h.idle(3 * HOUR);
	assert.equal(h.warms.length, 11);

	// The 3rd is cancelled by a run that sends nothing, before it reported anything: it stays counted, what it cost is
	// unknown, and warming ends for the period.
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	clock();
	h = harness({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: (n) => (n === 2 ? { usage: { cacheRead: 570_000, cacheWrite: 30_000 } } : {}),
		hold: (n) => n === 3,
	});
	h.state.abortReports = false;
	h.emit("agent_settled");
	await h.idle(830_000);
	assert.equal(h.warms.length, 3);
	h.run(false);
	await flush();
	const cancelled = traces().find((r) => r.action === "cancelled");
	assert.deepEqual([cancelled.budget.refreshes, cancelled.budget.spent], [3, null], "counted; its cost unknown");
	assert.equal(cancelled.usage, undefined);
	assert.deepEqual(
		[cancelled.stop, cancelled.reason],
		["unknown", "a new request or a change of session cancelled it"],
	);
	assert.equal(traces().find((r) => r.stop)?.stop, "unknown");
	await h.idle(HOUR);
	assert.equal(h.warms.length, 3, "a refresh that left is never sent again, and none follows it");
});

test("R3: an error or an abort leaves the reported cost in what was spent, or else makes it unknown", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [reports, spent] of [
		[true, REPORTED],
		[false, null],
	] as const) {
		// An error: after a reported hit the period waits for the next expiry (warm-period.ts); without reported usage
		// warming ends ("failed").
		clock();
		fresh({ compactBeforeExpiry: false });
		let h = harness({
			lifetime: 300,
			cost: WITH_WRITE,
			respond: () => ({
				stopReason: "error",
				errorMessage: "stream broke",
				usage: reports ? {} : { input: 0, output: 0, cacheRead: 0 },
			}),
		});
		h.emit("agent_settled");
		await h.idle(HOUR);
		assert.equal(
			h.warms.length,
			reports ? 11 : 1,
			reports ? "each reported a hit, so the next went out, until the budget" : "one, then ended",
		);
		const failed = traces().find((r) => r.action === "failed");
		assert.equal(failed.reason, "stream broke");
		assert.equal(failed.stop, reports ? undefined : "failed");
		if (spent === null) assert.equal(failed.budget.spent, null);
		else assert.ok(near(failed.budget.spent, spent));
		assert.equal(failed.usage?.cost, reports ? REPORTED : undefined);

		// An abort by a run that sent nothing: counted, and never sent again for that expiry. With a reported hit the period
		// waits for the next expiry, counted from the cancelled refresh's send time; without reported usage what it cost is
		// unknown, and warming ends for the period.
		clock();
		fresh({ compactBeforeExpiry: false });
		h = harness({ lifetime: 300, cost: WITH_WRITE, hold: (n) => n === 1 });
		h.state.abortReports = reports;
		h.emit("agent_settled");
		await h.idle(280_000);
		h.run(false);
		await flush();
		const cancelled = traces().find((r) => r.action === "cancelled");
		if (spent === null) assert.equal(cancelled.budget.spent, null);
		else assert.ok(near(cancelled.budget.spent, spent));
		assert.equal(cancelled.stop, reports ? undefined : "unknown");
		await h.idle(HOUR);
		if (reports)
			assert.deepEqual(
				h.warms.map((w) => w.at).slice(0, 2),
				[276_000, 551_000],
				"the next one 275 s after the cancelled hit, as after an answered one",
			);
		else assert.equal(h.warms.length, 1, "a refresh that left is not sent again");
	}
});

test("R3: a refresh that wrote the context ends warming as a miss, whatever its outcome (its writes past the token rule too)", async (t) => {
	t.after(() => mock.timers.reset());
	const fullWrite = { usage: { cacheRead: 0, cacheWrite: 600_000 } };
	for (const [outcome, respond, hold] of [
		["missed", () => fullWrite, false],
		["failed", () => ({ ...fullWrite, stopReason: "error", errorMessage: "cut off" }), false],
		["cancelled", () => fullWrite, true],
	] as const) {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, respond, hold: () => hold });
		h.emit("agent_settled");
		await h.idle(280_000);
		if (hold) {
			h.run(false);
			await flush();
		}
		await h.idle(HOUR);
		assert.equal(h.warms.length, 1, `${outcome}: no further refresh`);
		const records = traces().filter((r) => r.event === "warm");
		assert.equal(records.length, 1);
		assert.equal(records[0].action, outcome);
		assert.equal(records[0].stop, "missed");
		assert.ok(near(records[0].budget.spent, 2.250021));
		assert.equal(records[0].budget.written, 600_000);
	}
});

test("R3: a run that sent nothing does not reset the spending; a new real answer does, also one that was aborted after using the cache", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	await h.idle(51 * 60_000);
	assert.equal(h.warms.length, 11);
	h.run(false);
	await h.idle(2 * HOUR);
	assert.equal(h.warms.length, 11, "no new budget for the same period");
	h.run(true);
	await h.idle(2 * HOUR);
	assert.equal(h.warms.length, 22, "a new answer, a new period");
	h.run("aborted");
	await h.idle(2 * HOUR);
	assert.equal(h.warms.length, 33, "an aborted answer that read the cache starts one too");
	assert.equal(traces().filter((r) => r.stop === "budget").length, 3);

	// The time limit counts from when Pi went idle after the period's answer: an empty run 20 minutes into a 30-minute
	// window does not move it.
	fresh({ keepWarmMinutes: 30, compactBeforeExpiry: false });
	clock();
	const w = harness({ lifetime: 300, cost: WITH_WRITE });
	w.emit("agent_settled");
	await w.idle(20 * 60_000);
	assert.equal(w.warms.length, 4);
	w.run(false);
	await w.idle(2 * HOUR);
	assert.equal(w.warms.length, 6);
	const limit = traces().find((r) => r.stop === "limit");
	assert.ok(near(limit.budget.spent, 6 * REPORTED), "the refreshes before the empty run are still counted");
});

// ---------------------------------------------------------------------------------------------------------------- R4

test("R4: each end reason is recorded once, with the amounts, in the log, the footer and /cache-keeper", async (t) => {
	online(t);
	t.after(() => mock.timers.reset());
	const ended = async (
		options: Options,
		act?: (h: ReturnType<typeof harness>) => Promise<void> | void,
		minutes = 120,
	) => {
		clock();
		fresh({ keepWarmMinutes: minutes, compactBeforeExpiry: false });
		const h = harness({ ui: true, ...options });
		h.emit("agent_settled");
		if (act) await act(h);
		await h.idle(3 * HOUR);
		const stops = traces().filter((r) => r.stop);
		assert.equal(stops.length, 1, `${JSON.stringify(stops)}`);
		const footer = h.statuses.map((s) => s.text).filter((text) => text?.includes("keep-warm ended"));
		return { h, stop: stops[0], footer: footer[0], shown: await h.command("cache-keeper") };
	};
	// After the countdown and why warming ended, the values in use: the period's tier and lifetime, the request as sent
	// (no cache marker, Pi's default cache, which is the short tier the period counts), and the price.
	const values = (lifetime: string, price = "api $3/$15 per M") =>
		` · short ${lifetime} (in use) · long ${lifetime} · sent default cache · ${price}`;

	// budget: with prices (gate) and without (count).
	let r = await ended({ lifetime: 300, cost: WITH_WRITE }, undefined, 1440);
	assert.equal(r.stop.stop, "budget");
	assert.equal(
		r.footer,
		`cache warm · 5m left · keep-warm ended (budget reached): 11 of 11 refreshes, $1.98 spent ${E}, a miss costs $2.07${values("5m")}`,
	);
	assert.match(
		r.shown,
		/keep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 24 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for \(the miss's cost divided by a refresh's expected cost, at providers\.dev's prices for the request\) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier; keep-warm ended \(budget reached\): 11 of 11 refreshes, \$1\.98 spent \(estimated at providers\.dev's published prices\), a miss costs \$2\.07, until your next message \(11 refreshes since the last answer, as many as one cache miss \(\$2\.07\) pays for at \$0\.18 a refresh/,
	);
	// Without a published price no refresh is sent at all (a refresh is paid): the period is Pi's from its start, and has
	// no budget to end.
	clock();
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false });
	const unpriced = harness({ ui: true, lifetime: 300 });
	unpriced.emit("agent_settled");
	await unpriced.idle(3 * HOUR);
	assert.equal(unpriced.warms.length, 0);
	assert.equal(traces().filter((one) => one.stop).length, 0);
	assert.match(lastFooter(unpriced) ?? "", /keep-warm: Pi's \(price unknown\)/);

	// limit: the last refresh carries the cache past the window; or the answer's own lifetime already covers it.
	r = await ended({ lifetime: 3600, cost: WITH_WRITE, model: NO_BREAKDOWN });
	assert.deepEqual([r.stop.action, r.stop.stop, r.h.warms.length], ["warm", "limit", 2]);
	assert.equal(
		r.footer,
		`cache warm · 60m left · keep-warm ended (2 h limit): 2 of 11 refreshes, $0.36 spent ${E}, a miss costs $2.07${values("1h")}`,
	);
	r = await ended({ lifetime: 3600, cost: WITH_WRITE, model: NO_BREAKDOWN }, undefined, 30);
	assert.deepEqual([r.stop.action, r.stop.stop, r.h.warms.length], ["skip", "limit", 0]);
	assert.equal(r.stop.idleMinutes, 0, "recorded when the period starts");
	assert.equal(
		r.footer,
		`cache warm · 60m left · keep-warm ended (30 min limit): 0 of 11 refreshes, $0 spent ${E}, a miss costs $2.07${values("1h")}`,
	);

	// missed: a refresh read under 90% from the cache.
	r = await ended({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: () => ({ usage: { cacheRead: 300_000, cacheWrite: 300_000 } }),
	});
	assert.deepEqual([r.stop.action, r.stop.stop, r.h.warms.length], ["missed", "missed", 1]);
	assert.equal(r.stop.reason, "the refresh read only 49% from the cache, so it wrote the context again");
	// A read under one percent is not "0%": it read something.
	const nearlyNone = await ended({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: () => ({ usage: { cacheRead: 1_000, cacheWrite: 599_000 } }),
	});
	assert.equal(nearlyNone.stop.reason, "the refresh read only <1% from the cache, so it wrote the context again");
	// Something gone wrong is marked, right after the countdown. Only a hit moves the period's expiry, so the countdown
	// still counts from the answer (the miss wrote the cache again; the earlier time is the safe side).
	assert.equal(
		r.footer,
		`cache warm · 0:25 left · ⚠ keep-warm ended (a refresh missed the cache): 1 of 11 refreshes, $1.22 spent ${E}, a miss costs $2.07${values("5m")}`,
	);

	// failed: a refresh ended in an error before it reported usage (one that reported a hit first is waiting again).
	r = await ended({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: () => ({
			stopReason: "error",
			errorMessage: "overloaded",
			usage: { input: 0, output: 0, cacheRead: 0 },
		}),
	});
	assert.deepEqual([r.stop.action, r.stop.stop, r.h.warms.length], ["failed", "failed", 1]);
	assert.equal(
		r.footer,
		`cache warm · 0:25 left · ⚠ keep-warm ended (a refresh failed): 1 of 11 refreshes, cost unknown (a refresh reported no usage, or a price it needs is not published), a miss costs $2.07${values("5m")}`,
	);

	// unknown: a refresh came back without a prompt in its usage, so what it cost is unknown.
	r = await ended({
		lifetime: 300,
		cost: WITH_WRITE,
		respond: () => ({ usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 } }),
	});
	assert.deepEqual(
		[r.stop.action, r.stop.stop, r.h.warms.length, r.stop.reason],
		["warm", "unknown", 1, "the refresh reported no usage, so what it cost is unknown"],
	);
	// Not a hit, so the expiry still counts from the answer.
	assert.equal(
		r.footer,
		`cache warm · 0:25 left · ⚠ keep-warm ended (a refresh reported no usage): 1 of 11 refreshes, $0.000015 spent ${E}, a miss costs $2.07${values("5m")}`,
	);
	assert.match(
		r.shown,
		/keep-warm ended \(a refresh reported no usage\): 1 of 11 refreshes, \$0\.000015 spent \(estimated at providers\.dev's published prices\), a miss costs \$2\.07, until your next message \(the refresh reported no usage, so what it cost is unknown\)/,
	);

	// unable: a branch move made the extension forget the request, so it can't refresh the period: it ends there, said
	// once, and the period is Pi's from then on (R7: no "stop" where the extension knows it will not send).
	r = await ended({ lifetime: 300, cost: WITH_WRITE }, async (h) => {
		await h.idle(200_000);
		h.emit("session_tree");
		// Let go at 201 s, the five-minute cache alive until 301 s: Pi's warming is not stopped.
		assert.equal(h.decide(), undefined, "Pi's warming decides while the cache can be alive");
	});
	assert.deepEqual([r.stop.action, r.stop.stop, r.h.warms.length], ["skip", "unable", 0]);
	assert.match(
		r.stop.reason,
		/^you switched the model or the branch, or the conversation was compacted, so the extension no longer has the request to re-send$/,
	);
	assert.equal(r.footer, undefined, "no 'keep-warm ended': the period is Pi's");
	// The branch move forgot the request, so the footer no longer says what was sent.
	assert.equal(
		lastFooter(r.h),
		"cache cold · next message full price · keep-warm: Pi's (you switched model or branch, or compacted) · short 5m (in use) · long 5m · api $3/$15 per M",
	);
	// Three hours on, nothing seen says the period's cache is alive (Pi's refreshes included): Pi's refresh would write it.
	assert.deepEqual(r.h.decide(), { action: "stop" });
});

test("R4: an abort by a real request ends nothing; the new answer starts a new period", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, hold: (n) => n === 1 });
	h.emit("agent_settled");
	await h.idle(280_000);
	h.run(true);
	await flush();
	await h.idle(HOUR);
	assert.equal(traces().filter((r) => r.stop).length, 1, "only the new period's budget end");
	assert.equal(h.warms.length, 12);
});

test("prices in tiers count as prices: four zero base rates and a paid tier are counted in money at the request's size", async (t) => {
	t.after(() => mock.timers.reset());
	const tier = (cacheRead: number) => ({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		tiers: [{ inputTokensAbove: 100_000, input: 1, output: 15, cacheRead, cacheWrite: 1 }],
	});
	// The reviewer's shape: the tier prices a cached read like a write, so a refresh cannot save anything: Pi's.
	clock();
	fresh({ compactBeforeExpiry: false });
	const flat = harness({ lifetime: 300, cost: tier(1) as never });
	flat.emit("agent_settled");
	assert.equal(flat.decide(), undefined);
	assert.match(
		await flat.command("cache-keeper"),
		/left to Pi's own warming: providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read, so there is nothing to keep warm/,
	);
	await flat.idle(HOUR);
	assert.equal(flat.state.attempts, 0);
	// A tier with a discounted read: owned, with a money budget (not ten refreshes).
	clock();
	fresh({ compactBeforeExpiry: false });
	const discounted = harness({ lifetime: 300, cost: tier(0.1) as never });
	discounted.emit("agent_settled");
	assert.deepEqual(discounted.decide(), { action: "stop" });
	const line = (await discounted.command("cache-keeper"))
		.split("\n")
		.find((l) => l.startsWith("keep warm while you are away:"));
	assert.match(
		line ?? "",
		/so far 0 of \d+ refreshes, \$0 spent \(estimated at providers\.dev's published prices\), a miss costs \$0\.54/,
	);
});

test("a published price of 0 is a price: a model that charges only for output is counted in money, and left to Pi where a refresh costs as much as a miss; no price published at all is Pi's", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const outputOnly = harness({ lifetime: 300, cost: { input: 0, output: 15, cacheRead: 0, cacheWrite: 0 } });
	outputOnly.emit("agent_settled");
	assert.equal(outputOnly.decide(), undefined);
	assert.match(
		await outputOnly.command("cache-keeper"),
		/left to Pi's own warming: providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read, so there is nothing to keep warm/,
	);
	clock();
	fresh({ compactBeforeExpiry: false });
	const free = harness({ lifetime: 300 });
	free.emit("agent_settled");
	assert.equal(free.decide(), undefined, "no price published: no refresh of the extension's, Pi's warming decides");
	assert.match(
		await free.command("cache-keeper"),
		/sends none for this model and leaves keeping it warm to Pi .*left to Pi's own warming: providers\.dev publishes no complete price for this request/,
	);
});

test("the limit as the code applies it: a refresh expected to hit can report a miss; warming ends as a miss and the line says what was spent, estimated", async (t) => {
	// The reviewer's case: the gate lets one refresh go (its estimate fits within one miss), the provider reports it read
	// nothing from the cache, and the total passes the miss. The rule says the last refresh can do that; the end says "more than".
	clock();
	t.after(() => mock.timers.reset());
	fresh({ compactBeforeExpiry: false });
	const h = harness({
		ui: true,
		lifetime: 300,
		cached: 120_000,
		cost: WITH_WRITE,
		respond: () => ({ usage: { input: 200_000 } }),
	});
	h.emit("agent_settled");
	await h.idle(280_000);
	assert.equal(h.warms.length, 1);
	const line = (await h.command("cache-keeper")).split("\n").find((l) => l.startsWith("keep warm while"))!;
	assert.match(
		line,
		/at the idle period's start it counts how many refreshes one cache miss pays for \(the miss's cost divided by a refresh's expected cost, at providers\.dev's prices for the request\) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier/,
	);
	// It read nothing from the cache: warming ends as a miss, and the line says what it cost, estimated (display only).
	assert.match(
		line,
		/keep-warm ended \(a refresh missed the cache\): 1 of \d+ refreshes, \$0\.64 spent \(estimated at providers\.dev's published prices\), a miss costs \$0\.41/,
	);
	assert.match(line, /the refresh read only 37% from the cache, so it wrote the context again/);
});

// Keep-warm's dollar budget needs positive evidence: providers.dev publishing every part of the model's price. Groq's
// qwen/qwen3.8-27b is priced $0.80/$4 per M with no cache-read rate published; 0.11.4 counted the read as free (a dollar
// budget, 26 refreshes in two hours). Read from the entry as published, it stops at the unpriced limit, counted in
// refreshes, with no dollar figure. Data saved by an earlier version is not read at all: no lifetime, nothing kept warm.
test("keep-warm without a published cache-read price: the entry as published gets no refresh of the extension's (what a refresh costs is unknown), Pi's warming decides; data saved by an earlier version is not read", async (t) => {
	t.after(() => mock.timers.reset());
	const modelId = "qwen/qwen3.8-27b";
	const path = readingsCachePath(dir);
	t.after(() => rmSync(path, { force: true }));
	const published = summary(`groq/${modelId}`, {
		window: 131_072,
		maxOutput: 8192,
		short: 300,
		long: 300,
		textRates: [{ when: {}, value: { input: 0.8, output: 4, cache_read: null, cache_write: {} } }],
	});
	const cases: [string, unknown][] = [
		["the entry as published, its cache-read rate missing", store([published])],
		[
			"0.11.4's saved data (reading 3), the refresh unavailable",
			{
				version: 1,
				reading: 3,
				checkedAt: 1,
				providers: {
					groq: {
						[modelId]: { short: 300, long: 300, cost: { input: 0.8, output: 4, cacheRead: 0, cacheWrite: 0 } },
					},
				},
				upstreams: {},
				written: {},
			},
		],
	];
	for (const [label, saved] of cases) {
		clock();
		fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false });
		mkdirSync(join(dir, "tmp"), { recursive: true });
		writeFileSync(path, JSON.stringify(saved));
		const h = harness({
			ui: true,
			cached: 100_000,
			lifetime: 300,
			model: { ...NO_BREAKDOWN, provider: "groq", id: modelId },
			cost: { input: 0.8, output: 4, cacheRead: 0, cacheWrite: 0 },
		});
		h.emit("agent_settled");
		await h.idle(2 * HOUR);
		const records = traces().filter((r) => r.event === "warm" && r.action === "warm");
		const line = (await h.command("cache-keeper")).split("\n").find((l) => l.startsWith("keep warm while"))!;
		if (label.startsWith("0.11.4")) {
			assert.equal(records.length, 0, `${label}: no lifetime read, nothing kept warm`);
			assert.match(line, /left to Pi's own warming: the cache lifetime is unknown/, label);
			mock.timers.reset();
			continue;
		}
		assert.equal(records.length, 0, `${label}: a refresh is paid, and its price is not published`);
		assert.deepEqual(
			traces().filter((r) => r.stop),
			[],
			label,
		);
		assert.match(
			line,
			/sends none for this model and leaves keeping it warm to Pi \(providers.dev publishes no cache-read or cache-write price for this model/,
			label,
		);
		assert.match(
			line,
			/left to Pi's own warming: providers\.dev publishes no complete price for this request/,
			label,
		);
		assert.doesNotMatch(line, /\$/, `${label}: no dollar figure`);
		mock.timers.reset();
	}
});
