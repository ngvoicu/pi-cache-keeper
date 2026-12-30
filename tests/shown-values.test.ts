import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheState, expiryEvidence, latestWrite } from "../src/cache-state.ts";
import { agrees, FIVE_MINUTES_MS, ONE_HOUR_MS, written, writtenMs } from "../src/lifetime-evidence.ts";
import * as R from "../readings/index.ts";
import { bindRuntimeRetention, streamRetentionOverride } from "../src/retention.ts";
import { publishedOverride } from "../src/published-override.ts";
import { CLIENT_PATH, longGains, longOption, piRoute, shownValues, valuedModel, type Route } from "../src/shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

const AT = "2026-12-01T12:00:00.000Z";

test("publishedOverride omits cost and tiers when cache_read or cache_write is null", () => {
	const ember = summary("meta/muse-ember-1.0", {
		window: 131_072,
		maxOutput: 16_384,
		textRates: [{ when: {}, value: { input: 1.0, output: 3.0, cache_read: null, cache_write: {} } }],
	});
	const partialTier = summary("anthropic/partial-tier", {
		window: 1_000_000,
		maxOutput: 64_000,
		textRates: [
			{ when: { context_tokens_gt: 200_000 }, value: { input: 6, output: 30, cache_read: null, cache_write: {} } },
			{ when: {}, value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "*": 3.75 } } },
		],
	});
	const cat = catalogOf([ember, partialTier]);
	const emberOv = publishedOverride(cat, piRoute({ provider: "meta", id: "muse-ember-1.0" }, false), AT);
	assert.equal(emberOv.cost, undefined);
	assert.equal(emberOv.contextWindow, 131_072);

	const tierOv = publishedOverride(cat, piRoute({ provider: "anthropic", id: "partial-tier" }, false), AT);
	assert.deepEqual(tierOv.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
	assert.equal(tierOv.cost?.tiers, undefined);
});

test("long-must-gain blocks null and shorter long lifetimes", () => {
	// Real examples.json muse-ember-1.0 has null rely_on_s on both profiles -> longOption must be null!
	const rawEx = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")) as {
		contract_version: 3;
		dataset_version: string;
		generated_at: string;
		directory: R.Meta["directory"];
		providers: R.ProviderReadings[];
	};
	const exCat = R.createReadingsCatalog(
		{
			contract_version: rawEx.contract_version,
			dataset_version: rawEx.dataset_version,
			generated_at: rawEx.generated_at,
			directory: rawEx.directory,
		},
		rawEx.providers,
		true,
	);
	const emberRoute = piRoute({ provider: "meta", id: "muse-ember-1.0" }, false);
	assert.equal(longOption(exCat, emberRoute, "openai-responses"), null);
	assert.equal(publishedOverride(exCat, emberRoute, exCat.snapshot!.generated_at).promptCache?.long, undefined);

	// Synthetic muse-spark-1.3 where long (300s) < short (450s) -> longGains false, longOption null, omitted from valuedModel & publishedOverride.
	const inverted = summary("openai/muse-spark-1.3", {
		short: 450,
		long: 300,
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
	});
	const equal = summary("openai/equal-ttl", {
		short: 3600,
		long: 3600,
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
	});
	const cat = catalogOf([inverted, equal]);
	assert.equal(longGains({ short: 450, long: 300 }), false);
	assert.equal(longGains({ short: 3600, long: 3600 }), false);
	assert.equal(longGains({ short: null, long: 3600 }), false);
	assert.equal(longGains({ short: 300, long: 3600 }), true);

	const invRoute = piRoute({ provider: "openai", id: "muse-spark-1.3" }, false);
	assert.equal(longOption(cat, invRoute, "openai-responses"), null);
	assert.deepEqual(publishedOverride(cat, invRoute, AT, "openai-responses").promptCache, { short: 450 });
	const vm = valuedModel(
		{
			contextWindow: 0,
			maxTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			promptCache: undefined as { short?: number; long?: number } | undefined,
		},
		shownValues(cat, invRoute, { input_tokens: 0, lifetime: null, service_tier: null, at: AT }),
		{ short: 450, long: 300 },
	);
	assert.deepEqual(vm.promptCache, { short: 450 });

	// streamRetentionOverride & bindRuntimeRetention honor allowLong=false / model-aware callback.
	assert.equal(streamRetentionOverride("long", false), undefined);
	const seenOpts: Array<Record<string, unknown> | undefined> = [];
	const registry = {
		runtime: {
			streamSimple: (_m: unknown, _c: unknown, o?: Record<string, unknown>) => {
				seenOpts.push(o);
				return {};
			},
		},
	};
	const unbind = bindRuntimeRetention(
		registry,
		"i1",
		() => "s1",
		(m) => ((m as { id?: string })?.id === "muse-spark-1.3" ? "short" : "long"),
	);
	registry.runtime.streamSimple({ provider: "openai", id: "muse-spark-1.3" }, {}, { sessionId: "s1" });
	registry.runtime.streamSimple({ provider: "anthropic", id: "claude-opus" }, {}, { sessionId: "s1" });
	unbind();
	assert.equal(seenOpts[0]?.cacheRetention, undefined);
	assert.equal(seenOpts[1]?.cacheRetention, "long");
});

