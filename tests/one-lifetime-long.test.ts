// A 30-minute conversation that starts with the system prompt, under the default `cacheRetention: "long"`: Pi's long
// tier states `prompt_cache_options.ttl: "30m"` and the 12-hour shared prefix is not added beside it
// (cached-request.ts `withSharedPrefixCache`), so the request keeps one lifetime and keep-warm, cached compaction and
// compacting before expiry all stay with this extension. Through the real extension and Pi's real Responses adapter,
// on providers.dev's published values for each id: the two healthcare ids on OpenAI's API, whose switches D6 writes
// (published-override.ts), and GPT-6.3 Astra through Provimux, where pi-provimux turns
// `supportsMidConvoSystemMessages` off (the dataset does not state `system_updates` for it).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { publishedOverride } from "../published-override.ts";
import { piRoute } from "../shown.ts";
import { catalogOf, type FixtureReading, OPENAI_RETENTION, store, summary, writeStore } from "./data-fixture.ts";
import { MODELS, adapterPayload, noNetwork, systemAndUser, viaRealAdapter, withRetention } from "./keep-warm-cases.ts";
import { HOUR, PMX_ACCOUNT, clock, dir, fresh, harness, useGateway } from "./keep-warm-harness.ts";

type Rates = { above?: number; input: number; output: number; read: number; write?: { "30m": number; "12h": number } };

/** An OpenAI entry as providers.dev publishes it: 30 minutes and 12 hours on Responses, its standard prices. */
const published = (ref: string, rates: Rates[]): FixtureReading =>
	summary(ref, {
		window: 922_000,
		maxOutput: 128_000,
		short: 1800,
		long: 43_200,
		retention: OPENAI_RETENTION,
		textRates: rates.map(({ above, input, output, read, write }) => ({
			when: above ? { context_tokens_gt: above } : {},
			value: { input, output, cache_read: read, ...(write ? { cache_write: write } : {}) },
		})),
	});

/** Pi's long-tier request: the conversation's 30 minutes stated, the system prompt first. */
async function longTurn(model: { api: string }) {
	const sent = await adapterPayload(model, { maxTokens: 8192, cacheRetention: "long" }, systemAndUser);
	assert.deepEqual(sent.prompt_cache_options, { ttl: "30m" }, "Pi's long tier states 30 minutes");
	const [first] = sent.input as { role: string; content: unknown }[];
	assert.deepEqual(first, { role: "developer", content: "You are pi." }, "the system prompt is first");
	return sent;
}

/** Idle past the cache's 30 minutes: what /cache-keeper read as Pi went idle, the refreshes and the compactions. */
async function idlePeriod(h: ReturnType<typeof harness>) {
	h.emit("agent_settled");
	const decided = h.decide();
	const shown = await h.command("cache-keeper");
	await h.idle(HOUR);
	return { decided, shown, refreshes: h.warms, compacts: h.state.compacts };
}

const NOT_MIXED = /more than one cache lifetime|several cache lifetimes|sent 30m \+ 12h/;

test("a 30-minute system-first turn on a healthcare id whose switches D6 writes keeps one lifetime: cached compaction and compacting before expiry stay with this extension, and keep-warm is Pi's only for want of a write price", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const ids = {
		"gpt-6-astra-healthcare": [
			{ above: 272_000, input: 20, output: 75, read: 2 },
			{ input: 10, output: 50, read: 1 },
		],
		"gpt-6.1-sol-healthcare": [
			{ above: 272_000, input: 4, output: 15, read: 0.2 },
			{ input: 2, output: 10, read: 0.1 },
		],
	};
	for (const [id, rates] of Object.entries(ids)) {
		const reading = published(`openai/${id}`, rates);
		const route = piRoute({ provider: "openai", id }, false);
		const switches = publishedOverride(catalogOf([reading]), route, new Date().toISOString(), "openai-responses");
		const real = MODELS.openai[id];
		const model = { ...real, compat: { ...real.compat, ...switches.compat } };
		const sent = await longTurn(model);
		clock();
		fresh({ keepWarmMinutes: 120, compactBeforeExpiry: true, minContextTokens: 100_000 });
		const piProviders = { openai: { apiKey: ["openai"], login: ["openai-login"] } };
		writeStore(dir, store([reading], { piProviders }));
		const h = harness({ model, sent, stream: viaRealAdapter(model) });
		const { decided, shown, refreshes, compacts } = await idlePeriod(h);
		assert.doesNotMatch(shown, NOT_MIXED, id);
		assert.match(shown, /\nnext compaction: from the cache, as far as can be told now;/, id);
		assert.match(
			shown,
			new RegExp(`\\ncompact before expiry: on, from 100k tokens of context \\(armed on openai/${id};`),
			id,
		);
		// providers.dev publishes no write price for these two: what a refresh or a miss costs is unknown.
		assert.equal(decided, undefined, id);
		assert.match(shown, /this session is left to Pi's own warming: providers\.dev publishes no complete price/, id);
		assert.equal(refreshes.length, 0, id);
		assert.equal(compacts, 1, `${id}: compacted 20 s before the 30 minutes ran out`);
	}
});

