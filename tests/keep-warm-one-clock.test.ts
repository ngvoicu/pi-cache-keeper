import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	CONFIRMING_HOUR,
	HOUR,
	LOGIN_UPSTREAM,
	NO_BREAKDOWN,
	WITH_WRITE,
	allTraces,
	clock,
	flush,
	formatRemaining,
	fresh,
	gateway,
	harness,
	online,
	settings,
} from "./keep-warm-harness.ts";
import type { Fields } from "./keep-warm-harness.ts";
import { lastFooter, withRetention } from "./keep-warm-cases.ts";

// ------------------------------------------------- one clock: every state of the warmer, every kind of later evidence

// A 30-minute route whose answers report no write breakdown (the period goes by the data), behind a gateway whose API-key
// route also lasts 30 minutes. Prices where one refresh costs nearly a miss, so the budget ends after one refresh. Each
// refresh answers as `respond` says (a hit by default); `holdFirst` keeps the first one out until `release`. A summary's
// credential lookup takes 25 s, longer than compaction before expiry's 20-s lead, so the summary's last check falls after
// the expiry it was started for.
const NEAR_MISS = { input: 3, output: 0, cacheRead: 1.4, cacheWrite: 3 };

const FIVE_RECEIPT = { input: 5, output: 1, cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 };

