import assert from "node:assert/strict";
import test from "node:test";
import {
	A,
	type Any,
	B,
	dataset,
	entryEvent,
	near,
	owner,
	PROMPT,
	REFUSED,
	refreshes,
	replay,
	summaries,
	type Wire,
} from "./review-session-harness.ts";

// Through Provimux two accounts name the one entry; A answers, then the gateway names B (idle, or during the
// first refresh). The period rests on A: a change of marker ends it, and paid actions wait for the next answer (no
// summary before expiry either). /cache-keeper names each account by its marker.
test("the pool rule, in the gate: A and B at one priority send nothing after A answers; with B a lower fallback, A's answer is kept warm, and B named since stops paid actions", async () => {
	// A pool: either may serve the next request, so its price is not known before it leaves, also after A answered.
	const pool = await replay({ gateway: true, markers: [A, B] }, true);
	try {
		await pool.until(300);
		assert.deepEqual(pool.wires, [], "no refresh in a pool");
		assert.match(pool.statuses.at(-1), /keep-warm: Pi's \(several accounts\)/);
		assert.match(
			await pool.command(),
			/left to Pi's own warming: more than one account shares the top priority \(a pool\)/,
		);
	} finally {
		pool.done();
	}
	// A over B: A's answer is the top account's, alone there: kept warm.
	const top = await replay({ gateway: true, markers: [A, B], priorities: [5, 1] }, true);
	try {
		// A is the account tried first: no warning, so /cache-keeper names no other answer either.
		assert.doesNotMatch(top.statuses.at(-1), /⚠/);
		assert.doesNotMatch(await top.command(), /the last answer came from/);
		await top.until(280);
		assert.deepEqual(
			top.wires.map((one: Wire) => [one.kind, one.at]),
			[["refresh", 275]],
		);
	} finally {
		top.done();
	}
	// B, the fallback, named while idle: the latest answer is no longer the top account's: nothing more is sent (nor a
	// summary before expiry), and /cache-keeper names B by its marker.
	const fell = await replay(
		{ gateway: true, markers: [A, B], priorities: [5, 1], settings: { compactBeforeExpiry: true } },
		true,
	);
	try {
		fell.tell(B);
		await fell.until(300);
		assert.deepEqual(fell.wires, [], "no refresh, and no summary before expiry");
		assert.match(await fell.command(), new RegExp(`via account ${B.replace(/\./g, "\\.")}:`));
	} finally {
		fell.done();
	}
});

// The bound: one paid request may land on the fallback. The refresh at 275 s is answered by B (an API key below the
// login): booked at B's entry, as the write it was, and nothing more is sent until the next real answer.
test("a refresh the fallback answers: booked at the answering entry, as a write, and paid actions stop until the next answer", async () => {
	let w: Any;
	w = await replay(
		{
			gateway: true,
			login: true,
			hour: true,
			markers: [A, B],
			priorities: [5, 1],
			entries: ["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"],
			// The key has no copy of the login's cache: it writes the whole context, into its own 5-minute cache.
			refreshServes: { read: 0, write: PROMPT, oneHour: 0 },
			onServe: (kind) => {
				if (kind === "refresh" && w) {
					entryEvent?.({
						provider: "provimux",
						model: "claude-opus-5-5",
						entry: "anthropic/claude-opus-5-5",
						account: B,
					});
					w.announce([{ provider: "anthropic", entry: "anthropic/claude-opus-5-5", subscription: false }]);
				}
			},
		},
		true,
	);
	try {
		await w.until(3600 + 600);
		const sent = w.wires.filter((one: Wire) => one.kind === "refresh");
		assert.deepEqual(
			sent.map((one: Wire) => one.at),
			[3420],
			"one refresh, and none after it landed on the fallback",
		);
		const [first] = refreshes(w);
		// As the write it was, at the API key's price: its split not told (a 1-hour count of 0 is never five minutes), so at
		// the lifetime R5 gives it, what the gateway adds on the key's row (here the hour, $8): 4 in at $4, 200,000 written
		// at $8, 1 out at $20.
		assert.ok(near(first.usage.cost, (4 * 4 + 200_000 * 8 + 20) / 1e6), JSON.stringify(first.usage));
		assert.ok(near(first.budget.spent, first.usage.cost), "booked as said");
		assert.match(
			first.reason,
			/^the refresh was answered by another account \(a\.b+\) than a\.a+; through a gateway with a fallback account, at most one refresh or summary can be served by the fallback \(for example a paid API key while your subscription is exhausted\)\. It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message$/,
		);
	} finally {
		w.done();
	}
});

test("the owner's shape (login at priority 5 adding the hour, a key at priority 1 adding nothing, Pi short): refreshed at 3,420 s; the summary before expiry at 3,580 s", async () => {
	const warm = await replay(owner, true);
	try {
		assert.match(warm.statuses.at(-1), /long 1h \(in use\)/, "the tier the login's row gives");
		await warm.until(3600);
		assert.deepEqual(
			warm.wires.map((one: Wire) => [one.kind, one.at]),
			[["refresh", 3420]],
		);
		const [first] = refreshes(warm);
		assert.equal(first.lifetimeSeconds, 3600);
		assert.ok(near(first.budget.missCost, 1.56), "a miss at the hour's write");
	} finally {
		warm.done();
	}
	const expiry = await replay(owner, false);
	try {
		await expiry.until(3600);
		assert.deepEqual(
			summaries(expiry).map((one: Wire) => one.at),
			[3580],
		);
	} finally {
		expiry.done();
	}
});

// pi-provimux's answers can come before its listing of the model's accounts (and a resumed session reads the last
// answer's record before any listing): a gateway's route without its listing is refused in the gate itself, with or
// without a marker. Before: refreshed at 275 s and summarized at 280 s on the answer's route alone.
test("a gateway's answer before its account listing: no refresh and no summary, with or without a marker", async () => {
	for (const noMarker of [false, true]) {
		for (const warm of [true, false]) {
			const w = await replay({ gateway: true, unlisted: true, ...(noMarker ? { noMarker } : {}) }, warm);
			try {
				await w.until(300);
				const label = `${noMarker ? "no marker" : "a marker"}, ${warm ? "keep-warm" : "compact before expiry"}`;
				assert.deepEqual(
					w.wires.filter((one: Wire) => one.kind !== "answer"),
					[],
					`${label}: nothing sent`,
				);
				if (noMarker && !warm) {
					// Protocol 3 clears unattributed_ordinary answers; with no account listing either, lifetime is unknown so no expiry summary timer arms.
					assert.match(await w.command(), /cache: lifetime unknown/);
				} else {
					assert.ok(
						w
							.traces()
							.some(
								(r: Any) =>
									r.reason === REFUSED.noRows ||
									r.notOwned === REFUSED.noRows ||
									(typeof r.reason === "string" &&
										(r.reason.includes(REFUSED.noRows) ||
											(noMarker && r.reason.includes("did not name the route")))),
							),
						`${label}: ${JSON.stringify(w.traces())}`,
					);
				}
			} finally {
				w.done();
			}
		}
	}
});

// (a), the review's registered-transport case: the model's provider registered by an extension with a stream handler of
// its own for the model's API (Pi then sends through that handler, which may use its own HTTP client): no refresh and no
// summary. pi-provimux's registration (its stream for provimux-codex-responses only) leaves its Opus route to Pi's
// built-in Anthropic adapter: still kept warm, refreshed at 3,420 s.
test("a provider registered with a stream of its own for the model's API: no refresh, no summary; pi-provimux's Opus route still sends", async () => {
	const own = { api: "anthropic-messages", streamSimple: () => undefined };
	for (const warm of [true, false]) {
		const w = await replay({ registered: own }, warm);
		try {
			await w.until(305);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind !== "answer"),
				[],
				`${warm ? "keep-warm" : "before expiry"}: nothing sent`,
			);
			assert.ok(
				w
					.traces()
					.some((r: Any) => r.reason === REFUSED.registeredHandler || r.notOwned === REFUSED.registeredHandler) ||
					/an extension registered this model's provider/.test(await w.command()),
				JSON.stringify(w.traces()),
			);
		} finally {
			w.done();
		}
	}
	const provimux = await replay(
		{ ...owner, registered: { api: "provimux-codex-responses", streamSimple: () => undefined } },
		true,
	);
	try {
		await provimux.until(3600);
		assert.deepEqual(
			provimux.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[3420],
		);
	} finally {
		provimux.done();
	}
});

