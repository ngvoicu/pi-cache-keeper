import assert from "node:assert/strict";
import test from "node:test";
import {
	agrees,
	FIVE_MINUTES_MS,
	ONE_HOUR_MS,
	periodLifetime,
	requestLifetime,
	shortestMs,
	written,
	writtenMs,
	type Report,
} from "../src/lifetime-evidence.ts";

const HOUR = ONE_HOUR_MS;
const FIVE = FIVE_MINUTES_MS;

test("what a report wrote: nothing, all of it in the 1-hour cache, some in each, or not told (no breakdown, or Pi's split read 0)", () => {
	assert.equal(written({ cacheWrite: 0, cacheWrite1h: 0 }), "nothing");
	assert.equal(written({ cacheWrite: 0 }), "nothing");
	assert.equal(written({ cacheWrite: 120_000, cacheWrite1h: 120_000 }), "hour");
	// Only a positive 1-hour count is evidence: Pi reports a split the provider left out as 0, so 0 is not told.
	assert.equal(written({ cacheWrite: 120_000, cacheWrite1h: 0 }), "no breakdown");
	assert.equal(written({ cacheWrite: 180_000, cacheWrite1h: 4_096 }), "both");
	assert.equal(written({ cacheWrite: 120_000 }), "no breakdown");
	assert.deepEqual(
		(["nothing", "hour", "both", "no breakdown"] as const).map((w) => writtenMs(w)),
		[undefined, HOUR, FIVE, undefined],
		"a write in both counts as the shorter",
	);
});

test("how a request comes by its lifetime: stated; else the route's live data (no fallback to default); baseline decides confirmation", () => {
	assert.deepEqual(requestLifetime("anthropic-messages", HOUR, FIVE), {
		statedMs: HOUR,
		baseMs: FIVE,
		splitCapable: true,
	});
	assert.deepEqual(requestLifetime("anthropic-messages", undefined, FIVE, true), {
		baseMs: FIVE,
		splitCapable: true,
	});
	assert.deepEqual(requestLifetime("anthropic-messages", undefined, FIVE), { baseMs: FIVE, splitCapable: true });
	assert.deepEqual(requestLifetime("anthropic-messages", undefined), { baseMs: FIVE, splitCapable: true });
	assert.deepEqual(
		requestLifetime("anthropic-messages", undefined, HOUR),
		{ baseMs: FIVE, splitCapable: true },
		"Anthropic baseline never exceeds 5m even if short declares 1h",
	);
	assert.deepEqual(
		requestLifetime("openai-completions", undefined, FIVE, true),
		{ baseMs: FIVE },
		"cache_control without ttl, wherever it is carried",
	);
	assert.deepEqual(
		requestLifetime("openai-completions", undefined, FIVE),
		{},
		"no breakdown, no marker: no baseline of its own",
	);
	assert.deepEqual(requestLifetime("openai-responses", 1_800_000), { statedMs: 1_800_000 });
	// The period's lifetime, and whether confirmation / 1h wire proof is required.
	assert.deepEqual(
		periodLifetime({ baseMs: FIVE, splitCapable: true }, HOUR),
		{ ms: HOUR, stated: false, confirm: true, requireLongProof: true },
		"a route whose short tier lasts an hour",
	);
	assert.deepEqual(periodLifetime({ baseMs: FIVE, splitCapable: true }, FIVE), {
		ms: FIVE,
		stated: false,
		confirm: false,
	});
	assert.equal(
		periodLifetime({ baseMs: FIVE, splitCapable: true }, undefined),
		undefined,
		"no data: unknown (never falls back to default)",
	);
	assert.deepEqual(periodLifetime({ statedMs: HOUR, baseMs: FIVE, splitCapable: true }, 7_200_000), {
		ms: HOUR,
		stated: true,
		confirm: false,
		requireLongProof: true,
	});
	assert.deepEqual(
		periodLifetime({}, 1_800_000),
		{ ms: 1_800_000, stated: false, confirm: false },
		"no breakdown: by the data",
	);
	assert.equal(periodLifetime({}, undefined), undefined);
});

