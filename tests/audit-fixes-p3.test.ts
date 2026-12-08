import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient, type ModelRouteView } from "../bridge-client.ts";
import { cacheState, expiryEvidence, latestWrite } from "../cache-state.ts";
import { estimate } from "../dispatch.ts";
import { createCacheKeeperExtension } from "../index.ts";
import { agrees, FIVE_MINUTES_MS, ONE_HOUR_MS, written, writtenMs } from "../lifetime-evidence.ts";
import { KeeperState } from "../profile-state.ts";
import * as R from "../readings/index.ts";
import { bindRuntimeRetention, streamRetentionOverride } from "../retention.ts";
import { RouteReader } from "../route-reader.ts";
import { getProfileRuntime } from "../runtime.ts";
import { longGains, longOption, piRoute, publishedOverride, shownValues, valuedModel } from "../shown.ts";
import { catalogOf, createFakeProvimuxBridge, resetProcessModelData, summary } from "./data-fixture.ts";

const AT = "2026-12-01T12:00:00.000Z";

function withTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeBus() {
	const map = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(ch: string, fn: (data: unknown) => void) {
			const s = map.get(ch) ?? new Set();
			s.add(fn);
			map.set(ch, s);
			return () => s.delete(fn);
		},
		emit(ch: string, data: unknown) {
			for (const fn of [...(map.get(ch) ?? [])]) fn(data);
		},
	};
}

const mkAccount = (account: string, priority: number, kind: "oauth" | "apikey", entry: R.Ref, adds: Record<string, string> | null = {}) => ({
	provider: entry.split("/")[0]!,
	kind,
	priority,
	host: null,
	forecast: { gateway_protocol: 3 as const, account, model: "m", answered: [entry], expected: entry, adds, billing_mode: kind === "oauth" ? "included" : "per_use" },
});

test("F-1: RouteReader consumes keeper_paid and active-warm builtin_warm without polluting provenAnswers", (t) => {
	const dir = withTempDir(t, "pck-f1-");
	const bus = makeBus();
	const primary = "claude-subscription/claude-fable-5-2" as R.Ref;
	const fallback = "openrouter/anthropic/claude-fable-5.2" as R.Ref;
	const catalog = catalogOf([
		summary(primary, { short: 300, long: 3600, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
		summary(fallback, { short: 300, long: 3600, cost: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 } }),
	]);
	const bridge = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		rootOrigin: "http://127.0.0.1:19001",
		catalog,
		routes: {
			"gpt-5": {
				modelId: "gpt-5",
				ownedBy: "openai",
				registeredApi: "openai-responses",
				accounts: [mkAccount("acct-a", 10, "oauth", primary), mkAccount("acct-b", 1, "apikey", fallback)],
			},
		},
	});
	t.after(() => bridge.dispose());
	const profile = getProfileRuntime(dir);
	const pi = { events: bus, appendEntry: () => {}, getThinkingLevel: () => "off" } as never;
	const client = new ProvimuxBridgeClient({ pi, profile });
	client.register();
	t.after(() => client.dispose());
	const state = new KeeperState(pi, profile);
	const routes = new RouteReader(state, client);
	const model = { provider: "provimux", id: "gpt-5" };

	// Ordinary turn proves acct-a.
	routes.applyConfirmedOutcome({
		version: 3, kind: "attributed", agentDir: R.canonicalDir(dir), sessionId: "s-1", providerId: "provimux",
		modelId: "gpt-5", registeredApi: "openai-responses", operation: "ordinary",
		dispatchAt: AT, completedAt: AT, sentFacts: {}, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
		receipt: { gateway_protocol: 3, request_id: "r-1", attempt_id: "a-1", account: "acct-a", entry: primary, api: "responses", billing_mode: "included", block_ttls: null, write_tokens: null },
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.provenAnswerOf(model)?.account, "acct-a");
	const beforeKeeper = routes.order;
	const runLogLen = routes.runLog.length;

	// keeper_paid failover updates answeredBy + paidOutcomes without overwriting provenAnswers or runLog.
	routes.applyConfirmedOutcome({
		version: 3, kind: "attributed", agentDir: R.canonicalDir(dir), sessionId: "s-1", providerId: "provimux",
		modelId: "gpt-5", registeredApi: "openai-responses", operation: "keeper_paid",
		dispatchAt: AT, completedAt: AT, sentFacts: {}, usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: { gateway_protocol: 3, request_id: "r-2", attempt_id: "a-2", account: "acct-b", entry: fallback, api: "responses", billing_mode: "per_use", block_ttls: null, write_tokens: null },
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.liveNamed?.named.upstreams[0]?.account, "acct-a");
	assert.equal(routes.runLog.length, runLogLen);
	assert.equal(routes.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.paidOutcomeSince(model, beforeKeeper)?.receipt.account, "acct-b");

	// builtin_warm while state.warming is active on matching fixed.model is also tracked as paidOutcome.
	routes.answeredBy.set("provimux/gpt-5", [{ provider: "claude-subscription", account: "acct-a", entry: primary }]);
	const beforeWarm = routes.order;
	state.warming = new AbortController();
	state.period = { fixed: { model: "provimux/gpt-5", tier: "short", requested: "short" } } as never;
	routes.applyConfirmedOutcome({
		version: 3, kind: "attributed", agentDir: R.canonicalDir(dir), sessionId: "s-1", providerId: "provimux",
		modelId: "gpt-5", registeredApi: "openai-responses", operation: "builtin_warm",
		dispatchAt: AT, completedAt: AT, sentFacts: {}, usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 },
		receipt: { gateway_protocol: 3, request_id: "r-3", attempt_id: "a-3", account: "acct-b", entry: fallback, api: "responses", billing_mode: "per_use", block_ttls: null, write_tokens: null },
		settlement: { billing: null, reference: null, writeUsd: null, totalUsd: null, priceUnknown: false },
	});
	assert.equal(routes.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answeredFor(model)?.[0]?.account, "acct-b");
	assert.equal(routes.paidOutcomeSince(model, beforeWarm)?.receipt.account, "acct-b");
});

