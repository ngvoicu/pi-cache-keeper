import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	type Any,
	type Case,
	dataset,
	dir,
	lifetimeOf,
	near,
	owner,
	REFUSED,
	refreshes,
	replay,
	summaries,
	type Wire,
} from "./review-session-harness.ts";

const { saveConfig } = await import("../src/config.ts");
const restore = () =>
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { cacheRetention: "short" } }));

// Model data off: no refresh and no summary of the extension's, whatever the answer reports (here its whole
// write in the 1-hour cache, with Pi asking for the longer cache); the footer and /cache-keeper say the same.
test("model data off: no refresh and no summary, though the answer reports a whole 1-hour write; the footer and /cache-keeper agree", async () => {
	for (const warm of [true, false]) {
		const c: Case = { hour: true, ret: "long", settings: { modelData: false } };
		const w = await replay(c, warm);
		try {
			const shown = await w.command();
			await w.until(lifetimeOf(c));
			assert.deepEqual(w.wires, [], `${warm ? "keep-warm" : "compact before expiry"}: nothing sent`);
			assert.ok(!w.traces().some((r: Any) => r.event === "compact"), "no summary");
			if (warm) {
				assert.match(w.statuses.at(-1), /keep-warm: Pi's \(model data off\)/);
				assert.match(
					shown,
					/keep warm while you are away: on, but model data from providers\.dev is off, so this extension sends no refresh; keeping the cache warm is left to Pi/,
				);
			} else {
				// The try before expiry is skipped (with model data off nothing is known, so an earlier check may say so first).
				assert.ok(w.traces().some((r: Any) => r.event === "expiry" && r.action === "skip"));
				assert.ok(!w.traces().some((r: Any) => r.event === "expiry" && r.action === "compact"));
			}
		} finally {
			w.done();
		}
	}
});

// Through Provimux on the Claude login (the gateway adds the hour), the answer names no entry (entry: null,
// upstreams: []). That answer's values are unknown: no summary at 3,580 s, and no $4/$20 in the footer.
test("an answer that names no entry has unknown values: no summary at 3,580 s, no keep-warm, and no $4/$20 in the footer", async () => {
	for (const warm of [true, false]) {
		const c: Case = { gateway: true, login: true, hour: true, named: null };
		const w = await replay(c, warm);
		try {
			await w.until(lifetimeOf(c));
			assert.deepEqual(w.wires, [], "nothing sent");
			assert.ok(!w.statuses.at(-1).includes("$4/$20"), w.statuses.at(-1));
			assert.match(w.statuses.at(-1), /price unknown/);
			// An answer that names no entry is no other route: the footer has no warning, and /cache-keeper says the last
			// answer's values plainly, unknown as in the footer, never the route's $4/$20 alone.
			assert.doesNotMatch(w.statuses.at(-1), /⚠/);
			const shown = await w.command();
			assert.doesNotMatch(shown, /the last answer came from/);
			assert.match(
				shown,
				/model data from providers\.dev: claude-subscription\/claude-opus-5-5: [^;]*; the last answer: no providers\.dev entry for this model[^\n]*\. The footer shows the last answer's values/,
			);
		} finally {
			w.done();
		}
	}
	// The same answer naming its entry: the summary goes out at 3,580 s (20 s before the hour).
	const named = await replay({ gateway: true, login: true, hour: true }, false);
	try {
		await named.until(3600);
		assert.deepEqual(
			summaries(named).map((one: Wire) => one.at),
			[3580],
		);
	} finally {
		named.done();
	}
});

// The budget follows the lifetime the request reached the provider with (R5): a short request whose answer
// wrote its whole prompt to the 1-hour cache was on the hour, so a miss is the hour's write ($8): 200,000 at $8 less the
// read at $0.20 = $1.56.
test("the miss budget follows the lifetime R5 gives: a 1-hour request whose answer confirms a 1-hour write has a $1.56 budget, and an unadvertised 1-hour write on a short request is declined", async () => {
	const w = await replay({ hour: true, ret: "long" }, true);
	try {
		await w.until(3600);
		const [first] = refreshes(w);
		assert.ok(first, "refreshed before the hour");
		assert.ok(near(first.budget.missCost, 1.56), JSON.stringify(first.budget));
		assert.equal(first.budget.limit, 38, "$1.56 / $0.04002");
		assert.match(w.statuses.at(-1), /of 38 refreshes/);
	} finally {
		w.done();
	}
	// No reportedMs upgrade when a short request receives an unadvertised 1h write.
	const unadvertised = await replay({ hour: true }, true);
	try {
		await unadvertised.until(3600);
		assert.deepEqual(refreshes(unadvertised), []);
	} finally {
		unadvertised.done();
	}
});

// A price providers.dev does not publish (the entry's rates and tiers removed): no refresh, and no summary
// before expiry (before: refreshed at 275 s as 1 of 10, summarized at 280 s).
test("an unknown price: no refresh at 275 s and no summary at 280 s", async () => {
	const unpriced = dataset.summaries.map((one: Any) => ({
		...one,
		price_at_publication: { ...one.price_at_publication, rates: [], tiers: [] },
	}));
	for (const warm of [true, false]) {
		const w = await replay({ summaries: unpriced }, warm);
		try {
			await w.until(300);
			assert.deepEqual(w.wires, [], warm ? "no refresh" : "no summary");
			if (warm) assert.match(w.statuses.at(-1), /keep-warm: Pi's \(price unknown\)/);
			else
				assert.ok(
					w
						.traces()
						.some(
							(r: Any) =>
								r.event === "expiry" &&
								r.action === "skip" &&
								/^providers\.dev publishes no complete price for this request/.test(r.reason),
						),
				);
		} finally {
			w.done();
		}
	}
});

// Another window turns model data off after the period started (its settings saved to disk). The gate reads the
// setting from disk at the send: no refresh at 275 s, no summary at 280 s, from that moment on.
test("model data turned off in another window (on disk): no refresh at 275 s and no summary at 280 s", async () => {
	for (const warm of [true, false]) {
		const w = await replay({}, warm);
		try {
			saveConfig({ modelData: false }, dir);
			await w.until(300);
			assert.deepEqual(w.wires, [], warm ? "no refresh" : "no summary");
		} finally {
			w.done();
			restore();
		}
	}
});

// R3, the review's case: GPT-6.2 Sol on OpenAI's API at 272,000 tokens, the edge of its price by size. Its refresh
// reported 272,004 (above 272,000) and was billed in the tier above. A refresh within 1% under a published boundary
// (TIER_MARGIN) is refused at the gate: the period is left to Pi, and nothing is sent. Further under it (268,000), the
// refresh goes out, and is booked at its own size's tier.
test("a refresh within 1% under a price tier boundary is never sent; further under it, it is, booked at its own tier", async () => {
	const w = await replay({ claude: false, prompt: 272_000 }, true);
	try {
		await w.until(1800);
		assert.equal(refreshes(w).length, 0);
		assert.equal(w.wires.filter((one: Wire) => one.kind === "refresh").length, 0, "nothing sent");
		assert.match(
			await w.command(),
			/within 1% under a published price tier boundary, so the price it is billed at is not known before it leaves/,
		);
	} finally {
		w.done();
	}
	const under = await replay({ claude: false, prompt: 268_000 }, true);
	try {
		await under.until(1800);
		const [first] = refreshes(under);
		assert.ok(first, "refreshed at 1,710 s");
		assert.ok(near(first.usage.cost, first.budget.spent), "booked and said at one cost");
		// 4 in at $2, 268,000 read at $0.10, 1 out at $10: the base tier of its own size.
		assert.ok(near(first.usage.cost, 0.026818), `${first.usage.cost}`);
	} finally {
		under.done();
	}
});

// /cache-keeper for a direct session reads the price at the request's size, as the footer does: GPT-6.2 Sol at
// 300,000 tokens is $4/$15, above its 272,000-token tier.
test("/cache-keeper reads the price at the request's own size: $4/$15 at 300,000 tokens, as the footer", async () => {
	const w = await replay({ claude: false, prompt: 300_000 }, true);
	try {
		assert.match(w.statuses.at(-1), /api \$4\/\$15 per M above 272k$/);
		assert.match(
			await w.command(),
			/model data from providers\.dev: openai\/gpt-6\.2-sol: API, [^;]*\$4\/\$15 per million in\/out/,
		);
	} finally {
		w.done();
	}
});

// The one-hour write price removed from the published Opus entry; the answer wrote its whole prompt to the
// 1-hour cache, so a request reaches the provider on the hour, whose write price is unknown. No summary when full, none
// for /compact through the cached path, no refresh.
test("no published price for the lifetime the answer showed (the hour): no summary when full, none on /compact, no refresh", async () => {
	const one = structuredClone(dataset.summaries.find((x: Any) => x.ref === "anthropic/claude-opus-5-5"));
	one.price_at_publication.rates = one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600);
	const summariesWithout = dataset.summaries.map((x: Any) => (x.ref === one.ref ? one : x));
	const full = await replay(
		{ hour: true, summaries: summariesWithout, settings: { compactBeforeExpiry: false, compactAtTokens: 145_000 } },
		false,
	);
	try {
		await full.until(100);
		assert.deepEqual(full.wires, [], "no summary when full");
		assert.equal(full.compactions.length, 0, "not even started");
	} finally {
		full.done();
	}
	const manual = await replay(
		{ hour: true, ret: "long", summaries: summariesWithout, settings: { compactBeforeExpiry: false } },
		false,
	);
	try {
		await manual.until(60);
		manual.ctx.compact();
		await manual.compaction();
		assert.deepEqual(manual.wires, [], "no summary on /compact: Pi's own compaction");
		const record = manual.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record.outcome, "fallback");
		assert.match(record.reason, /^providers\.dev publishes no complete price for this request/);
	} finally {
		manual.done();
	}
	const warm = await replay({ hour: true, summaries: summariesWithout }, true);
	try {
		await warm.until(3600);
		assert.deepEqual(warm.wires, [], "no refresh");
	} finally {
		warm.done();
	}
});

