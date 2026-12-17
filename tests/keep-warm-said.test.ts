import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test, { mock } from "node:test";
import {
	E,
	HOUR,
	STOP_FILE,
	WITH_WRITE,
	clock,
	fresh,
	harness,
	noticeOf,
	settings,
	traces,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import { HALF_MISS, nextPeriod } from "./keep-warm-cases.ts";

// ---------------------------------------------------------------------------------------------------------------- R6

test("R6: what the settings and /cache-keeper say", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh();
	const h = harness({ lifetime: 300, cost: WITH_WRITE });
	h.emit("agent_settled");
	assert.match(
		await h.command("cache-keeper-settings"),
		/\nkeepWarmMinutes: 120 \[default\] \(re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for \(the miss's cost divided by a refresh's expected cost, at providers\.dev's prices for the request\) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier; so far 0 of 11 refreshes, \$0 spent \(estimated at providers\.dev's published prices\), a miss costs \$2\.07\)\n/,
	);
	assert.match(
		await h.command("cache-keeper"),
		/\nkeep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for \(the miss's cost divided by a refresh's expected cost, at providers\.dev's prices for the request\) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier; so far 0 of 11 refreshes, \$0 spent/,
	);
	fresh({ keepWarmMinutes: 0 });
	const off = harness({ lifetime: 300, cost: WITH_WRITE });
	off.emit("agent_settled");
	assert.match(
		await off.command("cache-keeper"),
		/\nkeep warm while you are away: off: this extension sends no refresh while you are away; Pi's own warming works as usual\n/,
	);
});

// ------------------------------------------------------------------------------------------- what is logged is said

/**
 * Every `warm` record of the log, said: a refresh that was sent as its saved line (an entry kept in the session), every
 * other one as a notice, in the order of the log; the notices that are no record's (a model left to Pi after two in a
 * row, a stop's own) left out. Returns what was said.
 */
function loggedIsSaid(h: ReturnType<typeof harness>, label: string) {
	const expected = traces()
		.filter((r) => r.event === "warm")
		.flatMap((r) => {
			const notice = noticeOf(r, "2 h");
			return notice
				? [{ via: r.refresh === undefined ? "notice" : "entry", level: notice.level, text: notice.text }]
				: [];
		});
	const own = (text: string) => !/^Two refreshes in a row without a hit|^Warming is stopped in/.test(text);
	assert.deepEqual(
		h.transcript.filter((l) => own(l.text)),
		expected,
		label,
	);
	return expected;
}

test("what is logged is said: in every flow, each warm record has its line, a refresh's kept as a saved entry, every other one a notice; without an interface nothing", async (t) => {
	t.after(() => mock.timers.reset());
	const flows: [
		string,
		Options,
		Record<string, unknown>,
		((h: ReturnType<typeof harness>) => Promise<void> | void)?,
	][] = [
		["hits to the budget", {}, {}],
		["the time limit", { lifetime: 3600 }, { keepWarmMinutes: 90 }],
		["a miss", { respond: () => HALF_MISS }, {}],
		[
			"a refresh without usage",
			{ respond: () => ({ usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }) },
			{},
		],
		[
			"a failure",
			{
				respond: () => ({
					stopReason: "error",
					errorMessage: "overloaded",
					usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
				}),
			},
			{},
		],
		["a failure after a hit", { respond: () => ({ stopReason: "error", errorMessage: "overloaded" }) }, {}],
		[
			"a cancellation after a hit",
			{ hold: (n) => n === 1 },
			{},
			async (h) => {
				await h.idle(277_000);
				h.run(false);
			},
		],
		[
			"a cancellation before any usage",
			{ hold: (n) => n === 1 },
			{},
			async (h) => {
				await h.idle(277_000);
				h.state.abortReports = false;
				h.run(false);
			},
		],
		[
			"Pi busy at the refresh",
			{},
			{},
			async (h) => {
				await h.idle(270_000);
				h.state.pending = true;
				await h.idle(10_000);
				h.state.pending = false;
			},
		],
		[
			"the request let go",
			{},
			{},
			async (h) => {
				await h.idle(300_000);
				h.emit("session_tree");
			},
		],
		[
			"keep-warm switched off",
			{},
			{},
			async (h) => {
				await h.idle(300_000);
				settings({ keepWarmMinutes: 0, minContextTokens: 100_000, compactBeforeExpiry: false });
			},
		],
		[
			"a stop record that can't be read",
			{},
			{},
			async (h) => {
				await h.idle(100_000);
				writeFileSync(STOP_FILE, "{");
			},
		],
		[
			"Pi told to stop",
			{},
			{},
			(h) => {
				h.decide();
			},
		],
	];
	const kinds = new Set<string>();
	for (const [label, options, keepWarm, act] of flows) {
		for (const ui of [true, false]) {
			clock();
			fresh({ compactBeforeExpiry: false, ...keepWarm });
			const h = harness({ lifetime: 300, cost: WITH_WRITE, ...options, ui });
			h.emit("agent_settled");
			await act?.(h);
			await h.idle(3 * HOUR);
			if (!ui) {
				assert.deepEqual(h.transcript, [], `${label}: nothing without an interface`);
				continue;
			}
			const said = loggedIsSaid(h, label);
			assert.ok(said.length > 0, `${label}: something was said`);
			for (const line of said) kinds.add(`${line.via} ${line.level}`);
		}
	}
	assert.deepEqual([...kinds].sort(), ["entry info", "entry warning", "notice info", "notice warning"]);
	// The words of the commonest line, the first refresh's and the second's, with the period's sum.
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	h.emit("agent_settled");
	await h.idle(560_000);
	assert.deepEqual(
		h.entries.map((e) => e.data.text),
		[
			`Cache warmed (pi-cache-keeper, refresh 1): 99% of 600k from the cache, $0.18; 1 of 11 refreshes, $0.18 spent ${E}, a miss costs $2.07`,
			`Cache warmed (pi-cache-keeper, refresh 2): 99% of 600k from the cache, $0.18; 2 of 11 refreshes, $0.36 spent ${E}, a miss costs $2.07`,
		],
	);
	assert.deepEqual(
		h.entries.map((e) => e.customType),
		["cache-keeper-refresh", "cache-keeper-refresh"],
	);
	// Each line is on the branch as a custom entry after the answer, and Pi draws it with the extension's renderer.
	assert.deepEqual(h.branch.filter((e) => e.type === "custom").length, 2);
	const render = h.renderers.get("cache-keeper-refresh") as (
		entry: unknown,
		options: unknown,
		theme: unknown,
	) => { render: (width: number) => string[] } | undefined;
	const theme = { fg: (color: string, text: string) => `<${color}>${text}</>` };
	assert.match(
		render({ data: h.entries[0].data }, { expanded: false }, theme)?.render(200).join("") ?? "",
		/<dim>Cache warmed \(pi-cache-keeper, refresh 1\)/,
	);
	assert.match(
		render({ data: { level: "warning", text: "x" } }, { expanded: false }, theme)
			?.render(200)
			.join("") ?? "",
		/<warning>x<\/>/,
	);
	assert.equal(render({ data: {} }, { expanded: false }, theme), undefined);
	// The second miss in a row: its own line, then the notice that the model is left to Pi.
	clock();
	fresh({ compactBeforeExpiry: false });
	const two = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, respond: () => HALF_MISS });
	await nextPeriod(two, true);
	await nextPeriod(two);
	const last = two.transcript.slice(-2);
	assert.deepEqual(
		last.map((l) => [l.via, l.level]),
		[
			["entry", "warning"],
			["notice", "warning"],
		],
	);
	assert.match(last[0].text, /^Keeping the cache warm read only 50% of 600k from the cache/);
	assert.match(last[1].text, /^Two refreshes in a row without a hit/);
});

