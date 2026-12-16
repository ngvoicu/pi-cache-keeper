import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	FIVE_MINUTE_SLICE,
	HOUR,
	NO_BREAKDOWN,
	WITH_WRITE,
	allTraces,
	clock,
	dir,
	fresh,
	gateway,
	harness,
	online,
	traces,
} from "./keep-warm-harness.ts";
import type { Options } from "./keep-warm-harness.ts";
import { STATED_HOUR, plainMarker } from "./keep-warm-cases.ts";

// Compacting before expiry has a last gate. Pi's compaction is stood in for: the extension's session_before_compact
// handler is called as Pi calls it, and the summary's transport looks the credentials up (taking `lookupMs`) before it
// builds the payload.
const withCompaction = (lookupMs: number, options: Options) => {
	const summaries: { at: number; payload: unknown }[] = [];
	let compaction: Promise<unknown> | undefined;
	const h = harness({
		...options,
		stream: (o) => ({
			result: async () => {
				const summary = (o as { maxTokens?: number }).maxTokens !== 1;
				if (summary && lookupMs) mock.timers.tick(lookupMs);
				let payload: unknown;
				try {
					payload = await (o as { onPayload: (p: unknown) => unknown }).onPayload({
						...h.sent,
						messages: [...h.sent.messages, { role: "user", content: "Summarize." }],
					});
				} catch (error) {
					return {
						stopReason: "error",
						errorMessage: (error as Error).message,
						content: [],
						usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				}
				if (summary) summaries.push({ at: Date.now(), payload });
				return {
					stopReason: "stop",
					content: [{ type: "text", text: summary ? "The summary." : "" }],
					usage: h.usage(),
				};
			},
		}),
	});
	h.ctx.compact = () => {
		h.state.compacts++;
		compaction = h.emit("session_before_compact", {
			reason: "manual",
			branchEntries: [...h.branch],
			signal: new AbortController().signal,
			preparation: {
				tokensBefore: 600_000,
				firstKeptEntryId: "u",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				isSplitTurn: false,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
		}) as Promise<unknown>;
	};
	return { h, summaries, compaction: () => compaction };
};

const checkGate = async (
	label: string,
	lookupMs: number,
	run: ReturnType<typeof withCompaction>,
	expect: { startedAt: number },
) => {
	assert.equal(run.h.state.compacts, 1, `${label}: compaction before expiry started`);
	const result = await run.compaction();
	const record = allTraces().find((r) => r.event === "compact");
	const started = allTraces().find((r) => r.event === "expiry" && r.action === "compact");
	assert.equal(Date.parse(started.at), expect.startedAt, `${label}: when it started`);
	if (lookupMs) {
		assert.deepEqual(run.summaries, [], `${label}: nothing left`);
		assert.deepEqual(result, { cancel: true }, `${label}: the compaction is cancelled`);
		assert.deepEqual(
			[record.outcome, record.reason],
			["cancelled", "the prompt cache expired before the summary request left"],
			label,
		);
	} else {
		assert.deepEqual(
			run.summaries.map((x) => x.at),
			[expect.startedAt],
			`${label}: it left at once, while the cache was warm`,
		);
		assert.equal(record.outcome, "cached", label);
		assert.equal(record.response.usage.cacheRead, 600_000, `${label}: and read the cache`);
	}
};

test("compaction before expiry, keep-warm off: a credential lookup that outlasts the cache leaves nothing and cancels the compaction; a fast one leaves and reads the cache", async (t) => {
	t.after(() => mock.timers.reset());
	for (const lookupMs of [21_000, 0]) {
		clock();
		fresh({ keepWarmMinutes: 0, minContextTokens: 100_000 });
		const run = withCompaction(lookupMs, { lifetime: 300, cost: WITH_WRITE, answer: FIVE_MINUTE_SLICE });
		run.h.emit("agent_settled");
		await run.h.idle(HOUR);
		await checkGate(`lookup ${lookupMs / 1000} s`, lookupMs, run, { startedAt: 281_000 });
		mock.timers.reset();
	}
});

// The launch reviews: compacting before expiry runs only where the evidence agrees. The current model's latest answer on
// the branch wrote to the cache, all of it in one cache, and that lifetime is the one the model declares for the tier the
// request asked for. Everything else is Pi's. The clock is run to the paid action, the summary request.
test("compaction before expiry, the launch reviews' cases: it dispatches only where the answer's whole write agrees with the declared tier asked, else nothing is sent", async (t) => {
	t.after(() => mock.timers.reset());
	const ROUTE = { short: 300, long: 3600 };
	const HOUR_WRITE_ALL = { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 600_000 };
	const FIVE_WRITE_ALL = { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 0 };
	const claudeHour = {
		type: "message",
		id: "previous",
		parentId: null,
		timestamp: new Date(100).toISOString(),
		message: {
			provider: "anthropic",
			model: "claude-opus-5-5",
			role: "assistant",
			content: [],
			stopReason: "stop",
			timestamp: 100,
			usage: { cacheRead: 0, cacheWrite: 100, cacheWrite1h: 100, input: 1, output: 1 },
		},
	};
	const gpt = {
		provider: "openai",
		id: "gpt-6.1-sol",
		api: "openai-responses",
		promptCache: { short: 1800, long: 1800 },
	};
	const cases: [string, Options, number | undefined, string?][] = [
		[
			"whole 1-hour write, 1-hour tier asked (ttl 1h)",
			{ model: { promptCache: ROUTE }, sent: STATED_HOUR, answer: HOUR_WRITE_ALL },
			3580,
		],
		[
			"a write whose split was not told (Pi's 0), the 5-minute tier asked: its default",
			{ model: { promptCache: ROUTE }, sent: plainMarker, answer: FIVE_WRITE_ALL },
			280,
		],
		[
			"Claude's 1-hour write, then GPT's answer that only read (review T-1098)",
			{
				model: gpt,
				before: [claudeHour],
				sent: {
					model: gpt.id,
					input: [
						{ role: "system", content: "s" },
						{ role: "user", content: "hi" },
					],
					prompt_cache_key: "s1",
				},
				answer: { cacheRead: 600_000, cacheWrite: 0 },
			},
			undefined,
			"the last answer wrote nothing to the cache, so it reported no lifetime: compacting is left to Pi",
		],
		[
			"an omitted split (Pi's 0: not told) on a route declaring an hour for the tier asked (review T-1098)",
			{ model: { promptCache: { short: 3600, long: 3600 } }, sent: plainMarker, answer: FIVE_WRITE_ALL },
			undefined,
			"the last answer did not report which cache it wrote, and the short tier the request asked for is declared 3600 s, which only a write all in that cache confirms: compacting is left to Pi",
		],
		[
			"a whole 1-hour write on a model declaring 2 hours (review T-1071)",
			{ model: { promptCache: { short: 300, long: 7200 } }, sent: STATED_HOUR, answer: HOUR_WRITE_ALL },
			undefined,
			"the last answer wrote a 1-hour cache, and the long tier the request asked for is declared 7200 s: compacting is left to Pi",
		],
	];
	for (const [label, options, dispatchAt, reason] of cases) {
		clock();
		fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true, minContextTokens: 140_000 });
		const run = withCompaction(0, { ui: true, cost: WITH_WRITE, ...options });
		run.h.emit("agent_settled");
		await run.h.idle(7_250_000);
		if (dispatchAt !== undefined) {
			await checkGate(label, 0, run, { startedAt: 1000 + dispatchAt * 1000 });
			assert.deepEqual(
				run.summaries.map((x) => (x.at - 1000) / 1000),
				[dispatchAt],
				`${label}: dispatched at +${dispatchAt} s`,
			);
		} else {
			assert.equal(run.h.state.compacts, 0, `${label}: no compaction starts`);
			assert.deepEqual(run.summaries, [], `${label}: nothing dispatched`);
			assert.deepEqual(
				allTraces()
					.filter((r) => r.event === "expiry")
					.map((r) => [r.action, r.reason]),
				[["skip", reason]],
				label,
			);
		}
		mock.timers.reset();
	}
});

