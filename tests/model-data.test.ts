// Unit tests for models.json override ownership (models-overrides.ts), ReadingsClient fetch & disk cache
// (readings/cache.ts), protocol-3 bridge snapshot translation, and shown.ts route/control helpers.
import assert from "node:assert/strict";
import fs, { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { mock } from "node:test";
import { toGatewayRouteSnapshot, type ModelRouteView } from "../src/bridge-client.ts";
import {
	loadWrittenOverrides,
	overridesStatePath,
	planOverrides,
	readModelsFile,
	readRecord,
	readWrittenOverrides,
	saveWrittenOverrides,
	writeModelsFile,
	type Written,
} from "../src/models-overrides.ts";
import { publishedOverride } from "../src/published-override.ts";
import * as R from "../readings/index.ts";
import {
	carriedLifetime,
	defaultLifetimeMs,
	endpointOf,
	gatewayRoute,
	longOption,
	piRoute,
	profileOf,
	shownValues,
	tierLifetimes,
} from "../src/shown.ts";
import { catalogOf, MOONSHOT_RETENTION, OPENAI_RETENTION, summary, wireOf } from "./data-fixture.ts";

const AT = "2027-01-10T06:00:00.000Z";

test("models.json: the user's values are never touched, this extension's own are updated and removed again", () => {
	const user = {
		providers: {
			ollama: { baseUrl: "http://localhost:11434/v1", models: [{ id: "llama" }] },
			p: { modelOverrides: { m: { name: "Mine", contextWindow: 111 }, other: { promptCache: { long: 9 } } } },
		},
	};
	const want = (values: Record<string, Written>) => (provider: string, id: string) =>
		values[`${provider}/${id}`] ?? {};
	const models = [
		{ provider: "p", id: "m" },
		{ provider: "p", id: "other" },
		{ provider: "q", id: "n" },
	];
	const first = planOverrides(
		user,
		{},
		models,
		want({
			"p/m": { contextWindow: 922_000, promptCache: { short: 300 } },
			"p/other": { promptCache: { short: 300, long: 3600 } },
			"q/n": { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
		}),
	);
	assert.deepEqual(first.file, {
		providers: {
			ollama: user.providers.ollama,
			p: {
				modelOverrides: {
					m: { name: "Mine", contextWindow: 111, promptCache: { short: 300 } },
					other: { promptCache: { long: 9, short: 300 } },
				},
			},
			q: { modelOverrides: { n: { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } } },
		},
	});
	assert.deepEqual(first.written, {
		p: { m: { promptCache: { short: 300 } }, other: { promptCache: { short: 300 } } },
		q: { n: { contextWindow: 5, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } },
	});
	const keys = (changed: Array<{ provider: string; id: string }>) =>
		changed.map((one) => `${one.provider}/${one.id}`).sort();
	assert.deepEqual(keys(first.changed), ["p/m", "p/other", "q/n"]);
	assert.equal(
		(user.providers.p.modelOverrides.m as Record<string, unknown>).promptCache,
		undefined,
		"input object unchanged",
	);

	const again = planOverrides(first.file, first.written, models, (_provider, _id, owned) => owned);
	assert.deepEqual(again.changed, []);
	assert.deepEqual(again.file, first.file);
	assert.deepEqual(again.written, first.written);

	const edited = structuredClone(first.file) as typeof first.file & {
		providers: { q: { modelOverrides: { n: { contextWindow: number } } } };
	};
	edited.providers.q.modelOverrides.n.contextWindow = 7;
	let seenOwned: Written | undefined;
	const afterEdit = planOverrides(edited, first.written, models, (provider, _id, owned) => {
		if (provider === "q") seenOwned = owned;
		return provider === "q" ? { contextWindow: 9 } : owned;
	});
	assert.equal(seenOwned?.contextWindow, undefined);
	assert.deepEqual((afterEdit.file.providers as typeof edited.providers).q, {
		modelOverrides: { n: { contextWindow: 7 } },
	});
	assert.equal(afterEdit.written.q, undefined);

	const cleared = planOverrides(first.file, first.written, [{ provider: "p", id: "m" }], () => ({}));
	assert.deepEqual(cleared.file, user);
	assert.deepEqual(cleared.written, {});
	assert.deepEqual(keys(cleared.changed), ["p/m", "p/other", "q/n"]);

	assert.deepEqual(planOverrides({}, {}, models, () => ({})).file, {});
	assert.deepEqual(planOverrides({}, {}, [{ provider: "p", id: "m" }], () => ({ maxTokens: 1 })).file, {
		providers: { p: { modelOverrides: { m: { maxTokens: 1 } } } },
	});
});

test("planOverrides preserves unknown recorded fields from newer versions across updates, withdrawals, and removed models", () => {
	const file = {
		providers: {
			p: {
				modelOverrides: {
					m: {
						contextWindow: 200_000,
						compat: { supportsLongCacheRetention: true, futureFlag: true },
						promptCache: { short: 300, futureTier: 7200 },
						futureField: { mode: "v2" },
					},
					gone: {
						maxTokens: 16_000,
						futureOnly: "keep-me",
					},
				},
			},
		},
	};
	const written = {
		p: {
			m: {
				contextWindow: 200_000,
				compat: { supportsLongCacheRetention: true, futureFlag: true },
				promptCache: { short: 300, futureTier: 7200 },
				futureField: { mode: "v2" },
			},
			gone: {
				maxTokens: 16_000,
				futureOnly: "keep-me",
			},
		},
	} as unknown as Record<string, Record<string, Written>>;

	// Known value moves, known compat withdrawn, model `gone` omitted from current model list.
	const moved = planOverrides(file, written, [{ provider: "p", id: "m" }], () => ({
		contextWindow: 300_000,
		promptCache: { short: 600 },
	}));
	assert.deepEqual(moved.written, {
		p: {
			m: {
				contextWindow: 300_000,
				compat: { futureFlag: true },
				promptCache: { short: 600, futureTier: 7200 },
				futureField: { mode: "v2" },
			},
			gone: {
				futureOnly: "keep-me",
			},
		},
	});
	// Known values in models.json updated/removed while unknown values in models.json stay untouched.
	assert.deepEqual((moved.file.providers as Record<string, unknown>).p, {
		modelOverrides: {
			m: {
				contextWindow: 300_000,
				compat: { futureFlag: true },
				promptCache: { short: 600, futureTier: 7200 },
				futureField: { mode: "v2" },
			},
			gone: {
				futureOnly: "keep-me",
			},
		},
	});

	// All known values withdrawn for `m`: unknown fields still remain recorded.
	const withdrawn = planOverrides(moved.file, moved.written, [{ provider: "p", id: "m" }], () => ({}));
	assert.deepEqual(withdrawn.written, {
		p: {
			m: {
				compat: { futureFlag: true },
				promptCache: { futureTier: 7200 },
				futureField: { mode: "v2" },
			},
			gone: {
				futureOnly: "keep-me",
			},
		},
	});
});

test("readRecord and readWrittenOverrides treat missing as empty ONLY on ENOENT, failing closed on I/O, corrupt JSON, bad shape, or unknown version", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-record-"));
	const path = overridesStatePath(dir);
	try {
		assert.deepEqual(readRecord(path), { status: "missing" });
		assert.deepEqual(readWrittenOverrides(dir), {});

		const valid: Record<string, Record<string, Written>> = {
			p: { m: { contextWindow: 128_000, maxTokens: 16_000 } },
		};
		saveWrittenOverrides(dir, valid);
		assert.deepEqual(readRecord(path), { status: "ok", written: valid });
		assert.deepEqual(readWrittenOverrides(dir), valid);

		for (const [label, raw] of [
			["truncated JSON", '{"version":1,"written":{"p":{"m":{"contextW'],
			["empty file", ""],
			["null JSON", "null"],
			["array JSON", "[]"],
			["primitive JSON", "42"],
			["unknown version 2", JSON.stringify({ version: 2, written: valid })],
			["missing version", JSON.stringify({ written: valid })],
			["non-object written", JSON.stringify({ version: 1, written: [] })],
			["missing written", JSON.stringify({ version: 1 })],
		] as const) {
			writeFileSync(path, raw);
			assert.equal(readRecord(path).status, "error", label);
			assert.throws(() => readWrittenOverrides(dir), /could not be read/, label);
			assert.deepEqual(loadWrittenOverrides(dir), {}, `${label}: read-only loader stays non-throwing`);
		}

		for (const [label, badWritten] of [
			["written provider is null", { p: null }],
			["written provider is string", { p: "x" }],
			["written provider is array", { p: [] }],
			["written model is null", { p: { m: null } }],
		] as const) {
			writeFileSync(path, JSON.stringify({ version: 1, written: badWritten }));
			assert.deepEqual(readRecord(path), { status: "error", reason: "it has malformed written entries" }, label);
			assert.throws(() => readWrittenOverrides(dir), /malformed written entries/, label);
			assert.deepEqual(loadWrittenOverrides(dir), {}, `${label}: read-only loader stays non-throwing`);
		}

		// Simulated EIO on an otherwise valid file must fail closed.
		saveWrittenOverrides(dir, valid);
		const realRead = fs.readFileSync;
		const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
			if (target === path) throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
			return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
		});
		syncBuiltinESMExports();
		try {
			const res = readRecord(path);
			assert.equal(res.status, "error");
			assert.throws(() => readWrittenOverrides(dir), /simulated EIO/);
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}

		// Permission denied (EACCES) must fail closed on non-root POSIX.
		if (process.getuid?.() !== 0) {
			chmodSync(path, 0o000);
			try {
				assert.equal(readRecord(path).status, "error");
				assert.throws(() => readWrittenOverrides(dir), /could not be read/);
			} finally {
				chmodSync(path, 0o600);
			}
		}

		// Recovery after error restores normal reads.
		assert.deepEqual(readWrittenOverrides(dir), valid);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("written overrides and models.json keep permissions; corrupted cache files are rejected safely", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-data-"));
	try {
		assert.deepEqual(loadWrittenOverrides(dir), {});
		const written: Record<string, Record<string, Written>> = { p: { m: { maxTokens: 2 } } };
		saveWrittenOverrides(dir, written);
		assert.deepEqual(loadWrittenOverrides(dir), written);
		assert.equal(statSync(join(dir, "cache-keeper-overrides.json")).mode & 0o777, 0o600);
		writeFileSync(join(dir, "cache-keeper-overrides.json"), "{ cut short");
		assert.deepEqual(loadWrittenOverrides(dir), {});

		assert.equal(R.parseDiskCache({ format: 2 }), null, "another format version is rejected");
		assert.equal(R.parseDiskCache({ version: 1, reading: 5, providers: {} }), null, "legacy v1 file is rejected");

		assert.deepEqual(readModelsFile(dir), {});
		writeFileSync(join(dir, "models.json"), '{ "providers": {} }');
		chmodSync(join(dir, "models.json"), 0o600);
		writeModelsFile(dir, { providers: { p: { apiKey: "secret" } } });
		assert.equal(statSync(join(dir, "models.json")).mode & 0o777, 0o600);
		assert.deepEqual(readModelsFile(dir), { providers: { p: { apiKey: "secret" } } });
		writeFileSync(join(dir, "models.json"), '{ // a comment\n "providers": {} }');
		assert.throws(() => readModelsFile(dir));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ReadingsClient fetches /api/v3/meta and per-provider shards once without credentials, caches with 0600, and handles offline/errors", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-client-"));
	try {
		const calls: string[] = [];
		const snap: R.Snapshot = { contract_version: 3, dataset_version: "v2", generated_at: AT };
		const large = summary("acme/acme-large", {
			window: 200_000,
			maxOutput: 16_000,
			short: 300,
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
		});
		const metaBody: R.Meta = {
			...snap,
			directory: {
				providers: ["acme"],
				pi_routes: [{ pi_provider: "acme", api_key: ["acme"], login: null }],
			},
		};
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push(url.replace("https://providers.dev/api/v3", ""));
			const hdrs = new Headers(init?.headers);
			assert.equal(hdrs.get("accept"), "application/json");
			assert.equal(hdrs.has("authorization"), false, "no credentials go to providers.dev");
			if (url.endsWith("/meta")) {
				return new Response(JSON.stringify(metaBody), {
					status: 200,
					headers: { "content-type": "application/json", etag: '"m1"' },
				});
			}
			if (url.endsWith("/readings/acme")) {
				return new Response(JSON.stringify({ meta: snap, data: { provider: "acme", readings: [wireOf(large)] } }), {
					status: 200,
					headers: { "content-type": "application/json", etag: '"a1"' },
				});
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const now = Date.parse(AT);
		const client = new R.ReadingsClient({ agentDir: dir, fetch: fetchImpl, now: () => now, offline: () => false });
		const fresh = await client.ensureProviders(["acme", "nope"]);
		assert.equal(fresh.snapshot?.dataset_version, "v2");
		assert.equal(fresh.hasProvider("acme"), true);
		assert.equal(fresh.isListedProvider("nope"), false);
		assert.deepEqual(calls, ["/meta", "/readings/acme"]);

		const cacheFile = R.readingsCachePath(dir);
		assert.equal(basename(cacheFile), "cache-keeper-readings.json");
		assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
		assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).format, 2);

		const route = piRoute({ provider: "acme", id: "acme-large" }, false);
		assert.deepEqual(
			shownValues(fresh, route, { input_tokens: 0, lifetime: null, service_tier: null, at: AT }).price,
			{ input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
		);

		// Within TTL and already held: zero network calls.
		calls.length = 0;
		await client.ensureProviders(["acme"]);
		assert.deepEqual(calls, []);

		// Reloaded from disk in a fresh client instance when offline: keeps held data.
		const offlineClient = new R.ReadingsClient({
			agentDir: dir,
			fetch: (async () => {
				throw new Error("offline");
			}) as typeof fetch,
			now: () => now,
			offline: () => true,
		});
		assert.equal(offlineClient.getCatalog().lookup("acme/acme-large")?.model, "acme-large");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("protocol-3 ModelRouteView snapshot translation preserves priorities, entries, billingMode, and adds", () => {
	const view: ModelRouteView = {
		modelId: "claude-opus-5-5",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [
			{
				provider: "claude-subscription",
				kind: "oauth",
				priority: 10,
				host: null,
				keeperPin: ["messages", "responses"] as const,
				forecast: {
					gateway_protocol: 3,
					account: "a.login",
					model: "claude-opus-5-5",
					answered: ["claude-subscription/claude-opus-5-5"],
					expected: "claude-subscription/claude-opus-5-5",
					adds: { "cache.retention": "1h" },
					billing_mode: "included",
				},
			},
			{
				provider: "anthropic",
				kind: "apikey",
				priority: 1,
				host: null,
				keeperPin: ["messages", "responses"] as const,
				forecast: {
					gateway_protocol: 3,
					account: "a.key",
					model: "claude-opus-5-5",
					answered: [],
					expected: "anthropic/claude-opus-5-5",
					adds: {},
					billing_mode: null,
				},
			},
		],
	};
	const snap = toGatewayRouteSnapshot(view);
	assert.equal(snap.upstreams.length, 1);
	assert.equal(snap.upstreams[0]?.account, "a.login");
	assert.equal(snap.upstreams[0]?.subscription, true);
	assert.equal(snap.upstreams[0]?.billingMode, "included");
	assert.equal(snap.fallbacks?.length, 1);
	assert.equal(snap.fallbacks?.[0]?.account, "a.key");
	assert.equal(snap.accounts?.[0]?.adds?.["cache.retention"], "1h");
	assert.deepEqual(snap.accounts?.[1]?.adds, {});
});

test("a route reaches only the entries named: Pi's own provider by pi_routes; a gateway model by named entries only", () => {
	const situation = { input_tokens: 0, lifetime: null, service_tier: null, at: AT };
	const data = catalogOf(
		[
			summary("anthropic/claude-opus-5-5", { window: 1_000_000, short: 300, long: 3600 }),
			summary("claude-subscription/claude-opus-5-5", {
				window: 1_000_000,
				short: 3600,
				long: 3600,
				access: "subscription",
				piRef: null,
			}),
		],
		{ piProviders: { anthropic: { apiKey: ["anthropic"], login: ["claude-subscription"] } } },
	);
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	assert.deepEqual(shownValues(data, piRoute(model, false), situation).entries, ["anthropic/claude-opus-5-5"]);
	assert.deepEqual(shownValues(data, piRoute(model, true), situation).entries, [
		"claude-subscription/claude-opus-5-5",
	]);
	assert.deepEqual(
		shownValues(data, piRoute({ provider: "meta", id: "claude-opus-5-5" }, true), situation).entries,
		[],
	);

	const unmatched = catalogOf([summary("anthropic/claude-opus-5-5", { short: 300 })], {
		piProviders: { anthropic: { apiKey: null, login: null } },
	});
	assert.deepEqual(shownValues(unmatched, piRoute(model, false), situation).entries, []);

	const login = { provider: "claude-subscription", subscription: true, entry: "claude-subscription/claude-opus-5-5" };
	const key = { provider: "anthropic", subscription: false, entry: "anthropic/claude-opus-5-5" };
	assert.deepEqual(shownValues(data, gatewayRoute({ id: "opus" }, [login]), situation).lifetime_s, 3600);
	const both = shownValues(data, gatewayRoute({ id: "opus" }, [login, key]), situation);
	assert.deepEqual(
		[both.entries, both.lifetime_s],
		[["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"], 300],
	);
	assert.deepEqual(
		shownValues(
			data,
			gatewayRoute({ id: "claude-opus-5-5" }, [{ provider: "anthropic", subscription: false }]),
			situation,
		).entries,
		[],
	);
	assert.deepEqual(shownValues(data, gatewayRoute({ id: "claude-opus-5-5" }, []), situation).window, null);
	assert.deepEqual(tierLifetimes(data, gatewayRoute({ id: "opus" }, [key]), AT), { short: 300, long: 3600 });
});

test("what models.json gets: published overrides and size tiers; cache write price follows carried lifetime", () => {
	const tiered = {
		input: 3,
		output: 15,
		cacheRead: 0.3,
		cacheWrite: 3.75,
		tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }],
	};
	const data = catalogOf([
		summary("anthropic/claude-sonnet-5-5", {
			window: 1_000_000,
			maxOutput: 64_000,
			short: 300,
			long: 3600,
			cost: tiered,
		}),
		summary("anthropic/bare", {}),
		summary("anthropic/short-only", { short: 0, maxOutput: 8_192 }),
	]);
	const route = (id: string) => piRoute({ provider: "anthropic", id }, false);
	assert.deepEqual(publishedOverride(data, route("claude-sonnet-5-5"), AT), {
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		promptCache: { short: 300, long: 3600 },
		cost: {
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 3.75,
			tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }],
		},
	});
	assert.deepEqual(publishedOverride(data, route("bare"), AT), {});
	assert.deepEqual(publishedOverride(data, route("short-only"), AT), { maxTokens: 8_192, promptCache: { short: 0 } });
	assert.deepEqual(publishedOverride(data, route("no-entry"), AT), {});

	const partial = catalogOf([
		summary("groq/q", {
			textRates: [{ when: {}, value: { input: 0.8, output: 4, cache_read: null, cache_write: {} } }],
		}),
	]);
	assert.equal(publishedOverride(partial, piRoute({ provider: "groq", id: "q" }, false), AT).cost, undefined);
	assert.deepEqual(
		shownValues(partial, piRoute({ provider: "groq", id: "q" }, false), {
			input_tokens: 0,
			lifetime: null,
			service_tier: null,
			at: AT,
		}).price,
		{ input: 0.8, output: 4, cache_read: null, cache_write: null },
	);

	const claude = catalogOf([
		summary("anthropic/opus", { cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, longWrite: 10 }),
	]);
	const opus = piRoute({ provider: "anthropic", id: "opus" }, false);
	assert.equal(
		shownValues(claude, opus, { input_tokens: 0, lifetime: null, service_tier: null, at: AT }).price.cache_write,
		6.25,
	);
	assert.equal(
		shownValues(claude, opus, { input_tokens: 0, lifetime: "1h", service_tier: null, at: AT }).price.cache_write,
		10,
	);
});

