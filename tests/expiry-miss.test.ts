// What a summary on the cached path shows of the cache, told apart: read from it ("cached"), read nothing ("uncached"),
// or not reported ("unreported"); never "cached, 0% …". And the latch on formats whose answers show only the cache's
// use: a timed summary that read nothing from the cache blocks compacting before expiry on its route for the session.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { EXPIRY_MISSED } from "../src/expiry-miss.ts";
import { cachedPercent } from "../src/format.ts";
import { comparison, describeTrace } from "../src/trace-log.ts";
import type { CompactTrace, TraceRecord, WarmTrace } from "../src/trace.ts";
import { noticeOf } from "../src/warm-notice.ts";
import { CARD_TYPE } from "../src/state-types.ts";
import {
	FIVE_MINUTE_SLICE,
	NO_BREAKDOWN,
	WITH_WRITE,
	allTraces,
	clock,
	flush,
	fresh,
	harness,
} from "./keep-warm-harness.ts";
import { saveStamped, withCompaction } from "./keep-warm-cases.ts";

type Logged = CompactTrace & TraceRecord;
const compactRecord = (outcome: string, usage: Partial<CompactTrace["response"] & object>["usage"]): Logged =>
	({
		event: "compact",
		trigger: "expiry",
		model: "openai/gpt",
		outcome,
		tokensBefore: 600_000,
		billing: "per_use",
		at: "2026-12-18T12:00:00.000Z",
		session: "s1",
		response: { stopReason: "stop", seconds: 2, usage, summaryChars: 1200 },
		piEstimate: { input: 600_000, cost: 1.8 },
	}) as unknown as Logged;
const USED = { input: 2_000, cacheRead: 598_000, cacheWrite: 0, output: 900, cost: 0.2 };
const NOTHING_READ = { input: 600_000, cacheRead: 0, cacheWrite: 0, output: 900, cost: 1.81 };
const NOT_REPORTED = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };

test("a read too small to reach one percent says <1%, never 0%: a summary and a refresh that read from the cache", () => {
	assert.deepEqual(
		[
			cachedPercent(2, 100_000),
			cachedPercent(999, 100_000),
			cachedPercent(1_000, 100_000),
			cachedPercent(0, 100_000),
		],
		["<1%", "<1%", "1%", "0%"],
	);
	const line = (record: Logged) => describeTrace(record).replace(/^\S+ /, "");
	const twoTokens = { input: 99_998, cacheRead: 2, cacheWrite: 0, output: 900, cost: 0.3 };
	const summary = line(compactRecord("cached", twoTokens));
	assert.match(summary, /^compact before expiry: cached, <1% of 100k from cache, 900 out/);
	assert.doesNotMatch(summary, /cached, 0%/);
	assert.match(
		line(compactRecord("cached", { ...twoTokens, cacheRead: 0, input: 100_000 })),
		/read nothing from the cache/,
	);
	const refresh = {
		event: "warm",
		action: "warm",
		at: "2026-12-18T12:00:00.000Z",
		session: "s1",
		model: "openai/gpt",
		secondsLeft: 60,
		usage: { ...twoTokens, output: 1 },
	} as unknown as WarmTrace;
	assert.match(describeTrace(refresh as never), /kept the cache warm: <1% of 100k from cache, 1 out/);
	assert.match(noticeOf(refresh)?.text ?? "", /: <1% of 100k from the cache/);
});

test("the log tells the three apart, also on a record written before they were (outcome cached, nothing read); a cold record of 0.11 still reads", () => {
	const line = (record: Logged) => describeTrace(record).replace(/^\S+ /, "");
	assert.match(line(compactRecord("cached", USED)), /^compact before expiry: cached, \d+% of 600k from cache/);
	for (const outcome of ["uncached", "cached"]) {
		const read = line(compactRecord(outcome, NOTHING_READ));
		assert.match(
			read,
			/^compact before expiry: sent on the cached request, but it read nothing from the cache \(600k in, 900 out, /,
		);
		assert.doesNotMatch(read, /cached, 0%/, outcome);
	}
	for (const outcome of ["unreported", "cached"]) {
		assert.match(
			line(compactRecord(outcome, NOT_REPORTED)),
			/^compact before expiry: sent on the cached request, but its answer reported no usage, so whether it read from the cache is not known/,
			outcome,
		);
	}
	// Each is set against Pi's compaction: the cost it had, read or not.
	assert.match(comparison(compactRecord("uncached", NOTHING_READ))?.text ?? "", /^vs Pi's compaction: /);
	assert.equal(comparison({ ...compactRecord("fallback", USED), response: undefined }), undefined);
	const cold = {
		event: "compact",
		trigger: "threshold",
		model: "anthropic/claude",
		outcome: "cold",
		tokensBefore: 600_000,
		at: "2026-12-18T12:00:00.000Z",
		session: "s1",
		cold: {
			model: "google/gemini-2.5-flash",
			response: { stopReason: "stop", seconds: 3, usage: USED, summaryChars: 900 },
		},
	} as unknown as Logged;
	assert.match(describeTrace(cold), /gemini-2\.5-flash/);
});

test("the summary card: a summary that read nothing and one whose answer reported no usage are each named so, in the warning colour; one that read the cache is not", () => {
	clock();
	fresh();
	const h = harness({ lifetime: 300 });
	const render = h.renderers.get(CARD_TYPE) as (
		entry: { data: { records: Logged[] } },
		options: { expanded: boolean },
		theme: { fg: (color: string, text: string) => string },
	) => { text: string };
	const card = render(
		{
			data: {
				records: [
					compactRecord("cached", USED),
					compactRecord("uncached", NOTHING_READ),
					compactRecord("unreported", NOT_REPORTED),
				],
			},
		},
		{ expanded: true },
		{ fg: (color, text) => `<${color}>${text}` },
	).text.split("\n");
	const lineOf = (words: string) => card.find((line) => line.includes(words)) ?? "";
	assert.doesNotMatch(lineOf("cached, "), /^<warning>/);
	assert.match(lineOf("it read nothing from the cache"), /^<warning>/);
	assert.match(lineOf("reported no usage"), /^<warning>/);
	assert.doesNotMatch(lineOf("reported no usage"), /read nothing/);
	mock.timers.reset();
});

/** A use-format session (Chat Completions) idle after its answer at 1 s, its 5 minutes published: the timed summary's answer reports `summaryUsage`. */
function useSession(summaryUsage: Record<string, number> | undefined, settings: Record<string, unknown> = {}) {
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true, ...settings });
	saveStamped({ api: NO_BREAKDOWN.api, promptCache: { short: 300, long: 300 } }, "models.dev");
	const run = withCompaction(
		{ lifetime: 300, cost: WITH_WRITE, model: NO_BREAKDOWN, answer: { cacheRead: 600_000 } },
		summaryUsage ? { summaryUsage } : {},
	);
	// As Pi opens the session, then its answer settles.
	run.h.emit("session_start", { type: "session_start", reason: "startup" });
	run.h.emit("agent_settled");
	return run;
}
async function pass(until: number) {
	await flush();
	while (Date.now() < until) {
		mock.timers.tick(1000);
		await flush();
	}
}
const expiryLine = async (run: ReturnType<typeof useSession>) =>
	(await run.h.command("cache-keeper")).split("\n").find((line) => line.startsWith("compact before expiry:")) ?? "";

