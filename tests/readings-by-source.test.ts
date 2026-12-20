// Each model's readings from where it is served, through the whole extension:
// - the Provimux gateway's models read the gateway's readings through the bridge (pi-provimux's client, here a
//   ReadingsClient on the gateway's `/v1/provimux/readings/v3/`), never providers.dev, the gateway down or not;
// - Pi's own providers' models read providers.dev's through this extension's own client (`cache-keeper-readings.json`,
//   `models.json`), paired or not;
// - a session of the gateway's models alone asks providers.dev nothing and writes no `cache-keeper-readings.json`.
// The tests beside a pi-provimux checkout (`../../pi-provimux`) run its own bridge host and gateway-only readings client
// (`extensions/readings/fallback.ts`) on the same loopback gateway, in each state it can be in; skipped without it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import * as R from "../readings/index.ts";
import { createFakeProvimuxBridge, type FixtureRoute, store, summary } from "./data-fixture.ts";

const GATEWAY = "http://127.0.0.1:9";
const GATEWAY_READINGS = `${GATEWAY}/v1/provimux/readings/v3`;
const API_KEY = "sk-by-source";
const SUBSCRIPTION = "claude-subscription/claude-fable-5-2";

const realFetch = globalThis.fetch;
const sibling = (path: string) => new URL(`../../pi-provimux/${path}`, import.meta.url);
const noSibling = !existsSync(sibling("extensions/readings/fallback.ts")) && "no pi-provimux checkout beside this one";

/** One dataset, as providers.dev publishes it and the gateway mirrors it (`generatedAt`: a minute ago). */
const disk = (generatedAt = new Date(Date.now() - 60_000).toISOString()) =>
	store(
		[
			// The gateway's entry: its limits and lifetimes imported from pi.dev.
			summary(SUBSCRIPTION, {
				window: 400_000,
				maxOutput: 32_000,
				limitSource: "pi.dev",
				short: 300,
				long: 3600,
				source: { short: "pi.dev", long: "pi.dev" },
				access: "subscription",
				billing: "reference",
				priceFrom: "anthropic/claude-fable-5-2",
			}),
			summary("anthropic/claude-fable-5-2", {
				short: 300,
				long: 3600,
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			}),
			// A Pi provider no Provimux shard serves.
			summary("zai-coding-plan/glm-5", {
				window: 200_000,
				maxOutput: 16_000,
				short: 300,
				long: 3600,
				cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
				pi: [{ provider: "zai", sign_in: "api_key", model: "glm-5" }],
			}),
		],
		{ generatedAt, datasetVersion: "0123456789abcdef" },
	);

const model = (provider: string, id: string): Model<Api> => ({
	id,
	name: id,
	api: "anthropic-messages",
	provider,
	baseUrl: provider === "provimux" ? GATEWAY : "https://api.z.ai/api/anthropic",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 8_000,
});
const GATEWAY_MODEL = model("provimux", "claude-fable-5-2");
const DIRECT_MODEL = model("zai", "glm-5");

const ROUTES: Record<string, FixtureRoute> = {
	"claude-fable-5-2": {
		modelId: "claude-fable-5-2",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [
			{
				provider: "claude",
				kind: "oauth",
				priority: 100,
				host: "api.anthropic.com",
				forecast: {
					gateway_protocol: 3,
					account: "acct-sub",
					model: "claude-fable-5-2",
					answered: [SUBSCRIPTION],
					expected: SUBSCRIPTION,
					adds: {},
					billing_mode: "included",
				},
			},
		],
	},
};

/** Answers a readings GET from `held`: `/meta`, or a shard (404 `reading_not_cached` where it holds none). */
function serve(held: R.ReadingsDiskCache, path: string): Response {
	if (path === "/meta") return Response.json(held.meta.body);
	const provider = /^\/readings\/([^/]+)$/.exec(path)?.[1];
	const shard = provider ? held.providers[decodeURIComponent(provider)] : undefined;
	return shard ? Response.json(shard.body) : Response.json({ error: { code: "reading_not_cached" } }, { status: 404 });
}

/**
 * What the gateway's readings route does: serves the dataset; holds no shard of the subscription entry; serves an
 * older generation than pi-provimux holds; answers 503 while it has read nothing yet, or with its readings turned off;
 * or refuses the connection.
 */
