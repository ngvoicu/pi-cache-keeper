// The retention option each request states (retention.ts, request-retention.ts): the option providers.dev publishes
// for the tier, written at Pi's model runtime over what Pi's adapter built, `short` by default.
import { sourceWords } from "../src/compact-policy.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import {
	adapterPayload,
	GPT_DATA,
	MODELS,
	noNetwork,
	piContext,
	systemAndUser,
	viaRealAdapter,
	withRetention,
} from "./keep-warm-cases.ts";
import { clock, clockText, dir, fresh, harness, HOUR, PMX_ACCOUNT, useGateway } from "./keep-warm-harness.ts";
import { catalogOf, store, summary, writeStore, type EntryValues } from "./data-fixture.ts";
import { publishedOverride } from "../src/published-override.ts";
import * as R from "../readings/index.ts";
import { type RetentionWire, summaryLimitFailure, withRetentionSettings } from "../src/cached-request.ts";
import { sendChecked } from "../src/paid-gate.ts";
import { RouteReader } from "../src/route-reader.ts";
import { bindRequestRetention, withOneLifetime } from "../src/request-retention.ts";
import { gatewayRoute, piRoute, retentionWire, shownValues } from "../src/shown.ts";

/** The pinned v3 examples (tests/fixtures/examples.json) as a catalog. */
function examples(): {
	catalog: R.ReadingsCatalog;
	raw: {
		providers: R.ProviderReadings[];
		directory: { pi_routes: { pi_provider: string; login: string[] | null }[] };
	};
} {
	const raw = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8"));
	const meta = {
		contract_version: raw.contract_version,
		dataset_version: raw.dataset_version,
		generated_at: raw.generated_at,
		directory: raw.directory,
	};
	return { catalog: R.createReadingsCatalog(meta, raw.providers, true), raw };
}

const ttl = (value: string) => ({ path: "/prompt_cache_options/ttl", scope: "request", value });

test("the option a tier states, as providers.dev publishes it: GPT-6, Meta, Qwen and Kimi by their own fields, Bedrock without settings, nothing on a sign-in or a route whose entries disagree", () => {
	const { catalog, raw } = examples();
	const wire = (route: ReturnType<typeof piRoute>, api: string, tier: "short" | "long") =>
		retentionWire(catalog, route, api, tier);
	const gpt = piRoute({ provider: "openai", id: "gpt-6.3-astra" }, false);
	assert.deepEqual(wire(gpt, "openai-responses", "long"), {
		profile: "12h",
		settings: [ttl("12h")],
		clears: ["/prompt_cache_retention"],
	});
	assert.deepEqual(wire(gpt, "openai-responses", "short"), {
		profile: "30m",
		settings: [ttl("30m")],
		clears: ["/prompt_cache_retention"],
	});
	assert.equal(wire(gpt, "openai-completions", "long"), null, "GPT-6 publishes its options for Responses only");

	const meta = piRoute({ provider: "meta", id: "muse-ember-1.0" }, false);
	assert.deepEqual(wire(meta, "openai-responses", "long"), {
		profile: "24h",
		settings: [{ path: "/prompt_cache_retention", scope: "request", value: "24h" }],
		clears: ["/prompt_cache_options/ttl"],
	});
	assert.equal(wire(meta, "openai-responses", "short")?.profile, "in_memory");

	// Qwen through a gateway account that names its entry (no Pi provider reaches alibaba); Kimi on Pi's moonshotai.
	const mode = { path: "/prompt_cache_options/mode", scope: "request", value: "implicit" };
	for (const route of [
		gatewayRoute({ id: "qwen4-max" }, [
			{ provider: "alibaba", entry: "alibaba/qwen4-max", subscription: false, account: "a" },
		]),
		piRoute({ provider: "moonshotai", id: "kimi-k3" }, false),
	]) {
		const label = JSON.stringify(route).slice(0, 60);
		const long = wire(route, "openai-completions", "long");
		assert.deepEqual(long?.settings, [mode, ttl("1h")], label);
		assert.deepEqual(long?.clears, ["/prompt_cache_retention"], label);
		assert.deepEqual(wire(route, "openai-completions", "short")?.settings, [mode, ttl("5m")], label);
		// On Messages, a request-level cache_control.
		assert.deepEqual(
			wire(route, "anthropic-messages", "long")?.settings,
			[
				{ path: "/cache_control/type", scope: "request", value: "ephemeral" },
				{ path: "/cache_control/ttl", scope: "request", value: "1h" },
			],
			label,
		);
	}

	// Bedrock publishes 5m and 1h with no body setting: a wire without settings, so nothing is written.
	const bedrock = wire(
		piRoute({ provider: "amazon-bedrock", id: "anthropic.claude-fable-5-2" }, false),
		"anthropic-messages",
		"long",
	);
	assert.equal(bedrock?.profile, "1h");
	assert.deepEqual(bedrock?.settings, []);
	const request = { model: "m", prompt_cache_retention: "24h", messages: [] };
	assert.equal(withRetentionSettings(request, bedrock!), request, "nothing written, nothing cleared");

	// ChatGPT sign-in: every openai-codex entry publishes no option, and both routes Pi signs in on reach them (the
	// directory's listing), so no option is stated on either, also where the openai entry beside it publishes two.
	const login = raw.providers.find((p) => p.provider === "openai-codex");
	assert.ok(login && login.readings.length > 0);
	const listing = raw.directory.pi_routes;
	assert.deepEqual(listing.find((row) => row.pi_provider === "openai-codex")?.login, ["openai-codex"]);
	assert.ok(listing.find((row) => row.pi_provider === "openai")?.login?.includes("openai-codex"));
	for (const reading of login.readings) {
		const decoded = R.decodeReading("openai-codex", reading);
		assert.equal(decoded.cache?.retention?.options.length ?? 0, 0, reading.model);
		for (const provider of ["openai", "openai-codex"])
			for (const api of ["openai-responses", "openai-codex-responses"])
				for (const tier of ["short", "long"] as const)
					assert.equal(
						wire(piRoute({ provider, id: reading.model }, true), api, tier),
						null,
						`${provider} sign-in ${reading.model} ${api} ${tier}`,
					);
	}
	// The openai sign-in route on gpt-6.3-astra reaches the codex entry and the API's: they disagree, so none.
	assert.equal(wire(piRoute({ provider: "openai", id: "gpt-6.3-astra" }, true), "openai-responses", "long"), null);
});