test("a 30-minute system-first turn on Provimux GPT-6.3 Astra (supportsMidConvoSystemMessages off) keeps one lifetime: kept warm by this extension, compacted from the cache, and before expiry once warming ends", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const id = "gpt-6.3-astra";
	const ref = `openai/${id}`;
	// As pi-provimux registers it: with its tools-first switch, but no developer messages after the first turn.
	const model = {
		provider: "provimux",
		id,
		api: "openai-responses",
		baseUrl: "http://127.0.0.1:19002/v1",
		reasoning: true,
		input: ["text"],
		contextWindow: 922_000,
		maxTokens: 128_000,
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		compat: {
			supportsAdditionalTools: true,
			supportsMidConvoSystemMessages: false,
			supportsExplicitPromptCacheMode: true,
			supportsLongCacheRetention: true,
		},
	};
	const sent = await longTurn(model);
	clock();
	fresh({ keepWarmMinutes: 120, compactBeforeExpiry: true, minContextTokens: 100_000 });
	const forecast = {
		gateway_protocol: 3 as const,
		account: PMX_ACCOUNT,
		model: id,
		answered: [ref as never],
		expected: ref as never,
		adds: {},
		billing_mode: "per_use",
	};
	useGateway(t, {
		readings: [
			published(ref, [
				{ above: 272_000, input: 16, output: 60, read: 0.8, write: { "30m": 20, "12h": 40 } },
				{ input: 8, output: 40, read: 0.4, write: { "30m": 10, "12h": 20 } },
			]),
		],
		keeperPinSupported: true,
		keeperPinFormats: ["messages", "responses"],
		report: {
			provider: "provimux",
			model: id,
			upstreams: [{ account: PMX_ACCOUNT, entry: ref, billingMode: "per_use" }],
		},
		routes: {
			[id]: {
				modelId: id,
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [{ provider: "openai", kind: "apikey" as const, priority: 10, host: null, forecast }],
			},
		},
	});
	const h = harness({ model, sent, stream: viaRealAdapter(model) });
	const { decided, shown, refreshes, compacts } = await idlePeriod(h);
	assert.doesNotMatch(shown, NOT_MIXED);
	assert.match(shown, /\nnext compaction: from the cache, as far as can be told now;/);
	assert.deepEqual(decided, { action: "stop" }, "Pi's warming is stopped: this extension keeps the cache warm");
	assert.match(
		shown,
		/\ncompact before expiry: on, from 100k tokens of context; waiting on provimux\/gpt-6\.3-astra: keep-warm is still keeping this cache warm;/,
	);
	// The refresh re-sends the request as Pi built it: the session's key, no 12-hour breakpoint, 25 s before 30 minutes.
	assert.equal(refreshes[0]?.at, 1_711_000);
	const refresh = refreshes[0]!.payload as Record<string, unknown>;
	assert.equal(refresh.prompt_cache_key, "s1");
	assert.deepEqual(refresh.prompt_cache_options, { ttl: "30m" });
	assert.ok(!JSON.stringify(refresh).includes("prompt_cache_breakpoint"));
	// The refresh fails here (nothing is sent), which ends warming; compacting before expiry then runs.
	assert.equal(compacts, 1, "compacted 20 s before the 30 minutes ran out");
});
