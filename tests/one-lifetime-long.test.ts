// A conversation that starts with the system prompt: the request states one lifetime, the 30 minutes of the short tier
// or, under `cacheRetention: "long"`, the 12 hours providers.dev publishes, written in place of Pi's 30 minutes
// (request-retention.ts), so keep-warm, cached compaction and compacting before expiry all stay with this extension. Through the real extension
// and Pi's real Responses adapter, on providers.dev's published values for each id: the two healthcare ids on OpenAI's
// API, whose switches published-override.ts writes, and GPT-6.3 Astra through Provimux, where pi-provimux turns
// `supportsMidConvoSystemMessages` off (the dataset does not state `system_updates` for it).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { REFUSED } from "../dispatch.ts";
import { publishedOverride } from "../published-override.ts";
import { piRoute } from "../shown.ts";
import { catalogOf, type FixtureReading, OPENAI_RETENTION, store, summary, writeStore } from "./data-fixture.ts";
import {
	MODELS,
	adapterPayload,
	noNetwork,
	systemAndUser,
	viaRealAdapter,
	rebuilt,
	withRetention,
} from "./keep-warm-cases.ts";
import {
	HOUR,
	PMX_ACCOUNT,
	clock,
	dir,
	fresh,
	harness,
	pinnedAnswer,
	sendResponses,
	useGateway,
	type WireRequest,
} from "./keep-warm-harness.ts";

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

const ASTRA_ID = "gpt-6.3-astra";
/** GPT-6.3 Astra as pi-provimux registers it: with its tools-first switch, but no developer messages after the first turn. */
const ASTRA = {
	provider: "provimux",
	id: ASTRA_ID,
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

/**
 * A Provimux gateway serving it from OpenAI's API with one account, its 30-minute and 12-hour write prices published;
 * `rebindPending`: rebinding from before the first turn.
 */
function astraThroughProvimux(t: { after: (fn: () => void) => void }, rebindPending = false) {
	const ref = `openai/${ASTRA_ID}`;
	const forecast = {
		gateway_protocol: 3 as const,
		account: PMX_ACCOUNT,
		model: ASTRA_ID,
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
		keeperPinFormats: ["messages", "responses"],
		rebindPending,
		report: {
			provider: "provimux",
			model: ASTRA_ID,
			upstreams: [{ account: PMX_ACCOUNT, entry: ref, billingMode: "per_use" }],
		},
		routes: {
			[ASTRA_ID]: {
				modelId: ASTRA_ID,
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [{ provider: "openai", kind: "apikey" as const, priority: 10, host: null, forecast }],
			},
		},
	});
}

/**
 * A request stating 30 minutes, the system prompt first: Pi's long tier states them, as this extension does in a short
 * session (Pi's short tier states none).
 */