test("models.json keeps the static short write price even when a request can ask for 12h", () => {
	const { catalog } = examples();
	const route = piRoute({ provider: "openai", id: "gpt-6.3-astra" }, false);
	const at = new Date().toISOString();
	const written = publishedOverride(catalog, route, at, "openai-responses");
	const write = (lifetime: string | null) =>
		shownValues(catalog, route, { input_tokens: 1000, lifetime, service_tier: null, at, api: "openai-responses" })
			.price.cache_write;
	assert.equal(written.cost?.cacheWrite, write(null), "models.json: the price of a request that asks no lifetime");
	assert.equal(write(null), write("30m"), "which is the short profile's");
	assert.ok((write("12h") as number) > (write("30m") as number), "below the 12h write price");
});

test("a request-level option is written only where the request keeps one lifetime: beside Pi's hour in its blocks, a five-minute request option leaves Pi's request as it was", () => {
	const option = (ttl: string): RetentionWire => ({
		profile: ttl,
		settings: [
			{ path: "/cache_control/type", scope: "request", value: "ephemeral" },
			{ path: "/cache_control/ttl", scope: "request", value: ttl },
		],
		clears: ["/prompt_cache_retention"],
	});
	const marked = (ttl?: string) => ({
		model: "kimi-k3",
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }],
		messages: [{ role: "user", content: "hi" }],
	});
	const hourBlocks = marked("1h");
	assert.equal(withOneLifetime(hourBlocks, option("5m")), hourBlocks, "an hour and five minutes: Pi's request");
	assert.deepEqual(withOneLifetime(hourBlocks, option("1h")).cache_control, { type: "ephemeral", ttl: "1h" });
	assert.deepEqual(withOneLifetime(marked(), option("5m")).cache_control, { type: "ephemeral", ttl: "5m" });
	// A request that already carries two keeps them: the option is not what made it so.
	const two = {
		...marked("1h"),
		messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
	};
	assert.deepEqual(withOneLifetime(two, option("5m")).cache_control, { type: "ephemeral", ttl: "5m" });
	assert.equal(withOneLifetime(hourBlocks, null), hourBlocks);
});

// ------------------------------------------------------------------- through the runtime a started session binds

