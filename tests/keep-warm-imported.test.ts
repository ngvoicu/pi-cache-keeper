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
import { lastFooter, refreshesOf, STATED_HOUR, withRetention } from "./keep-warm-cases.ts";

const { REFUSED } = await import("../dispatch.ts");

// A session on a model whose cache lifetimes providers.dev publishes from one source: imported from models.dev (Tier 3,
// nobody checked it) or measured (Tier 1). The extension shows the lifetime and its countdown either way, keeps the cache
// warm at a price only on the measured one, and compacts before expiry on both.

const MODEL = {
	provider: "provimux",
	id: "sub/claude",
	api: "anthropic-messages",
	contextWindow: 1_000_000,
	maxTokens: 64_000,
	cost: WITH_WRITE,
};

/** providers.dev's values for the model, every cache profile's lifetime stamped with `source`. */
function saveStamped(promptCache: { short: number; long: number }, source: string) {
	const disk = storeForModels([{ ...MODEL, promptCache }]);
	for (const shard of Object.values(disk.providers)) {
		for (const reading of shard.body.data.readings) {
			for (const profile of Object.values(reading.cache.profiles)) {
				Object.assign(profile, { stamp: { source, date: "2026-12-08" } });
			}
		}
	}
	writeStore(dir, disk);
}

test("an imported lifetime, paid per use: the footer marks it, the extension leaves keep-warm to Pi and sends no refresh; a measured one is kept warm", async (t) => {
	const cases: Array<[string, string, (until: string) => string]> = [
		[
			"models.dev",
			"imported",
			() =>
				"cache warm · 60m left · keep-warm: Pi's (imported lifetime) · long 1h (in use, imported) · short 5m (imported) · sent 1h (retention short) · api $3/$15 per M",
		],
		[
			"measured",
			"measured",
			(until) =>
				`cache warm · 60m left · keep-warm 2h until ${until}, 0 of 11 refreshes · long 1h (in use) · short 5m · sent 1h (retention short) · api $3/$15 per M`,
		],
	];
	for (const [source, label, footer] of cases) {
		clock();
		t.after(() => mock.timers.reset());
		online(t);
		withRetention(t, undefined);
		fresh();
		saveStamped({ short: 300, long: 3600 }, source);
		const h = harness({
			ui: true,
			cost: WITH_WRITE,
			model: { promptCache: { short: 300, long: 3600 } },
			sent: STATED_HOUR,
			answer: { cacheWrite: 1, cacheWrite1h: 1 },
		});
		h.emit("agent_settled");
		assert.equal(lastFooter(h), footer(clockText(Date.now() + 2 * HOUR)), label);
		const status = await h.command("cache-keeper");
		if (source === "models.dev") {
			assert.match(status, /cache 1 h \(imported from models\.dev, not checked\)/, label);
			assert.ok(status.includes(REFUSED.importedLifetime), `${label}: /cache-keeper says why`);
		} else assert.doesNotMatch(status, /imported/, label);
		await h.idle(90 * 60_000);
		assert.equal(refreshesOf(h).length > 0, source === "measured", `${label}: refreshes sent`);
		mock.timers.reset();
	}
});

// Pi's compaction stood in for, as in keep-warm-compaction.test.ts: the extension's session_before_compact handler called
// as Pi calls it. Keep-warm is on (2 hours): the period's refresh is refused, and that refusal halts nothing.
test("an imported lifetime with keep-warm on: no refresh is sent, and compacting before expiry still sends its cached summary", async (t) => {
	t.after(() => mock.timers.reset());
	for (const source of ["models.dev", "pi.dev"]) {
		clock();
		fresh({ keepWarmMinutes: 120, minContextTokens: 100_000 });
		saveStamped({ short: 300, long: 300 }, source);
		const summaries: number[] = [];
		let compaction: Promise<unknown> | undefined;
		const h = harness({
			ui: true,
			lifetime: 300,
			cost: WITH_WRITE,
			answer: FIVE_MINUTE_SLICE,
			stream: (o) => ({
				result: async () => {
					const summary = (o as { maxTokens?: number }).maxTokens !== 1;
					await (o as { onPayload: (p: unknown) => unknown }).onPayload({
						...h.sent,
						messages: [...h.sent.messages, { role: "user", content: "Summarize." }],
					});
					if (summary) summaries.push(Date.now());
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
		h.emit("agent_settled");
		assert.match(lastFooter(h) ?? "", /^cache warm · 5m left · keep-warm: Pi's \(imported lifetime\) · /, source);
		await h.idle(HOUR);
		assert.equal(refreshesOf(h).length, 0, `${source}: no refresh sent`);
		assert.equal(h.state.compacts, 1, `${source}: compaction before expiry started`);
		await compaction;
		assert.deepEqual(summaries, [281_000], `${source}: the summary left while the cache was warm`);
		const record = allTraces().find((r) => r.event === "compact");
		assert.equal(record.outcome, "cached", source);
		mock.timers.reset();
	}
});
