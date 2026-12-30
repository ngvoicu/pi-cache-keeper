import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheState, cacheTier, expiryEvidence } from "../src/cache-state.ts";

const claude = { provider: "anthropic", id: "claude", api: "anthropic-messages" } as Model<Api>;
const reply = (
	id: string,
	timestamp: number,
	usage: { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number },
	stopReason = "stop",
) =>
	({
		type: "message",
		id,
		parentId: null,
		timestamp: "",
		message: {
			role: "assistant",
			content: [],
			timestamp,
			stopReason,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, ...usage },
		},
	}) as unknown as SessionEntry;
const compaction = { type: "compaction", id: "c", parentId: null, timestamp: "" } as SessionEntry;

test("the cache expires a lifetime after the latest cached request or cache-warming refresh, and resets at compaction", () => {
	const declared = { ...claude, promptCache: { short: 300, long: 300 } } as Model<Api>;
	const warm = {
		type: "usage",
		id: "w",
		parentId: null,
		timestamp: new Date(200_000).toISOString(),
		kind: "cache_warm",
	} as SessionEntry;
	const cached = reply("a", 1_000, { cacheRead: 500 });

	assert.deepEqual(cacheState(declared, [cached]), {
		lifetime: { ms: 300_000, source: "providers.dev" },
		cached: true,
		expiresAt: 301_000,
		refreshedAt: 1_000,
		replied: true,
		answeredAt: 1_000,
		answerPrompt: 501,
	});
	assert.equal(cacheState(declared, [cached, warm]).expiresAt, 500_000);
	assert.equal(
		cacheState(declared, [cached, warm], 400_000).answeredAt,
		1_000,
		"refreshes (Pi's or the extension's) are no new answer",
	);
	assert.equal(
		cacheState(declared, [cached, reply("b", 9_000, {}, "error")]).answeredAt,
		1_000,
		"nor is an answer that used no cache",
	);
	assert.equal(cacheState(declared, [cached, reply("b", 9_000, { cacheRead: 500 })]).answeredAt, 9_000);
	const aborted = cacheState(declared, [cached, reply("b", 9_000, { cacheRead: 700, cacheWrite: 50 }, "aborted")]);
	assert.deepEqual(
		[aborted.answeredAt, aborted.answerPrompt, aborted.expiresAt],
		[9_000, 751, 301_000],
		"an aborted answer that used the cache is a real answer; the expiry is counted as before",
	);
	const failed = [cached, reply("b", 9_000, { cacheRead: 700 }, "aborted"), reply("c", 12_000, {}, "error")];
	assert.equal(
		cacheState(declared, failed, undefined, true).expiresAt,
		309_000,
		"with keep-warm on it is counted from that answer; a failed one that used no cache moves nothing",
	);
	assert.deepEqual(cacheState(declared, [reply("a", 1_000, {})]), {
		lifetime: { ms: 300_000, source: "providers.dev" },
		cached: false,
		expiresAt: undefined,
		replied: true,
		answeredAt: 1_000,
		answerPrompt: 1,
	});
	const uncached = cacheState(declared, [cached, reply("b", 9_000, {})]);
	assert.deepEqual(
		[uncached.answeredAt, uncached.cached, uncached.expiresAt],
		[9_000, false, undefined],
		"a later successful answer that used no cache is the latest answer, with no expiry",
	);
	assert.equal(cacheState(declared, [cached, reply("b", 9_000, {}, "error")]).expiresAt, 301_000);
	assert.deepEqual(cacheState(declared, [cached, compaction]), {
		lifetime: { ms: 300_000, source: "providers.dev" },
		cached: false,
		expiresAt: undefined,
		replied: false,
	});
});