type GatewayState = "serving" | "missing shard" | "stale" | "unavailable" | "disabled" | "unreachable";

function gatewayAnswer(state: GatewayState, held: R.ReadingsDiskCache, path: string): Response {
	switch (state) {
		case "serving":
		case "stale":
			return serve(held, path);
		case "missing shard":
			return path === "/readings/claude-subscription"
				? Response.json({ error: { code: "reading_not_cached" } }, { status: 404 })
				: serve(held, path);
		case "unavailable":
			return Response.json({ error: { code: "readings_unavailable" } }, { status: 503 });
		case "disabled":
			return Response.json({ error: { code: "readings_disabled" } }, { status: 503 });
		case "unreachable":
			throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:9");
	}
}

type Bus = {
	on(channel: string, fn: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
};

/** pi-provimux as it composes itself: its bridge host, its gateway's model list and its gateway-only readings client. */
async function piProvimux(dir: string, bus: Bus): Promise<{ dispose(): void }> {
	const load = (path: string) => import(sibling(path).href);
	const [bridge, gateway, fallback, warmGuard, fixture] = await Promise.all([
		load("extensions/bridge.ts"),
		load("extensions/gateway.ts"),
		load("extensions/readings/fallback.ts"),
		load("extensions/warm-guard.ts"),
		load("test/provimux-fixture.ts"),
	]);
	const state = new gateway.GatewayState();
	const readingsClient = fallback.createGatewayReadingsClient({
		agentDir: dir,
		offline: () => false,
		mirror: () => fallback.mirrorOf(GATEWAY, API_KEY),
	});
	const host = new bridge.ProvimuxBridgeHost({
		pi: { events: bus },
		agentDir: dir,
		gateway: state,
		readingsClient,
		lifetimes: new warmGuard.CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() }),
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput: GATEWAY, apiKey: API_KEY }),
		getModelById: () => undefined,
		codexKeeperFetchSupported: () => false,
	});
	const row = fixture.accountRow(
		{
			provider: "claude",
			answered: [SUBSCRIPTION],
			expected: SUBSCRIPTION,
			billing_mode: "included",
		},
		"by-source",
		"claude-fable-5-2",
	);
	const list = {
		object: "list",
		gateway_protocol: 3,
		keeper_pin: ["messages"],
		data: [{ id: "claude-fable-5-2", object: "model", owned_by: "anthropic", accounts: [row] }],
	};
	state.set(
		await gateway.fetchGatewaySources("http://gw.invalid/v1/models", API_KEY, 1_000, undefined, (async () =>
			Response.json(list)) as unknown as typeof fetch),
	);
	host.register();
	return host;
}

interface Setup {
	models: Model<Api>[];
	/** pi-provimux paired and what its gateway's readings route does; absent: no pi-provimux; "v4": retired v4 host. */
	gateway?: GatewayState | "v4";
	/** When gateway is "v4", which extension loads first. */
	v4Order?: "v4-first" | "keeper-first";
	/** pi-provimux's own host beside this checkout; else a fake host on a ReadingsClient of the gateway's route. */
	real?: boolean;
	/** Optional custom registeredProviderConfig api lookup (for custom providerId gateway test). */
	registeredProviderApis?: Record<string, string>;
}