test("the request's lifetime: carriedLifetime, profileOf, defaultLifetimeMs, tierLifetimes, endpointOf, and longOption", () => {
	const data = catalogOf([
		summary("anthropic/c", { short: 300, long: 3600 }),
		summary("openai/g", { short: 1800, long: 43_200, retention: OPENAI_RETENTION }),
		summary("moonshotai/k", { short: 300, long: 3600, retention: MOONSHOT_RETENTION }),
		summary("groq/q", { short: 60, retention: null }),
	]);
	const c = piRoute({ provider: "anthropic", id: "c" }, false);
	const g = piRoute({ provider: "openai", id: "g" }, false);
	const kimi = piRoute({ provider: "moonshotai", id: "k" }, false);
	const q = piRoute({ provider: "groq", id: "q" }, false);

	assert.equal(
		carriedLifetime(data, c, {
			system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
		}),
		"1h",
	);
	assert.equal(
		carriedLifetime(data, c, { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] }),
		null,
	);
	assert.equal(
		carriedLifetime(data, c, {
			system: [{ type: "text", cache_control: { ttl: "1h" } }],
			messages: [{ content: [{ cache_control: { ttl: "5m" } }] }],
		}),
		undefined,
	);
	assert.equal(carriedLifetime(data, g, { prompt_cache_options: { ttl: "12h" }, input: [] }), "12h");
	assert.equal(carriedLifetime(data, g, { prompt_cache_retention: "24h", input: [] }), null);
	assert.equal(carriedLifetime(data, q, { prompt_cache_retention: "24h" }), null);
	assert.equal(carriedLifetime(data, piRoute({ provider: "none", id: "x" }, false), {}), undefined);

	assert.deepEqual(
		[profileOf(data, g, "12h"), profileOf(data, g, "30m"), profileOf(data, g, null), profileOf(data, g, "24h")],
		["long", "short", "short", undefined],
	);
	assert.deepEqual(
		[defaultLifetimeMs(data, c), defaultLifetimeMs(data, g), defaultLifetimeMs(data, q)],
		[300_000, 1_800_000, undefined],
	);
	assert.deepEqual(tierLifetimes(data, g, AT), { short: 1800, long: 43_200 });
	assert.deepEqual(tierLifetimes(data, g, AT, { tier: "long", value: "24h" }), { short: 1800, long: null });
	assert.deepEqual(tierLifetimes(data, q, AT), { short: 60, long: null });

	assert.equal(endpointOf({ api: "openai-responses", baseUrl: "https://api.openai.com/v1" }), "/v1/responses");
	assert.equal(endpointOf({ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }), "/v1/messages");
	assert.equal(
		endpointOf({ api: "anthropic-messages", baseUrl: "https://api.moonshot.ai/anthropic" }),
		"/anthropic/v1/messages",
	);
	assert.equal(
		endpointOf({ api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1/" }),
		"/v1/chat/completions",
	);
	assert.equal(endpointOf({ api: "bedrock-converse-stream", baseUrl: "https://x" }), undefined);

	assert.deepEqual(longOption(data, g, "/v1/responses"), {
		value: "12h",
		settings: [{ path: "/prompt_cache_options/ttl", scope: "request", value: "12h" }],
	});
	assert.equal(longOption(data, g, "/v1/chat/completions"), null);
	assert.equal(longOption(data, g), null);
	assert.deepEqual(longOption(data, kimi, "/v1/chat/completions"), {
		value: "1h",
		settings: [
			{ path: "/prompt_cache_options/mode", scope: "request", value: "implicit" },
			{ path: "/prompt_cache_options/ttl", scope: "request", value: "1h" },
		],
	});
	assert.deepEqual(
		longOption(data, kimi, "/anthropic/v1/messages")?.settings.map((one) => one.path),
		["/cache_control/type", "/cache_control/ttl"],
	);
	assert.equal(longOption(data, c)?.value, "1h");
	assert.equal(longOption(data, q), null);
});
