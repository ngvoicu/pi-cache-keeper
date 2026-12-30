// Pi's two cache switches in models.json on a direct route (published-override.ts's `cacheSwitches`): written by
// pi-provimux's rule from the one entry's `cache.retention`, only on Pi's Messages and Responses formats, never where
// more than one entry may serve the route or the entry states no retention option for the format's API, and never any
// other `compat` key. The last tests load the written file through Pi's own model runtime and adapter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { planOverrides, type Written } from "../src/models-overrides.ts";
import { publishedOverride } from "../src/published-override.ts";
import { piRoute } from "../src/shown.ts";
import { ANTHROPIC_RETENTION, catalogOf, type Retention, summary } from "./data-fixture.ts";
import { adapterPayload, noNetwork } from "./keep-warm-cases.ts";

const AT = "2026-12-11T12:00:00.000Z";
const CACHE_SWITCHES = ["supportsExplicitPromptCacheMode", "supportsLongCacheRetention"];

const ttlOption = (profile: string, path: string, value: string) => ({
	profile,
	when: { api: "responses" },
	settings: [{ location: "body" as const, path, scope: "request" as const, value }],
});
/** GPT-6 as providers.dev publishes it: 30 minutes and 12 hours, both at `/prompt_cache_options/ttl` on Responses. */
const EXPLICIT_RETENTION: Retention = {
	options: [
		ttlOption("30m", "/prompt_cache_options/ttl", "30m"),
		ttlOption("12h", "/prompt_cache_options/ttl", "12h"),
	],
};
const RETENTION_24H: Retention = {
	options: [
		ttlOption("in_memory", "/prompt_cache_retention", "in_memory"),
		ttlOption("24h", "/prompt_cache_retention", "24h"),
	],
};
/** An entry that publishes both settings Pi's adapter can send for its long tier, in either order. */
const BOTH_30M_FIRST: Retention = {
	options: [ttlOption("30m", "/prompt_cache_options/ttl", "30m"), ttlOption("24h", "/prompt_cache_retention", "24h")],
};
const BOTH_24H_FIRST: Retention = { options: [...BOTH_30M_FIRST.options].reverse() };
const FIVE_MINUTES_ONLY: Retention = { options: [ANTHROPIC_RETENTION.options[0]!] };

const entry = (ref: string, retention: Retention | null, more = {}) =>
	summary(ref, { window: 400_000, maxOutput: 128_000, short: 1800, long: 43_200, retention, ...more });
const data = catalogOf([
	entry("openai/gpt-6-astra-healthcare", EXPLICIT_RETENTION),
	entry("openai/gpt-6-retained", RETENTION_24H),
	entry("openai/gpt-6-both", BOTH_30M_FIRST),
	entry("openai/gpt-6-both-reversed", BOTH_24H_FIRST),
	entry("openai/gpt-6-other", { options: [ttlOption("1h", "/prompt_cache_options/ttl", "1h")] }),
	entry("openai/gpt-6-unstated", null),
	entry("anthropic/claude-hour", ANTHROPIC_RETENTION),
	entry("anthropic/claude-five", FIVE_MINUTES_ONLY),
	// A gateway's Claude entry whose retention control is published for Responses only (as Vercel's): nothing for Messages.
	entry("anthropic/claude-elsewhere", { options: [ttlOption("1h", "/cache_ttl", "1h")] }),
	entry("anthropic/claude-listed", ANTHROPIC_RETENTION, { entry: false }),
]);
const switchesOf = (provider: string, id: string, api?: string, subscribed = false) =>
	publishedOverride(data, piRoute({ provider, id }, subscribed), AT, api).compat;

test("Responses: the explicit mode where the entry publishes ttl 30m, else 24h retention where it publishes that, else neither", () => {
	assert.deepEqual(switchesOf("openai", "gpt-6-astra-healthcare", "openai-responses"), {
		supportsExplicitPromptCacheMode: true,
		supportsLongCacheRetention: true,
	});
	assert.deepEqual(switchesOf("openai", "gpt-6-retained", "openai-responses"), {
		supportsExplicitPromptCacheMode: false,
		supportsLongCacheRetention: true,
	});
	assert.deepEqual(
		switchesOf("openai", "gpt-6-other", "openai-responses"),
		{ supportsExplicitPromptCacheMode: false, supportsLongCacheRetention: false },
		"a retention control that publishes neither setting Pi's adapter sends: Pi asks no long cache",
	);
});