// The advisor's 5: a compaction this extension started (before expiry) that the gate refuses at the send is cancelled,
// never left to Pi's summarizer. Here model data goes off between the start and the summary request.
test("a compaction the extension started and the gate refuses is cancelled, not handed to Pi's summarizer", async () => {
	const w = await replay({}, false);
	try {
		const compact = w.ctx.compact;
		w.ctx.compact = (...args: Any[]) => {
			saveConfig({ modelData: false }, dir);
			return compact(...args);
		};
		await w.until(300);
		assert.deepEqual(w.wires, [], "no summary request");
		assert.equal(w.compactions.length, 1, "the extension started one at 280 s");
		assert.deepEqual(await w.compaction(), { cancel: true });
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record.outcome, "cancelled");
		assert.match(record.reason, /model data from providers\.dev is off/);
	} finally {
		w.done();
		restore();
	}
});

// Model data switched off after the summary request was built, before it was sent (the review's case, during the
// adapter's credential lookup): the gate reads again at the send (`fetch`), so it does not leave, and the compaction the
// extension started is cancelled. Before: sent at 280 s with model data off.
test("the cached summary is quoted again at its send: model data off after its payload was built, it does not leave", async () => {
	const w = await replay({ beforeHook: (kind) => kind === "summary" && saveConfig({ modelData: false }, dir) }, false);
	try {
		await w.until(300);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "summary"),
			[],
			"nothing sent",
		);
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.deepEqual(
			[record?.trigger, record?.outcome, record?.reason],
			["expiry", "cancelled", REFUSED.modelDataOff],
		);
		assert.deepEqual(await w.compaction(), { cancel: true });
	} finally {
		w.done();
	}
});