/** Pi's real adapter for `model`, building with the options the runtime passes it (its tier included); nothing sent. */
const realStream =
	(model: { api: string }) => (options: Record<string, unknown> & { onPayload: (p: unknown) => unknown }) => ({
		result: async () => {
			const { streamSimple } = await import(`@earendil-works/pi-ai/api/${model.api}`);
			return streamSimple(model, piContext(systemAndUser), {
				...options,
				apiKey: "sk-fixture",
				maxRetries: 0,
				onPayload: async (params: unknown) => {
					await options.onPayload(params);
					throw new Error("captured without transport");
				},
			}).result();
		},
	});

/** What one call through the session's runtime sends: Pi's turn (no tier asked), or a call that asks `asked`. */
async function through(h: ReturnType<typeof harness>, asked?: string): Promise<Record<string, unknown>> {
	let sent: Record<string, unknown> | undefined;
	const registry = h.ctx.modelRegistry as { streamSimple: (...args: unknown[]) => unknown };
	const call = registry.streamSimple(h.ctx.model, piContext(systemAndUser), {
		sessionId: "s1",
		...(asked ? { cacheRetention: asked } : {}),
		onPayload: (payload: Record<string, unknown>) => {
			sent = payload;
			return undefined;
		},
	}) as { result: () => Promise<unknown> };
	await call.result().catch(() => undefined);
	assert.ok(sent, "the adapter built the request");
	return sent;
}

type Case = {
	model: Record<string, unknown> & { provider: string; id: string; api: string };
	cacheKeeper?: Record<string, unknown>;
	env?: string;
	ui?: boolean;
	/** Through the Provimux gateway; "rebinding" from before the first turn. */
	gateway?: boolean | "rebinding";
	/** What the gateway's entry publishes; 30 minutes and 12 hours where not given. */
	published?: EntryValues;
	more?: Record<string, unknown>[];
};

/** A session started on `c.model` with these settings, through Pi's real adapter. */
async function started(t: { after: (fn: () => void) => void }, c: Case) {
	clock();
	fresh();
	withRetention(t, c.env);
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeeper: { keepWarmMinutes: 0, ...c.cacheKeeper } }));
	if (c.gateway) gateway(t, c.model.id, c.gateway === "rebinding", c.published);
	return harness({
		model: {
			...c.model,
			cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
			// The lifetimes providers.dev publishes: OpenAI's 30 minutes and 12 hours, five minutes and the hour elsewhere.
			promptCache: c.model.provider === "openai" ? GPT_DATA : { short: 300, long: 3600 },
		},
		sent: await adapterPayload(c.model, { cacheRetention: "short" }, systemAndUser),
		stream: realStream(c.model),
		started: true,
		...(c.ui ? { ui: true } : {}),
		...(c.more ? { moreModels: c.more } : {}),
	});
}

const lifetimes = (payload: Record<string, unknown>) => ({
	options: payload.prompt_cache_options,
	retention: payload.prompt_cache_retention,
});

const GPT = MODELS.openai["gpt-6.1-sol"];
const PI_24H = MODELS.openai["gpt-6-astra-healthcare"];
const CLAUDE = MODELS.anthropic["claude-sonnet-4-6"];
const KIMI = MODELS.moonshotai["kimi-k3"];
/** GPT-6.3 Astra as pi-provimux registers it; `explicit` false: Pi's long tier asks its own 24 hours there. */
const gatewayGpt = (explicit = true) => ({
	provider: "provimux",
	id: "gpt-6.3-astra",
	api: "openai-responses",
	baseUrl: "http://127.0.0.1:19002/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 922_000,
	maxTokens: 128_000,
	cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	compat: { supportsExplicitPromptCacheMode: explicit, supportsLongCacheRetention: true },
});

const GATEWAY_LIFETIMES: EntryValues = { short: 1800, long: 43_200 };

function gateway(
	t: { after: (fn: () => void) => void },
	id: string,
	rebindPending = false,
	published = GATEWAY_LIFETIMES,
) {
	const ref = `openai/${id}`;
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
		readings: [summary(ref, published)],
		keeperPinFormats: ["messages", "responses"],
		rebindPending,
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
}

const retentionLine = (shown: string) => shown.split("\n").find((line) => line.startsWith("cache retention:")) ?? "";