test("F-4: unknown region fails closed in shownValues and dispatch.estimate without fabricating global", () => {
	const regional = summary("openai/gpt-6.2-astra-healthcare", {
		short: 300,
		window: 400_000,
		maxOutput: 64_000,
		textRates: [
			{ when: { region: "global" }, value: { input: 10, output: 50, cache_read: 1, cache_write: { "*": 10 } } },
			{ when: { region: "us" }, value: { input: 12, output: 60, cache_read: 1.2, cache_write: { "*": 12 } } },
		],
	});
	const cat = catalogOf([regional]);
	const route = piRoute({ provider: "openai", id: "gpt-6.2-astra-healthcare" }, false);
	const noRegion = shownValues(cat, route, { input_tokens: 1000, lifetime: null, service_tier: null, at: AT, api: "openai-responses" });
	assert.deepEqual(noRegion.price, { input: null, output: null, cache_read: null, cache_write: null });
	const usRegion = shownValues(cat, route, { input_tokens: 1000, lifetime: null, service_tier: null, region: "us", at: AT, api: "openai-responses" });
	assert.equal(usRegion.price.input, 12);

	// dispatch.estimate with Claude write_tokens receipt fails closed when region is omitted.
	const claudeReg = summary("anthropic/claude-regional", {
		short: 300,
		long: 3600,
		window: 200_000,
		maxOutput: 16_000,
		textRates: [
			{ when: { region: "global" }, value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "5m": 3.75, "1h": 6 } } },
			{ when: { region: "eu" }, value: { input: 3.3, output: 16.5, cache_read: 0.33, cache_write: { "5m": 4.125, "1h": 6.6 } } },
		],
	});
	const cCat = catalogOf([claudeReg]);
	const cRoute = piRoute({ provider: "anthropic", id: "claude-regional" }, false);
	const estNoRegion = estimate(
		{
			kind: "refresh", modelDataOn: true, data: cCat, route: cRoute, marker: null, size: 1000,
			carried: "5m", evidence: undefined, serviceTier: null, at: AT, api: "anthropic-messages",
			receipt: { gateway_protocol: 3, request_id: "r", attempt_id: "a", account: "acct", entry: "anthropic/claude-regional", api: "messages", billing_mode: "per_use", block_ttls: null, write_tokens: { "5m": 1000, "1h": 0 } },
		},
		{ input: 0, output: 1, cacheRead: 0, cacheWrite: 1000 },
	);
	assert.equal(estNoRegion, null);
});

