import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
	FIVE_MINUTE_SLICE,
	HOUR,
	WITH_WRITE,
	allTraces,
	clock,
	clockText,
	dir,
	fresh,
	harness,
	online,
	storeForModels,
	writeStore,
} from "./keep-warm-harness.ts";
import { lastFooter, refreshesOf, saveStamped, STATED_HOUR, withCompaction, withRetention } from "./keep-warm-cases.ts";

// A session on a model whose cache lifetimes providers.dev publishes from one source: measured (Tier 1), stated by
// providers.dev or the provider's docs (Tier 2), or imported from models.dev or pi.dev (Tier 3, nobody checked it). The
// source is shown, never a reason: the extension keeps the cache warm and compacts before expiry alike on every one.

const SOURCES = ["measured", "providers.dev", "provider-docs", "models.dev", "pi.dev"] as const;
const IMPORTED: ReadonlySet<string> = new Set(["models.dev", "pi.dev"]);

test("keep-warm on every lifetime source, paid per use: the footer marks an imported one, and every source is kept warm alike", async (t) => {
	const sent: Record<string, number[]> = {};
	for (const source of SOURCES) {
		clock();
		t.after(() => mock.timers.reset());
		online(t);
		withRetention(t, undefined);
		fresh();
		saveStamped({ promptCache: { short: 300, long: 3600 } }, source);
		const h = harness({
			ui: true,
			cost: WITH_WRITE,
			model: { promptCache: { short: 300, long: 3600 } },
			sent: STATED_HOUR,
			answer: { cacheWrite: 1, cacheWrite1h: 1 },
		});
		h.emit("agent_settled");
		const mark = IMPORTED.has(source) ? ", imported" : "";
		const short = IMPORTED.has(source) ? " (imported)" : "";
		assert.equal(
			lastFooter(h),
			`cache warm · 60m left · keep-warm 2h until ${clockText(Date.now() + 2 * HOUR)}, 0 of 11 refreshes · long 1h (in use${mark}) · short 5m${short} · sent 1h (retention short) · api $3/$15 per M`,
			source,
		);
		const status = await h.command("cache-keeper");
		if (IMPORTED.has(source))
			assert.match(status, new RegExp(`cache 1 h \\(imported from ${source.replace(".", "\\.")}, not checked\\)`));
		else assert.doesNotMatch(status, /imported/, source);
		assert.doesNotMatch(status, /imported lifetime/, `${source}: no refusal names the source`);
		await h.idle(90 * 60_000);
		sent[source] = refreshesOf(h).map((r) => r.at);
		assert.ok(sent[source]!.length > 0, `${source}: refreshes sent`);
		mock.timers.reset();
	}
	for (const source of SOURCES)
		assert.deepEqual(sent[source], sent.measured, `${source}: the same refreshes, at the same times`);
});

// Pi's compaction stood in for (keep-warm-cases.ts's `withCompaction`). A 5-minute lifetime from each source, keep-warm
// off and on: the same POSTs at the same times.
test("every lifetime source, keep-warm off and on: the same refreshes and the same cached summary before expiry, at the same times", async (t) => {
	t.after(() => mock.timers.reset());
	const runs: Record<string, { refreshes: number[]; summaries: number[]; outcome: string | undefined }> = {};
	for (const keepWarmMinutes of [0, 10]) {
		for (const source of SOURCES) {
			clock();
			fresh({ keepWarmMinutes, minContextTokens: 100_000 });
			saveStamped({ promptCache: { short: 300, long: 300 } }, source);
			const { h, summaries, compaction } = withCompaction({
				ui: true,
				lifetime: 300,
				cost: WITH_WRITE,
				answer: FIVE_MINUTE_SLICE,
			});
			h.emit("agent_settled");
			await h.idle(HOUR);
			await compaction();
			const record = allTraces().find((r) => r.event === "compact");
			runs[`${keepWarmMinutes}/${source}`] = {
				refreshes: refreshesOf(h).map((r) => r.at),
				summaries: summaries.map((one) => one.at),
				outcome: record?.outcome,
			};
			mock.timers.reset();
		}
	}
	// Keep-warm off: the summary leaves 19 s before the 5 minutes end, from the still-warm cache.
	assert.deepEqual(runs["0/measured"], { refreshes: [], summaries: [281_000], outcome: "cached" });
	// Keep-warm on for 10 minutes: a refresh 24 s before each expiry within the period, then the summary 19 s before the
	// last refresh's cache expires.
	const on = { refreshes: [276_000, 551_000], summaries: [831_000], outcome: "cached" };
	assert.deepEqual(runs["10/measured"], on);
	for (const source of SOURCES) {
		assert.deepEqual(runs[`0/${source}`], runs["0/measured"], `${source}, keep-warm off`);
		assert.deepEqual(runs[`10/${source}`], on, `${source}, keep-warm on`);
	}
});
