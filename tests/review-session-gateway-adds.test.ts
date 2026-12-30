import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	type Any,
	type Case,
	dataset,
	dir,
	PROMPT,
	REFUSED,
	replay,
	toFixtureReading,
	type Wire,
} from "./review-session-harness.ts";

const R = await import("../readings/index.ts");
const { wireOf } = await import("./data-fixture.ts");

// Provimux's contract 2 states what it adds to a request on each account: {} (nothing), an object (what it adds), or null
// (unknown: a payload rule configured there can reach the request's cache fields, Codex's prompt_cache_options or
// prompt_cache_retention, Claude's cache_control). On null the lifetime the request gets is unknown: no countdown, no
// refresh and no summary, and the footer and /cache-keeper say why. The three forms, end to end through the gate, on a
// gateway route to Codex (the plan, whose requests the extension never sends: the gate's verdict and the footer), to
// OpenAI's API (the same cache control, sent through fetch: kept warm) and to Claude (the login: kept warm, summarized).
const CODEX_REF = "openai-codex/gpt-6.2-sol";
const SOL = dataset.summaries.find((one: Any) => one.ref === "openai/gpt-6.2-sol");
// The Codex entry with Codex's cache control (30 minutes by default, 12 hours as its long option), its writes at $10 and $20.
const codexPriced = dataset.summaries.map((one: Any) =>
	one.ref === CODEX_REF
		? {
				...one,
				request_controls: SOL.request_controls,
				safe: { ...one.safe, cache_short: SOL.safe.cache_short, cache_long: SOL.safe.cache_long },
				cache_lifetime: SOL.cache_lifetime,
				price_at_publication: {
					...one.price_at_publication,
					rates: one.price_at_publication.rates.map((rate: Any) =>
						rate.meter === "text.cache_write" ? { ...rate, amount: rate.lifetime_s === 1800 ? 10 : 20 } : rate,
					),
				},
			}
		: one,
);
const ADDS_ROUTES: Array<{
	name: string;
	c: Case;
	object: Record<string, string>;
	plain: string;
	added: string;
	sends: boolean;
	refreshAt?: { plain: number; added: number | null };
	summaryAt?: { plain: number; added: number };
}> = [
	{
		name: "Codex (the plan)",
		c: { gateway: true, claude: false, login: true, summaries: codexPriced },
		object: { "cache.retention": "12h" },
		plain: "short 30m (in use)",
		added: "long 12h (in use)",
		sends: false,
	},
	{
		name: "OpenAI (a key)",
		c: { gateway: true, claude: false },
		object: { "cache.retention": "12h" },
		plain: "short 30m (in use)",
		added: "long 12h (in use)",
		sends: true,
		refreshAt: { plain: 1710, added: null },
	},
	{
		name: "Claude (the login)",
		c: { gateway: true, login: true },
		object: { "cache.retention": "1h" },
		plain: "short 5m (in use)",
		added: "long 1h (in use)",
		sends: true,
		refreshAt: { plain: 275, added: 3420 },
		summaryAt: { plain: 280, added: 3580 },
	},
];
const paid = (w: Any) => w.wires.filter((one: Wire) => one.kind !== "answer").map((one: Wire) => [one.kind, one.at]);

test("adds {} and an object on a gateway route: timed and kept warm (or summarized) on the request's own lifetime, or the one added", async () => {
	for (const r of ADDS_ROUTES) {
		for (const [form, adds] of [
			["{}", {}],
			["an object", r.object],
		] as const) {
			for (const warm of [true, false]) {
				// On Claude the answer writes its whole prompt to the hour the gateway added (Anthropic reports the bucket).
				const w = await replay(
					{ ...r.c, adds: [adds], ...(form === "an object" && r.c.claude !== false ? { hour: true } : {}) },
					warm,
				);
				try {
					const label = `${r.name}, ${form}, ${warm ? "keep-warm" : "compact before expiry"}`;
					const status = w.statuses.at(-1);
					assert.match(status, /^cache warm · \d+[mh]/, `${label}: a countdown: ${status}`);
					assert.ok(status.includes(form === "{}" ? r.plain : r.added), `${label}: ${status}`);
					// Codex's requests are never sent by the extension; OpenAI's answers report no write, so compacting before
					// expiry is left to Pi there (as before).
					const at = warm ? r.refreshAt : r.summaryAt;
					if (!r.sends || !at) continue;
					const first = form === "{}" ? at.plain : at.added;
					// The 12 hours outlast keep-warm's 2 hours: nothing to refresh, said so.
					if (first === null) {
						await w.until(7300);
						assert.deepEqual(paid(w), [], label);
						assert.ok(
							w
								.traces()
								.some(
									(one: Any) =>
										one.event === "warm" &&
										/the cache lasts to the end of the 2 h limit/.test(one.reason ?? ""),
								),
							`${label}: ${JSON.stringify(w.traces())}`,
						);
						continue;
					}
					await w.until(first + 1);
					assert.deepEqual(
						paid(w)[0],
						[warm ? "refresh" : "summary", first],
						`${label}: ${JSON.stringify(paid(w))}`,
					);
				} finally {
					w.done();
				}
			}
		}
	}
});