test("compaction before expiry: a write split between the 5-minute and 1-hour caches gives two lifetimes, so no summary is sent before expiry; Pi's own compaction is left to do it", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true, minContextTokens: 140_000 });
	const run = withCompaction(0, {
		ui: true,
		cost: WITH_WRITE,
		model: { promptCache: { short: 300, long: 3600 } },
		sent: plainMarker,
		answer: { cacheRead: 0, cacheWrite: 600_000, cacheWrite1h: 4_096 },
	});
	run.h.emit("agent_settled");
	await run.h.idle(2 * HOUR);
	assert.equal(run.h.state.compacts, 0);
	assert.deepEqual(run.summaries, []);
	assert.deepEqual(
		allTraces()
			.filter((r) => r.event === "expiry")
			.map((r) => [r.action, r.reason]),
		[["skip", "the last cache write was split between the 5-minute and the 1-hour cache: compacting is left to Pi"]],
	);
});

// The reviewer's sequence: an owned period on the login's hour; at 294 s the gateway shows the API key's 5-minute route.
// The route changed since the period's answer: the cache's expiry is unknown for the rest of the period (the login's
// cache says nothing about the key's), so compacting before expiry never starts, whatever the credential lookup takes.
// On 0.5.3 and before this change, a summary started at once and left while the five minutes lasted.
test("compaction before expiry, keep-warm on: the gateway shows the 5-minute route at 294 s; the route changed, so no compaction starts, with a 2.1-s credential lookup or a fast one", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	for (const lookupMs of [2_100, 0]) {
		clock();
		fresh({ minContextTokens: 100_000 });
		const keyRoute = gateway(t, 300);
		const run = withCompaction(lookupMs, {
			lifetime: 3600,
			cost: WITH_WRITE,
			sent: plainMarker,
			answer: CONFIRMING_HOUR,
		});
		run.h.emit("agent_settled");
		await run.h.idle(293_000);
		keyRoute(run.h);
		await run.h.idle(HOUR);
		assert.deepEqual(
			run.h.warms.filter((w) => (w.options as { maxTokens?: number }).maxTokens === 1),
			[],
			`lookup ${lookupMs / 1000} s: no refresh`,
		);
		assert.equal(run.h.state.compacts, 0, `lookup ${lookupMs / 1000} s: no compaction starts`);
		assert.deepEqual(run.summaries, [], `lookup ${lookupMs / 1000} s: nothing left`);
		assert.equal(
			allTraces().find((r) => r.event === "expiry"),
			undefined,
			`lookup ${lookupMs / 1000} s: compacting before expiry was not tried`,
		);
		mock.timers.reset();
	}
});