// The owner's route (the login at priority 5 adding the hour, a key at 1), the
// login entry's hour write rate removed, and an answer whose split was left out (Pi reads it as a 1-hour count of 0).
// Pi's 0 is never five minutes: the request reaches the provider on the hour the gateway adds, whose write price is not
// published, so nothing is sent, when full or kept warm (before: a summary priced at the 5 minutes wrote 200,000 at the hour).
test("the owner's route with the hour's write rate removed and the split left out: nothing is sent", async () => {
	const LOGIN = "claude-subscription/claude-opus-5-5";
	const noHour = dataset.summaries.map((one: Any) =>
		one.ref === LOGIN
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	for (const warm of [true, false]) {
		const w = await replay(
			{ ...owner, hour: false, summaries: noHour, settings: warm ? {} : { compactAtTokens: 145_000 } },
			warm,
		);
		try {
			await w.until(3610);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind !== "answer"),
				[],
				`${warm ? "keep-warm" : "when full"}: nothing sent`,
			);
		} finally {
			w.done();
		}
	}
	// Even with the hour's rate published, omitting the split (`hour: false`) is unconfirmed -> 0 refreshes.
	const unconfirmed = await replay({ ...owner, hour: false }, true);
	try {
		await unconfirmed.until(3600);
		assert.deepEqual(
			unconfirmed.wires.filter((one: Wire) => one.kind === "refresh"),
			[],
		);
	} finally {
		unconfirmed.done();
	}
	// With the hour's rate published and a confirmed 1h write, the answer is kept warm on the hour: refreshed at 3,420 s.
	const priced = await replay({ ...owner, hour: true }, true);
	try {
		await priced.until(3600);
		assert.deepEqual(
			priced.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
	} finally {
		priced.done();
	}
});