// The backstop: a refresh that left without the gate's check at its send (its adapter ignored the extension's transport)
// stops paid actions until the next message, and says so; no second refresh.
test("a refresh that bypassed the transport checked at its send: warming ends, paid actions stop, and the text says it covers refreshes", async () => {
	const w = await replay({ bypass: true }, true);
	try {
		await w.until(900);
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "refresh").map((one: Wire) => one.at),
			[275],
			"one, then nothing",
		);
		const stop = w.traces().find((r: Any) => r.stop);
		assert.equal(stop?.stop, "unable");
		assert.match(
			stop?.reason ?? "",
			/^a paid request \(a refresh or a summary\) left without the gate's check at its send/,
		);
	} finally {
		w.done();
	}
});

// (b), the review's retention switch between the answer and /compact, both ways: the summary as built carries another
// lifetime than the one it was quoted on, so it does not leave (Pi's own compaction runs). And where the entry publishes
// no write price for one of its retention options, no quote at all.
test("the retention switched between the answer and /compact: the summary as built carries another lifetime, and does not leave", async () => {
	for (const [ret, summaryRet, hour] of [
		["short", "long", false],
		["long", "short", true],
	] as const) {
		const w = await replay({ ret, summaryRet, hour }, false);
		try {
			await w.until(5);
			w.ctx.compact();
			assert.equal(await w.compaction(), undefined, `${ret} to ${summaryRet}: Pi's own`);
			assert.deepEqual(
				w.wires.filter((one: Wire) => one.kind === "summary"),
				[],
				`${ret} to ${summaryRet}: nothing sent`,
			);
			const reason: string = w.traces().findLast((r: Any) => r.event === "compact")?.reason ?? "";
			assert.ok(reason.startsWith(REFUSED.sentLifetime), reason);
			assert.match(reason, ret === "short" ? /quoted on 5m, sent with 1h$/ : /quoted on 1h, sent with 5m$/);
		} finally {
			w.done();
		}
	}
	// The same retention: sent.
	const same = await replay({ ret: "short", summaryRet: "short" }, false);
	try {
		await same.until(5);
		same.ctx.compact();
		await same.compaction();
		assert.equal(same.wires.filter((one: Wire) => one.kind === "summary").length, 1);
	} finally {
		same.done();
	}
	// The hour's write price not published (the review's fixture): no quote before anything is built.
	const OPUS = "anthropic/claude-opus-5-5";
	const noHour = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	const unpriced = await replay({ ret: "short", summaryRet: "long", summaries: noHour }, false);
	try {
		await unpriced.until(5);
		unpriced.ctx.compact();
		await unpriced.compaction();
		assert.deepEqual(
			unpriced.wires.filter((one: Wire) => one.kind === "summary"),
			[],
		);
		assert.equal(unpriced.traces().findLast((r: Any) => r.event === "compact")?.reason, REFUSED.retentionPrices);
	} finally {
		unpriced.done();
	}
});