test("adds null on a gateway route: no countdown, no refresh, no summary; the footer and /cache-keeper say why in plain words", async () => {
	for (const r of ADDS_ROUTES) {
		for (const warm of [true, false]) {
			const w = await replay({ ...r.c, adds: [null] }, warm);
			try {
				const label = `${r.name}, ${warm ? "keep-warm" : "compact before expiry"}`;
				const status = w.statuses.at(-1);
				assert.doesNotMatch(
					status,
					/left|cache warm|cache cold|\(in use\)/,
					`${label}: no countdown and no tier claimed: ${status}`,
				);
				assert.match(status, /cache lifetime unknown: the gateway may change it/, `${label}: ${status}`);
				if (warm)
					assert.match(status, /keep-warm: stopped \(the gateway may change the cache\)/, `${label}: ${status}`);
				const shown = await w.command();
				assert.ok(
					shown.includes(`cache: lifetime unknown (${REFUSED.addsUnknown}), so no countdown`),
					`${label}: ${shown}`,
				);
				if (warm)
					assert.ok(
						shown.includes(
							"sends none for this model and stops idle warming (the gateway says a payload rule set up for its account can change a request's cache settings",
						),
						`${label}: ${shown}`,
					);
				// Well past both lifetimes the request could have had.
				await w.until(warm ? 3700 : 1900);
				assert.deepEqual(paid(w), [], `${label}: nothing sent`);
				if (warm)
					assert.ok(
						w.traces().some((one: Any) => one.event === "warm" && one.reason === REFUSED.addsUnknown),
						`${label}: ${JSON.stringify(w.traces())}`,
					);
				// /compact by hand: the cached path's summary meets the gate, which refuses it (Codex's requests never reach it).
				w.ctx.compact();
				await w.compaction();
				assert.deepEqual(paid(w), [], `${label}: no summary`);
				if (r.sends)
					assert.equal(
						w.traces().findLast((one: Any) => one.event === "compact")?.reason,
						REFUSED.addsUnknown,
						`${label}: ${JSON.stringify(w.traces())}`,
					);
			} finally {
				w.done();
			}
		}
	}
});
// The provider's own report of the write (here Claude's whole prompt in the 1-hour cache) is not timed on either: Pi's own
// refreshes go through the same gateway rule, so the lifetime the cache gets from them is unknown too.
test("adds null with the answer's whole write in the 1-hour cache: still no countdown, nothing sent", async () => {
	for (const warm of [true, false]) {
		const w = await replay({ gateway: true, login: true, hour: true, adds: [null] }, warm);
		try {
			const label = warm ? "keep-warm" : "compact before expiry";
			assert.doesNotMatch(w.statuses.at(-1), /left|cache warm|\(in use\)/, `${label}: ${w.statuses.at(-1)}`);
			assert.match(w.statuses.at(-1), /cache lifetime unknown: the gateway may change it/);
			assert.ok(
				(await w.command()).includes(`cache: lifetime unknown (${REFUSED.addsUnknown}), so no countdown`),
				label,
			);
			await w.until(3700);
			assert.deepEqual(paid(w), [], `${label}: nothing sent`);
		} finally {
			w.done();
		}
	}
});