// Finding 5 (review of 0.10.0): an unknown lifetime or expiry is never a reason to use the fallback compaction model. The
// reviewer's probe: a period kept warm on a declared lifetime that then can't be read any more (the expiry is unknown),
// and /compact. With the setting off (absent, so the same test runs on 0.9.0), 0.10.0 does exactly what 0.9.0 does; with
// it on, the same, and the picked model is never asked.
const unknownExpiryProbe = async (t: { after: (fn: () => void) => void }, keeper: Record<string, unknown>) => {
	clock();
	fresh({ compactAtPercent: 0, compactAtTokens: 0, compactBeforeExpiry: false, ...keeper });
	gateway(t, 300, 1800);
	const h = harness({ lifetime: 1800, ui: true, model: NO_BREAKDOWN, cost: WITH_WRITE });
	const target = { ...h.model, provider: "scratch", id: "target" };
	const requests: string[] = [];
	Object.assign(h.ctx.modelRegistry, {
		find: () => target,
		hasConfiguredAuth: () => true,
		streamSimple: (m: { provider: string; api: string; id: string }) => {
			requests.push(m.provider);
			const result = Promise.resolve({
				role: "assistant",
				api: m.api,
				provider: m.provider,
				model: m.id,
				content: [{ type: "text", text: "A full checkpoint" }],
				stopReason: "stop",
				usage: h.usage(),
				timestamp: Date.now(),
			});
			return { result: () => result };
		},
	});
	h.emit("agent_settled");
	await h.idle(10_000);
	h.signal("model-upstreams:answered", { provider: "provimux", model: "sub/claude", upstreams: [] });
	await h.idle(15_000);
	const status = (await h.command("cache-keeper"))
		.split("\n")
		.filter((line) => line.startsWith("cache:") || line.startsWith("next compaction:"));
	const result = await h.emit("session_before_compact", {
		reason: "manual",
		signal: new AbortController().signal,
		branchEntries: [...h.branch],
		preparation: {
			tokensBefore: 600_007,
			firstKeptEntryId: "u",
			messagesToSummarize: [{ role: "user", content: "earlier user text", timestamp: 0 }],
			turnPrefixMessages: [],
			isSplitTurn: false,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
	});
	const {
		at: _at,
		cwd: _cwd,
		...record
	} = allTraces()
		.filter((r) => r.event === "compact")
		.at(-1);
	mock.timers.reset();
	return { status, result: result ?? null, requests, record };
};

// The changed route makes the expiry unknown, and the gate cannot quote the answer without an account.
const UNKNOWN_ANSWER_EXPIRY = {
	status: [
		"cache: lifetime unknown, so no countdown; this extension neither compacts before expiry nor keeps it warm",
		"next compaction: Pi's own compaction, because the prompt cache's expiry is unknown: the route changed",
	],
	result: null,
	requests: [] as string[],
	record: {
		event: "compact",
		trigger: "manual",
		model: "provimux/sub/claude",
		outcome: "fallback",
		reason: "the latest answer named no account (no marker), so which account serves a request is not known",
		tokensBefore: 600_007,
		session: "s1",
	},
};

test("review 5: an unknown expiry with keep-warm on, the fallback compaction model off: no summary is sent", async (t) => {
	t.after(() => mock.timers.reset());
	assert.deepEqual(await unknownExpiryProbe(t, {}), UNKNOWN_ANSWER_EXPIRY);
});

test("review 5: the same with the fallback compaction model on: Pi handles compaction and the picked model is never asked", async (t) => {
	t.after(() => mock.timers.reset());
	const on = await unknownExpiryProbe(t, { fallbackCompactionModel: "scratch/target" });
	assert.ok(!on.requests.includes("scratch"), `the picked model was asked: ${on.requests.join(", ")}`);
	assert.deepEqual(on, UNKNOWN_ANSWER_EXPIRY);
});

test("with Pi's automatic compaction off, /cache-keeper says this extension's compactions don't run either, and none runs", async (t) => {
	clock();
	t.after(() => mock.timers.reset());
	fresh({ keepWarmMinutes: 0, compactBeforeExpiry: true });
	const h = harness({
		ui: true,
		lifetime: 300,
		cached: 120_000,
		cost: WITH_WRITE,
		answer: { cacheRead: 119_000, cacheWrite: 1_000, cacheWrite1h: 0 },
	});
	const line = async (start: string) =>
		(await h.command("cache-keeper")).split("\n").find((l) => l.startsWith(start))!;
	h.emit("agent_settled");
	// On: the promise, with its conditions.
	assert.match(
		await line("compact before expiry"),
		/: in the last 20 s before the cache expires, while Pi is idle with no message queued and the cache can be read, it starts a compaction from the still-warm cache; when that succeeds, /,
	);
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			...JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")),
			compaction: { enabled: false },
		}),
	);
	assert.match(
		await line("compact before expiry"),
		/^compact before expiry: on, but Pi's automatic compaction is off in its settings, so this extension does not compact before the cache expires either$/,
	);
	assert.doesNotMatch(await line("compact before expiry"), /starts a compaction/);
	assert.match(
		await line("compact when full"),
		/; but Pi's automatic compaction is off in its settings, so this extension doesn't compact as the context fills either$/,
	);
	await h.idle(285_000);
	assert.equal(h.state.compacts, 0);
	assert.equal(traces().find((r) => r.event === "expiry")?.reason, "automatic compaction is off in Pi's settings");
});