async function session(t: { after: (fn: () => void) => void }, s: Setup) {
	const dir = mkdtempSync(join(tmpdir(), "pck-by-source-"));
	const held = disk();
	const gatewayFile = join(R.canonicalDir(dir), "tmp", "provimux-readings.json");
	if (s.gateway === "stale") {
		// pi-provimux holds a newer generation, checked over a day ago: the gateway's copy is older than it.
		const newer = disk(new Date(Date.now() - 1_000).toISOString());
		mkdirSync(join(R.canonicalDir(dir), "tmp"), { recursive: true });
		writeFileSync(
			gatewayFile,
			JSON.stringify({ ...newer, checked_at: new Date(Date.now() - 2 * 86_400_000).toISOString() }),
			{
				mode: 0o600,
			},
		);
	}
	const asked = { gateway: [] as string[], providersDev: [] as string[] };
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.href.startsWith(`${GATEWAY_READINGS}/`)) {
			const path = url.pathname.slice(new URL(GATEWAY_READINGS).pathname.length);
			asked.gateway.push(path);
			return gatewayAnswer(s.gateway && s.gateway !== "v4" ? s.gateway : "unreachable", held, path);
		}
		if (url.origin === "https://providers.dev") {
			const path = url.pathname.replace(/^\/api\/v3/, "");
			asked.providersDev.push(path);
			return serve(held, path);
		}
		throw new Error(`no network in tests: ${url.href}`);
	}) as typeof fetch;

	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const events = {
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
	const mountV4Host = () => {
		const canonical = R.canonicalDir(dir);
		const v4Bridge = {
			version: 4,
			providerId: "provimux",
			agentDir: canonical,
			getCapabilities: () => {
				throw new TypeError("v4 bridge getCapabilities must not be called");
			},
		};
		const unsub = events.on("provimux:bridge:v4", (raw) => {
			const msg = raw as { kind?: string; reply?: (b: unknown) => void };
			if (msg?.kind === "discover") msg.reply?.(v4Bridge);
		});
		return {
			emitReady: () =>
				events.emit("provimux:bridge:v4", { kind: "ready", version: 4, agentDir: canonical, bridge: v4Bridge }),
			dispose: () => unsub(),
		};
	};
	// pi-provimux's own client: its gateway's readings, saved in its own file.
	const fakeHost = () =>
		createFakeProvimuxBridge(events, {
			agentDir: dir,
			routes: ROUTES,
			client: new R.ReadingsClient({
				cachePath: gatewayFile,
				baseUrl: GATEWAY_READINGS,
				fetch: (input, init) => globalThis.fetch(input, init),
				offline: () => false,
			}),
		});
	const v4First = s.gateway === "v4" && s.v4Order !== "keeper-first" ? mountV4Host() : undefined;
	const fake = s.gateway && s.gateway !== "v4" && !s.real ? fakeHost() : undefined;
	const host = v4First ?? fake ?? (s.gateway && s.gateway !== "v4" ? await piProvimux(dir, events) : undefined);

	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
	createCacheKeeperExtension({ agentDir: dir })({
		events,
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, fn),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) =>
			commands.set(name, command.handler),
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);
	const v4Late = s.gateway === "v4" && s.v4Order === "keeper-first" ? mountV4Host() : undefined;
	const activeHost = host ?? v4Late;
	const notices: string[] = [];
	const statuses: Array<string | undefined> = [];
	let current = s.models[0];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		get model() {
			return current;
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 1000 }),
		sessionManager: {
			getBranch: () => [],
			getEntries: () => [],
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
		},
		ui: {
			theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			setStatus: (_key: string, text: string | undefined) => statuses.push(text),
			notify: (message: string) => notices.push(message),
		},
		modelRegistry: {
			getAvailable: () => s.models,
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			...(s.registeredProviderApis
				? {
						getRegisteredProviderConfig: (p: string) =>
							s.registeredProviderApis?.[p] ? { api: s.registeredProviderApis[p] } : undefined,
					}
				: {}),
		},
	};
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		handlers.get("session_shutdown")?.({}, ctx);
		activeHost?.dispose();
		globalThis.fetch = realFetch;
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	};
	t.after(close);
	const settle = async () => {
		for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	return {
		dir,
		asked,
		notices,
		statuses,
		fake,
		v4Late,
		close,
		/** Pi starts the session; a refresh that falls due runs in the background. */
		start: async () => {
			handlers.get("session_start")?.({}, ctx);
			await settle();
		},
		/** Fire `agent_settled` and check `cache_warming_decision` (Pi's idle warmer). */
		warmDecision: () => {
			handlers.get("agent_settled")?.({}, ctx);
			return handlers.get("cache_warming_decision")?.({ action: "warm" }, ctx);
		},
		/** `/cache-keeper-refresh`: a forced refresh, said on the screen. */
		refresh: async () => {
			await commands.get("cache-keeper-refresh")!("", ctx);
			return notices.at(-1) ?? "";
		},
		/** `/cache-keeper`'s model data line, on `model`. */
		dataLine: async (on: Model<Api>) => {
			current = on;
			await commands.get("cache-keeper")!("", ctx);
			const line = notices
				.at(-1)
				?.split("\n")
				.find((one) => one.startsWith("model data from providers.dev: "));
			return line ?? "";
		},
		settle,
		keeperFile: R.readingsCachePath(dir),
		gatewayFile,
		modelsFile: join(dir, "models.json"),
	};
}