const answer = (w: Report["written"]): Report => ({ from: "answer", written: w });
const earlier = (w: Report["written"]): Report => ({ from: "earlier answer", written: w });
const pi = (w: Report["written"]): Report => ({ from: "Pi's refresh", written: w });
const own = (w: Report["written"]): Report => ({ from: "refresh", written: w });
const confirmedHour = { ms: HOUR, stated: false, confirm: true, requireLongProof: true };
const statedHour = { ms: HOUR, stated: true, confirm: false, requireLongProof: true };
const fiveDefault = { ms: FIVE, stated: false, confirm: false };
const noBreakdown = { ms: 1_800_000, stated: false, confirm: false };

test("confirmation: only the period's own answer, writing all of it into the cache of that lifetime", () => {
	assert.deepEqual(agrees(confirmedHour, { reports: [answer("hour")], routeMs: HOUR }, true), { agrees: true });
	for (const w of ["nothing", "no breakdown", "both"] as const) {
		assert.equal(agrees(confirmedHour, { reports: [answer(w)], routeMs: HOUR }, true).agrees, false, w);
	}
	// An earlier answer's hour write, a refresh's, Pi's: none of them confirms.
	assert.deepEqual(agrees(confirmedHour, { reports: [answer("nothing"), earlier("hour")], routeMs: HOUR }, true), {
		agrees: false,
		why: "unconfirmed",
	});
	assert.deepEqual(
		agrees(confirmedHour, { reports: [answer("nothing"), pi("hour"), own("hour")], routeMs: HOUR }, false),
		{ agrees: false, why: "unconfirmed" },
	);
	// A 30-minute route lifetime for a marker without ttl: no write can confirm it.
	assert.equal(
		agrees({ ms: 1_800_000, stated: false, confirm: true }, { reports: [answer("hour")], routeMs: 1_800_000 }, true)
			.agrees,
		false,
	);
});

test("against, for a lifetime the request does not state: any write of another lifetime or into both caches, from any report, at any ask; the route now giving another", () => {
	for (const report of [earlier("both"), pi("both"), own("both")]) {
		for (const atStart of [true, false]) {
			const verdict = agrees(confirmedHour, { reports: [answer("hour"), report], routeMs: HOUR }, atStart);
			assert.deepEqual(
				verdict.agrees ? undefined : verdict.why,
				"write",
				`${report.from} ${report.written}, ${atStart ? "at the start" : "later"}`,
			);
		}
	}
	assert.deepEqual(
		agrees(fiveDefault, { reports: [answer("both")], routeMs: FIVE }, true),
		{ agrees: false, why: "write", report: answer("both"), ms: FIVE },
		"the answer's own, into both",
	);
	// Longer is against too: not the lifetime counted with.
	assert.equal(
		agrees(fiveDefault, { reports: [answer("no breakdown"), pi("hour")], routeMs: FIVE }, false).agrees,
		false,
	);
	// A write without breakdown on a split-capable 1h period (requireLongProof) is rejected across answer, earlier, Pi, and refresh.
	for (const report of [pi("no breakdown"), own("no breakdown"), earlier("no breakdown")]) {
		const verdict = agrees(confirmedHour, { reports: [answer("hour"), report], routeMs: HOUR }, false);
		assert.deepEqual(verdict, { agrees: false, why: "unconfirmed", report }, report.from);
	}
	assert.deepEqual(agrees(confirmedHour, { reports: [answer("hour")], routeMs: FIVE }, false), {
		agrees: false,
		why: "route",
		routeMs: FIVE,
	});
	assert.deepEqual(
		agrees(noBreakdown, { reports: [answer("no breakdown")], routeMs: undefined }, false),
		{ agrees: false, why: "route", routeMs: undefined },
		"unknown",
	);
	// What agrees: writes of the same lifetime, reads, writes without breakdown.
	assert.deepEqual(
		agrees(
			confirmedHour,
			{ reports: [answer("hour"), pi("hour"), pi("nothing"), own("hour"), own("nothing")], routeMs: HOUR },
			false,
		),
		{ agrees: true },
	);
	assert.deepEqual(
		agrees(
			noBreakdown,
			{ reports: [answer("no breakdown"), pi("no breakdown"), own("no breakdown")], routeMs: 1_800_000 },
			false,
		),
		{ agrees: true },
		"no breakdown: never against",
	);
});