test("Responses: an entry that publishes both ttl 30m and 24h retention gets the explicit mode, so Pi asks 30m and never 24h", async (t) => {
	noNetwork(t);
	const dir = mkdtempSync(join(tmpdir(), "pck-switches-both-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pi = await piModel(join(dir, "models.json"), "openai", "gpt-6-astra-healthcare");
	for (const id of ["gpt-6-both", "gpt-6-both-reversed"]) {
		const switches = switchesOf("openai", id, "openai-responses");
		assert.deepEqual(
			switches,
			{ supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: true },
			`${id}: the explicit mode is tried first, whichever option the entry lists first`,
		);
		const model = { ...pi, compat: { ...pi.compat, ...switches } };
		const sent = await adapterPayload(model, { cacheRetention: "long" });
		assert.deepEqual(sent.prompt_cache_options, { ttl: "30m" }, `${id}: Pi's long tier states 30m`);
		assert.equal(sent.prompt_cache_retention, undefined, `${id}: and no 24h beside it`);
	}
});

test("Messages: long retention only where the entry publishes ttl 1h; the explicit mode is not Messages' switch", () => {
	assert.deepEqual(switchesOf("anthropic", "claude-hour", "anthropic-messages"), { supportsLongCacheRetention: true });
	assert.deepEqual(switchesOf("anthropic", "claude-five", "anthropic-messages"), {
		supportsLongCacheRetention: false,
	});
});

test("no switch where providers.dev cannot say which entry's retention applies, or says nothing of it", () => {
	assert.equal(switchesOf("openai", "gpt-6-unstated", "openai-responses"), undefined, "no retention control stated");
	assert.equal(
		switchesOf("anthropic", "claude-elsewhere", "anthropic-messages"),
		undefined,
		"a retention control for Responses only says nothing of Messages: Pi's 1-hour ask is left as Pi has it",
	);
	assert.equal(switchesOf("anthropic", "claude-listed", "anthropic-messages"), undefined, "listing-only: no entry");
	assert.equal(switchesOf("anthropic", "unheld", "anthropic-messages"), undefined, "no reading at all");
	for (const api of [undefined, "openai-completions", "azure-openai-responses", "openai-codex-responses"])
		assert.equal(
			switchesOf("openai", "gpt-6-astra-healthcare", api),
			undefined,
			`${api}: not a format with these switches`,
		);
	// Two entries on Pi's login: the request may reach either, so neither's retention decides (nor any lifetime).
	const twoOnLogin = catalogOf(
		[
			entry("acme/model", EXPLICIT_RETENTION, { recommendedApi: "responses" }),
			entry("acme-plan/model", RETENTION_24H, { access: "subscription", recommendedApi: "responses" }),
		],
		{ piProviders: { acme: { apiKey: ["acme"], login: ["acme-plan", "acme"] } } },
	);
	const ambiguous = publishedOverride(
		twoOnLogin,
		piRoute({ provider: "acme", id: "model" }, true),
		AT,
		"openai-responses",
	);
	assert.equal(ambiguous.compat, undefined);
	assert.equal(ambiguous.promptCache, undefined);
	assert.deepEqual(
		publishedOverride(twoOnLogin, piRoute({ provider: "acme", id: "model" }, false), AT, "openai-responses").compat,
		{ supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: true },
		"the key reaches one entry: its switches",
	);
});

test("models.json gets the two cache switches and no other compat key; the user's own keys stay through writes and removals", () => {
	const want = (): Written =>
		({
			compat: { supportsLongCacheRetention: true, forceAdaptiveThinking: true, supportsToolSearch: true },
		}) as Written;
	const user = { supportsStrictMode: true, supportsExplicitPromptCacheMode: false };
	const file = {
		providers: { openai: { modelOverrides: { m: { compat: { ...user } as Record<string, unknown> } } } },
	};
	const plan = planOverrides(file, {}, [{ provider: "openai", id: "m" }], want);
	const compat = (plan.file.providers as typeof file.providers).openai.modelOverrides.m.compat;
	assert.deepEqual(
		compat,
		{ ...user, supportsLongCacheRetention: true },
		"only a cache switch, and not over the user's",
	);
	assert.deepEqual(plan.written, { openai: { m: { compat: { supportsLongCacheRetention: true } } } });
	// The data later states nothing: the written switch is taken out, the user's keys stay.
	const removed = planOverrides(plan.file, plan.written, [{ provider: "openai", id: "m" }], () => ({}));
	assert.deepEqual((removed.file.providers as typeof file.providers).openai.modelOverrides.m.compat, user);
	assert.deepEqual(removed.written, {});
	// A switch the user changed after it was written is theirs.
	const edited = structuredClone(plan.file) as typeof file;
	edited.providers.openai.modelOverrides.m.compat.supportsLongCacheRetention = false;
	const kept = planOverrides(edited, plan.written, [{ provider: "openai", id: "m" }], () => ({}));
	assert.equal(
		(kept.file.providers as typeof file.providers).openai.modelOverrides.m.compat.supportsLongCacheRetention,
		false,
	);
	// Every override this file can produce names only the two switches.
	for (const [provider, id, api] of [
		["openai", "gpt-6-astra-healthcare", "openai-responses"],
		["openai", "gpt-6-retained", "openai-responses"],
		["anthropic", "claude-hour", "anthropic-messages"],
	] as const)
		for (const key of Object.keys(switchesOf(provider, id, api) ?? {})) assert.ok(CACHE_SWITCHES.includes(key), key);
});

// ------------------------------------------------------------------------------- through Pi's own runtime

/** Pi 1.11.0's model `provider/id` as its runtime resolves it with `models.json` at `path`; nothing fetched. */
async function piModel(
	path: string,
	provider: string,
	id: string,
): Promise<Model<Api> & { compat?: Record<string, unknown> }> {
	const runtime = await ModelRuntime.create({
		authPath: join(path, "..", "auth.json"),
		modelsPath: path,
		refreshOnCreate: false,
	});
	const model = runtime.getModel(provider, id);
	assert.ok(model, `Pi 1.11.0 lists ${provider}/${id}`);
	return model;
}

test("Pi's runtime takes the switches from models.json over its catalog: a GPT-6 id Pi lists without the explicit mode asks ttl 30m, not 24h", async (t) => {
	noNetwork(t);
	const dir = mkdtempSync(join(tmpdir(), "pck-switches-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "models.json");
	const id = "gpt-6-astra-healthcare";
	const before = await piModel(path, "openai", id);
	assert.notEqual(before.compat?.supportsExplicitPromptCacheMode, true, "Pi's catalog has no explicit mode for it");
	const asked = await adapterPayload(before, { cacheRetention: "long" });
	assert.equal(asked.prompt_cache_retention, "24h", "so Pi asks a lifetime providers.dev does not publish");

	const plan = planOverrides({}, {}, [{ provider: "openai", id }], () =>
		publishedOverride(data, piRoute({ provider: "openai", id }, false), AT, "openai-responses"),
	);
	writeFileSync(path, JSON.stringify(plan.file));
	const after = await piModel(path, "openai", id);
	assert.equal(after.compat?.supportsExplicitPromptCacheMode, true);
	assert.equal(after.compat?.supportsLongCacheRetention, true);
	const sent = await adapterPayload(after, { cacheRetention: "long" });
	assert.deepEqual(sent.prompt_cache_options, { ttl: "30m" }, "the lifetime the entry publishes");
	assert.equal(sent.prompt_cache_retention, undefined);
	assert.deepEqual(
		Object.keys(after.compat ?? {}).filter((key) => !Object.hasOwn(before.compat ?? {}, key)),
		CACHE_SWITCHES.filter((key) => !Object.hasOwn(before.compat ?? {}, key)),
		"no other compat key added",
	);
});

test("Pi's runtime: a Claude entry that publishes 1h keeps Pi's ttl 1h; one that publishes only 5m stops Pi asking 1h", async (t) => {
	noNetwork(t);
	const dir = mkdtempSync(join(tmpdir(), "pck-switches-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "models.json");
	const id = "claude-sonnet-4-6";
	const catalogs = {
		hour: catalogOf([entry(`anthropic/${id}`, ANTHROPIC_RETENTION)]),
		five: catalogOf([entry(`anthropic/${id}`, FIVE_MINUTES_ONLY)]),
	};
	const ttls: Record<string, unknown> = {};
	for (const [name, catalog] of Object.entries(catalogs)) {
		const plan = planOverrides({}, {}, [{ provider: "anthropic", id }], () =>
			publishedOverride(catalog, piRoute({ provider: "anthropic", id }, false), AT, "anthropic-messages"),
		);
		writeFileSync(path, JSON.stringify(plan.file));
		const model = await piModel(path, "anthropic", id);
		const sent = await adapterPayload(model, { cacheRetention: "long" });
		const system = sent.system as Array<{ cache_control?: { ttl?: string } }>;
		ttls[name] = system.at(-1)?.cache_control?.ttl;
	}
	assert.deepEqual(ttls, { hour: "1h", five: undefined });
});