test("the lifetime is the one the latest write reported whole, whatever the data gives; else providers.dev's for the tier asked, never one assumed for a family; a split write is marked", () => {
	const lifetime = (model: Model<Api>, entries: SessionEntry[]) => cacheState(model, entries).lifetime;
	const long = reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 });

	assert.deepEqual(lifetime(claude, [long]), { ms: 3_600_000, source: "reported by the provider" });
	// A later write whose split was not told (Pi's 0) is no evidence: the earlier hour says nothing of it, and the model
	// declares nothing here.
	assert.equal(lifetime(claude, [long, reply("b", 2, { cacheWrite: 40, cacheWrite1h: 0 })]), undefined);
	assert.deepEqual(
		lifetime(claude, [long, reply("b", 2, { cacheRead: 500 })]),
		{ ms: 3_600_000, source: "reported by the provider" },
		"a turn that only read keeps the tier",
	);
	assert.deepEqual(cacheState(claude, [reply("a", 1, { cacheWrite: 500 })]), {
		lifetime: undefined,
		cached: true,
		expiresAt: undefined,
		refreshedAt: 1,
		replied: true,
		answeredAt: 1,
		answerPrompt: 501,
	});
	assert.deepEqual(
		lifetime(claude, [reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 }, "error")]),
		{ ms: 3_600_000, source: "reported by the provider" },
		"a failed turn still reports the tier it wrote",
	);
	assert.equal(lifetime(claude, [long, compaction]), undefined);
	const declared = { ...claude, promptCache: { short: 60, long: 7200 } } as Model<Api>;
	// The launch review: a whole 1-hour write lasts an hour, also where the model declares two hours for its long tier,
	// and a whole 5-minute write five minutes where it declares an hour for its short one.
	assert.deepEqual(lifetime(declared, [long]), { ms: 3_600_000, source: "reported by the provider" });
	const hourShort = { ...claude, promptCache: { short: 3600, long: 3600 } } as Model<Api>;
	// A split not told: the tier asked's declared lifetime, never five minutes from Pi's 0.
	assert.deepEqual(lifetime(hourShort, [reply("a", 1, { cacheWrite: 500, cacheWrite1h: 0 })]), {
		ms: 3_600_000,
		source: "providers.dev",
	});
	const anthropic = { ...claude, promptCache: { short: 300, long: 3600 } } as Model<Api>;
	assert.deepEqual(
		lifetime(anthropic, [long]),
		{ ms: 3_600_000, source: "providers.dev" },
		"where the data agrees, its source",
	);
	assert.deepEqual(
		lifetime(declared, [reply("a", 1, {})]),
		{ ms: 60_000, source: "providers.dev" },
		"no write reported: the tier asked",
	);

	// Nothing is assumed for a model family: OpenAI's model with no lifetime from providers.dev has none.
	const gpt = {
		provider: "openai",
		id: "gpt-6-luna",
		api: "openai-responses",
		compat: { supportsExplicitPromptCacheMode: true },
	} as Model<Api>;
	assert.equal(lifetime(gpt, [reply("a", 1, { cacheRead: 500 })]), undefined);
});

test("the cache tier in use is the one the latest write reported, else the one Pi asks for", () => {
	const before = process.env.PI_CACHE_RETENTION;
	try {
		delete process.env.PI_CACHE_RETENTION;
		assert.equal(cacheTier([]), "short");
		process.env.PI_CACHE_RETENTION = "long";
		assert.equal(cacheTier([]), "long");
		// A 1-hour count of 0 is not told (a split left out reads 0): the tier asked.
		assert.equal(cacheTier([reply("a", 1, { cacheWrite: 500, cacheWrite1h: 0 })]), "long");
		delete process.env.PI_CACHE_RETENTION;
		assert.equal(cacheTier([reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 })]), "long");
		// A read writes nothing and says nothing; a compaction starts over.
		assert.equal(
			cacheTier([
				reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 }),
				reply("b", 2, { cacheRead: 500, cacheWrite1h: 0 }),
			]),
			"long",
		);
		assert.equal(cacheTier([reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 }), compaction]), "short");
		// Only the model's own answers: another model's 1-hour write says nothing about this one's cache.
		const from = (provider: string, model: string, cacheWrite1h: number) => {
			const entry = reply("a", 1, { cacheWrite: 500, cacheWrite1h }) as SessionEntry & {
				message: Record<string, unknown>;
			};
			return { ...entry, message: { ...entry.message, provider, model } } as SessionEntry;
		};
		const opus = { provider: "provimux", id: "claude-opus-5-5" };
		assert.equal(cacheTier([from("provimux", "claude-opus-5-5", 500)], opus), "long");
		assert.equal(
			cacheTier([from("provimux", "claude-opus-5-5", 500)], { provider: "provimux", id: "gpt-6.1-sol" }),
			"short",
		);
		assert.equal(cacheTier([from("anthropic", "claude-opus-5-5", 500)], opus), "short");
	} finally {
		if (before === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = before;
	}
});