test("a session left to Pi from its start is said once: not after every answer; again after the reason changes and after a period the extension took; nothing with keep-warm off or without a label", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const leftSaid = (h: ReturnType<typeof harness>) =>
		h.said.filter((n) => n.text.startsWith("Keep-warm: this session is left to Pi's own warming"));
	const thinking = { type: "enabled", budget_tokens: 1024 };
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, thinking });
	h.emit("agent_settled");
	for (let i = 0; i < 3; i++) {
		mock.timers.tick(1000);
		h.run(true);
	}
	assert.equal(leftSaid(h).length, 1, "once");
	assert.match(leftSaid(h)[0].text, /the request turns thinking on/);
	// Another reason: said again; back to one the extension takes, then left again: said again.
	h.sent.thinking = { type: "adaptive" };
	mock.timers.tick(1000);
	h.run("uncached");
	assert.equal(leftSaid(h).length, 2);
	assert.match(leftSaid(h)[1].text, /the last answer did not use the prompt cache$/);
	mock.timers.tick(1000);
	h.run(true);
	assert.deepEqual(h.decide(), { action: "stop" }, "taken");
	h.sent.thinking = thinking;
	mock.timers.tick(1000);
	h.run(true);
	assert.equal(leftSaid(h).length, 3, "said again after a period the extension took");
	// Keep-warm off: nothing. No answer that used the cache yet (no label): nothing.
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	const off = harness({ lifetime: 30, cost: WITH_WRITE, ui: true });
	off.emit("agent_settled");
	assert.equal(leftSaid(off).length, 0);
	clock();
	fresh({ compactBeforeExpiry: false });
	const cold = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	// No answer on the branch yet (only the user's message).
	cold.branch.pop();
	cold.emit("session_start", { reason: "startup" });
	assert.equal(leftSaid(cold).length, 0, "the footer has no label either");
});

test("what keeping warm says on a direct route, by its billing: money billed per use, the plan's quota on a login", async () => {
	const said = async (login: boolean) => {
		clock();
		fresh({ compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true, login });
		h.emit("agent_settled");
		await h.idle(280_000);
		return { lines: h.entries.map((e) => e.data.text as string), footer: h.statuses.at(-1)?.text ?? "" };
	};
	const key = await said(false);
	assert.deepEqual(key.lines, [
		`Cache warmed (pi-cache-keeper, refresh 1): 99% of 600k from the cache, $0.18; 1 of 11 refreshes, $0.18 spent ${E}, a miss costs $2.07`,
	]);
	const plan = await said(true);
	assert.equal(plan.lines.length, 1, JSON.stringify(plan.lines));
	assert.match(
		plan.lines[0]!,
		/^Cache warmed \(pi-cache-keeper, refresh 1\): 99% of 600k from the cache; 1 of \d+ refreshes, on a plan, quota rather than money$/,
	);
	// The footer counts the plan's refreshes, no money spent (its price label is the route's, as before).
	assert.match(plan.footer, / · keep-warm 2h until \d\d:\d\d, 1 of \d+ refreshes · /, plan.footer);
	assert.doesNotMatch(plan.footer, /spent|a miss costs/, plan.footer);
	const trace = traces().find((r) => r.action === "warm");
	assert.equal(trace?.billing, "included");
	assert.equal(trace.budget.billing, "included");
});