// A summary is refused where a published price boundary lies between 0.8 and 1.25 times its estimated size (the
// reported prompt and what Pi counts since, the summary instruction included): Opus 5.5 with a price by size above
// 272,000 tokens, on /compact after a 200,000-token answer. The review's two directions: reasoning tokens Pi counts that
// are not sent (Pi's 280,005 against 260,504 on the wire) and a trailing tool result Pi counts low (Pi's 6,000 against
// 24,004 on the wire): both refused. With little added (500), sent.
test("a cached summary is refused where a price boundary lies between 0.8 and 1.25 times its estimated size, both ways", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const tiered = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						tiers: [
							{
								input_tokens_above: 272_000,
								input: 8,
								output: 30,
								cache_read: 0.4,
								cache_write: 10,
								cache_write_lifetimes: [],
							},
						],
					},
				}
			: one,
	);
	for (const [tokensBefore, sent] of [
		[280_005, false],
		[220_000, false],
		[200_500, true],
	] as const) {
		const w = await replay({ prompt: 200_000, tokensBefore, summaries: tiered }, false);
		try {
			await w.until(5);
			w.ctx.compact();
			await w.compaction();
			const summaries = w.wires.filter((one: Wire) => one.kind === "summary");
			assert.equal(summaries.length, sent ? 1 : 0, `${tokensBefore}: ${JSON.stringify(w.traces())}`);
			if (!sent)
				assert.equal(
					w.traces().findLast((r: Any) => r.event === "compact")?.reason,
					REFUSED.summaryTier,
					`${tokensBefore}`,
				);
		} finally {
			w.done();
		}
	}
});

// A published zero write price (a miss that costs nothing more: never the input price
// in its place) is not kept warm (before: 18 refreshes on a $0.76 miss); a published zero read price keeps a finite
// count, what fits in the period, and the time limit ends it.
test("a published zero write price is not kept warm; a published zero read price is warmed to the time limit", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const at = (meter: string) =>
		dataset.summaries.map((one: Any) =>
			one.ref === OPUS
				? {
						...one,
						price_at_publication: {
							...one.price_at_publication,
							rates: one.price_at_publication.rates.map((rate: Any) =>
								rate.meter === meter ? { ...rate, amount: 0 } : rate,
							),
						},
					}
				: one,
		);
	const zeroWrite = await replay({ summaries: at("text.cache_write") }, true);
	try {
		await zeroWrite.until(600);
		assert.deepEqual(
			zeroWrite.wires.filter((one: Wire) => one.kind === "refresh"),
			[],
			"nothing kept warm",
		);
		assert.match(
			await zeroWrite.command(),
			/left to Pi's own warming: providers\.dev publishes a cache-write price for this request that makes a miss cost nothing more than a read/,
		);
	} finally {
		zeroWrite.done();
	}
	const zeroRead = await replay({ summaries: at("text.cache_read") }, true);
	try {
		await zeroRead.until(2 * 3600 + 300);
		const sent = zeroRead.wires.filter((one: Wire) => one.kind === "refresh");
		// Every 275 s for two hours: 26 refreshes, the count (28, what fits) never reached; the time limit ends it.
		assert.equal(sent.length, 26);
		const stop = zeroRead.traces().find((r: Any) => r.stop);
		assert.deepEqual([stop?.stop, stop?.budget.limit], ["limit", 28]);
	} finally {
		zeroRead.done();
	}
});