test("retention: short by default asks the published short option; a saved long, or PI_CACHE_RETENTION=long with none saved, asks the published long one as it is, and a saved setting wins over PI_CACHE_RETENTION", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	// Nothing saved and no PI_CACHE_RETENTION: short, the published 30m, with its write price.
	{
		const h = await started(t, { model: GPT, ui: true });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "30m" }, retention: undefined });
		assert.match(
			retentionLine(await h.command("cache-keeper")),
			/^cache retention: short: asks the short lifetime providers\.dev publishes for the model in use\. On openai\/gpt-6\.1-sol: 30m.*; cache writes cost \$\S+ per 1M tokens at 30m\. This session asks 30m\.$/,
		);
		h.emit("agent_settled");
		assert.match(h.statuses.at(-1)?.text ?? "", /^short 30m \(in use\) · long 12h · sent 30m · /);
	}
	// A saved long: 12h on the turn and on a summary that asks long itself, with its write price; nothing to confirm.
	{
		const h = await started(t, { model: GPT, cacheKeeper: { cacheRetention: "long" }, ui: true });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "12h" }, retention: undefined });
		assert.deepEqual(lifetimes(await through(h, "long")), { options: { ttl: "12h" }, retention: undefined });
		assert.match(
			retentionLine(await h.command("cache-keeper")),
			/^cache retention: long: asks the long lifetime providers\.dev publishes for the model in use\. On openai\/gpt-6\.1-sol: 12h.*; cache writes cost \$\S+ per 1M tokens at 12h\. This session asks 12h\.$/,
		);
		h.emit("agent_settled");
		assert.match(h.statuses.at(-1)?.text ?? "", /^long 12h \(in use\) · short 30m · sent 12h · /);
		assert.deepEqual(
			h.said.filter(({ text }) => text.startsWith("pi-cache-keeper · cache retention")),
			[],
			"no notice: the saved setting is the choice",
		);
	}
	// PI_CACHE_RETENTION decides only where nothing is saved: long there, and a saved value over it either way.
	{
		const h = await started(t, { model: GPT, env: "long" });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "12h" }, retention: undefined });
	}
	{
		const h = await started(t, { model: GPT, env: "long", cacheKeeper: { cacheRetention: "short" }, ui: true });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "30m" }, retention: undefined });
	}
	{
		const h = await started(t, { model: GPT, env: "short", cacheKeeper: { cacheRetention: "long" }, ui: true });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "12h" }, retention: undefined });
	}
	// Where Pi asks its own 24 hours, the published 12h in their place; Kimi K3's hour; Claude's hour in Pi's own blocks.
	{
		const h = await started(t, { model: PI_24H, env: "long" });
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl: "12h" }, retention: undefined });
	}
	{
		const h = await started(t, { model: KIMI, env: "long" });
		assert.deepEqual(lifetimes(await through(h)), {
			options: { mode: "implicit", ttl: "1h" },
			retention: undefined,
		});
	}
	{
		const h = await started(t, { model: CLAUDE, env: "long" });
		const sent = await through(h);
		const piOwn = await adapterPayload(CLAUDE, { cacheRetention: "long" }, systemAndUser);
		assert.deepEqual(sent, piOwn, "Claude's request is Pi's own");
		assert.match(JSON.stringify(sent), /"ttl":"1h"/);
	}
	// Pi's own compaction asks "none": it passes untouched.
	{
		const h = await started(t, { model: GPT, env: "long" });
		const piNone = await adapterPayload(GPT, { cacheRetention: "none" }, systemAndUser);
		assert.deepEqual(await through(h, "none"), piNone);
	}
	// Through a gateway: the same 12h, whether Pi states its 30m or asks its own 24 hours.
	for (const explicit of [true, false]) {
		const h = await started(t, { model: gatewayGpt(explicit), env: "long", gateway: true });
		assert.deepEqual(
			lifetimes(await through(h)),
			{ options: { ttl: "12h" }, retention: undefined },
			String(explicit),
		);
	}
});