test("receipt.write_tokens 5m-only yields 'five'", () => {
	// Protocol-3 receipt.write_tokens: 5m > 0 && 1h === 0 -> "five" (downgrade detected!).
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }), "no breakdown");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 1000, "1h": 0 } }), "five");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 400, "1h": 600 } }), "both");
	// Synthesized write_tokens["1h"] is NEVER trusted when raw wire usage.cacheWrite1h is 0; wire cacheWrite1h proves "hour".
	assert.equal(
		written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 0, "1h": 1000 } }),
		"no breakdown",
	);
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 1000 }, { write_tokens: { "5m": 0, "1h": 1000 } }), "hour");
	assert.equal(writtenMs("five"), FIVE_MINUTES_MS);

	const v = agrees(
		{ ms: ONE_HOUR_MS, stated: true, confirm: false },
		{ reports: [{ from: "answer", written: "five" }], routeMs: ONE_HOUR_MS },
		true,
	);
	assert.equal(v.agrees, false);
	if (!v.agrees) assert.equal(v.why, "write");

	const ts = Date.parse(AT);
	const model = {
		provider: "provimux",
		id: "claude-fable-5-2",
		api: "anthropic-messages",
		promptCache: { short: 300, long: 3600 },
	} as Model<Api>;
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: AT,
			message: {
				role: "assistant",
				provider: "provimux",
				model: "claude-fable-5-2",
				api: "anthropic-messages",
				content: [{ type: "text", text: "ok" }],
				timestamp: ts,
				stopReason: "stop",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 2000,
					cacheWrite1h: 0,
					totalTokens: 2015,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		} as unknown as SessionEntry,
	];
	const rec = { at: ts, receipt: { write_tokens: { "5m": 2000, "1h": 0 } } };
	assert.equal(latestWrite(entries, model, rec), "five");
	assert.equal(cacheState(model, entries, undefined, false, "long", "long", rec).lifetime?.ms, FIVE_MINUTES_MS);
	const against = expiryEvidence(model, entries, "long", undefined, rec);
	assert.match(against ?? "", /5-minute cache/);
});

test("shownValues carries the hit rate inside the lifetime and the counted checks it rests on, null when unpublished", () => {
	// The counted checks of every client, and of the gateway's own client through it.
	const counts = { hits: 28, checks: 52 };
	const measured = summary("acme/measured", {
		short: 1800,
		retention: null,
		rate: { short: 0.83 },
		checks: { short: counts },
	});
	const own = summary("acme/own", {
		short: 1800,
		retention: null,
		rate: { short: 0.83 },
		checks: { short: counts },
		lifetimes: [{ retention_profile: "short", client: CLIENT_PATH, lifetime_s: 0, hits: 3, checks: 10 }],
	});
	const bare = summary("acme/bare", { short: 1800, retention: null });
	const cat = catalogOf([measured, own, bare]);
	const at = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };
	const through = (ref: string): Route => ({
		kind: "provimux",
		model: "m",
		accounts: [{ access: "key", answered: [ref], expected: null, adds: {} }],
	});
	const direct = shownValues(cat, piRoute({ provider: "acme", id: "measured" }, false), at);
	assert.equal(direct.lifetime_s, 1800);
	assert.equal(direct.hit_rate_inside, 0.83);
	assert.deepEqual(direct.lifetime_checks, { hits: 28, checks: 52 });
	// The gateway's own measured figure: no rate, and only its own checks.
	const gateway = shownValues(cat, through("acme/own"), at);
	assert.equal(gateway.lifetime_s, 0);
	assert.equal(gateway.hit_rate_inside, null);
	assert.deepEqual(gateway.lifetime_checks, { hits: 3, checks: 10 });
	const unpublished = shownValues(cat, through("acme/bare"), at);
	assert.equal(unpublished.lifetime_s, 1800);
	assert.equal(unpublished.hit_rate_inside, null);
	assert.equal(unpublished.lifetime_checks, null);
	const unknown = shownValues(cat, piRoute({ provider: "acme", id: "missing" }, false), at);
	assert.equal(unknown.hit_rate_inside, null);
	assert.equal(unknown.lifetime_checks, null);
});
