import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { A, type Any, B, entryEvent, near, PROMPT, refreshes, replay, type Wire } from "./review-session-harness.ts";

const { noticeOf } = await import("../src/warm-notice.ts");

// A refresh is booked at providers.dev's prices for the request, never at the cost Pi worked out from its own
// registered price (here $100 a million for everything): 200,000 read at $0.20, 4 in at $4, 1 out at $20 = $0.040036.
test("a refresh is booked at providers.dev's prices, not Pi's: $0.040036, whatever Pi's registered price", async () => {
	for (const piCost of [undefined, { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 }]) {
		const w = await replay({ ...(piCost ? { piCost } : {}) }, true);
		try {
			await w.until(280);
			const [first] = refreshes(w);
			assert.ok(first, "refreshed at 275 s");
			assert.ok(near(first.budget.spent, 0.040036), JSON.stringify(first.budget));
			assert.ok(near(first.budget.missCost, 0.96), "a miss on the 5-minute write ($5) less the read");
			assert.equal(first.budget.limit, 23, "as many refreshes as the miss pays for: $0.96 / $0.04002");
		} finally {
			w.done();
		}
	}
});

// Every text says the cost the refresh was booked at, the gate's quote: never Pi's own (here $100 a million).
test("the transcript says the booked cost, the quote's: $0.04, never Pi's $20.00", async () => {
	const w = await replay({ piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }, true);
	try {
		await w.until(280);
		const [first] = refreshes(w);
		assert.ok(near(first.usage.cost, 0.040036), JSON.stringify(first.usage));
		assert.equal(
			noticeOf(first)?.text,
			"Cache warmed (pi-cache-keeper, refresh 1): 99% of 200k from the cache, $0.04; 1 of 23 refreshes, $0.04 spent (estimated at providers.dev's published prices), a miss costs $0.96",
		);
	} finally {
		w.done();
	}
});

// Pi stores the usage an extension's summary returns as given: its cost is the ledger's estimate at providers.dev's
// published prices, never the figure Pi worked out from its own registered price (here $100 a million for everything,
// $20.0024): 4 in at $4, 200,000 read at $0.20, 20 out at $20 = $0.040416.
test("Pi's record of an extension summary carries the ledger's estimate as its cost", async () => {
	const w = await replay({ piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }, false);
	try {
		await w.until(300);
		const result = (await w.compaction()) as Any;
		assert.ok(result?.compaction, JSON.stringify(result));
		const cost = result.compaction.usage.cost;
		assert.ok(near(cost.total, 0.040416), JSON.stringify(cost));
		assert.ok(
			near(cost.cacheRead, 0.04) && near(cost.input, 0.000016) && near(cost.output, 0.0004),
			JSON.stringify(cost),
		);
		assert.equal(cost.totalFromProvider, false);
	} finally {
		w.done();
	}
});

test("Pi's record of an extension summary clears cost to zero when failover answers with entry: null while keeping tokens", async () => {
	let w: Any;
	w = await replay(
		{
			gateway: true,
			piCost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 },
			markers: [A, B],
			priorities: [5, 1],
			onServe: (kind) => {
				if (kind === "summary" && w) {
					entryEvent?.({ provider: "provimux", model: "claude-opus-5-5", entry: null, account: B });
					w.announce([{ provider: "anthropic", entry: null, account: B, subscription: false }]);
				}
			},
		},
		false,
	);
	try {
		await w.until(300);
		const result = (await w.compaction()) as Any;
		assert.ok(result?.compaction, JSON.stringify(result));
		assert.equal(result.compaction.usage.cacheRead, PROMPT);
		assert.equal(result.compaction.usage.output, 20);
		assert.deepEqual(result.compaction.usage.cost, {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
			totalFromProvider: false,
		});
		const record = w.traces().findLast((r: Any) => r.event === "compact");
		assert.equal(record?.response?.usage?.costUnknown, true, JSON.stringify(record?.response?.usage));
	} finally {
		w.done();
	}
});

// The ledger is display only, each call at its own reported usage. A refresh the fallback key answered, the key's
// entry publishing no cache-write price (the review's case, booked before at the quote's $1.60): unknown, said so; and
// the limit is not moved by it (paid actions stop on the fallback answer, as before).
test("the ledger: a fallback key's write with no published price is unknown, said so; the bound still stops paid actions", async () => {
	const dataset = JSON.parse(readFileSync(new URL("./fixtures/review-dataset.json", import.meta.url), "utf8"));
	const KEY = "anthropic/claude-opus-5-5";
	const unpriced = dataset.summaries.map((one: Any) =>
		one.ref === KEY
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.meter !== "text.cache_write"),
						tiers: [],
					},
				}
			: one,
	);
	let w: Any;
	w = await replay(
		{
			gateway: true,
			login: true,
			hour: true,
			summaries: unpriced,
			markers: [A, B],
			priorities: [5, 1],
			entries: ["claude-subscription/claude-opus-5-5", KEY],
			refreshServes: { read: 0, write: PROMPT, oneHour: 0 },
			onServe: (kind) => {
				if (kind === "refresh" && w) {
					entryEvent?.({ provider: "provimux", model: "claude-opus-5-5", entry: KEY, account: B });
					w.announce([{ provider: "anthropic", entry: KEY, subscription: false }]);
				}
			},
		},
		true,
	);
	try {
		await w.until(3600 + 600);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
		const [first] = refreshes(w);
		assert.equal(first.usage.costUnknown, true, JSON.stringify(first.usage));
		assert.equal(first.budget.spent, null);
		assert.match(noticeOf(first)?.text ?? "", /cost unknown/);
		assert.match(first.reason, /answered by another account/);
	} finally {
		w.done();
	}
});

// Writes by the bucket they were reported in: a refresh that wrote 100,000 tokens in each cache (the review's case,
// booked before at one write price): the 5-minute part at $5, the hour's at $8.
test("the ledger books writes by their reported bucket: 5 minutes at $5, the hour at $8", async () => {
	const w = await replay({ refreshServes: { read: 0, write: PROMPT, oneHour: 100_000 } }, true);
	try {
		await w.until(300);
		const [first] = refreshes(w);
		// 4 in at $4, 100,000 at $5, 100,000 at $8, 1 out at $20.
		assert.ok(near(first.usage.cost, (4 * 4 + 100_000 * 5 + 100_000 * 8 + 20) / 1e6), JSON.stringify(first.usage));
		assert.equal(first.stop, "missed", "a refresh that wrote the context is a miss");
	} finally {
		w.done();
	}
});