test("a published option measured under its value is timed on what is published: OpenRouter's GPT-6.2 Astra states its 30m option and counts down its 25 min, kept warm on them", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	withRetention(t, undefined);
	const id = "openai/gpt-6.2-astra";
	const cost = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 };
	// A window the harness's 600k context stays under 90% of, so the session goes idle rather than compacting.
	const model = { ...MODELS.openrouter[id], contextWindow: 1_000_000, cost };
	const sent = await adapterPayload(model, { cacheRetention: "short" }, systemAndUser);
	assert.equal(sent.prompt_cache_options, undefined, "Pi's own request states no lifetime");
	clock();
	fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false, minContextTokens: 100_000 });
	// As providers.dev publishes it: the 30m option measured at 25 min, the 12h one at 12 h.
	const option = (value: string) => ({
		profile: value,
		when: { api: "chat-completions" },
		settings: [{ location: "body", path: "/prompt_cache_options/ttl", scope: "request", value }],
	});
	const reading = summary(`openrouter/${id}`, {
		window: 1_000_000,
		maxOutput: 128_000,
		short: 1500,
		long: 43_200,
		cost,
		retention: { options: [option("30m"), option("12h")] } as never,
	});
	writeStore(dir, store([reading], { piProviders: { openrouter: { apiKey: ["openrouter"], login: null } } }));
	const h = harness({ model, sent, stream: viaRealAdapter(model), started: true, ui: true });
	h.emit("agent_settled");
	const shown = await h.command("cache-keeper");
	assert.match(
		shown,
		/\ncache: 25m left \(lifetime 25 min, published by providers\.dev: stated by providers\.dev, asked by the request\)\n/,
	);
	const footer = h.statuses.at(-1)?.text ?? "";
	// The countdown and the tier at the published 25 min; the request as it states its option, no warning.
	assert.equal(
		footer,
		`cache warm · 25m left · keep-warm 2h until ${clockText(Date.now() + 2 * HOUR)}, 0 of 8 refreshes · short 25m (in use) · long 12h · sent 30m · api $2/$8 per M`,
	);
	assert.doesNotMatch(footer, /⚠/, "no warning: the request states the option the countdown is published for");
	await h.idle(1_600_000);
	assert.deepEqual(
		h.warms.map(({ at }) => at),
		[1_426_000],
		"one refresh before the published 25 min end, not the 30 stated",
	);
	const [refresh] = h.warms;
	assert.deepEqual((refresh!.payload as Record<string, unknown>).prompt_cache_options, { ttl: "30m" });
});

test("through a gateway that is rebinding or without protocol 3, a conversation keeps the option it asked: long stays 12h and short 30m", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	type Fake = { setRebindPending(on: boolean): void; setProtocol(status: unknown): void };
	const unconfirmed: [string, (fake: Fake, on: boolean) => void][] = [
		["rebinding", (fake, on) => fake.setRebindPending(on)],
		[
			"without protocol 3",
			(fake, on) =>
				fake.setProtocol(on ? { supported: false, reason: "unreachable" } : { supported: true, version: 3 }),
		],
	];
	for (const [env, ttl] of [
		["long", "12h"],
		[undefined, "30m"],
	] as const) {
		for (const [state, set] of unconfirmed) {
			const label = `${env ?? "short"}, ${state}`;
			const h = await started(t, { model: gatewayGpt(), env, gateway: true });
			const fake = (h as unknown as { gateway: Fake }).gateway;
			const asked = async () => lifetimes(await through(h));
			assert.deepEqual(await asked(), { options: { ttl }, retention: undefined }, `${label}: confirmed`);
			set(fake, true);
			assert.deepEqual(await asked(), { options: { ttl }, retention: undefined }, label);
			assert.match(
				retentionLine(await h.command("cache-keeper")),
				new RegExp(`This session asks ${ttl}\\.$`),
				label,
			);
			set(fake, false);
			assert.deepEqual(await asked(), { options: { ttl }, retention: undefined }, `${label}: confirmed again`);
		}
	}
});

// The known gap: a gateway unconfirmed from the session's first turn never named the entry that serves the model, so no
// option was read for it. Its requests go as Pi's adapter builds them (Pi's long tier states 30m on GPT-6, its short tier
// nothing) until the gateway is confirmed, then with the published option, kept through a later rebind.
test("through a gateway unconfirmed from the first turn, requests go as Pi's adapter builds them and /cache-keeper says why; once confirmed, the published option, kept through a later rebind", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	for (const [env, piOwn, ttl] of [
		["long", { ttl: "30m" }, "12h"],
		[undefined, undefined, "30m"],
	] as const) {
		const label = env ?? "short";
		const h = await started(t, { model: gatewayGpt(), env, gateway: "rebinding" });
		const fake = (h as unknown as { gateway: { setRebindPending(on: boolean): void } }).gateway;
		assert.deepEqual(lifetimes(await through(h)), { options: piOwn, retention: undefined }, `${label}: unconfirmed`);
		assert.match(
			retentionLine(await h.command("cache-keeper")),
			/; the Provimux gateway is rebinding or has not confirmed protocol 3, so the entry that serves provimux\/gpt-6\.3-astra is not known: until it is, its requests go as Pi's adapter builds them$/,
			label,
		);
		fake.setRebindPending(false);
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl }, retention: undefined }, `${label}: confirmed`);
		fake.setRebindPending(true);
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl }, retention: undefined }, `${label}: rebinding`);
	}
});