test("F-5: publishedOverride omits cost and tiers when cache_read or cache_write is null", () => {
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

test("F-6: long-must-gain blocks null and shorter long lifetimes; receipt.write_tokens 5m-only yields 'five'", () => {
	// Real examples.json muse-ember-1.0 has null rely_on_s on both profiles -> longOption must be null!
	const rawEx = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")) as {
		contract_version: 2;
		dataset_version: string;
		generated_at: string;
		directory: R.Meta["directory"];
		providers: R.ProviderReadings[];
	};
	const exCat = R.createReadingsCatalog(
		{ contract_version: rawEx.contract_version, dataset_version: rawEx.dataset_version, generated_at: rawEx.generated_at, directory: rawEx.directory },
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
		{ contextWindow: 0, maxTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, promptCache: undefined as { short?: number; long?: number } | undefined },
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
	const unbind = bindRuntimeRetention(registry, "i1", () => "s1", (m) => ((m as { id?: string })?.id === "muse-spark-1.3" ? "short" : "long"));
	registry.runtime.streamSimple({ provider: "openai", id: "muse-spark-1.3" }, {}, { sessionId: "s1" });
	registry.runtime.streamSimple({ provider: "anthropic", id: "claude-opus" }, {}, { sessionId: "s1" });
	unbind();
	assert.equal(seenOpts[0]?.cacheRetention, undefined);
	assert.equal(seenOpts[1]?.cacheRetention, "long");

	// Protocol-3 receipt.write_tokens: 5m > 0 && 1h === 0 -> "five" (downgrade detected!).
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }), "no breakdown");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 1000, "1h": 0 } }), "five");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 400, "1h": 600 } }), "both");
	assert.equal(written({ cacheWrite: 1000, cacheWrite1h: 0 }, { write_tokens: { "5m": 0, "1h": 1000 } }), "hour");
	assert.equal(writtenMs("five"), FIVE_MINUTES_MS);

	const v = agrees(
		{ ms: ONE_HOUR_MS, stated: true, confirm: false },
		{ reports: [{ from: "answer", written: "five" }], routeMs: ONE_HOUR_MS },
		true,
	);
	assert.equal(v.agrees, false);
	if (!v.agrees) assert.equal(v.why, "write");

	const ts = Date.parse(AT);
	const model = { provider: "provimux", id: "claude-fable-5-2", api: "anthropic-messages", promptCache: { short: 300, long: 3600 } } as Model<Api>;
	const entries: SessionEntry[] = [
		{
			type: "message", id: "m1", parentId: null, timestamp: AT,
			message: {
				role: "assistant", provider: "provimux", model: "claude-fable-5-2", api: "anthropic-messages",
				content: [{ type: "text", text: "ok" }], timestamp: ts, stopReason: "stop",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 2000, cacheWrite1h: 0, totalTokens: 2015, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			},
		} as unknown as SessionEntry,
	];
	const rec = { at: ts, receipt: { write_tokens: { "5m": 2000, "1h": 0 } } };
	assert.equal(latestWrite(entries, model, rec), "five");
	assert.equal(cacheState(model, entries, undefined, false, "long", "long", rec).lifetime?.ms, FIVE_MINUTES_MS);
	const against = expiryEvidence(model, entries, "long", undefined, rec);
	assert.match(against ?? "", /5-minute cache/);
});