const overridesOf = (path: string, provider: string, id: string): Record<string, unknown> | undefined => {
	if (!existsSync(path)) return undefined;
	const file = JSON.parse(readFileSync(path, "utf8")) as {
		providers?: Record<string, { modelOverrides?: Record<string, Record<string, unknown>> }>;
	};
	return file.providers?.[provider]?.modelOverrides?.[id];
};

test("paired, the gateway's models alone: every refresh reads the gateway's readings through pi-provimux, and providers.dev is asked nothing, nor cache-keeper-readings.json written", async (t) => {
	const s = await session(t, { models: [GATEWAY_MODEL], gateway: "serving" });
	await s.start();
	assert.deepEqual(s.asked.gateway, ["/meta", "/readings/claude-subscription"], "the gateway's shard, once");

	// Forced: the gateway's readings again, and what this model reads from them, a pi.dev value included.
	const said = await s.refresh();
	assert.match(said, /^Model data from https:\/\/providers\.dev: /);
	assert.match(said, /This model:\nclaude-subscription\/claude-fable-5-2: [^\n]*window 400,000/);
	assert.match(said, /cache 5 min \(imported from pi\.dev, not checked\)/);
	assert.ok(s.asked.gateway.length > 2, "the forced refresh asked the gateway again");
	assert.match(
		await s.dataLine(GATEWAY_MODEL),
		/: claude-subscription\/claude-fable-5-2: subscription, window 400,000, [^\n]*\(dataset 01234567, read through the Provimux gateway, checked /,
	);

	// pi-provimux names an entry it had not loaded: the gateway is asked for it.
	s.fake!.emitAttributed({ modelId: "claude-fable-5-2", account: "acct-sub", entry: "anthropic/claude-fable-5-2" });
	s.fake!.emitStartupUpdate();
	await s.settle();
	assert.ok(s.asked.gateway.includes("/readings/anthropic"), JSON.stringify(s.asked.gateway));

	assert.deepEqual(s.asked.providersDev, [], "providers.dev is never asked for the gateway's models");
	assert.equal(existsSync(s.keeperFile), false, "no cache-keeper-readings.json");
	assert.equal(existsSync(s.gatewayFile), true, "pi-provimux's own file");
	assert.equal(overridesOf(s.modelsFile, "provimux", "claude-fable-5-2"), undefined, "nothing in models.json");
});

const STATES: readonly GatewayState[] = ["serving", "missing shard", "stale", "unavailable", "disabled", "unreachable"];
const UNREAD: readonly GatewayState[] = ["unavailable", "disabled", "unreachable"];

for (const real of [false, true]) {
	const beside = real ? "beside pi-provimux's own host and gateway-only readings" : "paired";
	test(`${beside}, the gateway's models alone, in every state of its gateway: providers.dev is asked nothing and cache-keeper-readings.json is not written; the gateway's readings, where it serves them, reach the model`, {
		skip: real && noSibling,
	}, async (t) => {
		for (const gateway of STATES) {
			const s = await session(t, { models: [GATEWAY_MODEL], gateway, real });
			await s.start();
			const said = await s.refresh();
			assert.ok(s.asked.gateway.length > 0, `${gateway}: the gateway was asked`);
			assert.deepEqual(s.asked.providersDev, [], gateway);
			assert.equal(existsSync(s.keeperFile), false, gateway);
			const line = await s.dataLine(GATEWAY_MODEL);
			if (gateway === "serving" || gateway === "stale") {
				assert.match(said, /This model:\nclaude-subscription\/claude-fable-5-2: [^\n]*window 400,000/, gateway);
				assert.match(
					line,
					/: claude-subscription\/claude-fable-5-2: subscription, window 400,000, [^\n]*\(imported from pi\.dev, not checked\)[^\n]*read through the Provimux gateway/,
					gateway,
				);
			}
			if (UNREAD.includes(gateway)) {
				assert.match(
					said,
					/could not fetch the model data from the Provimux gateway: pi-provimux holds none/,
					gateway,
				);
				assert.match(line, /not fetched yet, read through the Provimux gateway; the last refresh failed/, gateway);
			}
			s.close();
		}
	});

	test(`${beside}, the gateway's model beside a Pi provider's: each reads its own source, neither asked the other's shards; the direct model's values reach cache-keeper-readings.json and models.json, the gateway serving or not`, {
		skip: real && noSibling,
	}, async (t) => {
		for (const gateway of ["serving", ...UNREAD] as const) {
			const s = await session(t, { models: [GATEWAY_MODEL, DIRECT_MODEL], gateway, real });
			await s.start();
			const said = await s.refresh();
			assert.ok(
				s.asked.providersDev.length > 0 &&
					s.asked.providersDev.every((p) => p === "/meta" || p === "/readings/zai-coding-plan"),
				`${gateway}: ${JSON.stringify(s.asked.providersDev)}`,
			);
			assert.ok(
				s.asked.gateway.length > 0 &&
					s.asked.gateway.every((p) => p === "/meta" || p === "/readings/claude-subscription"),
				`${gateway}: ${JSON.stringify(s.asked.gateway)}`,
			);
			assert.equal(existsSync(s.keeperFile), true, `${gateway}: cache-keeper-readings.json`);
			const saved = JSON.parse(readFileSync(s.keeperFile, "utf8")) as R.ReadingsDiskCache;
			assert.deepEqual(Object.keys(saved.providers), ["zai-coding-plan"], gateway);
			assert.deepEqual(overridesOf(s.modelsFile, "zai", "glm-5")?.contextWindow, 200_000, gateway);
			assert.equal(overridesOf(s.modelsFile, "provimux", "claude-fable-5-2"), undefined, gateway);
			assert.match(
				await s.dataLine(DIRECT_MODEL),
				/: zai-coding-plan\/glm-5: [^\n]*window 200,000[^\n]*; Pi's zai with an API key is zai-coding-plan on providers\.dev \(dataset 01234567, checked /,
				gateway,
			);
			if (gateway === "serving")
				assert.match(
					await s.dataLine(GATEWAY_MODEL),
					/: claude-subscription\/claude-fable-5-2: [^\n]*\(dataset 01234567, read through the Provimux gateway/,
				);
			else assert.match(said, /could not fetch the model data from the Provimux gateway/, gateway);
			s.close();
		}
	});
}

test("unpaired, as without pi-provimux: a Pi provider's model reads providers.dev's readings into cache-keeper-readings.json and models.json; with none listed, its directory still", async (t) => {
	const none = await session(t, { models: [] });
	await none.start();
	assert.deepEqual(none.asked.providersDev, ["/meta"], "as before: providers.dev's directory");
	none.close();

	const s = await session(t, { models: [DIRECT_MODEL] });
	await s.start();
	assert.deepEqual(s.asked.providersDev, ["/meta", "/readings/zai-coding-plan"]);
	assert.deepEqual(s.asked.gateway, []);
	const said = await s.refresh();
	assert.match(said, /This model:\nzai-coding-plan\/glm-5: [^\n]*window 200,000/);
	assert.equal(existsSync(s.keeperFile), true);
	assert.deepEqual(overridesOf(s.modelsFile, "zai", "glm-5")?.contextWindow, 200_000);
});

test("unpaired gateway-only session: 0 providers.dev calls, 0 cache writes, stops Pi's warmer, and never mislabels provimux as a direct Pi provider", async (t) => {
	const s = await session(t, { models: [GATEWAY_MODEL] });
	writeFileSync(join(s.dir, "settings.json"), JSON.stringify({ cacheKeeper: { keepWarmMinutes: 60 } }));
	await s.start();
	assert.deepEqual(s.asked.providersDev, [], "0 /api/v3/meta or shard calls for gateway-only session without host");
	assert.deepEqual(s.asked.gateway, []);
	assert.equal(existsSync(s.keeperFile), false, "no cache-keeper-readings.json");
	assert.equal(overridesOf(s.modelsFile, "provimux", "claude-fable-5-2"), undefined);

	const said = await s.refresh();
	assert.match(said, /could not fetch the model data from the Provimux gateway: .*provimux:bridge:v5/);
	assert.deepEqual(s.asked.providersDev, [], "forced refresh still makes 0 providers.dev calls");
	assert.equal(existsSync(s.keeperFile), false);

	const line = await s.dataLine(GATEWAY_MODEL);
	assert.match(line, /read through the Provimux gateway/);
	assert.doesNotMatch(line, /Pi's provimux with an API key/);
	assert.deepEqual(
		s.warmDecision(),
		{ action: "stop" },
		"safetyDeclined stops Pi's idle warmer on unconfirmed gateway",
	);
});

for (const v4Order of ["v4-first", "keeper-first"] as const) {
	test(`v4-mismatched gateway-only session (${v4Order}): 0 TypeErrors, 0 providers.dev calls, 1x warning notice, footer alert, and Pi warmer stopped`, async (t) => {
		const s = await session(t, { models: [GATEWAY_MODEL], gateway: "v4", v4Order });
		writeFileSync(join(s.dir, "settings.json"), JSON.stringify({ cacheKeeper: { keepWarmMinutes: 60 } }));
		await s.start();
		if (s.v4Late) {
			s.v4Late.emitReady();
			await s.settle();
		}
		assert.deepEqual(s.asked.providersDev, []);
		assert.equal(existsSync(s.keeperFile), false);
		assert.equal(overridesOf(s.modelsFile, "provimux", "claude-fable-5-2"), undefined);

		const mismatchNotices = s.notices.filter((n) => n.includes("Provimux bridge mismatch"));
		assert.equal(mismatchNotices.length, 1, "exactly one mismatch notice per session");
		assert.match(mismatchNotices[0]!, /provimux:bridge:v4.*provimux:bridge:v5/);
		assert.match(mismatchNotices[0]!, /pi update --extension npm:pi-provimux --extension npm:pi-cache-keeper/);
		assert.ok(
			s.statuses.some((st) => st?.includes("⚠ pi-provimux bridge v4")),
			`expected footer alert, saw ${JSON.stringify(s.statuses)}`,
		);

		const said = await s.refresh();
		assert.match(said, /could not fetch the model data from the Provimux gateway: .*provimux:bridge:v4.*v5/);
		assert.deepEqual(s.asked.providersDev, []);
		const line = await s.dataLine(GATEWAY_MODEL);
		assert.match(line, /read through the Provimux gateway/);
		assert.doesNotMatch(line, /Pi's provimux with an API key/);
		assert.deepEqual(s.warmDecision(), { action: "stop" });
	});
}

for (const state of ["absent", "v4"] as const) {
	test(`mixed session [GATEWAY_MODEL, DIRECT_MODEL] with bridge ${state}: direct model refreshes normally while gateway makes 0 providers.dev calls`, async (t) => {
		const s = await session(t, {
			models: [GATEWAY_MODEL, DIRECT_MODEL],
			...(state === "v4" ? { gateway: "v4", v4Order: "v4-first" } : {}),
		});
		await s.start();
		const said = await s.refresh();
		assert.ok(
			s.asked.providersDev.length > 0 &&
				s.asked.providersDev.every((p) => p === "/meta" || p === "/readings/zai-coding-plan"),
			JSON.stringify(s.asked.providersDev),
		);
		assert.equal(existsSync(s.keeperFile), true);
		const saved = JSON.parse(readFileSync(s.keeperFile, "utf8")) as R.ReadingsDiskCache;
		assert.deepEqual(Object.keys(saved.providers), ["zai-coding-plan"]);
		assert.equal(overridesOf(s.modelsFile, "zai", "glm-5")?.contextWindow, 200_000);
		assert.equal(overridesOf(s.modelsFile, "provimux", "claude-fable-5-2"), undefined);
		assert.match(said, /could not fetch the model data from the Provimux gateway/);
		assert.match(await s.dataLine(DIRECT_MODEL), /zai-coding-plan\/glm-5: [^\n]*window 200,000/);
	});
}

test("custom gateway provider using provimux-* API stays isolated from providers.dev without bridge", async (t) => {
	const customGateway: Model<Api> = {
		...GATEWAY_MODEL,
		provider: "custom-gw",
		api: "provimux-codex-responses" as Api,
	};
	const s = await session(t, {
		models: [customGateway],
		registeredProviderApis: { "custom-gw": "provimux-codex-responses" },
	});
	await s.start();
	assert.deepEqual(s.asked.providersDev, []);
	assert.equal(existsSync(s.keeperFile), false);
});