// A model whose published long tier gains nothing over the short one (no long lifetime published beside its 12h option,
// as some Qwen and Vercel entries publish) is sent in the short tier under `long`. Through a rebind it keeps that tier,
// whether or not the status read its long option meanwhile, and whatever Pi's own long tier would ask.
test("through a rebind, a gateway model whose long tier gains nothing keeps the 30m it states under long, the status opened or not", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	const thirty = { options: { ttl: "30m" }, retention: undefined };
	for (const explicit of [true, false])
		for (const opened of [true, false])
			for (const saved of [true, false]) {
				const label = `${explicit ? "explicit" : "Pi's 24h"}, ${opened ? "status opened" : "status not opened"}, ${saved ? "saved long" : "PI_CACHE_RETENTION=long"}`;
				const h = await started(t, {
					model: gatewayGpt(explicit),
					...(saved ? { cacheKeeper: { cacheRetention: "long" }, ui: true } : { env: "long" }),
					gateway: true,
					published: { short: 1800 },
				});
				const fake = (h as unknown as { gateway: { setRebindPending(on: boolean): void } }).gateway;
				const asked = async () => lifetimes(await through(h));
				assert.deepEqual(await asked(), thirty, `${label}: confirmed`);
				if (opened) assert.match(retentionLine(await h.command("cache-keeper")), /This session asks 30m\.$/, label);
				fake.setRebindPending(true);
				assert.deepEqual(await asked(), thirty, `${label}: rebinding`);
				assert.deepEqual(await asked(), thirty, `${label}: rebinding, again`);
				fake.setRebindPending(false);
				assert.deepEqual(await asked(), thirty, `${label}: confirmed again`);
			}
});

test("within a session, each request states the option the route publishes at the time: an entry that stops publishing its option, then publishes it again", async (t) => {
	t.after(() => mock.timers.reset());
	noNetwork(t);
	const ref = `openai/${gatewayGpt().id}`;
	for (const [env, ttl] of [
		["long", "12h"],
		[undefined, "30m"],
	] as const) {
		const label = env ?? "short";
		const h = await started(t, { model: gatewayGpt(), env, gateway: true });
		const fake = (h as unknown as { gateway: { setCatalog(catalog: R.ReadingsCatalog): void } }).gateway;
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl }, retention: undefined }, `${label}: published`);
		fake.setCatalog(catalogOf([summary(ref, { ...GATEWAY_LIFETIMES, retention: null })]));
		// No option published: the request goes as Pi's adapter builds it, which states no lifetime on this route.
		assert.deepEqual(
			lifetimes(await through(h)),
			{ options: undefined, retention: undefined },
			`${label}: no option`,
		);
		fake.setCatalog(catalogOf([summary(ref, GATEWAY_LIFETIMES)]));
		assert.deepEqual(lifetimes(await through(h)), { options: { ttl }, retention: undefined }, `${label}: again`);
	}
});

test("a retention note only attributes checked sources to providers.dev", () => {
	const route = piRoute({ provider: "acme", id: "model" }, false);
	for (const [source, words] of [
		["litellm", "imported from litellm, not checked"],
		["providers.dev", "stated by providers.dev"],
		["future-x", "source not checked"],
		[undefined, "source not checked"],
	] as const) {
		const data = catalogOf([summary("acme/model", { short: 300, source: { short: source } })]);
		const values = shownValues(data, route, {
			input_tokens: 0,
			lifetime: null,
			service_tier: null,
			at: new Date().toISOString(),
		});
		assert.equal(values.lifetime_s, 300);
		assert.equal(sourceWords(values.rely_on_source), words);
	}
});

