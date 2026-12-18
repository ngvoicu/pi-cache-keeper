// The one rule of compacting before expiry (compact-policy.ts): its capability table and order of checks, the effort a
// summary asks for, the gate's write price for a summary, and the rule as the status and the trigger read it on every
// format: by default as before, and with compactBeforeExpiryMeasured on formats whose answers show only that the cache
// was used. The whole path, the send included, is in compact-before-expiry-path.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as streamSimpleOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BILLING_CHANGED, noteToldBilling } from "../billing-watch.ts";
import { ProvimuxBridgeClient, type ModelRouteView } from "../bridge-client.ts";
import { CatalogSync } from "../catalog-sync.ts";
import { ClockView } from "../clock-view.ts";
import {
	ADAPTERS,
	effortAfterPrefix,
	evaluateCompactBeforeExpiry,
	LIFETIME_CHANGED,
	NO_CACHED_ANSWER,
	NO_REQUEST,
	QUOTA_WARNING,
	summaryEffort,
	unpinnedGateway,
	USE_FORMATS,
	type ExpiryFacts,
} from "../compact-policy.ts";
import { compactBeforeExpiry } from "../compact-triggers.ts";
import { publishedLifetime } from "../expiry-facts.ts";
import { FETCH_APIS, mayDispatch, REFUSED, type DispatchInput, type ListedAccount } from "../dispatch.ts";
import { KeeperPinController } from "../keeper-pin.ts";
import { requestCache } from "../keep-warm.ts";
import { StatusNotes } from "../notes.ts";
import { PaidGate } from "../paid-gate.ts";
import { KeeperState } from "../profile-state.ts";
import type * as R from "../readings/index.ts";
import { RouteReader } from "../route-reader.ts";
import { getProfileRuntime, resetProfileRuntime } from "../runtime.ts";
import { openSettingsMenu } from "../settings-ui.ts";
import { piRoute } from "../shown.ts";
import { startIdlePeriod } from "../warm-ownership.ts";
import {
	catalogOf,
	createFakeProvimuxBridge,
	store,
	summary,
	writeStore,
	type EntryValues,
	type FixtureReading,
} from "./data-fixture.ts";

const themeModule = await import(
	new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js", import.meta.url)
		.href
);
themeModule.initTheme("dark", false);

const MINUTE = 60_000;

// ------------------------------------------------------------------------------------------------------ the pure rule

test("the capability table: four formats; FETCH_APIS is derived from it, only the use formats take the opt-in, and only Claude Messages and OpenAI Responses have a Provimux send-time pin format", () => {
	const use = { wire: "use", pinFormat: null } as const;
	assert.deepEqual(ADAPTERS, {
		"anthropic-messages": {
			prefixKey: "messages",
			wire: "tier",
			toolChoiceNone: false,
			effortCap: undefined,
			pinFormat: "messages",
		},
		"openai-responses": {
			...use,
			prefixKey: "input",
			toolChoiceNone: true,
			effortCap: "low",
			pinFormat: "responses",
		},
		"azure-openai-responses": { ...use, prefixKey: "input", toolChoiceNone: true, effortCap: "low" },
		"openai-completions": { ...use, prefixKey: "messages", toolChoiceNone: false, effortCap: undefined },
	});
	assert.ok(Object.isFrozen(ADAPTERS));
	assert.deepEqual([...FETCH_APIS].sort(), Object.keys(ADAPTERS).sort());
	assert.deepEqual(USE_FORMATS, ["openai-responses", "azure-openai-responses", "openai-completions"]);
	for (const api of ["openai-codex-responses", "provimux-codex-responses", "google-generative-ai", "toString"])
		assert.ok(!FETCH_APIS.has(api), api);
});

const FACTS: ExpiryFacts = {
	on: true,
	measured: true,
	model: { key: "openai/gpt", api: "openai-responses" },
	viaGateway: false,
	gatewayPin: false,
	lifetime: { seconds: 1800, source: "measured", hitRate: 0.83 },
	cacheUse: "used",
	keepWarm: false,
	included: false,
};

test("the one rule reads its facts in order: settings, the route, lifetime and reuse, the gate, the request, the context, keep-warm", () => {
	const rule = (change: Partial<ExpiryFacts>) => evaluateCompactBeforeExpiry({ ...FACTS, ...change });
	const kindOf = (change: Partial<ExpiryFacts>) => {
		const verdict = rule(change);
		return verdict.kind === "off" ? "off" : `${verdict.kind}: ${"reason" in verdict ? verdict.reason : verdict.rule}`;
	};
	assert.equal(kindOf({}), "available: measured");
	assert.equal(kindOf({ on: false, settingBlock: "x" }), "off");
	assert.equal(
		kindOf({ settingBlock: "Pi's settings could not be read", routeBlock: "y" }),
		"blocked: Pi's settings could not be read",
	);
	assert.equal(kindOf({ model: undefined }), "blocked: no model is selected");
	assert.equal(
		kindOf({ model: { key: "google/gemini", api: "google-generative-ai" } }),
		"blocked: its requests (google-generative-ai) carry no message array a summary could repeat exactly as it was sent",
	);
	assert.equal(
		kindOf({ routeBlock: REFUSED.pool, lifetime: { seconds: null, source: null, hitRate: null } }),
		`blocked: ${REFUSED.pool}`,
	);
	// Through Provimux a format with no send-time pin is blocked before the route's own state, opted in or not; Claude
	// Messages, pinned at send, is not, nor OpenAI Responses where the gateway pins it.
	for (const measured of [true, false])
		assert.equal(
			kindOf({ measured, viaGateway: true, routeBlock: REFUSED.pool, cacheUse: "none" }),
			`blocked: ${unpinnedGateway("openai-responses")}`,
		);
	const viaClaude = { key: "provimux/claude", api: "anthropic-messages" };
	assert.equal(kindOf({ viaGateway: true, gatewayPin: true, model: viaClaude }), "available: tier");
	assert.equal(kindOf({ viaGateway: true, gatewayPin: true }), "available: measured");
	assert.equal(kindOf({ viaGateway: true, gatewayPin: true, routeBlock: REFUSED.pool }), `blocked: ${REFUSED.pool}`);
	// Lifetime and reuse come before what the next answer, request or context may change.
	assert.equal(
		kindOf({ lifetime: { seconds: 1800, source: "models.dev", hitRate: null }, cacheUse: "none", context: "small" }),
		"blocked: the cache lifetime providers.dev publishes for this request is imported from models.dev, and only a measured one is relied on where answers do not show the lifetime",
	);
	assert.equal(
		kindOf({ cacheUse: "none", gateRefusal: "z" }),
		"waiting: no answer of this model since the last compaction",
	);
	assert.equal(kindOf({ gateRefusal: "z", request: "r", context: "c" }), "blocked: z");
	assert.equal(kindOf({ request: "r", context: "c", keepWarm: true }), "waiting: r");
	assert.equal(kindOf({ context: "c", tierSpan: "t", keepWarm: true }), "waiting: c");
	assert.equal(kindOf({ tierSpan: "t", keepWarm: true }), "waiting: t");
	assert.deepEqual(rule({ keepWarm: true }), {
		kind: "waiting",
		cause: "keep-warm",
		model: "openai/gpt",
		reason:
			"keep-warm is still keeping this cache warm; compacting before expiry waits until warming ends or is stopped",
	});
	// The opt-in off: the use formats keep the tier rule, as before (its evidence decides, never the opt-in's absence).
	assert.equal(
		kindOf({ measured: false, tierEvidence: "the last answer wrote nothing" }),
		"waiting: the last answer wrote nothing",
	);
	assert.equal(
		kindOf({ measured: false, lifetime: { seconds: null, source: null, hitRate: null } }),
		"available: tier",
	);
	// The tier rule ignores the opt-in and the published source.
	const claude = { model: { key: "anthropic/claude", api: "anthropic-messages" } };
	assert.equal(
		kindOf({ ...claude, lifetime: { seconds: 300, source: "models.dev", hitRate: null } }),
		"available: tier",
	);
	assert.equal(kindOf({ ...claude, measured: false, tierEvidence: "e" }), "waiting: e");
});