test("F-8, F-10, F-14: foreign payload.model untouched; timer clears on missing sendBy; piCost returns null for unpriced card", async (t) => {
	const dir = withTempDir(t, "pck-f8-");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { cacheRetention: "long", keepWarmMinutes: 0, modelData: true } }));
	resetProcessModelData();
	const bus = makeBus();
	const pricedRef = "openai/gpt-5" as R.Ref;
	const unpricedRef = "meta/muse-unpriced" as R.Ref;
	const catalog = catalogOf([
		summary(pricedRef, { short: 300, long: 86_400, cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }, longWrite: 2 }),
		summary(unpricedRef, { textRates: [{ when: {}, value: { input: null, output: null, cache_read: null, cache_write: {} } }] }),
	]);
	const routes: Record<string, ModelRouteView> = {
		"gpt-5": {
			modelId: "gpt-5", ownedBy: "openai", registeredApi: "openai-responses",
			accounts: [mkAccount("acct-a", 10, "apikey", pricedRef, {})],
		},
		"muse-unpriced": {
			modelId: "muse-unpriced", ownedBy: "meta", registeredApi: "openai-responses",
			accounts: [mkAccount("acct-m", 10, "apikey", unpricedRef, {})],
		},
	};
	const bridge = createFakeProvimuxBridge(bus, { agentDir: dir, rootOrigin: "http://127.0.0.1:19002", catalog, routes });
	t.after(() => bridge.dispose());

	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	const statuses: Array<string | undefined> = [];
	createCacheKeeperExtension({ agentDir: dir })({
		on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, fn),
		registerEntryRenderer: () => {},
		events: bus,
		registerCommand: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const fableModel = { provider: "provimux", id: "gpt-5", api: "openai-responses", baseUrl: "http://127.0.0.1:19002", contextWindow: 200_000, maxTokens: 16_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const unpricedModel = { ...fableModel, id: "muse-unpriced", api: "openai-responses" };
	const now = Date.now();
	const branch: SessionEntry[] = [];
	const ctx: Record<string, unknown> = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model: fableModel,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		ui: {
			setStatus: (k: string, v: string | undefined) => {
				if (k === "cache-keeper") statuses.push(v);
			},
			notify: () => {},
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "sess-f8",
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			getAvailable: () => [fableModel, unpricedModel],
			find: (_p: string, id: string) => (id === fableModel.id ? fableModel : unpricedModel),
			isUsingOAuth: () => false,
			getProvider: () => ({}),
		},
	};
	handlers.get("session_start")!({ reason: "startup" }, ctx);
	t.after(() => handlers.get("session_shutdown")!({}, ctx));

	// F-2: with keepWarmMinutes: 0, keeperActive must remain false (never set to true).
	assert.deepEqual(bridge.keeperActiveHistory, []);
	assert.equal(handlers.get("cache_warming_decision")!({ action: "warm" }, ctx), undefined);

	// F-8: foreign payload.model must NOT be mutated and must NOT steal pendingTranscript.
	handlers.get("context_with_system")!({ messages: [{ role: "user", content: "hello" }] }, ctx);
	const foreignPayload: Record<string, unknown> = { model: "auxiliary-classifier", prompt_cache_retention: "24h", input: [{ role: "user", content: "hi" }] };
	const foreignOut = handlers.get("before_provider_request")!({ payload: foreignPayload }, ctx);
	assert.equal(foreignOut, undefined);
	assert.equal(foreignPayload.prompt_cache_options, undefined);

	// Subsequent matching request still receives long retention injection.
	const ownPayload: Record<string, unknown> = { model: "gpt-5", prompt_cache_retention: "24h", input: [{ role: "user", content: "hi" }] };
	const ownOut = handlers.get("before_provider_request")!({ payload: ownPayload }, ctx) as { prompt_cache_options?: { ttl?: string } } | undefined;
	assert.equal(ownOut?.prompt_cache_options?.ttl, "12h");

	// F-10: after a cached answer produces a warm countdown, a startup update introducing adds: null clears countdown (no contradictory footer!).
	const reply = {
		type: "message", id: "m-1", parentId: null, timestamp: new Date(now).toISOString(),
		message: {
			role: "assistant", provider: "provimux", model: "gpt-5", api: "openai-responses",
			content: [{ type: "text", text: "ok" }], timestamp: now, stopReason: "stop",
			usage: { input: 100, output: 10, cacheRead: 2000, cacheWrite: 0, totalTokens: 2110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		},
	} as unknown as SessionEntry;
	branch.push(reply);
	bridge.emitAttributed({ modelId: "gpt-5", account: "acct-a", entry: pricedRef });
	handlers.get("message_end")!({ message: (reply as { message: unknown }).message }, ctx);
	handlers.get("agent_settled")!({ aborted: false }, ctx);
	assert.match(statuses.at(-1) ?? "", /cache warm/);

	bridge.setRoutes({
		"gpt-5": {
			modelId: "gpt-5", ownedBy: "openai", registeredApi: "openai-responses",
			accounts: [mkAccount("acct-a", 10, "apikey", pricedRef, null)],
		},
	});
	bridge.emitStartupUpdate();
	const afterUnknown = statuses.at(-1) ?? "";
	assert.doesNotMatch(afterUnknown, /cache warm|cache cold/);

	// F-14: fallback Pi compaction trace writes costUnknown: true when card.input/output are null.
	ctx.model = unpricedModel;
	handlers.get("model_select")!({ model: unpricedModel }, ctx);
	handlers.get("session_compact")!(
		{
			reason: "manual",
			fromExtension: false,
			compactionEntry: {
				id: "c-1",
				summary: "short summary",
				tokensBefore: 10_000,
				usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			},
		},
		ctx,
	);
	const lines = readFileSync(join(dir, "cache-keeper.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const compactRec = lines.find((l) => l.event === "result" && l.entryId === "c-1");
	assert.equal(compactRec?.usage?.costUnknown, true);
	assert.equal(compactRec?.usage?.cost, 0);
});

test("F-11: ReadingsClient preserves prior shards across rollover, flushes uncommitted disk cache within TTL, and guards latest on abort", async (t) => {
	const dir = withTempDir(t, "pck-f11-");
	let gen = "2026-12-01";
	let hangShard = false;
	const fetchedShards: string[] = [];
	const shardBody = (provider: string, dv: string) => ({
		meta: { contract_version: 2, dataset_version: dv, generated_at: `${dv}T00:00:00Z` },
		data: {
			provider,
			listing: null,
			readings: [summary(`${provider}/m1`, { short: 300, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 } })],
		},
	});
	const client = new R.ReadingsClient({
		agentDir: dir,
		now: () => Date.parse(`${gen}T00:05:00Z`),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/meta")) {
				return new Response(
					JSON.stringify({
						contract_version: 2,
						dataset_version: gen,
						generated_at: `${gen}T00:00:00Z`,
						directory: { providers: ["openai", "anthropic"], pi_routes: [] },
					}),
					{ status: 200, headers: { etag: `"m-${gen}"` } },
				);
			}
			if (hangShard) {
				return await new Promise<Response>((_res, rej) => {
					init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
				});
			}
			const prov = url.includes("anthropic") ? "anthropic" : "openai";
			fetchedShards.push(`${gen}:${prov}`);
			return new Response(JSON.stringify(shardBody(prov, gen)), { status: 200, headers: { etag: `"${prov}-${gen}"` } });
		}) as typeof fetch,
	});

	// Populate memory only (shouldCommit: false), then flush within TTL with missing.length === 0.
	await client.ensureProviders(["openai"], { shouldCommit: () => false });
	assert.equal(existsSync(client.cachePath), false);
	await client.ensureProviders(["openai"], { shouldCommit: () => true });
	assert.equal(existsSync(client.cachePath), true);

	// Generation rollover asking only for "anthropic" must preserve already-held "openai" shard!
	gen = "2026-12-02";
	const rolled = await client.ensureProviders(["anthropic"], { force: true });
	assert.equal(rolled.hasProvider("anthropic"), true);
	assert.equal(rolled.hasProvider("openai"), true);
	assert.ok(fetchedShards.includes("2026-12-02:openai"));
	assert.ok(fetchedShards.includes("2026-12-02:anthropic"));

	// Aborted refresh on a newer generation must NOT flip catalog.latest to false.
	gen = "2026-12-03";
	hangShard = true;
	const ac = new AbortController();
	const pending = client.ensureProviders(["openai"], { force: true, signal: ac.signal });
	await new Promise((r) => setTimeout(r, 15));
	ac.abort();
	assert.equal((await pending).latest, true);
});