test("against, for a stated 1h lifetime on split-capable Anthropic: requires live routeMs and confirmed 1h wire write", () => {
	assert.deepEqual(agrees(statedHour, { reports: [answer("hour")], routeMs: 7_200_000 }, true), {
		agrees: false,
		why: "route",
		routeMs: 7_200_000,
	});
	// routeMs === undefined is invalid even when stated: true.
	assert.deepEqual(agrees(statedHour, { reports: [answer("hour")], routeMs: undefined }, true), {
		agrees: false,
		why: "route",
		routeMs: undefined,
	});
	// Split not told on stated 1h is unconfirmed.
	assert.deepEqual(agrees(statedHour, { reports: [answer("no breakdown")], routeMs: HOUR }, true), {
		agrees: false,
		why: "unconfirmed",
		report: answer("no breakdown"),
	});
	// Pure-read Turn 1 with zero prior branch writes is unconfirmed.
	assert.deepEqual(agrees(statedHour, { reports: [answer("nothing")], routeMs: HOUR }, true), {
		agrees: false,
		why: "unconfirmed",
	});
	// Turn 2 pure read after confirmed 1h Turn 1 agrees.
	assert.deepEqual(agrees(statedHour, { reports: [answer("nothing"), earlier("hour")], routeMs: HOUR }, true), {
		agrees: true,
	});
	// Turn 2 pure read after downgraded Turn 1 ("no breakdown") is unconfirmed.
	assert.deepEqual(
		agrees(statedHour, { reports: [answer("nothing"), earlier("no breakdown")], routeMs: HOUR }, true),
		{
			agrees: false,
			why: "unconfirmed",
			report: earlier("no breakdown"),
		},
	);
	assert.equal(
		agrees(statedHour, { reports: [answer("nothing"), earlier("both")], routeMs: HOUR }, true).agrees,
		false,
		"a mixed write before it",
	);
	assert.equal(
		agrees({ ms: FIVE, stated: true, confirm: false }, { reports: [answer("hour")], routeMs: FIVE }, true).agrees,
		false,
		"the answer's own write, longer",
	);
	// After start: route becoming longer stays valid; unknown/shorter or unconfirmed refresh fails.
	assert.deepEqual(
		agrees(statedHour, { reports: [answer("hour")], routeMs: 7_200_000 }, false),
		{ agrees: true },
		"the route now longer",
	);
	assert.deepEqual(
		agrees(statedHour, { reports: [answer("hour")], routeMs: undefined }, false),
		{ agrees: false, why: "route", routeMs: undefined },
		"the route now unknown: invalid even when stated",
	);
	assert.deepEqual(agrees(statedHour, { reports: [answer("hour")], routeMs: FIVE }, false), {
		agrees: false,
		why: "route",
		routeMs: FIVE,
	});
	for (const report of [pi("both"), own("both"), pi("no breakdown"), own("no breakdown")]) {
		assert.equal(
			agrees(statedHour, { reports: [answer("hour"), report], routeMs: HOUR }, false).agrees,
			false,
			`${report.from} ${report.written}`,
		);
	}
	assert.deepEqual(
		agrees(
			{ ms: FIVE, stated: true, confirm: false },
			{ reports: [answer("no breakdown"), pi("hour"), own("both")], routeMs: FIVE },
			false,
		),
		{ agrees: true },
		"longer, or both on a five-minute request",
	);
});

test("shortestMs: shortest lifetime read, 0 whenever route is unknown/zero or split-capable long write lacks breakdown", () => {
	assert.equal(shortestMs(confirmedHour, { reports: [answer("hour"), pi("both")], routeMs: HOUR }), FIVE);
	assert.equal(
		shortestMs(confirmedHour, { reports: [answer("hour"), own("no breakdown")], routeMs: HOUR }),
		0,
		"split not told on requireLongProof: unknown (0)",
	);
	assert.equal(shortestMs(confirmedHour, { reports: [answer("hour")], routeMs: FIVE }), FIVE);
	assert.equal(
		shortestMs(confirmedHour, { reports: [answer("hour")], routeMs: 7_200_000 }),
		HOUR,
		"never longer than the period's",
	);
	assert.equal(
		shortestMs(
			{ ms: FIVE, stated: false, confirm: false },
			{ reports: [answer("no breakdown")], routeMs: undefined },
		),
		0,
		"unknown: expired",
	);
	assert.equal(shortestMs(noBreakdown, { reports: [], routeMs: undefined }), 0, "unknown: expired");
	assert.equal(shortestMs(statedHour, { reports: [answer("hour")], routeMs: undefined }), 0, "stated unknown: 0");
});