test("the measured rule's caveats: the lifetime and rate it relies on, no guarantee, and a plan's quota where billing is included", () => {
	const caveats = (change: Partial<ExpiryFacts>) => {
		const verdict = evaluateCompactBeforeExpiry({ ...FACTS, ...change });
		assert.equal(verdict.kind, "available");
		return verdict.kind === "available" ? verdict.caveats : [];
	};
	assert.deepEqual(caveats({}), [
		"Compacting before expiry on this connection relies on a measured cache lifetime of 30 min. In providers.dev checks up to that age the cache was reused 83% of the time. That figure covers all ages up to 30 min, not the last seconds. Neither a published lifetime nor a 100% rate guarantees that the cache is still there when the summary is sent; if it is gone, the summary is billed as uncached input.",
	]);
	assert.match(
		caveats({ lifetime: { seconds: 43_200, source: "measured", hitRate: null } })[0]!,
		/a measured cache lifetime of 12 h\. providers\.dev publishes no reuse rate for this connection\./,
	);
	assert.deepEqual(caveats({ included: true }).at(-1), QUOTA_WARNING);
	assert.match(QUOTA_WARNING, /^Billed on a plan as of the last answer, this spends plan quota rather than money/);
	assert.match(QUOTA_WARNING, /not guaranteed for the summary: the provider can move the account to usage credits/);
	// The tier rule claims nothing it does not rely on; a plan's quota is spent there too.
	assert.deepEqual(caveats({ model: { key: "anthropic/claude", api: "anthropic-messages" } }), []);
	assert.deepEqual(caveats({ model: { key: "anthropic/claude", api: "anthropic-messages" }, included: true }), [
		QUOTA_WARNING,
	]);
	// No rate is a floor: a low pooled rate still runs, said as it is.
	assert.match(
		caveats({ lifetime: { seconds: 1800, source: "measured", hitRate: 0.2 } })[0]!,
		/reused 20% of the time/,
	);
});