// The warming design (task C): the list pi-provimux 106 gives for a Claude login (its account row expected and named the
// login's entry) with what the gateway adds there. Pi asks the short tier. With the hour added (adds 1h), the request
// reaches Anthropic with the hour: the countdown runs on the hour, the refresh and the summary go out before it, and
// compacting before expiry does not skip with "the short tier the request asked for is declared 300 s". On usage credits
// (adds {}), the request's own 5 minutes. With adds null, unknown: no countdown and no paid action.
test("pi-provimux 106's list, a Claude login asking the short tier: adds 1h is timed on the hour, {} on 5 minutes, null on nothing", async () => {
	const DECLARED = /tier the request asked for is declared 300 s/;
	const cases: Array<{
		adds: Record<string, string>;
		hour: boolean;
		status: RegExp;
		refresh: number;
		summary: number;
	}> = [
		{
			adds: { "cache.retention": "1h" },
			hour: true,
			status: /^cache warm · 60m left · (.* · )?long 1h \(in use\)/,
			refresh: 3420,
			summary: 3580,
		},
		{
			adds: {},
			hour: false,
			status: /^cache warm · 5m left · (.* · )?short 5m \(in use\)/,
			refresh: 275,
			summary: 280,
		},
	];
	for (const k of cases) {
		for (const warm of [true, false]) {
			const label = `adds ${JSON.stringify(k.adds)}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay({ gateway: true, login: true, listed106: true, hour: k.hour, adds: [k.adds] }, warm);
			try {
				assert.match(w.statuses.at(-1), k.status, `${label}: ${w.statuses.at(-1)}`);
				assert.doesNotMatch(w.statuses.at(-1), /⚠/, `${label}: the login tried first answered`);
				assert.match(
					await w.command(),
					new RegExp(`cache: ${k.hour ? 60 : 5}m left \\(lifetime ${k.hour ? 60 : 5} min`),
					label,
				);
				const at = warm ? k.refresh : k.summary;
				await w.until(at + 1);
				assert.deepEqual(paid(w)[0], [warm ? "refresh" : "summary", at], `${label}: ${JSON.stringify(paid(w))}`);
				assert.ok(
					!w.traces().some((one: Any) => DECLARED.test(JSON.stringify(one))),
					`${label}: ${JSON.stringify(w.traces())}`,
				);
			} finally {
				w.done();
			}
		}
	}
	for (const warm of [true, false]) {
		const label = `adds null, ${warm ? "keep-warm" : "compact before expiry"}`;
		const w = await replay({ gateway: true, login: true, listed106: true, hour: true, adds: [null] }, warm);
		try {
			assert.match(w.statuses.at(-1), /cache lifetime unknown: the gateway may change it/, label);
			assert.doesNotMatch(w.statuses.at(-1), /left|cache warm|\(in use\)/, label);
			await w.until(3700);
			assert.deepEqual(paid(w), [], `${label}: nothing sent`);
		} finally {
			w.done();
		}
	}
});

// Fable 5.2 through Provimux on the Claude login (the review of pi-provimux's warming change): providers.dev publishes
// 3,300 s as the hour's lifetime to rely on for Pi with pi-provimux through Provimux (measured; Opus 5.5's is 3,600). The
// answer reports its whole write in the 1-hour cache: which cache was written, not how long to rely on it. One value,
// providers.dev's, everywhere: the countdown, keep-warm's refresh and compaction before expiry, none refused for it.
const FABLE_ID = "claude-fable-5-2";
// providers.dev's published Fable 5.2 rows (the API key's and the Claude login's): on the login, 3,600 s for its long
// tier direct, 3,300 s through Provimux (the lowest of its measurements with pi-provimux's client).
const FABLE_ROWS: Any[] = JSON.parse(readFileSync(new URL("./fixtures/fable-5-2.json", import.meta.url), "utf8"));
const fableLogin = FABLE_ROWS.find((one: Any) => one.ref === `claude-subscription/${FABLE_ID}`);
const withFable = [...dataset.summaries, ...FABLE_ROWS];
test("Fable 5.2 on the Claude login through Provimux (106's list, adds 1h): the countdown, the refresh and the summary all run on providers.dev's 3,300 s; Opus 5.5 on its 3,600 s", async () => {
	for (const r of [
		{ id: "claude-opus-5-5", s: 3600 },
		{ id: FABLE_ID, s: 3300 },
	]) {
		for (const warm of [true, false]) {
			const label = `${r.id}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay(
				{
					gateway: true,
					login: true,
					listed106: true,
					hour: true,
					adds: [{ "cache.retention": "1h" }],
					claudeId: r.id,
					summaries: withFable,
				},
				warm,
			);
			try {
				const minutes = r.s / 60;
				const status = w.statuses.at(-1);
				const shown = await w.command();
				assert.match(status, new RegExp(`^cache warm · ${minutes}m left · `), `${label}: ${status}`);
				assert.match(
					shown,
					new RegExp(
						`cache: ${minutes}m left \\(lifetime ${minutes} min, published by providers\\.dev: measured by providers\\.dev\\)`,
					),
					label,
				);
				assert.match(
					shown,
					new RegExp(
						`model data from providers\\.dev: claude-subscription/${r.id}: [^;]*cache ${r.s === 3600 ? "1 h" : `${minutes} min`}, `,
					),
					label,
				);
				// The request states no lifetime and its answer wrote the 1-hour cache: no warning about what was sent.
				assert.doesNotMatch(status, /⚠/, `${label}: ${status}`);
				// Keep-warm refreshes 5% of the lifetime before it ends (180 s of the hour, 165 s of 3,300 s); a summary 20 s before.
				const at = warm ? r.s - Math.floor(r.s * 0.05) : r.s - 20;
				await w.until(at + 1);
				assert.deepEqual(
					paid(w)[0],
					[warm ? "refresh" : "summary", at],
					`${label}: ${JSON.stringify(paid(w))} ${JSON.stringify(w.traces().filter((one: Any) => one.reason))}`,
				);
				assert.ok(
					!w.traces().some((one: Any) => /is declared \d+ s/.test(one.reason ?? "")),
					`${label}: nothing refused for the two numbers`,
				);
			} finally {
				w.done();
			}
		}
	}
});

// The cases 0.12.2 leaves exactly as 0.12.1 has them, for 0.13: these tests pin today's behaviour, so that 0.13 changes
// them knowingly. Through Provimux, pi-provimux 105.0.13's list: the Claude login's account row adds the hour.
const VIA_PROVIMUX: Case = { gateway: true, login: true, listed106: true, adds: [{ "cache.retention": "1h" }] };
const modelsOnDisk = () => JSON.parse(readFileSync(R.readingsCachePath(dir), "utf8"));
const fableNoLong = (() => {
	const one = structuredClone(fableLogin);
	one.safe.cache_long = { value: null, source: null, date: null, unknown_reason: "not measured" };
	one.cache_lifetime.lifetimes = one.cache_lifetime.lifetimes.filter((item: Any) => item.retention_profile !== "long");
	return one;
})();

// For 0.13: a request that itself asks the hour (Pi's long retention, `ttl: "1h"`). As in 0.12.1, a stated lifetime that
// differs from providers.dev's is left to Pi: direct on the Claude login Fable 5.2 is published at the hour, so it is kept
// warm at 3,420 s; through Provimux at 3,300 s, so keep-warm is Pi's (`lifetime differs from the data`, `⚠ sent 1h`).
// Compacting before expiry reads the answer's whole 1-hour write on the published value (3,280 s through Provimux; 0.12.1
// sent none there, refusing on the two numbers). No lifetime published for the long tier: the stated hour, as in 0.12.1.
test("for 0.13: Fable 5.2 with the request asking the hour (ttl 1h) is as in 0.12.1: kept warm direct on its published hour, Pi's through Provimux; no long lifetime published, the stated hour; adds unknown, nothing", async () => {
	const cases: Array<
		[string, Case, { minutes: number; warm: Array<[string, number]>; summary: Array<[string, number]> }]
	> = [
		[
			"direct",
			{ login: true, summaries: withFable },
			{ minutes: 60, warm: [["refresh", 3420]], summary: [["summary", 3580]] },
		],
		["Provimux", { ...VIA_PROVIMUX, summaries: withFable }, { minutes: 55, warm: [], summary: [["summary", 3280]] }],
		[
			"direct, no long lifetime published",
			{ login: true, summaries: [...dataset.summaries, fableNoLong] },
			{ minutes: 60, warm: [], summary: [] },
		],
		[
			"Provimux, no long lifetime published",
			{ ...VIA_PROVIMUX, summaries: [...dataset.summaries, fableNoLong] },
			{ minutes: 60, warm: [], summary: [] },
		],
		// `adds: null` fails closed unconditionally even with explicit `ttl: "1h"`.
		[
			"Provimux, adds unknown",
			{ ...VIA_PROVIMUX, adds: [null], summaries: withFable },
			{ minutes: 0, warm: [], summary: [] },
		],
	];
	for (const [via, route, k] of cases) {
		for (const warm of [true, false]) {
			const label = `${via}, ${warm ? "keep-warm" : "compact before expiry"}`;
			const w = await replay({ ...route, hour: true, ret: "long", claudeId: FABLE_ID }, warm);
			try {
				const status = w.statuses.at(-1);
				const safetyDeclinedWarm = warm && k.warm.length === 0;
				if (k.minutes === 0)
					assert.match(status, /cache lifetime unknown: the gateway may change it/, `${label}: ${status}`);
				else if (safetyDeclinedWarm) {
					assert.doesNotMatch(status, /^cache warm|left/, `${label}: ${status}`);
					assert.match(status, /keep-warm: stopped \(/, `${label}: ${status}`);
				} else assert.match(status, new RegExp(`^cache warm · ${k.minutes}m left · `), `${label}: ${status}`);
				if (via === "Provimux") {
					assert.match(status, / · ⚠ sent 1h · /, `${label}: ${status}`);
					if (warm)
						assert.match(
							await w.command(),
							/warming is stopped for this idle period \(Pi's own warming is told to stop\): the request's cache lifetime does not match the model data/,
							label,
						);
				}
				await w.until(3601);
				assert.deepEqual(paid(w), warm ? k.warm : k.summary, label);
			} finally {
				w.done();
			}
		}
	}
});

// The review's case on the gateway-added path: an answer whose whole write went into the 5-minute cache (a login on usage
// credits), which Pi records as 0 in the hour part. No refresh and no summary, as in 0.12.1: the hour is not confirmed.
test("Fable 5.2 through Provimux with the hour the gateway adds, an answer whose whole write went into the 5-minute cache: no refresh and no summary", async () => {
	const fiveMinuteWrite = { read: 0, write: PROMPT, oneHour: 0 };
	for (const warm of [true, false]) {
		const label = warm ? "keep-warm" : "compact before expiry";
		const w = await replay(
			{
				...VIA_PROVIMUX,
				claudeId: FABLE_ID,
				summaries: withFable,
				send: { legs: 1 },
				answerServes: () => fiveMinuteWrite,
				refreshServes: fiveMinuteWrite,
			},
			warm,
		);
		try {
			if (warm) {
				assert.match(
					w.statuses.at(-1),
					/keep-warm: stopped \(route's lifetime unconfirmed\)/,
					`${label}: ${w.statuses.at(-1)}`,
				);
				assert.doesNotMatch(w.statuses.at(-1), /^cache warm|left/, `${label}: ${w.statuses.at(-1)}`);
			}
			await w.until(3601);
			assert.deepEqual(paid(w), [], `${label}: ${JSON.stringify(paid(w))}`);
		} finally {
			w.done();
		}
	}
});

// When the gateway changes what it adds on the account while Pi is idle, warming stops immediately.
test("the account's addition changes while idle (adds 1h becomes nothing, or 5m under a stated hour): warming stops (0 refreshes)", async () => {
	const cases: Array<{
		label: string;
		id: string;
		ret: "short" | "long";
		adds: Record<string, string>;
	}> = [
		{ label: "Fable 5.2, adds 1h, then nothing", id: FABLE_ID, ret: "short", adds: {} },
		{
			label: "Opus 5.5, ttl 1h and adds 1h, then adds 5m",
			id: "claude-opus-5-5",
			ret: "long",
			adds: { "cache.retention": "5m" },
		},
	];
	for (const k of cases) {
		const w = await replay(
			{
				...VIA_PROVIMUX,
				hour: true,
				ret: k.ret,
				claudeId: k.id,
				summaries: withFable,
				refreshServes: { read: PROMPT - 100, write: 100, oneHour: 0 },
			},
			true,
		);
		try {
			assert.match(w.statuses.at(-1), /keep-warm 2h until/, `${k.label}: ${w.statuses.at(-1)}`);
			await w.until(100);
			w.routes({
				provider: "provimux",
				models: {
					[k.id]: {
						accounts: [
							{
								account: "a.aaaaaaaaaaaaaaaaaaaa",
								priority: 1,
								subscription: true,
								answered: [`claude-subscription/${k.id}`],
								expected: `claude-subscription/${k.id}`,
								adds: k.adds,
							},
						],
					},
				},
			});
			await w.until(7000);
			assert.deepEqual(paid(w), [], k.label);
		} finally {
			w.done();
		}
	}
});

// pi-provimux takes its gateway's shorter 3,300 s (its own refresh, or another window's) for a period that started on
// 3,600 s. The live check reads the gateway's readings through the bridge, sees the shorter lifetime and stops
// keep-warm (0 refreshes); /cache-keeper names the gateway's dataset now read.
test("a shorter lifetime the gateway's readings take while idle (3,600 s, then 3,300 s): keep-warm stops", async () => {
	const hour = structuredClone(fableLogin);
	for (const item of hour.cache_lifetime.lifetimes)
		if (item.retention_profile === "long" && item.client === "agent+cliproxyapi") item.lifetime_s = 3600;
	for (const warm of [true, false]) {
		const label = warm ? "keep-warm" : "compact before expiry";
		const w = await replay(
			{
				...VIA_PROVIMUX,
				adds: [{ "cache.retention": "1h" }],
				hour: true,
				claudeId: FABLE_ID,
				summaries: [...dataset.summaries, ...FABLE_ROWS.filter((one: Any) => one.ref !== fableLogin.ref), hour],
			},
			warm,
		);
		try {
			assert.match(w.statuses.at(-1), /^cache warm · 60m left · /, `${label}: ${w.statuses.at(-1)}`);
			await w.until(60);
			const disk = modelsOnDisk();
			disk.providers["claude-subscription"].body.data.readings = disk.providers[
				"claude-subscription"
			].body.data.readings.map((one: Any) => (one.model === FABLE_ID ? wireOf(toFixtureReading(fableLogin)) : one));
			disk.snapshot.dataset_version = "with-3300";
			disk.meta.body.dataset_version = "with-3300";
			for (const shard of Object.values(disk.providers) as Any[]) shard.body.meta.dataset_version = "with-3300";
			w.gatewayReadings(disk);
			await w.until(62);
			assert.match(await w.command(), /dataset with-330, read through the Provimux gateway/, label);
			await w.until(7000);
			assert.deepEqual(paid(w), warm ? [] : [["summary", 3280]], label);
		} finally {
			w.done();
		}
	}
});

// Both at once, or one after the other, while Pi is idle: `adds` drifts AND the gateway's readings take a shorter 3,300 s.
// `adds` drift invalidates the period so neither refresh nor compaction leaves.
test("an account addition drift and a shorter lifetime the gateway's readings take while idle stop warming and compaction", async () => {
	const hour = structuredClone(fableLogin);
	for (const item of hour.cache_lifetime.lifetimes)
		if (item.retention_profile === "long" && item.client === "agent+cliproxyapi") item.lifetime_s = 3600;
	for (const mode of ["one after the other", "both at once"]) {
		const w = await replay(
			{
				...VIA_PROVIMUX,
				adds: [{ "cache.retention": "1h" }],
				hour: true,
				claudeId: FABLE_ID,
				settings: { compactBeforeExpiry: true, keepWarmMinutes: 30 },
				refreshServes: { read: PROMPT - 100, write: 100, oneHour: 0 },
				summaries: [...dataset.summaries, ...FABLE_ROWS.filter((one: Any) => one.ref !== fableLogin.ref), hour],
			},
			true,
		);
		try {
			assert.match(w.statuses.at(-1), /^cache warm · 60m left · /, `${mode}: ${w.statuses.at(-1)}`);
			await w.until(60);
			w.routes({
				provider: "provimux",
				models: {
					[FABLE_ID]: {
						accounts: [
							{
								account: "a.aaaaaaaaaaaaaaaaaaaa",
								priority: 1,
								subscription: true,
								answered: [`claude-subscription/${FABLE_ID}`],
								expected: `claude-subscription/${FABLE_ID}`,
								adds: {},
							},
						],
					},
				},
			});
			if (mode === "one after the other") await w.until(91);
			const disk = modelsOnDisk();
			disk.providers["claude-subscription"].body.data.readings = disk.providers[
				"claude-subscription"
			].body.data.readings.map((one: Any) => (one.model === FABLE_ID ? wireOf(toFixtureReading(fableLogin)) : one));
			disk.snapshot.dataset_version = "with-3300";
			disk.meta.body.dataset_version = "with-3300";
			for (const shard of Object.values(disk.providers) as Any[]) shard.body.meta.dataset_version = "with-3300";
			w.gatewayReadings(disk);
			await w.until(100);
			assert.match(await w.command(), /dataset with-330, read through the Provimux gateway/, mode);
			await w.until(7600);
			assert.deepEqual(paid(w), [], mode);
		} finally {
			w.done();
		}
	}
});