function everyState(
	t: { after: (fn: () => void) => void },
	o: {
		respond?: (n: number) => { stopReason?: string; errorMessage?: string; usage?: Fields };
		holdFirst?: boolean;
		params?: unknown;
	},
) {
	const keyRoute = gateway(t, 1800, 1800, NEAR_MISS);
	const sent: { at: number; kind: "refresh" | "summary" }[] = [];
	let release: (() => void) | undefined;
	let compaction: Promise<unknown> | undefined;
	let refreshes = 0;
	const h = harness({
		lifetime: 1800,
		cost: NEAR_MISS,
		ui: true,
		model: NO_BREAKDOWN,
		stream: (s) => ({
			result: async () => {
				const summary = (s as { maxTokens?: number }).maxTokens !== 1;
				if (summary) mock.timers.tick(25_000);
				const n = summary ? 0 : ++refreshes;
				try {
					await s.onPayload(
						summary
							? { ...h.sent, messages: [...h.sent.messages, { role: "user", content: "x" }] }
							: (o.params ?? { model: "rebuilt", max_tokens: 1, messages: [] }),
					);
				} catch (error) {
					return {
						stopReason: "error",
						errorMessage: (error as Error).message,
						content: [],
						usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				}
				sent.push({ at: Date.now(), kind: summary ? "summary" : "refresh" });
				const answer = summary ? {} : (o.respond?.(n) ?? {});
				const response = {
					stopReason: answer.stopReason ?? "stop",
					errorMessage: answer.errorMessage,
					content: [{ type: "text", text: summary ? "The summary." : "" }],
					usage: h.usage(answer.usage),
				};
				if (!summary && n === 1 && o.holdFirst)
					return new Promise((resolve) => (release = () => resolve(response)));
				return response;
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
	// Pi's refreshes recorded on the branch, as Pi appends them (after its leaf), so the summary's kept messages are found.
	const append = h.ctx.sessionManager.appendUsage;
	h.ctx.sessionManager.appendUsage = (...args: Parameters<typeof append>) => {
		const parentId = (h.branch.at(-1) as { id?: string } | undefined)?.id ?? null;
		const entry = append(...args);
		(entry as { parentId: string | null }).parentId = parentId;
		return entry;
	};
	const loginRoute = () =>
		h.signal("model-upstreams:answered", { provider: "provimux", model: "sub/claude", upstreams: [LOGIN_UPSTREAM] });
	return {
		h,
		sent,
		keyRoute: () => keyRoute(h),
		loginRoute,
		release: () => release?.(),
		compaction: () => compaction,
	};
}

type Run = ReturnType<typeof everyState>;

// Each state of the warmer, reached from a period whose answer is at 1 s; `anchor`: the period's last sure fact (its
// answer, or the send of its latest refresh that reported a hit), `out`: a refresh stays out, `plain`: keep-warm read off.
const STATES: {
	state: string;
	options?: Parameters<typeof everyState>[1];
	settings?: Record<string, unknown>;
	reach: (r: Run) => Promise<{ anchor: number; pi?: number; out?: boolean; plain?: boolean; ownEvidence?: boolean }>;
}[] = [
	{
		state: "waiting",
		reach: async (r) => {
			await r.h.idle(99_000);
			return { anchor: 1_000, ownEvidence: true };
		},
	},
	{
		state: "out",
		options: { holdFirst: true },
		reach: async (r) => {
			await r.h.idle(1_719_000);
			return { anchor: 1_000, out: true, ownEvidence: true };
		},
	},
	{
		state: "ended on its budget",
		settings: { keepWarmMinutes: 1440 },
		reach: async (r) => {
			await r.h.idle(3_429_000);
			return { anchor: 1_711_000 };
		},
	},
	{
		state: "ended on a miss",
		options: { respond: () => ({ usage: { cacheRead: 300_000, cacheWrite: 300_000 } }) },
		reach: async (r) => {
			await r.h.idle(1_719_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "ended on an unreported refresh",
		options: { respond: () => ({ usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 } }) },
		reach: async (r) => {
			await r.h.idle(1_719_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "ended on a failed refresh",
		options: {
			respond: () => ({
				stopReason: "error",
				errorMessage: "overloaded",
				usage: { input: 0, output: 0, cacheRead: 0 },
			}),
		},
		reach: async (r) => {
			await r.h.idle(1_719_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "ended on its time limit",
		settings: { keepWarmMinutes: 10 },
		reach: async (r) => {
			await r.h.idle(99_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "ended as unable",
		options: { params: { model: "rebuilt", max_tokens: 2, messages: [] } },
		reach: async (r) => {
			await r.h.idle(1_719_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "handed over on evidence",
		reach: async (r) => {
			await r.h.idle(49_000);
			// Pi's refresh wrote the hour: another lifetime than the period's 30 minutes, not a shorter one.
			r.h.ctx.sessionManager.appendUsage("cache_warm", r.h.model.provider, r.h.model.id, {
				input: 5,
				output: 1,
				cacheRead: 570_000,
				cacheWrite: 30_000,
				cacheWrite1h: 30_000,
			});
			await r.h.idle(50_000);
			return { anchor: 1_000, pi: 50_000 };
		},
	},
	{
		state: "let go",
		reach: async (r) => {
			await r.h.idle(49_000);
			r.h.emit("session_tree");
			await r.h.idle(50_000);
			return { anchor: 1_000 };
		},
	},
	{
		state: "two misses on the model",
		options: { respond: () => ({ usage: { cacheRead: 300_000, cacheWrite: 300_000 } }) },
		reach: async (r) => {
			await r.h.idle(1_718_000);
			r.h.run(true);
			const answer = Date.now();
			await r.h.idle(1_719_000);
			return { anchor: answer };
		},
	},
	{
		state: "keep-warm switched off",
		reach: async (r) => {
			await r.h.idle(49_000);
			settings({ keepWarmMinutes: 0, minContextTokens: 100_000 });
			await r.h.idle(50_000);
			return { anchor: 1_000, plain: true };
		},
	},
];

const EVIDENCE: {
	evidence: string;
	own?: boolean;
	floor?: number;
	unknown?: "the route changed" | "no lifetime can be read";
	apply: (r: Run) => void;
}[] = [
	{
		evidence: "Pi's refresh writes into the five-minute cache",
		floor: 300_000,
		apply: (r) => r.h.ctx.sessionManager.appendUsage("cache_warm", r.h.model.provider, r.h.model.id, FIVE_RECEIPT),
	},
	{
		evidence: "the extension's own refresh writes into the five-minute cache",
		own: true,
		floor: 300_000,
		apply: () => {},
	},
	{
		evidence: "Pi's refresh writes into both caches",
		floor: 300_000,
		apply: (r) =>
			r.h.ctx.sessionManager.appendUsage("cache_warm", r.h.model.provider, r.h.model.id, {
				input: 5,
				output: 1,
				cacheRead: 0,
				cacheWrite: 180_000,
				cacheWrite1h: 4_096,
			}),
	},
	{ evidence: "another route is announced", unknown: "the route changed", apply: (r) => r.keyRoute() },
	{
		evidence: "another route is announced, then the first one again",
		unknown: "the route changed",
		apply: (r) => {
			r.keyRoute();
			r.loginRoute();
		},
	},
];

const minutesLabel = (ms: number) => `${Math.round(ms / 60_000)}m`;

// The states in which Pi's own warming keeps the period's cache (user let go, or two misses fallback; evidence against stops Pi).
const PI_WARMS = new Set(["let go", "two misses on the model"]);

test("one clock: in every state of the warmer, after every kind of later evidence, the footer, its lifetime in use, /cache-keeper, compacting before expiry and the summary's last check read the same expiry, and nothing leaves at or after it or while it is unknown", async (t) => {
	t.after(() => mock.timers.reset());
	online(t);
	withRetention(t, undefined);
	let rows = 0;
	for (const s of STATES) {
		for (const e of EVIDENCE) {
			// The extension's own refresh reports only where one goes out after the evidence's moment: waiting, or out.
			if (e.own && s.state !== "waiting" && s.state !== "out") continue;
			const label = `${s.state}; ${e.evidence}`;
			clock();
			fresh({ minContextTokens: 100_000, ...s.settings });
			const own = e.own
				? { respond: () => ({ usage: { cacheRead: 570_000, cacheWrite: 30_000, cacheWrite1h: 1_000 } }) }
				: {};
			const r = everyState(t, { ...s.options, ...own });
			r.h.emit("agent_settled");
			const reached = await s.reach(r);
			let anchor = reached.anchor;
			const at = Date.now();
			e.apply(r);
			if (e.own && reached.out) {
				r.release();
				await flush();
				anchor = 1_711_000;
			}
			if (e.own && !reached.out) {
				// The first refresh, 90 s before the 30-minute expiry, reports the five-minute write.
				await r.h.idle(1_711_000 - Date.now());
				await flush();
				anchor = 1_711_000;
			}
			const evidenceAt = Date.now();
			await r.h.idle(16_000);
			await flush();
			// What keep-warm off counts (as on main): Pi's refreshes move it, the data now gives the lifetime.
			const plain = reached.plain
				? e.unknown === "no lifetime can be read"
					? undefined
					: {
							expiry:
								(e.evidence.startsWith("Pi's") ? at : 1_000) +
								(e.floor === 300_000 && !e.evidence.startsWith("Pi's") ? 300_000 : 1_800_000),
							lifetime: e.floor === 300_000 && !e.evidence.startsWith("Pi's") ? 300_000 : 1_800_000,
						}
				: undefined;
			const unknown = reached.plain ? undefined : e.unknown;
			const lifetime = reached.plain
				? plain?.lifetime
				: e.unknown === "no lifetime can be read"
					? undefined
					: (e.floor ?? 1_800_000);
			const expiry = reached.plain ? plain?.expiry : unknown ? undefined : anchor + (e.floor ?? 1_800_000);
			const now = Date.now();
			const footer = lastFooter(r.h) ?? "";
			const shown = (await r.h.command("cache-keeper")).match(/\ncache: .*/)?.[0] ?? "";
			// Where Pi warms the period (handed over, or two misses on the model) on a route that has not changed and its expiry
			// has passed, the footer and /cache-keeper count down to the moment nothing seen says the cache is alive any more: the period's
			// last sure fact or Pi's latest refresh, plus the shortest lifetime. Nothing is sent on that (below).
			// Not once the route was seen to change: then cold, whatever Pi sent.
			const pis = !reached.plain && PI_WARMS.has(s.state) && e.unknown !== "the route changed";
			const piAt = Math.max(reached.pi ?? 0, e.evidence.startsWith("Pi's") ? at : 0);
			const goneBy = pis && lifetime !== undefined ? Math.max(anchor, piAt) + lifetime : undefined;
			const byPi = goneBy !== undefined && goneBy > now && (expiry === undefined || expiry <= now);
			// The footer's countdown and /cache-keeper's line.
			if (lifetime === undefined)
				assert.match(shown, /cache: lifetime unknown, so no countdown/, `${label}: /cache-keeper`);
			if (byPi) {
				const left = `${formatRemaining(goneBy - now)} left`;
				if (!reached.out || e.own)
					assert.ok(
						footer.startsWith(`cache warm · ${left} · `),
						`${label}: the footer ${footer}, expected Pi's ${left}`,
					);
				assert.ok(
					shown.startsWith(`\ncache: ${left} by Pi's own warming (lifetime ${lifetime! / 60_000} min`),
					`${label}: /cache-keeper ${shown}, expected Pi's ${left}`,
				);
			} else if (expiry === undefined) {
				if (lifetime !== undefined)
					assert.match(
						shown,
						new RegExp(
							`cache: expired \\(lifetime ${formatRemaining(lifetime).replace(" left", "")}|cache: expiry not known \\(lifetime \\d+ min[^\\n]*: ${unknown}`,
						),
						`${label}: /cache-keeper`,
					);
				// While a refresh is still out the footer says it is refreshing, as in every other case.
				if (unknown && (!reached.out || e.own)) assert.match(footer, /^cache cold/, `${label}: the footer`);
			} else if (expiry > now) {
				const left = `${formatRemaining(expiry - now)} left`;
				if (!reached.out || e.own)
					assert.ok(
						footer.startsWith(`cache warm · ${left} · `),
						`${label}: the footer ${footer}, expected ${left}`,
					);
				assert.ok(
					shown.startsWith(`\ncache: ${left} (lifetime ${lifetime! / 60_000} min`),
					`${label}: /cache-keeper ${shown}, expected ${left}`,
				);
			} else {
				if (!reached.out || e.own) assert.match(footer, /^cache cold/, `${label}: the footer`);
				assert.ok(
					shown.startsWith(`\ncache: expired (lifetime ${lifetime! / 60_000} min`),
					`${label}: /cache-keeper ${shown}`,
				);
			}
			// The lifetime the footer marks in use is the countdown's. With keep-warm read off the footer's values are main's,
			// read again only when Pi's events say so; that is left as it is.
			if (lifetime !== undefined && !reached.plain)
				assert.match(
					footer,
					new RegExp(`short ${minutesLabel(lifetime)} \\(in use\\)`),
					`${label}: the lifetime in use, ${footer}`,
				);
			// Then the rest of the idle time: compacting before expiry starts 20 s before that same expiry, and its summary's last
			// check, after a 25-s credential lookup, falls after it: nothing leaves. Nothing leaves at or after the expiry, nor at
			// all once it is unknown.
			await r.h.idle(3 * HOUR);
			await r.compaction();
			await flush();
			const after = r.sent.filter((x) => x.at >= evidenceAt);
			if (expiry === undefined) assert.deepEqual(after, [], `${label}: nothing leaves on an unknown expiry`);
			else
				assert.ok(
					after.every((x) => x.at < expiry),
					`${label}: nothing at or after ${expiry / 1000} s: ${JSON.stringify(after)}`,
				);
			const started = allTraces().filter((x) => x.event === "expiry" && Date.parse(x.at) >= evidenceAt);
			// With keep-warm off, as on main, the countdown keeps the expiry it had when the lifetime can't be read any more;
			// the summary's last check then finds none, and nothing leaves.
			const countedTo = reached.plain && lifetime === undefined ? 1_801_000 : expiry;
			if (countedTo === undefined || countedTo - 20_000 <= now || (reached.out && !e.own))
				assert.deepEqual(started, [], `${label}: compacting before expiry not tried`);
			else {
				assert.equal(started.length, 1, `${label}: compacting before expiry tried once`);
				assert.equal(
					Date.parse(started[0].at) + started[0].secondsLeft * 1000,
					countedTo,
					`${label}: from the same expiry`,
				);
				const summary = allTraces().find((x) => x.event === "compact");
				if (started[0].action === "compact")
					assert.deepEqual(
						[summary?.outcome, summary?.reason],
						["cancelled", "the prompt cache expired before the summary request left"],
						`${label}: the summary's last check`,
					);
			}
			rows++;
			mock.timers.reset();
		}
	}
	assert.equal(rows, 12 * 4 + 2);
});

// /tree to another branch: the countdown belongs to the branch in front of the user. A period's facts apply only while
// the branch still holds the period's answer.
test("/tree to an independent branch whose cache is an hour old: the footer and /cache-keeper read that branch, cold", async (t) => {
	t.after(() => mock.timers.reset());
	for (const keepWarmMinutes of [0, 120]) {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: false });
		const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
		// The harness's first branch answered at 1 s; an hour later another branch answers.
		const old = h.branch.slice();
		h.emit("agent_settled");
		await h.idle(HOUR);
		h.branch.length = 0;
		h.run(true);
		mock.timers.tick(2000);
		assert.match(lastFooter(h) ?? "", /^cache warm · 4m left/, `${keepWarmMinutes}: the fresh answer`);
		// Select the old branch without a summary.
		h.branch.splice(0, h.branch.length, ...old);
		h.emit("session_tree");
		mock.timers.tick(1000);
		assert.match(lastFooter(h) ?? "", /^cache cold/, `${keepWarmMinutes}: the selected branch`);
		assert.match(await h.command("cache-keeper"), /cache: expired/, `${keepWarmMinutes}: /cache-keeper`);
		mock.timers.reset();
	}
});

// The reviewer's first /tree capture: branch A asked for the 5-minute cache and its answer reported no write tier; branch
// B, with the retention switched to long, asked for the hour. With short restored, /tree back to A at 601 s: A's own
// answer and tier count (cold, as main shows it with keep-warm off), not B's period's hour.
test("/tree back to a branch whose answer reported no tier: its own tier counts, not the tier of the period on the branch left", async (t) => {
	t.after(() => mock.timers.reset());
	const saved = process.env.PI_CACHE_RETENTION;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = saved;
	});
	for (const keepWarmMinutes of [0, 120]) {
		clock();
		fresh({ keepWarmMinutes, compactBeforeExpiry: false });
		process.env.PI_CACHE_RETENTION = "short";
		const h = harness({ ui: true, cost: WITH_WRITE, model: { promptCache: { short: 300, long: 3600 } } });
		const a = h.branch.slice();
		// No refresh on A (a message stays queued), so A's own answer is all its cache has.
		h.state.pending = true;
		h.emit("agent_settled");
		await h.idle(599_000);
		h.state.pending = false;
		// Branch B, at 600 s, with the long retention: its request asks for the hour.
		process.env.PI_CACHE_RETENTION = "long";
		(h.sent as Record<string, unknown>).system = [
			{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } },
		];
		h.branch.length = 0;
		h.run(true, () => {
			const last = h.branch[h.branch.length - 1] as { message: { usage: Record<string, number> } };
			Object.assign(last.message.usage, CONFIRMING_HOUR);
		});
		mock.timers.tick(1000);
		assert.match(lastFooter(h) ?? "", /^cache warm · 59m left/, `${keepWarmMinutes}: B`);
		process.env.PI_CACHE_RETENTION = "short";
		h.branch.splice(0, h.branch.length, ...a);
		h.emit("session_tree");
		mock.timers.tick(1000);
		assert.match(lastFooter(h) ?? "", /^cache cold/, `${keepWarmMinutes}: A, 601 s old`);
		assert.match(
			await h.command("cache-keeper"),
			/cache: expired \(lifetime 5 min/,
			`${keepWarmMinutes}: /cache-keeper`,
		);
		mock.timers.reset();
	}
});

// The reviewer's second /tree capture: a confirmed hit on branch X, keep-warm switched off, then /tree to an hour-old
// independent branch Y. Nothing of X's period carries over.
test("/tree after keep-warm was switched off: the confirmed hit of the period on the branch left does not carry over", async (t) => {
	t.after(() => mock.timers.reset());
	clock();
	fresh({ compactBeforeExpiry: false });
	const h = harness({ lifetime: 300, cost: WITH_WRITE, ui: true });
	const y = h.branch.slice();
	h.state.pending = true;
	h.emit("agent_settled");
	await h.idle(HOUR);
	h.state.pending = false;
	// Branch X answers at 3,601 s; its refresh at 3,876 s reports a hit.
	h.branch.length = 0;
	h.run(true);
	await h.idle(276_000);
	assert.deepEqual(
		h.warms.map((w) => w.at / 1000),
		[3876],
	);
	settings({ keepWarmMinutes: 0, compactBeforeExpiry: false });
	await h.idle(5_000);
	assert.match(lastFooter(h) ?? "", /^cache warm · 4m left/, "X: its hit still counts on X");
	h.branch.splice(0, h.branch.length, ...y);
	h.emit("session_tree");
	mock.timers.tick(1000);
	assert.match(lastFooter(h) ?? "", /^cache cold/, "Y, an hour old");
	assert.match(
		await h.command("cache-keeper"),
		/\ncache: expired \(lifetime [^\n]*; your next message pays full price to write it again\n/,
	);
});