test("Pi's canonical OpenAI sign-in omits retention and output limits even with a single matching reading", async (t) => {
	noNetwork(t);
	withRetention(t, undefined);
	const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
	const models = [
		"gpt-6-astra-healthcare",
		"gpt-6.1-sol-healthcare",
		"gpt-6.2-astra-healthcare",
		"gpt-6.2-sol-healthcare",
	].map((id) => MODELS.openai[id]);
	const catalog = catalogOf(models.map((model) => summary(`openai/${model.id}`, GPT_DATA)));
	for (const login of [true, false]) {
		const ctx = {
			modelRegistry: {
				runtime: { streamSimple },
				isUsingOAuth: () => login,
				getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			},
		};
		const state = {
			lastCtx: ctx,
			sessionId: "s1",
			interactive: true,
			config: { modelData: true, keepWarmMinutes: 0 },
			effectiveRetention: () => "long",
			profile: { start: { at: "2026-12-01T12:00:00Z" } },
			codexSse: { observeOrdinaryCall: () => undefined },
		};
		const routes = new RouteReader(state as never, {} as never);
		routes.catalog = () => catalog;
		routes.isGatewayProvider = () => false;
		for (const tier of ["plain", "short", "long"] as const) {
			const release =
				tier === "plain" ? () => {} : bindRequestRetention(ctx as never, "fixture", state as never, routes);
			try {
				for (const model of models) {
					for (const maxTokens of [15_999, 16_000]) {
						const label = `${model.id} login=${login} ${tier} cap=${maxTokens}`;
						assert.equal(routes.longFor(model)?.value, login ? undefined : "12h", label);
						assert.equal(routes.allowsLong(model), !login, label);
						const bodies: Record<string, unknown>[] = [];
						let admitted = 0;
						let sent = 0;
						const checked = sendChecked(
							(raw) => {
								const body = JSON.parse(String(raw));
								bodies.push(body);
								return summaryLimitFailure(model.api, body, 16_000, 16_000);
							},
							() => admitted++,
							async () => {
								sent++;
								throw new Error("offline");
							},
						);
						await ctx.modelRegistry.runtime
							.streamSimple(model, piContext() as never, {
								sessionId: "s1",
								apiKey: login ? "fixture" : "sk-fixture",
								maxRetries: 0,
								maxTokens,
								...(tier === "plain" ? {} : { cacheRetention: tier }),
								fetch: checked,
							})
							.result();
						assert.equal(bodies.length, 1, label);
						assert.deepEqual([admitted, sent], login || maxTokens < 16_000 ? [0, 0] : [1, 1], label);
						const body = bodies[0]!;
						assert.equal(body.max_output_tokens, login ? undefined : maxTokens, label);
						if (login || tier === "plain")
							assert.deepEqual(lifetimes(body), { options: undefined, retention: undefined }, label);
						else
							assert.deepEqual(
								lifetimes(body),
								{ options: { ttl: tier === "long" ? "12h" : "30m" }, retention: undefined },
								label,
							);
					}
				}
			} finally {
				release();
			}
		}
	}
});

test("two sessions on the same gateway remember only their own tier and wire during a rebind", () => {
	const model = { ...MODELS.openai["gpt-6.1-sol"], ...gatewayGpt() };
	const entry = `openai/${model.id}`;
	const make = (long: number) => {
		const routes = new RouteReader(
			{
				config: { modelData: true },
				effectiveRetention: () => "long",
				profile: { start: { at: "2026-12-01T12:00:00Z" } },
			} as never,
			{} as never,
		);
		routes.catalog = () => catalogOf([summary(entry, { short: 1800, long })]);
		routes.gatewayUnconfirmed = () => false;
		routes.routeOf = () =>
			gatewayRoute(model, [{ entry, provider: "openai", subscription: false, account: PMX_ACCOUNT }]);
		return routes;
	};
	const first = make(43_200);
	const second = make(1800);
	assert.equal(first.tierFor(model), "long");
	assert.equal(first.wireFor(model, "long")?.profile, "12h");
	assert.equal(second.tierFor(model), "short");
	assert.equal(second.wireFor(model, "short")?.profile, "30m");
	first.gatewayUnconfirmed = second.gatewayUnconfirmed = () => true;
	assert.equal(first.tierFor(model), "long");
	assert.equal(second.tierFor(model), "short");
	assert.equal(first.wireFor(model, "short"), null);
	assert.equal(second.wireFor(model, "long"), null);
	assert.equal(first.wireFor(model, "long")?.profile, "12h");
	assert.equal(second.wireFor(model, "short")?.profile, "30m");
});