test("Kimi K3 on Moonshot's API: no lifetime assumed for the family; providers.dev's, where the model carries it", () => {
	const lifetime = (model: object) => cacheState(model as Model<Api>, [reply("a", 1, { cacheRead: 500 })]).lifetime;
	const kimi = {
		provider: "moonshotai",
		id: "kimi-k3",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.ai/v1",
	};
	const before = process.env.PI_CACHE_RETENTION;
	try {
		delete process.env.PI_CACHE_RETENTION;
		assert.equal(lifetime(kimi), undefined);
		assert.deepEqual(lifetime({ ...kimi, promptCache: { short: 300, long: 3600 } }), {
			ms: 300_000,
			source: "providers.dev",
		});
		process.env.PI_CACHE_RETENTION = "long";
		assert.equal(lifetime(kimi), undefined);
		assert.deepEqual(lifetime({ ...kimi, promptCache: { short: 300, long: 3600 } }), {
			ms: 3_600_000,
			source: "providers.dev",
		});
	} finally {
		if (before === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = before;
	}
});

test("a refresh this extension sent moves the expiry like Pi's own, but not past a newer request or across a compaction", () => {
	const declared = { ...claude, promptCache: { short: 3600, long: 3600 } } as Model<Api>;
	const cached = reply("a", 1_000, { cacheRead: 500 });

	assert.equal(cacheState(declared, [cached], 3_000_000).expiresAt, 6_600_000);
	assert.equal(
		cacheState(declared, [cached], 500).expiresAt,
		3_601_000,
		"a refresh older than the latest request changes nothing",
	);
	assert.equal(cacheState(declared, [cached, compaction], 3_000_000).expiresAt, undefined);
	assert.equal(
		cacheState(declared, [reply("a", 1_000, {})], 3_000_000).expiresAt,
		undefined,
		"an uncached request has nothing to keep warm",
	);
});

test("with keep-warm on, Pi's refresh during a long answer counts, though the answer is appended after it with its start time", () => {
	const declared = { ...claude, promptCache: { short: 300, long: 300 } } as Model<Api>;
	// As Pi's session manager orders them: the answer started at 10 s, Pi refreshed at 280 s while it streamed, and the
	// answer was appended at 285 s with its 10 s timestamp.
	const warm = {
		type: "usage",
		id: "w",
		parentId: null,
		timestamp: new Date(280_000).toISOString(),
		kind: "cache_warm",
	} as SessionEntry;
	const entries = [reply("a", 5_000, { cacheRead: 500 }), warm, reply("b", 10_000, { cacheRead: 600 })];
	assert.equal(cacheState(declared, entries).expiresAt, 310_000, "keep-warm off: as before");
	assert.equal(cacheState(declared, entries, undefined, true).expiresAt, 580_000);
	const stale = { ...warm, timestamp: new Date(2_000).toISOString() } as SessionEntry;
	assert.equal(
		cacheState(declared, [stale, reply("b", 10_000, { cacheRead: 600 })], undefined, true).expiresAt,
		310_000,
		"an older refresh moves nothing",
	);
	assert.equal(
		cacheState(declared, [warm, reply("b", 10_000, {})], undefined, true).expiresAt,
		undefined,
		"nor makes an uncached answer cached",
	);
	assert.equal(
		cacheState(declared, [warm, compaction, reply("b", 10_000, { cacheRead: 600 })], undefined, true).expiresAt,
		310_000,
		"nor one from before a compaction",
	);
});

test("with keep-warm on, the tier is the one the model's own answers reported", () => {
	const kimi = {
		...claude,
		provider: "moonshotai",
		id: "kimi-k3",
		promptCache: { short: 300, long: 3600 },
	} as Model<Api>;
	// A Claude answer reported a 1-hour write; then Kimi answered without saying which tier it wrote.
	const bridge = { ...reply("a", 1_000, { cacheWrite: 500, cacheWrite1h: 500 }) } as SessionEntry & {
		message: { provider: string; model: string };
	};
	bridge.message.provider = "claude-bridge";
	bridge.message.model = "opus";
	const own = { ...reply("b", 2_000, { cacheRead: 500 }) } as SessionEntry & {
		message: { provider: string; model: string };
	};
	own.message.provider = "moonshotai";
	own.message.model = "kimi-k3";
	assert.equal(cacheState(kimi, [bridge, own]).lifetime?.ms, 3_600_000, "keep-warm off: as before");
	assert.equal(cacheState(kimi, [bridge, own], undefined, true).lifetime?.ms, 300_000);
});

test("compacting before expiry relies on the cache's lifetime only where the model's latest answer wrote all of it in the lifetime declared for the tier asked", () => {
	const route = { ...claude, promptCache: { short: 300, long: 3600 } } as Model<Api>;
	const of = (provider: string, model: string, usage: Parameters<typeof reply>[2], stopReason = "stop") => {
		const entry = reply("x", 1, usage, stopReason) as SessionEntry & { message: Record<string, unknown> };
		return { ...entry, message: { ...entry.message, provider, model } } as SessionEntry;
	};
	const own = (usage: Parameters<typeof reply>[2], stopReason?: string) =>
		of("anthropic", "claude", usage, stopReason);
	const hour = own({ cacheWrite: 500, cacheWrite1h: 500 });
	const five = own({ cacheWrite: 500, cacheWrite1h: 0 });
	assert.equal(expiryEvidence(route, [hour], "long"), undefined, "whole 1 h on a 1 h tier");
	assert.equal(
		expiryEvidence(route, [five], "short"),
		undefined,
		"a split not told on a 5 min tier: its declared 5 min",
	);
	assert.match(
		expiryEvidence(claude, [five], "short")!,
		/declares no lifetime for the short tier/,
		"not told, and nothing declared: Pi's",
	);
	// Pi's split is never five-minute evidence: a 0 is a split not told, and R5's next source decides, the request's
	// default (five minutes): relied on where the tier asked is declared that; a declared hour needs a write that confirms it.
	assert.match(
		expiryEvidence(route, [five], "long")!,
		/did not report which cache it wrote, and the long tier the request asked for is declared 3600 s, which only a write all in that cache confirms/,
	);
	assert.match(expiryEvidence(route, [hour], "short")!, /wrote a 1-hour cache/);
	assert.match(
		expiryEvidence(route, [own({ cacheWrite: 500, cacheWrite1h: 200 })], "long")!,
		/split between the 5-minute and the 1-hour cache/,
	);
	assert.match(expiryEvidence(route, [own({ cacheWrite: 500 })], "long")!, /did not report which cache it wrote/);
	// On Anthropic Messages an answer that only read the cache inherits the write it read: this model's latest on the
	// branch since the last compaction. A read with no such write confirms nothing.
	assert.equal(
		expiryEvidence(route, [hour, own({ cacheRead: 500 })], "long"),
		undefined,
		"a pure read after this model's 1-hour write: that write is the evidence",
	);
	assert.match(
		expiryEvidence(route, [five, own({ cacheRead: 500 })], "long")!,
		/did not report which cache it wrote/,
		"the inherited write is read as written: a split not told, on a declared hour",
	);
	assert.match(
		expiryEvidence(route, [own({ cacheRead: 500 })], "long")!,
		/wrote nothing to the cache/,
		"a pure read with no write of this model before it (Turn 1 on a cache another session wrote)",
	);
	assert.match(
		expiryEvidence(route, [hour, compaction, own({ cacheRead: 500 })], "long")!,
		/wrote nothing to the cache/,
		"a compaction ends what a read inherits",
	);
	assert.match(
		expiryEvidence(route, [hour, of("openai", "gpt", { cacheWrite: 500 }), own({ cacheRead: 500 })], "long")!,
		/wrote nothing to the cache/,
		"another model's answer in between ends it too",
	);
	assert.match(
		expiryEvidence(
			{ ...route, api: "openai-completions" } as Model<Api>,
			[own({ cacheWrite: 500, cacheWrite1h: 500 }), own({ cacheRead: 500 })],
			"long",
		)!,
		/wrote nothing to the cache/,
		"only on Anthropic Messages",
	);
	assert.match(
		expiryEvidence(route, [hour, of("openai", "gpt", { cacheRead: 500 })], "long")!,
		/another model's/,
		"another model's answer after it resets it",
	);
	assert.equal(
		expiryEvidence(route, [of("openai", "gpt", { cacheRead: 500 }), hour], "long"),
		undefined,
		"back on the model: its own latest answer",
	);
	assert.equal(
		expiryEvidence(route, [hour, own({}, "error")], "long"),
		undefined,
		"a failed request that used no cache is skipped",
	);
	assert.match(
		expiryEvidence(route, [hour, compaction], "long")!,
		/no answer of this model since the last compaction/,
	);
	assert.match(expiryEvidence(claude, [hour], "long")!, /declares no lifetime for the long tier/);
});