async function thirtyMinuteTurn(model: { api: string }) {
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

test("a 30-minute system-first turn on a healthcare id whose published switches models.json gets keeps one lifetime: cached compaction and compacting before expiry stay with this extension, and keep-warm is Pi's only for want of a write price", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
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
		const sent = await thirtyMinuteTurn(model);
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
	withRetention(t, undefined);
	const model = ASTRA;
	const sent = await thirtyMinuteTurn(model);
	clock();
	fresh({ keepWarmMinutes: 120, compactBeforeExpiry: true, minContextTokens: 100_000 });
	astraThroughProvimux(t);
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

test("a 12-hour system-first turn on Provimux GPT-6.3 Astra under long: the turn, its refresh and its summary state 12 hours alone and go out pinned at 12h, the refresh 36 minutes before the 12 hours end", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const sent = await thirtyMinuteTurn(ASTRA);
	clock();
	fresh({ keepWarmMinutes: 1440, compactBeforeExpiry: false, minContextTokens: 100_000 });
	astraThroughProvimux(t);
	// The gateway answers each pinned send and reports its receipt; what reached it is kept.
	const wire: WireRequest[] = [];
	const h = harness({
		model: ASTRA,
		sent,
		started: true,
		answer: { cacheRead: 600_000, cacheWrite: 0 },
		stream: (o) => ({
			result: async () => {
				const summary = o.maxTokens !== 1;
				const payload = await o.onPayload(rebuilt(ASTRA.api, sent, Number(o.maxTokens)));
				const answer = pinnedAnswer(() => h.gateway, wire, { model: ASTRA_ID, entry: `openai/${ASTRA_ID}` });
				const response = await sendResponses(o.fetch as typeof fetch, payload, String(o.sessionId), answer);
				if (!response.ok)
					return {
						stopReason: "error",
						errorMessage: `${response.status} ${await response.text()}`,
						content: [],
						usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				return {
					stopReason: "stop",
					content: [{ type: "text", text: summary ? "The summary." : "" }],
					usage: h.usage(),
				};
			},
		}),
	});
	h.emit("agent_settled");
	assert.deepEqual(h.decide(), { action: "stop" }, "Pi's warming is stopped: this extension keeps the cache warm");
	const shown = await h.command("cache-keeper");
	assert.doesNotMatch(shown, NOT_MIXED);
	assert.match(
		shown,
		/\ncache: 12h left \(lifetime 12 h, published by providers\.dev: stated by providers\.dev, asked by the request\)/,
	);
	assert.match(shown, /This session asks 12h\./);
	// The turn went out at 1 s: one refresh 41,040 s after it, 36 minutes before the 12 hours end.
	await h.idle(41_042_000);
	assert.deepEqual(
		h.warms.map(({ at }) => at),
		[41_041_000],
	);
	const [refresh] = wire;
	assert.equal(wire.length, 1, "the refresh reached the gateway");
	assert.equal(
		refresh!.headers.get("x-provimux-keeper-pin"),
		`${PMX_ACCOUNT}; entry="openai/${ASTRA_ID}"; cache="12h"`,
	);
	assert.deepEqual(refresh!.body.prompt_cache_options, { ttl: "12h" });
	assert.equal(refresh!.body.prompt_cache_retention, undefined);
	assert.equal(refresh!.body.prompt_cache_key, "s1", "the session's key");
	assert.ok(!JSON.stringify(refresh!.body).includes("prompt_cache_breakpoint"), "no breakpoint");
	// Pi's /compact: the summary this extension sends states the same 12 hours, pinned at them.
	const result = await h.emit("session_before_compact", {
		reason: "manual",
		signal: new AbortController().signal,
		branchEntries: [...h.branch],
		preparation: {
			tokensBefore: 600_000,
			firstKeptEntryId: "u",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
	});
	assert.ok((result as { compaction?: unknown } | undefined)?.compaction, "this extension wrote the summary");
	const summary = wire[1];
	assert.ok(summary, "the summary reached the gateway");
	assert.equal(
		summary.headers.get("x-provimux-keeper-pin"),
		`${PMX_ACCOUNT}; entry="openai/${ASTRA_ID}"; cache="12h"`,
	);
	assert.deepEqual(summary.body.prompt_cache_options, { ttl: "12h" });
});

// The gateway confirms protocol 3 only after the session's first turn went out (a delayed startup, `onStartupUpdate`):
// that turn went as Pi's adapter built it, 30 minutes under Pi's long tier, and its cache is held to them. The next turn
// asks the published 12 hours without a restart, and once it settles keep-warm, /compact and compacting before expiry
// all go out pinned at 12h.
test("a gateway confirmed only after a first turn sent at Pi's 30 minutes under long: that cache is never taken for 12 hours; the next turn asks 12h without a restart, and keep-warm, /compact and compacting before expiry then go out pinned at 12h", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, "long");
	const sent = await thirtyMinuteTurn(ASTRA);
	const report = {
		provider: "provimux",
		model: ASTRA_ID,
		upstreams: [{ account: PMX_ACCOUNT, entry: `openai/${ASTRA_ID}`, billingMode: "per_use" }],
	};
	const pin = (ttl: string) => `${PMX_ACCOUNT}; entry="openai/${ASTRA_ID}"; cache="${ttl}"`;
	const line = (shown: string, start: string) => shown.split("\n").find((l) => l.startsWith(start)) ?? "";
	for (const feature of ["keep-warm", "/compact", "before expiry"] as const) {
		clock();
		fresh({
			keepWarmMinutes: feature === "keep-warm" ? 1440 : 0,
			compactBeforeExpiry: feature === "before expiry",
			minContextTokens: 100_000,
		});
		astraThroughProvimux(t, true);
		const wire: WireRequest[] = [];
		// The latest turn's request as Pi's adapter builds it: the first, with each later user message.
		let turns = 0;
		const latest = () => ({
			...sent,
			input: [
				...(sent.input as unknown[]),
				...Array.from({ length: turns }, (_, n) => ({ role: "user", content: `more ${n + 1}` })),
			],
		});
		const h = harness({
			model: ASTRA,
			sent,
			started: true,
			answer: { cacheRead: 600_000, cacheWrite: 0 },
			stream: (o) => ({
				result: async () => {
					const summary = o.maxTokens !== 1;
					const payload = await o.onPayload(rebuilt(ASTRA.api, latest(), Number(o.maxTokens)));
					const answer = pinnedAnswer(() => h.gateway, wire, { model: ASTRA_ID, entry: `openai/${ASTRA_ID}` });
					const response = await sendResponses(o.fetch as typeof fetch, payload, String(o.sessionId), answer);
					if (!response.ok)
						return {
							stopReason: "error",
							errorMessage: `${response.status} ${await response.text()}`,
							content: [],
							usage: h.usage({ input: 0, output: 0, cacheRead: 0 }),
						};
					return {
						stopReason: "stop",
						content: [{ type: "text", text: summary ? "The summary." : "" }],
						usage: h.usage(),
					};
				},
			}),
		});
		// What each later turn asks, as the extension's runtime wrote it.
		const asked: unknown[] = [];
		const hook = h.handlers.get("before_provider_request")!;
		h.handlers.set("before_provider_request", (event, ctx) => {
			turns++;
			asked.push((event as { payload: Record<string, unknown> }).payload.prompt_cache_options);
			return hook(event, ctx);
		});
		// The first turn went out while the gateway was rebinding: as Pi's adapter built it.
		let shown = await h.command("cache-keeper");
		assert.match(line(shown, "cache:"), /^cache: lifetime unknown/, feature);
		if (feature === "before expiry")
			assert.equal(
				line(shown, "compact before expiry:"),
				`compact before expiry: on, but not on provimux/${ASTRA_ID}: ${REFUSED.gatewayUnconfirmed}; this extension does not compact before the cache expires here`,
			);
		h.gateway!.setRebindPending(false);
		h.gateway!.emitStartupUpdate();
		// Confirmed: the first turn's cache is still its 30 minutes, the next turn asks 12 hours.
		shown = await h.command("cache-keeper");
		assert.match(line(shown, "cache:"), /^cache: 30m left \(lifetime 30 min, /, feature);
		assert.match(line(shown, "cache retention:"), /This session asks 12h\.$/, feature);
		h.emit("agent_settled");
		await h.idle(29 * 60_000);
		assert.equal(wire.length, 0, `${feature}: nothing sent on the first turn's cache`);
		assert.equal(h.state.compacts, 0, feature);
		assert.match(line(await h.command("cache-keeper"), "cache:"), /^cache: 1:00 left \(lifetime 30 min, /, feature);
		// The second turn, 29 minutes in: 12 hours, answered on the gateway's account.
		h.run(true, () => h.signal("model-upstreams:answered", report));
		// The turn's entries follow the first on the branch, as Pi appends them.
		h.branch.forEach((entry, n) => {
			if (n > 0) (entry as { parentId: string | null }).parentId = (h.branch[n - 1] as { id: string }).id;
		});
		assert.deepEqual(asked, [{ ttl: "12h" }], `${feature}: the second turn asks 12h`);
		shown = await h.command("cache-keeper");
		assert.match(line(shown, "cache:"), /^cache: 12h left \(lifetime 12 h, /, feature);
		const turnAt = Date.now();
		const sentAs = () => wire.map((w) => [w.headers.get("x-provimux-keeper-pin"), w.body.prompt_cache_options]);
		if (feature === "keep-warm") {
			assert.deepEqual(h.decide(), { action: "stop" }, "this extension keeps the 12-hour cache warm");
			await h.idle(41_042_000);
			assert.deepEqual(
				h.warms.map(({ at }) => at - turnAt),
				[41_040_000],
			);
			assert.deepEqual(sentAs(), [[pin("12h"), { ttl: "12h" }]]);
			continue;
		}
		// Pi's compaction, by /compact or when this extension starts it: the summary this extension sends.
		const summarize = () =>
			h.emit("session_before_compact", {
				reason: "manual",
				signal: new AbortController().signal,
				branchEntries: [...h.branch],
				preparation: {
					tokensBefore: 600_000,
					firstKeptEntryId: "u",
					messagesToSummarize: [],
					turnPrefixMessages: [],
					isSplitTurn: false,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				},
			}) as Promise<{ compaction?: unknown } | undefined>;
		let summary: ReturnType<typeof summarize> | undefined;
		if (feature === "/compact") summary = summarize();
		else {
			const started = h.ctx.compact;
			h.ctx.compact = () => {
				started();
				summary = summarize();
			};
			await h.idle(43_200_000);
			assert.equal(h.state.compacts, 1, "compacted before the 12 hours ran out");
			assert.equal(h.state.compactedAt! - turnAt, 43_180_000, "20 s before the 12 hours end");
		}
		assert.ok((await summary)?.compaction, `${feature}: this extension wrote the summary`);
		assert.deepEqual(sentAs(), [[pin("12h"), { ttl: "12h" }]], feature);
	}
});