// (c), the review's two-call tool loop: the first call wrote 100 tokens to the hour, the second only read. Evidence comes
// from the model's latest answer only, which wrote nothing: none is carried across it, so the summary is quoted on the
// lifetime its request carries (5 minutes), the one it is sent with.
test("a tool loop whose latest call only read: no evidence carried across it; the summary is quoted and sent on its own lifetime", async () => {
	const { latestWrite } = await import("../src/cache-state.ts");
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	const answer = (usage: Any) => ({
		type: "message",
		message: { role: "assistant", provider: model.provider, model: model.id, usage },
	});
	const hourWrite = answer({ input: 4, output: 1, cacheRead: 199_900, cacheWrite: 100, cacheWrite1h: 100 });
	const readOnly = answer({ input: 4, output: 1, cacheRead: 200_000, cacheWrite: 0, cacheWrite1h: 0 });
	assert.equal(latestWrite([hourWrite] as never, model), "hour");
	assert.equal(latestWrite([hourWrite, readOnly] as never, model), undefined, "never across a read-only answer");
	const other = {
		type: "message",
		message: {
			role: "assistant",
			provider: "openai",
			model: "gpt",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 10 },
		},
	};
	assert.equal(latestWrite([hourWrite, other] as never, model), undefined, "nor across another model's");
	const w = await replay(
		{
			send: { legs: 2 },
			answerServes: (n) =>
				n === 1 ? { read: 199_900, write: 100, oneHour: 100 } : { read: 200_000, write: 0, oneHour: 0 },
		},
		false,
	);
	try {
		await w.until(5);
		w.ctx.compact();
		await w.compaction();
		assert.equal(w.wires.filter((one: Wire) => one.kind === "summary").length, 1, JSON.stringify(w.traces()));
	} finally {
		w.done();
	}
});

// The review's bug 4: the answer's whole write in the hour, and providers.dev publishes no 1-hour option (nor its price)
// for the entry: no quote, nothing sent (before: the summary went out a second later and wrote 100 at the hour).
test("the hour told with no 1-hour option published: no summary", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const noOption = dataset.summaries.map((one: Any) =>
		one.ref === OPUS
			? {
					...one,
					request_controls: {
						...one.request_controls,
						items: one.request_controls.items.map((item: Any) =>
							item.id === "cache.retention"
								? { ...item, options: item.options.filter((o: Any) => o.attributes?.profile !== "long") }
								: item,
						),
					},
					price_at_publication: {
						...one.price_at_publication,
						rates: one.price_at_publication.rates.filter((rate: Any) => rate.lifetime_s !== 3600),
					},
				}
			: one,
	);
	const w = await replay({ hour: true, summaries: noOption }, false);
	try {
		await w.until(5);
		w.ctx.compact();
		await w.compaction();
		assert.deepEqual(
			w.wires.filter((one: Wire) => one.kind === "summary"),
			[],
		);
		assert.equal(w.traces().findLast((r: Any) => r.event === "compact")?.reason, REFUSED.hourOption);
	} finally {
		w.done();
	}
});