test("a timed summary that read nothing from the cache: none is timed on that route again in the session; /compact still takes the cached path; a new session starts clear", async (t) => {
	t.after(() => mock.timers.reset());
	const run = useSession({ input: 600_000, cacheRead: 0 });
	await pass(300_000);
	await run.compaction();
	assert.deepEqual(
		run.summaries.map((one) => one.at),
		[281_000],
	);
	const first = allTraces().find((r) => r.event === "compact");
	assert.equal(first.outcome, "uncached");
	assert.ok(describeTrace(first).includes("but it read nothing from the cache"));
	assert.ok((await expiryLine(run)).includes(`not on direct/sub/claude: ${EXPIRY_MISSED}`), await expiryLine(run));
	// Cached compaction does not depend on it: /compact while the cache is warm.
	await pass(290_000);
	run.h.ctx.compact();
	await pass(291_000);
	await run.compaction();
	assert.equal(run.summaries.length, 2, "/compact sent its summary");
	assert.equal(
		allTraces()
			.filter((r) => r.event === "compact")
			.at(-1).trigger,
		"manual",
	);
	// The next answer reads the cache again: still nothing timed before its expiry, refused before any send.
	run.h.run(true);
	await pass(Date.now() + 600_000);
	assert.equal(run.summaries.length, 2, "no timed summary");
	assert.ok(allTraces().some((r) => r.event === "expiry" && r.action === "skip" && r.reason === EXPIRY_MISSED));
	// Another session: the latch is the session's own.
	(run.h.ctx.sessionManager as { getSessionId: () => string }).getSessionId = () => "s2";
	await run.h.emit("session_start", { type: "session_start", reason: "resume" });
	assert.ok(!(await expiryLine(run)).includes(EXPIRY_MISSED), "cleared in a new session");
});

test("no latch where the answer tells nothing against the lifetime: a summary that read the cache, one that reported no usage, a /compact that read nothing, and Claude's tier rule", async (t) => {
	t.after(() => mock.timers.reset());
	for (const [label, usage] of [
		["read the cache", undefined],
		["reported no usage", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
	] as const) {
		const run = useSession(usage);
		await pass(300_000);
		await run.compaction();
		assert.equal(run.summaries.length, 1, label);
		assert.equal(allTraces().find((r) => r.event === "compact").outcome, usage ? "unreported" : "cached", label);
		assert.ok(!(await expiryLine(run)).includes(EXPIRY_MISSED), label);
		mock.timers.reset();
	}
	// /compact: not timed by the lifetime, so it tells nothing of it.
	const manual = useSession({ input: 600_000, cacheRead: 0 }, { compactBeforeExpiry: true });
	await pass(100_000);
	manual.h.ctx.compact();
	await pass(101_000);
	await manual.compaction();
	assert.equal(allTraces().find((r) => r.event === "compact").outcome, "uncached");
	assert.ok(!(await expiryLine(manual)).includes(EXPIRY_MISSED), "/compact");
	mock.timers.reset();
	// Claude Messages: the answer confirms the lifetime written, so one summary that read nothing latches nothing.
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true });
	const claude = withCompaction(
		{ lifetime: 300, cost: WITH_WRITE, answer: FIVE_MINUTE_SLICE },
		{ summaryUsage: { input: 600_000, cacheRead: 0 } },
	);
	claude.h.emit("agent_settled");
	await pass(300_000);
	await claude.compaction();
	assert.equal(allTraces().find((r) => r.event === "compact").outcome, "uncached");
	assert.ok(!(await expiryLine(claude)).includes(EXPIRY_MISSED), "Claude");
});