// What Pi's own Responses adapter sends: the effort in a trailing configuration_update where the model takes it mid
// conversation (top-level reasoning.effort fixed at "medium"), else in reasoning.effort.
async function responsesPayload(midConversationEffort: boolean, reasoning: "high" | "low") {
	const model = {
		provider: "openai",
		id: "gpt-6.2-sol",
		api: "openai-responses",
		baseUrl: "http://127.0.0.1:9",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		input: ["text"],
		compat: { supportsMidConvoEffort: midConversationEffort },
	} as unknown as Model<"openai-responses">;
	let payload: Record<string, unknown> | undefined;
	const stream = streamSimpleOpenAIResponses(
		model,
		{ systemPrompt: "s", messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
		{
			apiKey: "sk-test",
			reasoning,
			onPayload: (params: unknown) => {
				payload = params as Record<string, unknown>;
				throw new Error("captured");
			},
		},
	);
	await stream.result();
	assert.ok(payload, "the adapter built its payload");
	return payload;
}

test("the summary's effort: capped at low before expiry only where the effort travels after the cached prefix", async () => {
	const trailing = await responsesPayload(true, "high");
	assert.deepEqual((trailing.input as unknown[]).at(-1), {
		type: "configuration_update",
		reasoning: { effort: "high" },
	});
	assert.equal((trailing.reasoning as { effort: string }).effort, "medium");
	const topLevel = await responsesPayload(false, "high");
	assert.equal((topLevel.reasoning as { effort: string }).effort, "high");
	assert.equal(effortAfterPrefix(trailing.input), true);
	assert.equal(effortAfterPrefix(topLevel.input), false);
	assert.equal(effortAfterPrefix(undefined), false);

	const cap = ADAPTERS["openai-responses"]!.effortCap;
	assert.equal(summaryEffort("high", cap, true), "low");
	assert.equal(summaryEffort("xhigh", cap, true), "low");
	assert.equal(summaryEffort("minimal", cap, true), "minimal", "never raised");
	assert.equal(summaryEffort("high", cap, false), "high", "an effort in the prefix stays, so the prefix does");
	assert.equal(
		summaryEffort("high", undefined, true),
		"high",
		"no cap: compaction when full, or a format without one",
	);
	assert.equal(summaryEffort("off", cap, true), undefined);
	// The capped request keeps the cached prefix: only the trailing effort item differs.
	const low = await responsesPayload(true, "low");
	assert.deepEqual((low.input as unknown[]).slice(0, -1), (trailing.input as unknown[]).slice(0, -1));
	assert.deepEqual((low.input as unknown[]).at(-1), { type: "configuration_update", reasoning: { effort: "low" } });
});

test("keep-warm reads a route's long option as the extended cache: OpenAI's 12h, not only 1h", () => {
	const ttl = (value: string) => ({ model: "gpt", input: [], prompt_cache_options: { mode: "implicit", ttl: value } });
	assert.equal(requestCache(ttl("12h"), "12h").tier, "long");
	assert.equal(requestCache(ttl("30m"), "12h").tier, "short");
	assert.equal(requestCache(ttl("12h")).tier, "short", "without the route's long option, 1h stays the long one");
	assert.equal(requestCache(ttl("1h")).tier, "long");
	assert.deepEqual(
		requestCache(ttl("12h"), "12h").markers.map((m) => [m.tier, m.ms]),
		[["long", 43_200_000]],
	);
});

// ------------------------------------------------------------------------------------------------------ the gate

const OPENAI_REF = "openai/gpt-6.2-sol";
const MEASURED: EntryValues = {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 1800,
	long: 43_200,
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
	source: { short: "measured", long: "measured" },
	rate: { short: 0.83, long: 0.9 },
};
/** An implicit cache: providers.dev publishes no write price, as for most of them. */
const noWritePrice = (reading: FixtureReading): FixtureReading => {
	const one = structuredClone(reading) as any;
	for (const row of one.price.text) {
		if (row.value)
			row.value.cache_write = Object.fromEntries(Object.keys(row.value.cache_write).map((k) => [k, null]));
	}
	return one;
};

test("a summary where answers show only the cache's use pays an unpublished write as input; Claude's unpublished write stays unknown", () => {
	const at = "2026-12-01T12:00:00.000Z";
	const ask = (api: string, kind: "summary" | "refresh", ref: string, reading: FixtureReading) =>
		mayDispatch({
			kind,
			api,
			modelDataOn: true,
			data: catalogOf([reading]),
			route: piRoute({ provider: reading.provider, id: ref.slice(ref.indexOf("/") + 1) }, false),
			marker: null,
			size: 200_000,
			carried: null,
			evidence: undefined,
			serviceTier: null,
			at,
		} as DispatchInput);
	const openai = noWritePrice(summary(OPENAI_REF, MEASURED));
	for (const api of ["openai-responses", "azure-openai-responses", "openai-completions"]) {
		const verdict = ask(api, "summary", OPENAI_REF, openai);
		assert.ok(verdict.ok, `${api}: ${verdict.ok ? "" : verdict.reason}`);
		if (verdict.ok) assert.equal(verdict.quote.price.cache_write, verdict.quote.price.input, api);
		const refresh = ask(api, "refresh", OPENAI_REF, openai);
		assert.ok(!refresh.ok, `${api}: a refresh is quoted as before`);
	}
	const CLAUDE_REF = "anthropic/claude-opus-5-5";
	const claude = noWritePrice(summary(CLAUDE_REF, { ...MEASURED, short: 300, long: 3600 }));
	const verdict = ask("anthropic-messages", "summary", CLAUDE_REF, claude);
	assert.deepEqual(verdict.ok ? undefined : verdict.reason, REFUSED.price);
	// A write price published for one lifetime and not another (Kimi's 5m and 1h): the other stays unknown.
	const KIMI_REF = "moonshotai/kimi-k3";
	const kimi = (change: (write: Record<string, number | null>) => void) => {
		const one = structuredClone(summary(KIMI_REF, { ...MEASURED, short: 300, long: 3600, longWrite: 4 })) as any;
		for (const row of one.price.text) if (row.value) change(row.value.cache_write);
		return ask("openai-completions", "summary", KIMI_REF, one);
	};
	const partial = kimi((write) => {
		write[Object.keys(write)[1]!] = null;
	});
	assert.deepEqual(partial.ok ? undefined : partial.reason, REFUSED.retentionPrices);
	const none = kimi((write) => {
		for (const key of Object.keys(write)) write[key] = null;
	});
	assert.ok(none.ok && none.quote.price.cache_write === none.quote.price.input, "none published: an implicit cache");
	// A table that prices the write by lifetime (5m and 1h) on a format with no lifetime control: the card the request
	// reaches shows no write, but the entry publishes one, so it is not quoted at the input price.
	const BY_LIFETIME_REF = "digitalocean/anthropic-claude-fable-5.2";
	const byLifetime = summary(BY_LIFETIME_REF, {
		...MEASURED,
		retention: null,
		textRates: [{ when: {}, value: { input: 8, output: 40, cache_read: 0.8, cache_write: { "5m": 10, "1h": 16 } } }],
	});
	for (const api of ["openai-completions", "openai-responses"]) {
		const refused = ask(api, "summary", BY_LIFETIME_REF, byLifetime);
		assert.deepEqual(refused.ok ? refused.quote.price : refused.reason, REFUSED.price, api);
	}
});

test("a refresh refused only for the write price of an implicit cache latches nothing: the summary after it stays allowed", () => {
	const ask = (kind: "summary" | "refresh", reading: FixtureReading) =>
		mayDispatch({
			kind,
			api: "openai-completions",
			modelDataOn: true,
			data: catalogOf([reading]),
			route: piRoute({ provider: "openai", id: "gpt-6.2-sol" }, false),
			marker: null,
			size: 200_000,
			carried: null,
			evidence: undefined,
			serviceTier: null,
			at: "2026-12-01T12:00:00.000Z",
		} as DispatchInput);
	const implicit = ask("refresh", noWritePrice(summary(OPENAI_REF, MEASURED)));
	assert.deepEqual(implicit, { ok: false, reason: REFUSED.price, halt: false });
	// Where the entry has no price at all, the refusal still halts.
	const unpriced = summary(OPENAI_REF, { ...MEASURED, cost: null });
	for (const kind of ["refresh", "summary"] as const)
		assert.deepEqual(ask(kind, unpriced), { ok: false, reason: REFUSED.price, halt: true }, kind);
});

test("through a gateway: one account at the top is quoted for a summary on OpenAI Responses; a pool of them is refused", () => {
	const listed = (account: string, priority: number): ListedAccount => ({
		account,
		priority,
		subscription: false,
		answered: [],
		expected: OPENAI_REF,
		adds: {},
	});
	const ask = (rows: ListedAccount[]) =>
		mayDispatch({
			kind: "summary",
			api: "openai-responses",
			modelDataOn: true,
			data: catalogOf([summary(OPENAI_REF, MEASURED)]),
			route: piRoute({ provider: "openai", id: "gpt-6.2-sol" }, false),
			marker: "a.a",
			size: 200_000,
			carried: null,
			evidence: undefined,
			serviceTier: null,
			at: "2026-12-01T12:00:00.000Z",
			gateway: { model: "gpt-6.2-sol", rows, answer: { marker: "a.a", entry: OPENAI_REF } },
		} as DispatchInput);
	assert.ok(ask([listed("a.a", 5), listed("a.b", 1)]).ok, "a single account at the top");
	const pool = ask([listed("a.a", 5), listed("a.b", 5)]);
	assert.deepEqual(pool.ok ? undefined : pool.reason, REFUSED.pool);
	// The rule reads the pool as the route's, for good: no answer or context changes it.
	const verdict = evaluateCompactBeforeExpiry({ ...FACTS, routeBlock: REFUSED.pool, cacheUse: "none" });
	assert.deepEqual(verdict, { kind: "blocked", scope: "route", reason: REFUSED.pool, model: "openai/gpt" });
});

// ------------------------------------------------------------------------------- the status, the trigger and the send

interface Setup {
	api: string;
	provider?: string;
	id?: string;
	/** providers.dev's reading of the model (by default a measured 30 min / 12 h one); null: none. */
	reading?: EntryValues | null;
	/** compactBeforeExpiryMeasured. */
	measured?: boolean;
	/** The answers on the branch, oldest first (their own model's unless `by` says another). */
	answers?: { cacheRead: number; cacheWrite: number; cacheWrite1h?: number; by?: string }[];
	/** The captured request's payload; by default the format's own with no cache option. */
	payload?: Record<string, unknown>;
	/** A subscription login billed as included. */
	login?: boolean;
	contextTokens?: number;
	registered?: { api: string; streamSimple: () => undefined };
	/** Served through a Provimux gateway: one account at the top priority, or a pool of two. */
	gateway?: "one account" | "pool";
	/** No request captured since the answers (as after /resume): false. */
	captured?: boolean;
	/** keepWarmMinutes (by default 0: off). */
	keepWarmMinutes?: number;
}

const BUS = () => {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(channel: string, fn: (data: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => set.delete(fn);
		},
		emit(channel: string, data: unknown) {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(data);
		},
	};
};
const CLAUDE_REF = "anthropic/claude-opus-5-5";
// Gateway account markers, as pi-provimux reports them.
const ACCOUNT_A = "a.aaaaaaaaaaaaaaaaaaaa";
const ACCOUNT_B = "a.bbbbbbbbbbbbbbbbbbbb";
const gatewayRoutes = (id: string, api: string, accounts: ReturnType<typeof gatewayAccount>[]) => ({
	[id]: { modelId: id, ownedBy: "openai", registeredApi: api, accounts } as ModelRouteView,
});
/** One account of a gateway route, answered by `ref`; `adds: null`, a rewrite the gateway can't say. */
const gatewayAccount = (account: string, adds: Record<string, string> | null = {}, ref = OPENAI_REF) => ({
	provider: ref.split("/")[0]!,
	kind: "apikey" as const,
	priority: 10,
	host: null,
	forecast: {
		gateway_protocol: 3 as const,
		account,
		model: ref.split("/")[1]!,
		answered: [ref as R.Ref],
		expected: ref as R.Ref,
		adds,
		billing_mode: "per_use" as const,
	},
});

const PAYLOADS: Record<string, (id: string) => Record<string, unknown>> = {
	"anthropic-messages": (id) => ({
		model: id,
		max_tokens: 64_000,
		messages: [{ role: "user", content: "hi" }],
		cache_control: { type: "ephemeral", ttl: "1h" },
	}),
	"openai-completions": (id) => ({
		model: id,
		messages: [
			{ role: "system", content: "s" },
			{ role: "user", content: "hi" },
		],
	}),
};
const responses = (id: string) => ({
	model: id,
	input: [
		{ role: "system", content: "s" },
		{ role: "user", content: "hi" },
	],
	prompt_cache_key: "s1",
});
const payloadOf = (api: string, id: string) => (PAYLOADS[api] ?? responses)(id);

function connection(setup: Setup) {
	const dir = mkdtempSync(join(tmpdir(), "pck-policy-"));
	const provider =
		setup.provider ?? (setup.gateway ? "provimux" : setup.api === "anthropic-messages" ? "anthropic" : "openai");
	const id = setup.id ?? (setup.api === "anthropic-messages" ? "claude-opus-5-5" : "gpt-6.2-sol");
	const model = {
		provider,
		id,
		api: setup.api,
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 },
		...(setup.gateway ? { baseUrl: "http://127.0.0.1:19002" } : {}),
	} as unknown as Model<Api>;
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				compactBeforeExpiry: true,
				compactBeforeExpiryMeasured: setup.measured ?? true,
				minContextTokens: 140_000,
				keepWarmMinutes: setup.keepWarmMinutes ?? 0,
				modelData: true,
			},
		}),
	);
	if (setup.reading !== null && !setup.gateway) {
		const values: EntryValues = {
			...MEASURED,
			...(setup.api === "anthropic-messages" ? { short: 300, long: 3600 } : {}),
			...(setup.login
				? {
						access: "subscription" as const,
						billingRules: [{ when: {}, value: "included" }] as R.Table<R.Billing>,
						pi: [{ provider, sign_in: "login" as const, model: id }],
					}
				: {}),
			...setup.reading,
		};
		writeStore(dir, store([summary(`${provider}/${id}`, values)]));
	}
	const events = BUS();
	const pi = {
		on: () => {},
		registerEntryRenderer: () => {},
		events,
		registerCommand: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "high",
	};
	const profile = getProfileRuntime(dir);
	const state = new KeeperState(pi as never, profile);
	state.interactive = true;
	const bridge = new ProvimuxBridgeClient({ pi: pi as never, profile });
	// What the gateway serves the model as: Claude for Claude Messages, else OpenAI's.
	const served = setup.api === "anthropic-messages" ? CLAUDE_REF : OPENAI_REF;
	const host = setup.gateway
		? createFakeProvimuxBridge(events, {
				agentDir: dir,
				rootOrigin: "http://127.0.0.1:19002",
				catalog: catalogOf([
					summary(served, {
						...MEASURED,
						...(served === CLAUDE_REF ? { short: 300, long: 3600 } : {}),
						...setup.reading,
					}),
				]),
				routes: gatewayRoutes(
					id,
					setup.api,
					setup.gateway === "pool"
						? [gatewayAccount(ACCOUNT_A, {}, served), gatewayAccount(ACCOUNT_B, {}, served)]
						: [gatewayAccount(ACCOUNT_A, {}, served)],
				),
			})
		: undefined;
	const routes = new RouteReader(state, bridge);
	const gate = new PaidGate(
		state,
		routes,
		new KeeperPinController(bridge, routes.answers.provenAnswerOf, profile.summaryAttempts),
	);
	const clock = new ClockView(state, routes);
	const notes = new StatusNotes(state, routes, clock, gate);
	if (host) {
		bridge.register();
		// The answer's account, as pi-provimux confirms the turn (session-lifecycle.ts hands it to the ledger).
		bridge.onConfirmedTurnOutcome((event) => routes.answers.applyConfirmedOutcome(event));
		host.emitAttributed({ modelId: id, account: ACCOUNT_A, entry: served as R.Ref, billingMode: "per_use" });
	}

	const answeredAt = Date.now() - MINUTE;
	const user = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: answeredAt - 1_000 };
	const branch: SessionEntry[] = [];
	const answers = setup.answers ?? [{ cacheRead: 199_000, cacheWrite: 1_000 }];
	answers.forEach((usage, i) => {
		const at = answeredAt - (answers.length - 1 - i) * 1_000;
		const [by, byModel] = usage.by ? usage.by.split("/") : [provider, id];
		branch.push(
			{
				type: "message",
				id: `u${i}`,
				parentId: null,
				timestamp: new Date(at - 500).toISOString(),
				message: user,
			} as never,
			{
				type: "message",
				id: `a${i}`,
				parentId: `u${i}`,
				timestamp: new Date(at).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hello" }],
					timestamp: at,
					stopReason: "stop",
					provider: by,
					model: byModel,
					usage: { input: 10, output: 20, cacheWrite1h: undefined, ...usage },
				},
			} as never,
		);
	});
	const ctx = {
		hasUI: false,
		mode: "rpc",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: setup.contextTokens ?? 200_000 }),
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "policy-session",
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			isUsingOAuth: () => setup.login === true,
			getProvider: () => (setup.login ? { auth: { oauth: { isSubscription: true } } } : undefined),
			getRegisteredProviderConfig: () => setup.registered,
			getAvailable: () => [model],
		},
		compact: () => {
			compacts++;
		},
		ui: { notify: () => {}, setStatus: () => {} },
	} as unknown as ExtensionContext;
	let compacts = 0;
	/** The settings menu as `menu` left it: the rows and the selected row's description. */
	let menuShown = "";
	if (answers.length > 0 && setup.captured !== false) {
		const payload = setup.payload ?? payloadOf(setup.api, id);
		state.lastCtx = ctx as never;
		const cache = requestCache(payload, routes.longFor(model)?.value);
		state.captured = { model, at: answeredAt, tier: cache.tier, cache, transcript: [user as never], payload };
		// As the answer settles (session-lifecycle.ts's message_end).
		state.captured.settledLifetime = publishedLifetime(routes, model, state.captured);
		state.answerRequest = state.captured;
	}
	return {
		model,
		answeredAt,
		/** What the status reads: nothing quoted or latched. */
		status: () => notes.expiryState(ctx, clock.look(ctx)),
		statusLine: () => notes.expiryNote(ctx, clock.look(ctx)),
		/** The trigger 15 s before expiry: its result, the compactions it started, and the clock's view. */
		trigger: () => {
			const view = clock.look(ctx);
			const before = compacts;
			const result = compactBeforeExpiry({ state, routes, gate, clock }, ctx, 15_000, Date.now(), view, new Set());
			return { result, compacts: compacts - before, view };
		},
		state,
		gate,
		routes,
		ctx,
		host,
		dir,
		menuShown: () => menuShown,
		/** Opens /cache-keeper-settings in the TUI, moves to `label` and presses space there; the row as it then reads. */
		menu: async (label: string, presses = 1, scopeToDefaults = false) => {
			let shown = "";
			menuShown = "";
			const theme = {
				fg: (_tone: string, text: string) => text,
				bg: (_tone: string, text: string) => text,
				bold: (text: string) => text,
			};
			const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
			type Menu = { render: (width: number) => string[]; handleInput: (data: string) => void };
			const custom = async (build: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Menu) => {
				let finish = () => {};
				const done = new Promise<void>((resolve) => (finish = resolve));
				const menu = build({ requestRender() {} }, theme, null, finish);
				const selected = () =>
					(
						menu
							.render(400)
							.map(plain)
							.find((line) => line.startsWith("→")) ?? ""
					)
						.slice(1)
						.trim();
				if (scopeToDefaults) menu.handleInput(" ");
				for (let i = 0; i < 20 && !selected().startsWith(label); i++) menu.handleInput("\x1b[B");
				assert.ok(selected().startsWith(label), `the row ${label}`);
				for (let i = 0; i < presses; i++) menu.handleInput(" ");
				shown = selected();
				menuShown = menu.render(400).map(plain).join("\n");
				menu.handleInput("\x1b");
				await done;
			};
			const tui = { ...ctx, mode: "tui", hasUI: true, ui: { ...ctx.ui, theme, custom } };
			const catalogSync = new CatalogSync(state, bridge, routes, clock.showData);
			await openSettingsMenu(tui as never, {
				pi: pi as never,
				state,
				bridge,
				catalogSync,
				clock,
				notes,
				startTimer: () => {},
			});
			return shown;
		},
		cleanup: () => {
			host?.dispose();
			bridge.dispose();
			resetProfileRuntime(dir);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** The status and the trigger agree: a trigger compacts exactly where the status reads available. */
function agree(label: string, c: ReturnType<typeof connection>) {
	const status = c.status();
	const { result, compacts } = c.trigger();
	assert.equal(
		result === "compacting",
		status.kind === "available",
		`${label}: ${JSON.stringify(status)} / ${result}`,
	);
	assert.equal(compacts, result === "compacting" ? 1 : 0, label);
	return status;
}

test("off by default: the formats whose answers show only the cache's use keep the rule they had (the status and the trigger agree)", (t) => {
	for (const api of USE_FORMATS) {
		const c = connection({ api, measured: false });
		t.after(c.cleanup);
		const status = agree(api, c);
		assert.deepEqual(status, {
			kind: "waiting",
			cause: "answer",
			model: `openai/gpt-6.2-sol`,
			reason: "the last answer did not report which cache it wrote",
		});
		assert.equal(c.state.paidHalted, undefined, `${api}: nothing latched by reading the status`);
		assert.equal(c.state.modelDataSeenOff, false, `${api}: nor model data`);
	}
});

test("opted in, a measured lifetime and an answer that used the cache: OpenAI Responses (30 min and 12 h), Azure, Chat Completions and an included login", (t) => {
	const ttl = (value: string) => ({
		...responses("gpt-6.2-sol"),
		prompt_cache_options: { mode: "implicit", ttl: value },
	});
	const cases: [string, Setup, number][] = [
		["OpenAI Responses, 30 min", { api: "openai-responses" }, 1800],
		["OpenAI Responses, 30 min asked", { api: "openai-responses", payload: ttl("30m") }, 1800],
		["OpenAI Responses, 12 h asked", { api: "openai-responses", payload: ttl("12h") }, 43_200],
		["Azure OpenAI Responses", { api: "azure-openai-responses" }, 1800],
		["OpenAI Chat Completions", { api: "openai-completions" }, 1800],
		["an answer that only read", { api: "openai-responses", answers: [{ cacheRead: 200_000, cacheWrite: 0 }] }, 1800],
		["an included login with its own prices", { api: "openai-responses", login: true }, 1800],
	];
	for (const [label, setup, seconds] of cases) {
		const c = connection(setup);
		t.after(c.cleanup);
		const status = agree(label, c);
		assert.equal(status.kind, "available", label);
		if (status.kind !== "available") continue;
		assert.equal(status.rule, "measured", label);
		assert.match(
			status.caveats[0]!,
			new RegExp(`a measured cache lifetime of ${seconds === 1800 ? "30 min" : "12 h"}`),
			label,
		);
		assert.equal(status.caveats.includes(QUOTA_WARNING), setup.login === true, `${label}: the quota warning`);
		// The clock arms on the measured lifetime from the answer.
		assert.equal(c.trigger().view.sendBy, c.answeredAt + seconds * 1000, `${label}: send by`);
		assert.match(c.statusLine(), /armed on openai\/gpt-6\.2-sol;[^]*relies on a measured cache lifetime/, label);
	}
});

test("opted in, a lifetime that was not measured is never relied on where answers do not show it: per use and included alike", (t) => {
	const sources: [string, EntryValues, RegExp][] = [
		[
			"imported from models.dev",
			{ source: { short: "models.dev", long: "models.dev" } },
			/imported from models\.dev/,
		],
		["imported from pi.dev", { source: { short: "pi.dev", long: "pi.dev" } }, /imported from pi\.dev/],
		["declared by providers.dev", { source: { short: "providers.dev", long: "providers.dev" } }, /is not measured/],
		["from the provider's docs", { source: { short: "provider-docs", long: "provider-docs" } }, /is not measured/],
		["no source", { source: undefined }, /is not measured/],
		["no lifetime", { short: null, long: null }, /publishes no cache lifetime/],
	];
	for (const login of [false, true]) {
		for (const [label, reading, reason] of sources) {
			const c = connection({ api: "openai-responses", reading, login });
			t.after(c.cleanup);
			const status = agree(`${label}${login ? ", included" : ""}`, c);
			assert.equal(status.kind, "blocked", label);
			if (status.kind === "blocked") assert.match(status.reason, reason, label);
		}
	}
	// Nothing measured is read for the trigger, also with no answer yet: the route's lifetime is known first.
	const c = connection({ api: "openai-completions", reading: { source: { short: "models.dev" } }, answers: [] });
	t.after(c.cleanup);
	assert.equal(agree("before Turn 1", c).kind, "blocked");
});

test("opted in, what waits for the next answer: none yet, another model's, one that used no cache", (t) => {
	const cases: [string, Setup["answers"], string][] = [
		["before Turn 1", [], "no answer of this model since the last compaction"],
		[
			"another model's answer last",
			[{ cacheRead: 1, cacheWrite: 1, by: "anthropic/claude" }],
			"the latest answer on this branch is another model's",
		],
		[
			"no cache used",
			[{ cacheRead: 0, cacheWrite: 0 }],
			"the last answer neither read nor wrote the prompt cache, so no cache of this conversation is known",
		],
	];
	for (const [label, answers, reason] of cases) {
		const c = connection({ api: "openai-responses", answers });
		t.after(c.cleanup);
		assert.deepEqual(
			agree(label, c),
			{ kind: "waiting", cause: "answer", model: "openai/gpt-6.2-sol", reason },
			label,
		);
	}
});

test("Anthropic: an answer that only read inherits this model's earlier write on the branch; a pure read on Turn 1 does not", (t) => {
	const hour = { cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 };
	const read = { cacheRead: 200_000, cacheWrite: 0, cacheWrite1h: 0 };
	const inherits = connection({ api: "anthropic-messages", answers: [hour, read] });
	t.after(inherits.cleanup);
	assert.equal(agree("a read after a 1-hour write", inherits).kind, "available");
	const alone = connection({ api: "anthropic-messages", answers: [read] });
	t.after(alone.cleanup);
	assert.deepEqual(agree("a read alone", alone), {
		kind: "waiting",
		cause: "answer",
		model: "anthropic/claude-opus-5-5",
		reason: "the last answer wrote nothing to the cache, so it reported no lifetime",
	});
	// The opt-in changes nothing on Anthropic.
	const off = connection({ api: "anthropic-messages", answers: [hour, read], measured: false });
	t.after(off.cleanup);
	assert.equal(agree("opt-in off", off).kind, "available");
});

test("the status and the trigger agree on every format Pi has, opted in or not", (t) => {
	const formats: [string, string, string][] = [
		["anthropic-messages", "anthropic", "available"],
		["openai-responses", "openai", "available"],
		["azure-openai-responses", "openai", "available"],
		["openai-completions", "openai", "available"],
		["openai-codex-responses", "openai-codex", "blocked"],
		["provimux-codex-responses", "provimux", "blocked"],
		["google-generative-ai", "google", "blocked"],
		["mistral-conversations", "mistral", "blocked"],
		["bedrock-converse-stream", "amazon-bedrock", "blocked"],
	];
	for (const [api, provider, opted] of formats) {
		for (const measured of [true, false]) {
			const label = `${api}${measured ? ", opted in" : ""}`;
			const c = connection({
				api,
				provider,
				measured,
				// What each format's answers report: Anthropic's split, the others' cache use alone.
				answers: [
					api === "anthropic-messages"
						? { cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 }
						: { cacheRead: 199_000, cacheWrite: 1_000 },
				],
				...(api === "provimux-codex-responses" ? { registered: { api, streamSimple: () => undefined } } : {}),
			});
			t.after(c.cleanup);
			const status = agree(label, c);
			const expected = measured || api === "anthropic-messages" ? opted : opted === "available" ? "waiting" : opted;
			assert.equal(status.kind, expected, `${label}: ${JSON.stringify(status)}`);
		}
	}
});

test("through Provimux, a format with no send-time pin is never compacted before expiry: one account, then a pool, then a rewrite it can't say, opted in or not; Claude Messages, pinned at send, still is", (t) => {
	for (const api of ["openai-responses", "openai-completions"]) {
		for (const measured of [true, false]) {
			const label = `${api}${measured ? ", opted in" : ""}`;
			const c = connection({ api, gateway: "one account", measured });
			t.after(c.cleanup);
			const blocked = {
				kind: "blocked",
				scope: "route",
				reason: unpinnedGateway(api),
				model: "provimux/gpt-6.2-sol",
			};
			assert.deepEqual(agree(label, c), blocked, label);
			assert.equal(c.state.paidHalted, undefined, `${label}: the status quoted nothing, so latched nothing`);
			assert.match(
				c.statusLine(),
				new RegExp(`not on provimux/gpt-6\\.2-sol: Provimux has no send-time pin for ${api}`),
			);
			// The gateway's accounts change after the answer: a pool, then a rewrite it can't say. Still blocked, alike.
			c.host!.setRoutes(gatewayRoutes("gpt-6.2-sol", api, [gatewayAccount(ACCOUNT_A), gatewayAccount(ACCOUNT_B)]));
			assert.deepEqual(agree(`${label}, a pool since`, c), blocked, label);
			c.host!.setRoutes(gatewayRoutes("gpt-6.2-sol", api, [gatewayAccount(ACCOUNT_A, null)]));
			assert.deepEqual(agree(`${label}, a rewrite unknown since`, c), blocked, label);
		}
	}
	// Claude Messages through the same gateway: the tier rule, as before.
	const claude = connection({
		api: "anthropic-messages",
		gateway: "one account",
		answers: [{ cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 }],
	});
	t.after(claude.cleanup);
	assert.equal(agree("Claude Messages through Provimux", claude).kind, "available");
	// A pool from the start: the missing pin is named before the pool.
	const pool = connection({ api: "openai-responses", gateway: "pool" });
	t.after(pool.cleanup);
	assert.deepEqual(agree("a pool", pool), {
		kind: "blocked",
		scope: "route",
		reason: unpinnedGateway("openai-responses"),
		model: "provimux/gpt-6.2-sol",
	});
});

test("through Provimux, compacting before expiry is refused before it is sent where the billing changed since Pi went idle: as the gateway lists it, both ways and to not known, or as a response of the period showed it", (t) => {
	const MODE: Record<string, string> = { included: "plan allowance", usage_credits: "usage credits" };
	const words = (mode: string | null) => (mode ? MODE[mode]! : "billing not known");
	const billedOn = (mode: string | null) => {
		const account = gatewayAccount(ACCOUNT_A, {}, CLAUDE_REF);
		return gatewayRoutes("claude-opus-5-5", "anthropic-messages", [
			{ ...account, forecast: { ...account.forecast, billing_mode: mode as "per_use" } },
		]);
	};
	const idle = (was: string) => {
		const c = connection({
			api: "anthropic-messages",
			gateway: "one account",
			answers: [{ cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 }],
		});
		t.after(c.cleanup);
		c.host!.setRoutes(billedOn(was));
		startIdlePeriod(c.state, c.routes, c.gate, c.ctx, true);
		assert.equal(agree(`${was}, as Pi went idle`, c).kind, "available");
		return c;
	};
	const refused = (label: string, c: ReturnType<typeof connection>, reason: string) => {
		const status = agree(label, c);
		assert.equal(status.kind, "blocked", `${label}: ${JSON.stringify(status)}`);
		assert.equal((status as { reason?: string }).reason, reason, label);
		assert.equal(c.trigger().compacts, 0, `${label}: nothing compacted, so no summary sent`);
		assert.match(c.statusLine(), new RegExp(BILLING_CHANGED), label);
	};
	for (const [was, is] of [
		["usage_credits", "included"],
		["included", "usage_credits"],
		["included", null],
	] as const) {
		const label = `${was} -> ${is}`;
		const c = idle(was);
		c.host!.setRoutes(billedOn(is));
		refused(
			label,
			c,
			`${BILLING_CHANGED}: the gateway now lists account ${ACCOUNT_A} ${is ? `as billed on ${words(is)}` : "with its billing not known"} (${words(was)} when Pi went idle)`,
		);
		// Listed as when Pi went idle again: the rule as before.
		c.host!.setRoutes(billedOn(was));
		assert.equal(agree(`${label}, back`, c).kind, "available", label);
	}
	// A response of the period (a refresh or a summary through Provimux) showed another billing: refused for the rest of
	// the period, whatever the listing says.
	const c = idle("included");
	noteToldBilling(c.state.period!, "included", "usage_credits");
	refused(
		"a response showed it",
		c,
		`${BILLING_CHANGED}: a pi-cache-keeper request was billed on usage credits, the one before on plan allowance`,
	);
	// Pi's /compact (not timed) is not refused for it: the user asked for it.
	assert.equal(
		c.gate.preview("summary", c.ctx, { model: c.model, request: c.state.captured, size: 200_000 }).ok,
		true,
	);
});

test("through Provimux, compacting before expiry is refused before it is sent where the readings republish another billing class for the answer's mode since Pi went idle: both ways, keep-warm off and on", (t) => {
	const WORDS: Record<string, string> = { per_use: "billed per use", included: "included in a plan" };
	const rules = (billing: R.Billing) => [{ when: { billing_mode: "per_use" }, value: billing }] as R.Table<R.Billing>;
	const publish = (c: ReturnType<typeof connection>, billing: R.Billing) =>
		c.host!.setCatalog(
			catalogOf([summary(CLAUDE_REF, { ...MEASURED, short: 300, long: 3600, billingRules: rules(billing) })]),
		);
	for (const keepWarmMinutes of [0, 60]) {
		for (const [was, is] of [
			["included", "per_use"],
			["per_use", "included"],
		] as const) {
			const label = `keep-warm ${keepWarmMinutes}, ${was} -> ${is}`;
			const c = connection({
				api: "anthropic-messages",
				gateway: "one account",
				answers: [{ cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 }],
				reading: { billingRules: rules(was) },
				keepWarmMinutes,
			});
			t.after(c.cleanup);
			startIdlePeriod(c.state, c.routes, c.gate, c.ctx, true);
			assert.equal(c.state.period?.billing?.quoted, was, `${label}: quoted as Pi went idle`);
			assert.equal(agree(`${label}, as Pi went idle`, c).kind, "available", label);
			publish(c, is);
			const status = agree(label, c);
			assert.equal(status.kind, "blocked", `${label}: ${JSON.stringify(status)}`);
			assert.equal(
				(status as { reason?: string }).reason,
				`${BILLING_CHANGED}: ${WORDS[was]} when Pi went idle, ${WORDS[is]} now`,
				label,
			);
			assert.equal(c.trigger().compacts, 0, `${label}: nothing compacted, so no summary sent`);
			// Pi's /compact (not timed) is not refused for it.
			assert.equal(
				c.gate.preview("summary", c.ctx, { model: c.model, request: c.state.captured, size: 200_000 }).ok,
				true,
				label,
			);
			publish(c, was);
			assert.equal(agree(`${label}, back`, c).kind, "available", label);
		}
	}
});

test("the status reads the gate without latching: model data off is not latched for the session, and a halt the gate latched is reported", (t) => {
	const c = connection({ api: "openai-responses" });
	t.after(c.cleanup);
	const settings = join(c.dir, "settings.json");
	const saved = readFileSync(settings, "utf8");
	writeFileSync(settings, JSON.stringify({ cacheKeeper: { ...JSON.parse(saved).cacheKeeper, modelData: false } }));
	const preview = c.gate.preview("summary", c.ctx, { model: c.model, request: c.state.captured, size: 200_000 });
	assert.deepEqual(preview, { ok: false, reason: REFUSED.modelDataOff, halt: true });
	assert.equal(c.state.modelDataSeenOff, false, "the status latches no model data");
	assert.equal(c.state.paidHalted, undefined, "nor a halt");
	writeFileSync(settings, saved);
	assert.equal(agree("model data back on", c).kind, "available");
	// A halt the gate latched (here a refusal of the last refresh): the status says what the send will meet.
	c.state.paidHalted = REFUSED.price;
	assert.deepEqual(agree("halted", c), {
		kind: "blocked",
		scope: "route",
		reason: REFUSED.price,
		model: "openai/gpt-6.2-sol",
	});
});

test("the measured rule holds a cache to the lifetime it was written with: one that grows after the answer (30 min to 12 h) leaves compacting to Pi", (t) => {
	const changed = (model: string) => ({ kind: "waiting", cause: "answer", reason: LIFETIME_CHANGED, model });
	// providers.dev's lifetime on disk goes from 30 min to 12 h after the answer.
	const direct = connection({ api: "openai-responses" });
	t.after(direct.cleanup);
	assert.equal(agree("direct, as answered", direct).kind, "available");
	writeStore(direct.dir, store([summary(OPENAI_REF, { ...MEASURED, short: 43_200 })]));
	assert.deepEqual(agree("direct, 12 h published", direct), changed("openai/gpt-6.2-sol"));
	// A request after the answer that failed before using the cache is the latest request now; the cache is still the
	// one the answer wrote, under 30 min.
	const failed = connection({ api: "openai-responses" });
	t.after(failed.cleanup);
	const answered = failed.state.captured!;
	failed.state.captured = { ...answered, at: Date.now(), answeredAt: undefined, settledLifetime: undefined };
	assert.equal(agree("a failed request since, as answered", failed).kind, "available");
	writeStore(failed.dir, store([summary(OPENAI_REF, { ...MEASURED, short: 43_200 })]));
	assert.deepEqual(agree("a failed request since, 12 h published", failed), changed("openai/gpt-6.2-sol"));
	// The failed request asked for the long retention (12 h): the cache it did not write is not timed on it.
	const longer = connection({ api: "openai-responses" });
	t.after(longer.cleanup);
	const asked12h = { ...responses("gpt-6.2-sol"), prompt_cache_options: { mode: "implicit", ttl: "12h" } };
	longer.state.captured = {
		...longer.state.captured!,
		at: Date.now(),
		payload: asked12h,
		tier: "long",
		cache: requestCache(asked12h, "12h"),
		answeredAt: undefined,
		settledLifetime: undefined,
	};
	assert.deepEqual(agree("a failed request asking 12 h since", longer), changed("openai/gpt-6.2-sol"));
	// No answer that used the cache since the model or branch changed (the request it was kept on forgotten), and a
	// request since that failed: which cache is alive is not known.
	const forgotten = connection({ api: "openai-responses" });
	t.after(forgotten.cleanup);
	forgotten.state.answerRequest = undefined;
	forgotten.state.captured = { ...forgotten.state.captured!, answeredAt: undefined, settledLifetime: undefined };
	assert.deepEqual(agree("no answer since the model or branch changed", forgotten), {
		kind: "waiting",
		cause: "answer",
		reason: NO_CACHED_ANSWER,
		model: "openai/gpt-6.2-sol",
	});
	// The tier rule is held by the answer's own write, and does not read this.
	const claude = connection({ api: "anthropic-messages", answers: [{ cacheRead: 199_000, cacheWrite: 1_000 }] });
	t.after(claude.cleanup);
	writeStore(claude.dir, store([summary("anthropic/claude-opus-5-5", { ...MEASURED, short: 600, long: 3600 })]));
	const after = claude.status();
	assert.ok(after.kind !== "waiting" || after.reason !== LIFETIME_CHANGED, JSON.stringify(after));
});

test("the rule reads the lifetime's source from the catalog on disk now, not from the one the session started with", (t) => {
	const c = connection({ api: "openai-responses" });
	t.after(c.cleanup);
	assert.equal(agree("measured", c).kind, "available");
	writeStore(
		c.dir,
		store([summary(OPENAI_REF, { ...MEASURED, source: { short: "models.dev", long: "models.dev" } })]),
	);
	assert.deepEqual(agree("imported since", c), {
		kind: "blocked",
		scope: "route",
		reason:
			"the cache lifetime providers.dev publishes for this request is imported from models.dev, and only a measured one is relied on where answers do not show the lifetime",
		model: "openai/gpt-6.2-sol",
	});
});

test("after /resume: answers on the branch, but no request since, so no cache of this conversation is known yet", (t) => {
	for (const api of ["openai-responses", "anthropic-messages"]) {
		const c = connection({
			api,
			captured: false,
			...(api === "anthropic-messages"
				? { answers: [{ cacheRead: 0, cacheWrite: 200_000, cacheWrite1h: 200_000 }] }
				: {}),
		});
		t.after(c.cleanup);
		const status = agree(api, c);
		assert.equal(status.kind === "waiting" && status.reason, NO_REQUEST, api);
		assert.ok(c.statusLine().endsWith(`: ${NO_REQUEST}`), `${api}: no "nothing is compacted" tail`);
	}
});

test("the setting: 'Also on a measured lifetime' in /cache-keeper-settings, for this session or as the default", async (t) => {
	const session = connection({ api: "openai-responses", measured: false });
	t.after(session.cleanup);
	assert.equal(session.status().kind, "waiting");
	assert.match(await session.menu("Also on a measured lifetime"), /^Also on a measured lifetime\s+on · this session$/);
	assert.equal(session.state.own.compactBeforeExpiryMeasured, true);
	assert.equal(agree("on for this session", session).kind, "available");

	const folder = connection({ api: "openai-responses", measured: false });
	t.after(folder.cleanup);
	assert.match(await folder.menu("Also on a measured lifetime", 1, true), /^Also on a measured lifetime\s+on$/);
	const saved = JSON.parse(readFileSync(join(folder.dir, "settings.json"), "utf8")).cacheKeeper;
	assert.equal(saved.compactBeforeExpiryMeasured, true);
	assert.equal(folder.state.own.compactBeforeExpiryMeasured, undefined);
	assert.equal(agree("on by default", folder).kind, "available");
});

test("keep-warm's setting says a refresh's billing is the last answer's and not guaranteed", async (t) => {
	const c = connection({ api: "anthropic-messages", login: true });
	t.after(c.cleanup);
	assert.match(await c.menu("Keep the cache warm when idle", 0), /^Keep the cache warm when idle/);
	assert.match(
		c.menuShown().replace(/\s+/g, " "),
		/Billing: a refresh's billing is the last answer's, as of that answer, and not guaranteed: the provider can move the account between plan allowance and usage credits while Pi is idle, and only an answer shows how a request was billed; where a change of billing shows, warming stops\./,
	);
});
