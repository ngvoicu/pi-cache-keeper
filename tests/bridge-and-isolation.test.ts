// Milestone B coverage (PCKC-02 / PCKC-03 / PCKC-04):
// - readings/cache.ts activeRound / roundUsers cold-coalescing (1 meta, 1 shard/provider, 1 disk write)
// - provimux:bridge:v5 order-independent handshake (provimux-first & keeper-first) with real loopback server
// - the gateway's readings through the bridge, coalesced with pi-provimux's own (provimux-readings.json only; zero
//   cache-keeper-readings.json and no direct client while only the gateway's shards are asked)
// - the direct client writes cache-keeper-readings.json with mode 0600
// - strict (canonicalAgentDir, instanceScope) filtering including symlink realpath resolution
// - rebindPending / rebind_pending gating + settlement
// - onConfirmedTurnOutcome: attributed (ordinary), unattributed_ordinary (clears without advancing clock), builtin_warm (isolated)
// - registerKeeperFetch passthrough for Milestone C (keeper-pin.ts)
// - conditional pricing & cache regimes against real pinned tests/fixtures/examples.json readings
// - concurrent same-process multi-folder isolation with shared EventBus, identical copied sessionId,
//   and zero process.env.PI_CACHE_RETENTION mutation
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient, type ModelRouteView } from "../src/bridge-client.ts";
import { mayDispatch, REFUSED } from "../src/dispatch.ts";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import { KeeperState } from "../src/profile-state.ts";
import * as R from "../readings/index.ts";
import { bindRuntimeRetention, resolveEffectiveRetention, streamRetentionOverride } from "../src/retention.ts";
import { RouteReader } from "../src/route-reader.ts";
import { getDirectClient, getProfileRuntime } from "../src/runtime.ts";
import { accountsRoute, claudeBlockFromPayload, piRoute, savingsPrice, shownValues } from "../src/shown.ts";
import { readStop, writeStop } from "../src/stop-record.ts";
import { createFakeProvimuxBridge, store, summary } from "./data-fixture.ts";

const here = dirname(fileURLToPath(import.meta.url));

function makeBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(channel: string, fn: (data: unknown) => void) {
			let set = handlers.get(channel);
			if (!set) {
				set = new Set();
				handlers.set(channel, set);
			}
			set.add(fn);
			return () => {
				set?.delete(fn);
			};
		},
		emit(channel: string, data: unknown) {
			for (const fn of [...(handlers.get(channel) ?? [])]) fn(data);
		},
	};
}

function makeFakePi(events: ReturnType<typeof makeBus>, extra: { agentDir?: string } = {}) {
	const listeners = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, { description?: string; handler: (...args: any[]) => any }>();
	const pi = {
		...(extra.agentDir ? { agentDir: extra.agentDir } : {}),
		events,
		on(event: string, fn: (...args: any[]) => any) {
			const list = listeners.get(event) ?? [];
			list.push(fn);
			listeners.set(event, list);
		},
		registerCommand(name: string, def: { description?: string; handler: (...args: any[]) => any }) {
			commands.set(name, def);
		},
		registerEntryRenderer() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry() {},
		async fire(event: string, payload: unknown, ctx: unknown) {
			let out: unknown;
			for (const fn of listeners.get(event) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) out = res;
			}
			return out;
		},
		commands,
	};
	return pi as unknown as ExtensionAPI & {
		fire: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
		commands: Map<string, { description?: string; handler: (...args: any[]) => any }>;
	};
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "claude-fable-5-2",
		name: "Claude Fable 5.2",
		api: "anthropic-messages",
		provider: "provimux",
		baseUrl: "http://127.0.0.1:8787",
		reasoning: false,
		input: ["text"],
		cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		...overrides,
	};
}

function makeCtx(opts: {
	sessionId: string;
	model: Model<Api>;
	cwd: string;
	hasUI?: boolean;
	runtime?: { streamSimple: (...args: any[]) => any };
	branch?: any[];
}) {
	const statuses: Array<string | undefined> = [];
	const notices: Array<{ text: string; level: string }> = [];
	const branch = opts.branch ?? [];
	const ctx = {
		hasUI: opts.hasUI ?? true,
		cwd: opts.cwd,
		model: opts.model,
		isIdle: () => true,
		ui: {
			theme: { fg: (_tone: string, text: string) => text },
			setStatus(_key: string, text: string | undefined) {
				statuses.push(text);
			},
			notify(text: string, level = "info") {
				notices.push({ text, level });
			},
		},
		modelRegistry: {
			...(opts.runtime ? { runtime: opts.runtime } : {}),
			getAll: () => [opts.model],
			getAvailable: () => [opts.model],
			isUsingOAuth: () => false,
		},
		sessionManager: {
			getSessionId: () => opts.sessionId,
			getSessionFile: () => join(opts.cwd, `${opts.sessionId}.jsonl`),
			getBranch: () => branch,
			getEntries: () => branch,
		},
		getContextUsage: () => ({ tokens: 50_000, contextWindow: opts.model.contextWindow, percent: 25 }),
		compact() {},
	};
	return { ctx: ctx as unknown as ExtensionContext, statuses, notices, branch };
}

function loadPinnedExamples() {
	const raw = JSON.parse(readFileSync(resolve(here, "fixtures/examples.json"), "utf8")) as {
		contract_version: 3;
		dataset_version: string;
		generated_at: string;
		directory: R.Meta["directory"];
		providers: Array<R.ProviderReadings | R.One<R.ProviderReadings>>;
	};
	const meta: R.Meta = {
		contract_version: raw.contract_version,
		dataset_version: raw.dataset_version,
		generated_at: raw.generated_at,
		directory: raw.directory,
	};
	const shards: R.ProviderReadings[] = raw.providers.map((item) => ("data" in item ? item.data : item));
	const catalog = R.createReadingsCatalog(meta, shards, true);
	return { meta, shards, catalog };
}

async function startReadingsServer(
	disk: R.ReadingsDiskCache,
	hooks: { onShard?: (provider: string) => Promise<void> } = {},
) {
	const hits: string[] = [];
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const url = req.url ?? "/";
		hits.push(url);
		if (url === "/api/v3/meta") {
			res.writeHead(200, { "content-type": "application/json", etag: '"meta-v1"' });
			res.end(JSON.stringify(disk.meta.body));
			return;
		}
		const m = /^\/api\/v3\/readings\/([^/?#]+)$/.exec(url);
		if (m) {
			const provider = decodeURIComponent(m[1]!);
			if (hooks.onShard) await hooks.onShard(provider);
			const entry = disk.providers[provider];
			if (!entry) {
				res.writeHead(404);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json", etag: `"${provider}-v1"` });
			res.end(JSON.stringify(entry.body));
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/api/v3`,
		hits,
		close: () => {
			server.closeAllConnections();
			return new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
		},
	};
}

test("ReadingsClient activeRound / roundUsers coalesces staggered callers after /meta resolves", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-round-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const nowIso = new Date().toISOString();
	const disk = store(
		[
			summary("anthropic/claude-fable-5-2", { short: 300, long: 3600 }),
			summary("openai/gpt-6-astra", { short: 1800, long: 43200 }),
		],
		{ generatedAt: nowIso },
	);

	let shardStarted!: () => void;
	const shardStartedP = new Promise<void>((r) => {
		shardStarted = r;
	});
	let releaseShard!: () => void;
	const releaseShardP = new Promise<void>((r) => {
		releaseShard = r;
	});

	const srv = await startReadingsServer(disk, {
		onShard: async (provider) => {
			if (provider === "anthropic") {
				shardStarted();
				await releaseShardP;
			}
		},
	});
	t.after(() => srv.close());

	const cachePath = join(dir, "tmp", "providers-dev-readings.json");
	const client = new R.ReadingsClient({ cachePath, baseUrl: srv.baseUrl });

	// Caller 1 finishes /api/v3/meta and blocks inside /api/v3/readings/anthropic.
	const p1 = client.ensureProviders(["anthropic"]);
	await shardStartedP;
	// Caller 2 arrives AFTER /api/v3/meta settled, while caller 1's shard request is still in flight.
	const p2 = client.ensureProviders(["anthropic", "openai"]);
	// Caller 2's openai shard finishes immediately; wait a tick so caller 2 is definitively joined to the same round.
	await new Promise((r) => setTimeout(r, 20));
	releaseShard();

	const [c1, c2] = await Promise.all([p1, p2]);
	assert.equal(c1.hasProvider("anthropic"), true);
	assert.equal(c2.hasProvider("anthropic"), true);
	assert.equal(c2.hasProvider("openai"), true);

	assert.equal(
		srv.hits.filter((h) => h === "/api/v3/meta").length,
		1,
		`expected 1 /api/v3/meta fetch, saw ${JSON.stringify(srv.hits)}`,
	);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 1);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/openai").length, 1);
	assert.equal(existsSync(cachePath), true);
	const saved = JSON.parse(readFileSync(cachePath, "utf8")) as R.ReadingsDiskCache;
	assert.deepEqual(Object.keys(saved.providers).sort(), ["anthropic", "openai"]);
});

for (const order of ["provimux-first", "keeper-first"] as const) {
	test(`paired provimux:bridge:v5 handshake (${order}): the gateway's readings through the bridge share 1 meta, 1 shard, 1 disk write & zero keeper cache`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), `pck-pair-${order}-`));
		t.after(() => {
			resetProfileRuntime(dir);
			rmSync(dir, { recursive: true, force: true });
		});

		const nowIso = new Date().toISOString();
		const disk = store(
			[
				summary("claude-subscription/claude-fable-5-2", {
					short: 300,
					long: 3600,
					access: "subscription",
					billing: "reference",
					priceFrom: "anthropic/claude-fable-5-2",
				}),
				summary("anthropic/claude-fable-5-2", { short: 300, long: 3600 }),
			],
			{
				generatedAt: nowIso,
				piProviders: { anthropic: { apiKey: ["anthropic"], login: ["claude-subscription"] } },
			},
		);

		const srv = await startReadingsServer(disk);
		t.after(() => srv.close());

		const sharedPath = join(R.canonicalDir(dir), "tmp", "provimux-readings.json");
		const keeperPath = R.readingsCachePath(dir);
		const sharedClient = new R.ReadingsClient({ cachePath: sharedPath, baseUrl: srv.baseUrl });

		const bus = makeBus();
		const pi = makeFakePi(bus, { agentDir: dir });
		const profile = getProfileRuntime(dir);
		const client = new ProvimuxBridgeClient({ pi, profile });
		t.after(() => client.dispose());

		const routes: Record<string, ModelRouteView> = {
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
						keeperPin: ["messages", "responses"] as const,
						forecast: {
							gateway_protocol: 3,
							account: "acct-sub",
							model: "claude-fable-5-2",
							answered: ["claude-subscription/claude-fable-5-2"],
							expected: "claude-subscription/claude-fable-5-2",
							adds: {},
							billing_mode: "included",
						},
					},
				],
			},
		};

		let host: ReturnType<typeof createFakeProvimuxBridge>;
		if (order === "provimux-first") {
			host = createFakeProvimuxBridge(bus, { agentDir: dir, client: sharedClient, routes });
			client.register();
		} else {
			client.register();
			assert.equal(client.isConnected(), false);
			host = createFakeProvimuxBridge(bus, { agentDir: dir, client: sharedClient, routes });
			host.emitReady();
		}
		t.after(() => host.dispose());

		assert.equal(client.isConnected(), true);

		// Concurrent pi-provimux and keeper ensures of the gateway's subscription shard (and its price reference).
		const [cProv, cKeep] = await Promise.all([
			sharedClient.ensureProviders(["claude-subscription"]),
			client.ensureGatewayReadings(["claude-subscription", "anthropic"]),
		]);
		assert.equal(cProv.hasProvider("claude-subscription"), true);
		assert.equal(cKeep.hasProvider("claude-subscription"), true);
		assert.equal(
			client.gatewayReadings(),
			sharedClient.getCatalog(),
			"read through the bridge, as pi-provimux holds it",
		);

		// The gateway's model reads the gateway's readings.
		const gatewayVals = shownValues(
			client.gatewayReadings(),
			accountsRoute({ id: "claude-fable-5-2" }, [
				{
					account: "acct-sub",
					subscription: true,
					answered: ["claude-subscription/claude-fable-5-2"],
					expected: "claude-subscription/claude-fable-5-2",
					adds: {},
					billingMode: "included",
				},
			]),
			{
				input_tokens: 10_000,
				lifetime: "1h",
				service_tier: null,
				at: nowIso,
				api: "anthropic-messages",
			},
		);
		assert.deepEqual(gatewayVals.entries, ["claude-subscription/claude-fable-5-2"]);
		assert.equal(gatewayVals.lifetime_s, 3600);

		// Exactly 1 /meta, 1 fetch per shard, the gateway's file exists, the keeper's own cache NEVER created.
		assert.equal(srv.hits.filter((h) => h === "/api/v3/meta").length, 1);
		assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/claude-subscription").length, 1);
		assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 1);
		assert.equal(existsSync(sharedPath), true);
		assert.equal(existsSync(keeperPath), false, "cache-keeper-readings.json is not written for the gateway's shards");
		assert.equal(profile.start.directClient, undefined, "no direct client for the gateway's shards");
	});
}

test("paired forced refresh forwards force and shouldCommit to bridge host within 24h cache window", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-pair-force-"));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const nowMs = Date.now();
	const v1Iso = new Date(nowMs - 60_000).toISOString();
	const v2Iso = new Date(nowMs).toISOString();
	const disk = store([summary("anthropic/claude-fable-5-2", { short: 300, long: 3600 })], {
		generatedAt: v1Iso,
		datasetVersion: "v1",
	});
	const diskV2 = store([summary("anthropic/claude-fable-5-2", { short: 300, long: 3600 })], {
		generatedAt: v2Iso,
		datasetVersion: "v2",
	});

	const srv = await startReadingsServer(disk);
	t.after(() => srv.close());

	const sharedPath = join(R.canonicalDir(dir), "tmp", "provimux-readings.json");
	const keeperPath = R.readingsCachePath(dir);
	const sharedClient = new R.ReadingsClient({ cachePath: sharedPath, baseUrl: srv.baseUrl });

	const bus = makeBus();
	const pi = makeFakePi(bus, { agentDir: dir });
	const profile = getProfileRuntime(dir);
	const client = new ProvimuxBridgeClient({ pi, profile });
	t.after(() => client.dispose());

	const host = createFakeProvimuxBridge(bus, { agentDir: dir, client: sharedClient });
	t.after(() => host.dispose());

	const seenOpts: Array<Readonly<R.EnsureProvidersOptions> | undefined> = [];
	const origEnsure = host.bridge.ensureReadingsProviders;
	host.bridge.ensureReadingsProviders = (providers, options) => {
		seenOpts.push(options);
		return origEnsure(providers, options);
	};

	client.register();
	assert.equal(client.isConnected(), true);

	// Warm initial cache (checked < 24h ago).
	await client.ensureGatewayReadings(["anthropic"]);
	assert.equal(seenOpts[0], undefined);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/meta").length, 1);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 1);
	assert.equal((JSON.parse(readFileSync(sharedPath, "utf8")) as R.ReadingsDiskCache).snapshot.dataset_version, "v1");

	// Unforced call inside the 24h window serves from cache without hitting the server.
	await client.ensureGatewayReadings(["anthropic"]);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/meta").length, 1);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 1);

	// Publish v2 on the server, then force-refresh with shouldCommit returning false.
	disk.meta = diskV2.meta;
	disk.providers = diskV2.providers;
	const ac = new AbortController();
	let denyCalls = 0;
	const denyCommit = () => {
		denyCalls++;
		return false;
	};
	const deniedCat = await client.ensureGatewayReadings(["anthropic"], {
		force: true,
		signal: ac.signal,
		shouldCommit: denyCommit,
	});
	assert.equal(deniedCat.snapshot?.dataset_version, "v2");
	assert.equal(seenOpts[2]?.force, true);
	assert.equal(seenOpts[2]?.signal, ac.signal);
	assert.equal(seenOpts[2]?.shouldCommit, denyCommit);
	assert.equal(denyCalls, 1);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/meta").length, 2);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 2);
	assert.equal(
		(JSON.parse(readFileSync(sharedPath, "utf8")) as R.ReadingsDiskCache).snapshot.dataset_version,
		"v1",
		"shouldCommit returning false must suppress disk commit",
	);

	// Force-refresh again with shouldCommit returning true (and no signal) commits v2 to shared disk cache.
	let allowCalls = 0;
	const allowCommit = () => {
		allowCalls++;
		return true;
	};
	await client.ensureGatewayReadings(["anthropic"], {
		force: true,
		shouldCommit: allowCommit,
	});
	assert.equal(seenOpts[3]?.force, true);
	assert.equal(Object.hasOwn(seenOpts[3] ?? {}, "signal"), false);
	assert.equal(seenOpts[3]?.shouldCommit, allowCommit);
	assert.equal(allowCalls, 1);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/meta").length, 3);
	assert.equal(srv.hits.filter((h) => h === "/api/v3/readings/anthropic").length, 3);
	assert.equal((JSON.parse(readFileSync(sharedPath, "utf8")) as R.ReadingsDiskCache).snapshot.dataset_version, "v2");
	assert.equal(existsSync(keeperPath), false);
});

test("the direct client writes cache-keeper-readings.json with mode 0600; unpaired, the bridge holds and asks no gateway readings", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-standalone-"));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const nowIso = new Date().toISOString();
	const disk = store([summary("anthropic/claude-fable-5-2", { short: 300, long: 3600 })], { generatedAt: nowIso });
	const srv = await startReadingsServer(disk);
	t.after(() => srv.close());

	// Redirect providers.dev's base URL to the ephemeral loopback server: the direct client sends through
	// globalThis.fetch as it is at each request.
	const realFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		return realFetch(raw.replace(R.PROVIDERS_DEV_V3_API, srv.baseUrl), init);
	};
	t.after(() => {
		globalThis.fetch = realFetch;
	});

	const bus = makeBus();
	const pi = makeFakePi(bus, { agentDir: dir });
	const profile = getProfileRuntime(dir);
	const client = new ProvimuxBridgeClient({ pi, profile });
	client.register();
	t.after(() => client.dispose());

	assert.equal(client.isConnected(), false);
	assert.equal((await client.ensureGatewayReadings(["anthropic"])).snapshot, null);
	assert.equal(client.gatewayReadings().snapshot, null);
	assert.deepEqual(srv.hits, [], "no gateway, no request");

	const cat = await getDirectClient(profile).ensureProviders(["anthropic"]);
	assert.equal(cat.hasProvider("anthropic"), true);
	const keeperPath = R.readingsCachePath(dir);
	assert.equal(existsSync(keeperPath), true);
	assert.equal(statSync(keeperPath).mode & 0o777, 0o600);
});

test("strict (canonicalAgentDir, instanceScope) filtering, rebindPending gating, and registerKeeperFetch", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "pck-scope-"));
	const realDir = join(base, "real-agent");
	const linkDir = join(base, "link-agent");
	const otherDir = join(base, "other-agent");
	mkdirSync(realDir, { recursive: true });
	mkdirSync(otherDir, { recursive: true });
	symlinkSync(realDir, linkDir);
	t.after(() => {
		resetProfileRuntime(realDir);
		resetProfileRuntime(realDir, "scope-a");
		resetProfileRuntime(realDir, "scope-b");
		resetProfileRuntime(otherDir);
		rmSync(base, { recursive: true, force: true });
	});

	const bus = makeBus();
	const route: ModelRouteView = {
		modelId: "claude-fable-5-2",
		ownedBy: "anthropic",
		registeredApi: "anthropic-messages",
		accounts: [
			{
				provider: "claude",
				kind: "oauth",
				priority: 10,
				host: "api.anthropic.com",
				keeperPin: ["messages", "responses"] as const,
				forecast: {
					gateway_protocol: 3,
					account: "acct-1",
					model: "claude-fable-5-2",
					answered: ["claude-subscription/claude-fable-5-2"],
					expected: null,
					adds: {},
					billing_mode: "included",
				},
			},
		],
	};

	// Different agentDir and different instanceScope must be ignored; symlinked realDir + matching scope connects.
	const wrongDirHost = createFakeProvimuxBridge(bus, {
		agentDir: otherDir,
		instanceScope: "scope-a",
		routes: { "claude-fable-5-2": route },
	});
	const wrongScopeHost = createFakeProvimuxBridge(bus, {
		agentDir: realDir,
		instanceScope: "scope-b",
		routes: { "claude-fable-5-2": route },
	});
	const emptyScopeHost = createFakeProvimuxBridge(bus, {
		agentDir: realDir,
		instanceScope: "",
		routes: { "claude-fable-5-2": route },
	});
	t.after(() => {
		wrongDirHost.dispose();
		wrongScopeHost.dispose();
		emptyScopeHost.dispose();
	});

	// An unscoped client (`instanceScope: undefined`) must strictly match only `undefined` — rejecting `""` and named scopes.
	const unscopedClient = new ProvimuxBridgeClient({
		pi: makeFakePi(bus, { agentDir: realDir }),
		profile: getProfileRuntime(realDir),
	});
	unscopedClient.register();
	t.after(() => unscopedClient.dispose());
	assert.equal(unscopedClient.isConnected(), false);
	emptyScopeHost.emitReady();
	assert.equal(unscopedClient.isConnected(), false);

	const client = new ProvimuxBridgeClient({
		pi: makeFakePi(bus, { agentDir: linkDir }),
		profile: getProfileRuntime(linkDir, "scope-a"),
	});
	client.register();
	t.after(() => client.dispose());
	assert.equal(client.isConnected(), false);

	// Standalone registerKeeperFetch is a safe no-op.
	const noop = client.registerKeeperFetch(globalThis.fetch, "guarded_messages");
	noop();

	// Host starts in rebindPending=true on realDir (matched via symlink linkDir) with scope-a.
	const rightHost = createFakeProvimuxBridge(bus, {
		agentDir: realDir,
		instanceScope: "scope-a",
		routes: { "claude-fable-5-2": route },
		rebindPending: true,
		authHeader: "Bearer pre-rebind-secret",
	});
	t.after(() => rightHost.dispose());
	rightHost.emitReady();

	assert.equal(client.isConnected(), true);
	assert.equal(client.isRebindPending(), true);
	assert.equal(client.getModelRoute("claude-fable-5-2"), undefined);
	assert.equal(client.getAllModelRoutes().size, 0);
	assert.equal(client.getAuthHeaders(), null);
	assert.deepEqual(client.getCapabilities()?.keeperPinFormats, []);
	assert.equal(client.getCapabilities()?.sessionRouteSupported, false);

	const seenOutcomes: string[] = [];
	client.onConfirmedTurnOutcome((ev) => seenOutcomes.push(`${ev.kind}:${ev.operation}`));
	rightHost.emitAttributed({
		modelId: "claude-fable-5-2",
		account: "acct-1",
		entry: "claude-subscription/claude-fable-5-2",
	});
	assert.deepEqual(seenOutcomes, [], "turn outcomes while rebindPending must be dropped");

	// Settle rebind with fresh key & startup update.
	let startupUpdates = 0;
	client.onStartupUpdate(() => startupUpdates++);
	rightHost.setAuthHeader("Bearer rebound-key");
	rightHost.setRebindPending(false);
	rightHost.emitStartupUpdate();

	assert.equal(startupUpdates, 1);
	assert.equal(client.isRebindPending(), false);
	assert.equal(client.getModelRoute("claude-fable-5-2")?.modelId, "claude-fable-5-2");
	assert.deepEqual(client.getAuthHeaders(), { Authorization: "Bearer rebound-key" });
	assert.deepEqual(client.getCapabilities()?.keeperPinFormats, ["messages"]);

	rightHost.emitAttributed({
		modelId: "claude-fable-5-2",
		account: "acct-1",
		entry: "claude-subscription/claude-fable-5-2",
	});
	assert.deepEqual(seenOutcomes, ["attributed:ordinary"]);

	// registerKeeperFetch passthrough + unregister.
	const fakeFetch: typeof fetch = async () => new Response("ok");
	const unregister = client.registerKeeperFetch(fakeFetch, "guarded_messages");
	assert.equal(rightHost.registeredFetches.length, 1);
	assert.equal(rightHost.registeredFetches[0]?.fetchFn, fakeFetch);
	assert.equal(rightHost.registeredFetches[0]?.mode, "guarded_messages");
	assert.equal(rightHost.registeredFetches[0]?.active, true);
	unregister();
	assert.equal(rightHost.registeredFetches[0]?.active, false);
});

test("onConfirmedTurnOutcome: attributed sets proven account, unattributed_ordinary clears without advancing clock, builtin_warm isolated", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-outcomes-"));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const { catalog } = loadPinnedExamples();
	const bus = makeBus();
	const pi = makeFakePi(bus, { agentDir: dir });
	const profile = getProfileRuntime(dir);
	const state = new KeeperState(pi, profile);
	const bridge = new ProvimuxBridgeClient({ pi, profile });
	const routes = new RouteReader(state, bridge);
	t.after(() => bridge.dispose());

	const host = createFakeProvimuxBridge(bus, {
		agentDir: dir,
		catalog,
		routes: {
			"claude-fable-5-2": {
				modelId: "claude-fable-5-2",
				ownedBy: "anthropic",
				registeredApi: "anthropic-messages",
				accounts: [
					{
						provider: "claude",
						kind: "oauth",
						priority: 10,
						host: "api.anthropic.com",
						forecast: {
							gateway_protocol: 3,
							account: "acct-a",
							model: "claude-fable-5-2",
							answered: ["claude-subscription/claude-fable-5-2"],
							expected: "claude-subscription/claude-fable-5-2",
							adds: {},
							billing_mode: "included",
						},
					},
					{
						provider: "claude",
						kind: "oauth",
						priority: 5,
						host: "api.anthropic.com",
						forecast: {
							gateway_protocol: 3,
							account: "acct-b",
							model: "claude-fable-5-2",
							answered: ["claude-subscription/claude-fable-5-2"],
							expected: "claude-subscription/claude-fable-5-2",
							adds: {},
							billing_mode: "usage_credits",
						},
					},
				],
			},
		},
	});
	t.after(() => host.dispose());
	bridge.register();
	bridge.onConfirmedTurnOutcome((event) => {
		routes.answers.applyConfirmedOutcome(event);
	});

	const model = makeModel();
	const originalAnswerAt = 1_700_000_000_000;
	state.answerRequest = {
		transcript: [],
		payload: {},
		model,
		at: originalAnswerAt,
		answeredAt: originalAnswerAt,
		tier: "long",
		sentSeq: 1,
		answeredSeq: 2,
	};

	// 1. Ordinary attributed outcome establishes proven account & billing mode.
	host.emitAttributed({
		modelId: "claude-fable-5-2",
		account: "acct-a",
		entry: "claude-subscription/claude-fable-5-2",
		billingMode: "included",
		operation: "ordinary",
		completedAt: "2026-12-06T12:00:00.000Z",
	});
	const proven = routes.answers.provenAnswerOf(model);
	assert.equal(proven?.account, "acct-a");
	assert.equal(proven?.entry, "claude-subscription/claude-fable-5-2");
	assert.equal(proven?.billingMode, "included");
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-a");

	// 2. builtin_warm outcome for another account stays isolated — does NOT overwrite user-turn attribution.
	host.emitAttributed({
		modelId: "claude-fable-5-2",
		account: "acct-b",
		entry: "claude-subscription/claude-fable-5-2",
		billingMode: "usage_credits",
		operation: "builtin_warm",
		completedAt: "2026-12-06T12:04:00.000Z",
	});
	assert.equal(routes.answers.provenAnswerOf(model)?.account, "acct-a");
	assert.equal(routes.answers.provenAnswerOf(model)?.billingMode, "included");
	assert.equal(routes.answers.answeredFor(model)?.[0]?.account, "acct-a");

	// 3. unattributed_ordinary clears prior proven account & pin eligibility WITHOUT advancing answeredAt clock.
	host.emitUnattributed({
		modelId: "claude-fable-5-2",
		reason: "no_receipt",
		completedAt: "2026-12-06T12:05:00.000Z",
	});
	assert.equal(routes.answers.provenAnswerOf(model), undefined);
	assert.equal(routes.answers.answeredFor(model), undefined);
	assert.equal(state.answerRequest.answeredAt, originalAnswerAt, "unattributed_ordinary must not advance cache clock");
});

test("conditional regimes against real pinned examples.json readings", () => {
	const { catalog, meta, shards } = loadPinnedExamples();
	const at = "2026-12-06T12:00:00.000Z";

	// 1. Claude subscription included (1h -> the published 3600s, reference billing)
	//    vs usage_credits (5m -> 300s, per_use billing).
	const includedRoute = accountsRoute({ id: "claude-fable-5-2" }, [
		{
			account: "sub-1",
			priority: 10,
			subscription: true,
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: "claude-subscription/claude-fable-5-2",
			adds: { "cache.retention": "claude:plan-default" },
			billingMode: "included",
		},
	]);
	const creditsRoute = accountsRoute({ id: "claude-fable-5-2" }, [
		{
			account: "sub-1",
			priority: 10,
			subscription: true,
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: "claude-subscription/claude-fable-5-2",
			adds: { "cache.retention": "claude:plan-default" },
			billingMode: "usage_credits",
		},
	]);
	const incVals = shownValues(catalog, includedRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "anthropic-messages",
		billing_mode: "included",
	});
	assert.equal(incVals.lifetime_s, 3600);
	assert.equal(incVals.raw_billing, "included");
	assert.equal(incVals.billing, "reference");
	assert.equal(incVals.price_from, "anthropic/claude-fable-5-2");
	assert.equal(incVals.price.cache_write, 16);

	const credVals = shownValues(catalog, creditsRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "anthropic-messages",
		billing_mode: "usage_credits",
	});
	assert.equal(credVals.lifetime_s, 300);
	assert.equal(credVals.raw_billing, "per_use");
	assert.equal(credVals.billing, "per_use");
	assert.equal(credVals.price.cache_write, 10);

	// 2. Preserved explicit Claude 5m under adds: null approves via forecastClaudeBlock; implicit ttl: null refuses.
	const unknownAddsRow = {
		account: "sub-1",
		priority: 10,
		subscription: true,
		answered: ["claude-subscription/claude-fable-5-2"],
		expected: "claude-subscription/claude-fable-5-2",
		adds: null,
		billingMode: "included",
	};
	const unknownAddsRoute = accountsRoute({ id: "claude-fable-5-2" }, [unknownAddsRow]);
	const implicitVerdict = mayDispatch({
		kind: "refresh",
		modelDataOn: true,
		data: catalog,
		route: unknownAddsRoute,
		marker: "sub-1",
		gateway: {
			model: "claude-fable-5-2",
			rows: [unknownAddsRow],
			answer: { marker: "sub-1", entry: "claude-subscription/claude-fable-5-2", billingMode: "included" },
		},
		size: 50_000,
		carried: null,
		evidence: undefined,
		serviceTier: null,
		at,
		api: "anthropic-messages",
		billingMode: "included",
		claudeBlock: claudeBlockFromPayload("anthropic-messages", {
			system: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
		}),
	});
	assert.equal(implicitVerdict.ok, false);
	if (!implicitVerdict.ok) assert.equal(implicitVerdict.reason, REFUSED.addsUnknown);

	const explicitVerdict = mayDispatch({
		kind: "refresh",
		modelDataOn: true,
		data: catalog,
		route: unknownAddsRoute,
		marker: "sub-1",
		gateway: {
			model: "claude-fable-5-2",
			rows: [unknownAddsRow],
			answer: { marker: "sub-1", entry: "claude-subscription/claude-fable-5-2", billingMode: "included" },
		},
		size: 50_000,
		carried: "5m",
		evidence: undefined,
		serviceTier: null,
		at,
		api: "anthropic-messages",
		billingMode: "included",
		claudeBlock: claudeBlockFromPayload("anthropic-messages", {
			system: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "5m" } }],
		}),
	});
	// Explicit Claude 5m also refuses under adds: null (no preserved bypass).
	assert.equal(explicitVerdict.ok, false);
	if (!explicitVerdict.ok) assert.equal(explicitVerdict.reason, REFUSED.addsUnknown);

	// 3. OpenAI <=272K vs >272K input context tiers & service tiers (standard / priority / flex).
	// OpenAI defaults to "global" unless overridden, while a custom non-OpenAI baseUrl fails closed.
	const openaiRoute = piRoute({ provider: "openai", id: "gpt-6-astra" }, false);
	const openaiProxyRoute = piRoute(
		{ provider: "openai", id: "gpt-6-astra", baseUrl: "https://proxy.example.com/v1" },
		false,
	);
	const oaUnknownRegion = shownValues(catalog, openaiProxyRoute, {
		input_tokens: 272_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "openai-responses",
	});
	assert.equal(oaUnknownRegion.price.input, null);
	assert.equal(oaUnknownRegion.price.output, null);
	const oaDefault = shownValues(catalog, openaiRoute, {
		input_tokens: 272_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "openai-responses",
	});
	assert.equal(oaDefault.price.input, 10);
	assert.equal(oaDefault.price.output, 50);
	const oaRegional = shownValues(catalog, openaiRoute, {
		input_tokens: 272_000,
		lifetime: null,
		service_tier: null,
		region: "regional",
		at,
		api: "openai-responses",
	});
	assert.equal(oaRegional.price.input, 11);
	assert.equal(oaRegional.price.output, 55);
	const oaSmall = shownValues(catalog, openaiRoute, {
		input_tokens: 272_000,
		lifetime: null,
		service_tier: null,
		region: "global",
		at,
		api: "openai-responses",
	});
	const oaLarge = shownValues(catalog, openaiRoute, {
		input_tokens: 272_001,
		lifetime: null,
		service_tier: null,
		region: "global",
		at,
		api: "openai-responses",
	});
	const oaPrio = shownValues(catalog, openaiRoute, {
		input_tokens: 272_001,
		lifetime: null,
		service_tier: "priority",
		region: "global",
		at,
		api: "openai-responses",
	});
	const oaFlex = shownValues(catalog, openaiRoute, {
		input_tokens: 100_000,
		lifetime: null,
		service_tier: "flex",
		region: "global",
		at,
		api: "openai-responses",
	});
	assert.equal(oaSmall.price.input, 10);
	assert.equal(oaSmall.price.output, 50);
	assert.equal(oaSmall.price.cache_read, 1);
	assert.equal(oaLarge.price.input, 20);
	assert.equal(oaLarge.price.output, 75);
	assert.equal(oaLarge.price.cache_read, 2);
	assert.equal(oaPrio.price.input, 40);
	assert.equal(oaPrio.price.output, 150);
	assert.equal(oaFlex.price.input, 5);
	assert.equal(oaFlex.price.output, 25);

	// 4. Devin per_use with through["agent+cliproxyapi"] = 300s.
	const devinRoute = accountsRoute({ id: "claude-fable-5-2" }, [
		{
			account: "devin-1",
			priority: 10,
			subscription: true,
			answered: ["devin/claude-fable-5-2"],
			expected: null,
			adds: {},
		},
	]);
	const devinVals = shownValues(catalog, devinRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "anthropic-messages",
	});
	assert.equal(devinVals.billing, "per_use");
	assert.equal(devinVals.lifetime_s, 300);
	assert.equal(devinVals.price.input, 8);
	assert.equal(devinVals.price.cache_write, 10);

	// 5. Inherited subscription reference pricing fallback when its own price.text is left out.
	const strippedShards: R.ProviderReadings[] = shards.map((s) =>
		s.provider !== "claude-subscription"
			? s
			: {
					...s,
					readings: s.readings.map((r) =>
						r.model !== "claude-fable-5-2" ? r : { ...r, price: { ...r.price, text: undefined } },
					),
				},
	);
	const strippedCatalog = R.createReadingsCatalog(meta, strippedShards, true);
	// Reference table in examples.json belongs to anthropic (`global` vs `us`): defaults to `global`, while explicit invalid `region: null` fails closed.
	const inheritedInvalidRegion = shownValues(strippedCatalog, includedRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		region: null,
		at,
		api: "anthropic-messages",
		billing_mode: "included",
	});
	assert.equal(inheritedInvalidRegion.billing, "not_applicable");
	const inheritedDefault = shownValues(strippedCatalog, includedRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		at,
		api: "anthropic-messages",
		billing_mode: "included",
	});
	assert.equal(inheritedDefault.billing, "reference");
	assert.equal(inheritedDefault.reference_price?.input, 8);
	const inheritedVals = shownValues(strippedCatalog, includedRoute, {
		input_tokens: 50_000,
		lifetime: null,
		service_tier: null,
		region: "global",
		at,
		api: "anthropic-messages",
		billing_mode: "included",
	});
	assert.equal(inheritedVals.billing, "reference");
	assert.equal(inheritedVals.price_from, "anthropic/claude-fable-5-2");
	assert.equal(inheritedVals.reference_price?.input, 8);
	assert.equal(inheritedVals.reference_price?.cache_write, 16);
	assert.equal(savingsPrice(inheritedVals).input, 8);
	assert.equal(savingsPrice(inheritedVals).cache_write, 16);
});

test("same-process multi-folder isolation (shared EventBus, identical copied sessionId) & zero PI_CACHE_RETENTION mutation", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "pck-multi-"));
	const dirA = join(base, "folder-a");
	const dirB = join(base, "folder-b");
	const envDir = join(base, "ambient-env");
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });
	mkdirSync(envDir, { recursive: true });

	writeFileSync(
		join(dirA, "settings.json"),
		JSON.stringify({ cacheKeeper: { cacheRetention: "long", modelData: false } }),
	);
	writeFileSync(
		join(dirB, "settings.json"),
		JSON.stringify({ cacheKeeper: { cacheRetention: "short", modelData: false } }),
	);

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevRetention = process.env.PI_CACHE_RETENTION;
	process.env.PI_CODING_AGENT_DIR = envDir;
	t.after(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevRetention === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = prevRetention;
		resetProfileRuntime(dirA);
		resetProfileRuntime(dirB);
		resetProfileRuntime(envDir);
		rmSync(base, { recursive: true, force: true });
	});

	const sharedSessionId = "copied-session-123";
	const bus = makeBus();
	const model = makeModel();

	for (const initialEnv of [undefined, "long", "short"] as const) {
		if (initialEnv === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = initialEnv;

		const seenOptsA: Array<Record<string, unknown> | undefined> = [];
		const seenOptsB: Array<Record<string, unknown> | undefined> = [];
		const origA = (_m: unknown, _c: unknown, o?: Record<string, unknown>) => {
			seenOptsA.push(o);
			return "ok-a";
		};
		const origB = (_m: unknown, _c: unknown, o?: Record<string, unknown>) => {
			seenOptsB.push(o);
			return "ok-b";
		};
		const runtimeA = { streamSimple: origA };
		const runtimeB = { streamSimple: origB };

		const piA = makeFakePi(bus);
		const piB = makeFakePi(bus);
		createCacheKeeperExtension({ agentDir: dirA })(piA);
		createCacheKeeperExtension({ agentDir: dirB })(piB);

		const ctxA = makeCtx({ sessionId: sharedSessionId, model, cwd: dirA, hasUI: true, runtime: runtimeA });
		const ctxB = makeCtx({ sessionId: sharedSessionId, model, cwd: dirB, hasUI: true, runtime: runtimeB });
		await piA.fire("session_start", {}, ctxA.ctx);
		await piB.fire("session_start", {}, ctxB.ctx);

		// process.env.PI_CACHE_RETENTION is NEVER mutated or deleted.
		assert.equal(process.env.PI_CACHE_RETENTION, initialEnv);

		// Per-runtime injection applies independently despite identical copied sessionId.
		runtimeA.streamSimple(model, {}, { sessionId: sharedSessionId });
		runtimeB.streamSimple(model, {}, { sessionId: sharedSessionId });
		// Explicit options.cacheRetention: "none" (e.g. Pi compaction) is untouched.
		runtimeA.streamSimple(model, {}, { sessionId: sharedSessionId, cacheRetention: "none" });
		runtimeB.streamSimple(model, {}, { sessionId: sharedSessionId, cacheRetention: "none" });

		assert.equal(seenOptsA[0]?.cacheRetention, "long");
		assert.equal(seenOptsB[0]?.cacheRetention, initialEnv === "long" ? "short" : undefined);
		assert.equal(seenOptsA[1]?.cacheRetention, "none");
		assert.equal(seenOptsB[1]?.cacheRetention, "none");

		// streamRetentionOverride preserves byte-identical unchanged bodies when env !== "long" and effective === "short".
		assert.equal(streamRetentionOverride("short"), initialEnv === "long" ? "short" : undefined);
		assert.equal(streamRetentionOverride("long"), "long");

		// Read-only fallback when folder settings omit cacheRetention.
		assert.equal(
			resolveEffectiveRetention({ cacheRetention: "long" }, false, true),
			initialEnv === "short" ? "short" : "long",
		);

		// Stop record, warmMisses, and lineWriters are strictly isolated per folder even with identical sessionId.
		const profA = getProfileRuntime(dirA);
		const profB = getProfileRuntime(dirB);
		assert.notEqual(profA, profB);
		profA.warmMisses.counts.set("provimux/claude-fable-5-2", 2);
		assert.equal(profB.warmMisses.counts.get("provimux/claude-fable-5-2"), undefined);
		assert.notEqual(profA.lineWriters.get(sharedSessionId), profB.lineWriters.get(sharedSessionId));

		writeStop(Date.now(), dirA);
		assert.ok(readStop(dirA));
		assert.equal(readStop(dirB), null);
		unlinkSync(join(dirA, "cache-keeper-stop.json"));

		// Shutdown restores original streamSimple cleanly on both runtimes.
		await piA.fire("session_shutdown", {}, ctxA.ctx);
		await piB.fire("session_shutdown", {}, ctxB.ctx);
		assert.equal(runtimeA.streamSimple, origA);
		assert.equal(runtimeB.streamSimple, origB);
		assert.equal(process.env.PI_CACHE_RETENTION, initialEnv);

		// Re-check direct bindRuntimeRetention reference counting on a shared runtime object.
		const origShared = (_m: unknown, _c: unknown, o?: Record<string, unknown>) => o?.cacheRetention;
		const sharedRuntime = { streamSimple: origShared };
		const d1 = bindRuntimeRetention(
			{ runtime: sharedRuntime },
			"i1",
			() => "s1",
			() => "long",
		);
		const d2 = bindRuntimeRetention(
			{ runtime: sharedRuntime },
			"i2",
			() => "s2",
			() => "short",
		);
		assert.equal(sharedRuntime.streamSimple(model, {}, { sessionId: "s1" }), "long");
		assert.equal(
			sharedRuntime.streamSimple(model, {}, { sessionId: "s2" }),
			initialEnv === "long" ? "short" : undefined,
		);
		d1();
		assert.notEqual(sharedRuntime.streamSimple, origShared);
		d2();
		assert.equal(sharedRuntime.streamSimple, origShared);
	}
});

for (const order of ["v4-first", "keeper-first"] as const) {
	test(`retired provimux:bridge:v4 host (${order}) is detected read-only without attaching or throwing TypeError`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), `pck-v4-mismatch-${order}-`));
		t.after(() => {
			resetProfileRuntime(dir);
			rmSync(dir, { recursive: true, force: true });
		});

		const bus = makeBus();
		const pi = makeFakePi(bus, { agentDir: dir });
		const profile = getProfileRuntime(dir);
		const bridge = new ProvimuxBridgeClient({ pi, profile });
		t.after(() => bridge.dispose());

		let methodCalls = 0;
		const throwIfCalled = () => {
			methodCalls++;
			throw new TypeError("must never invoke methods on retired v4 bridge");
		};
		const v4Bridge = {
			version: 4,
			providerId: "provimux",
			agentDir: R.canonicalDir(dir),
			getReadingsCatalog: throwIfCalled,
			ensureReadingsProviders: throwIfCalled,
			getCapabilities: throwIfCalled,
			getModelRoute: throwIfCalled,
			getAllModelRoutes: throwIfCalled,
			registerKeeperFetch: throwIfCalled,
			onStartupUpdate: throwIfCalled,
			onConfirmedTurnOutcome: throwIfCalled,
			warmGuard: {
				isAccountMarkedAgainst: throwIfCalled,
				getDeclaredLifetimes: throwIfCalled,
				setKeeperActive: throwIfCalled,
			},
		};

		// Also verify wrong-agentDir v4 announcements are strictly ignored.
		const unsubForeign = bus.on("provimux:bridge:v4", (raw) => {
			const msg = raw as { kind?: string; reply?: (b: unknown) => void };
			if (msg?.kind === "discover") {
				msg.reply?.({ ...v4Bridge, agentDir: join(dir, "other") });
			}
		});
		const mountV4 = () =>
			bus.on("provimux:bridge:v4", (raw) => {
				const msg = raw as { kind?: string; reply?: (b: unknown) => void };
				if (msg?.kind === "discover") msg.reply?.(v4Bridge);
			});

		let unsubV4: (() => void) | undefined;
		if (order === "v4-first") {
			unsubV4 = mountV4();
			bridge.register();
		} else {
			bridge.register();
			assert.equal(bridge.isConnected(), false);
			assert.equal(bridge.mismatch(), undefined);
			unsubV4 = mountV4();
			bus.emit("provimux:bridge:v4", {
				kind: "ready",
				version: 4,
				agentDir: R.canonicalDir(dir),
				bridge: v4Bridge,
			});
		}
		t.after(() => {
			unsubForeign();
			unsubV4?.();
		});

		assert.equal(bridge.isConnected(), false);
		assert.equal(bridge.providerId(), undefined);
		assert.deepEqual(bridge.mismatch(), {
			kind: "version",
			detectedVersion: 4,
			expectedVersion: 5,
			channel: "provimux:bridge:v4",
			providerId: "provimux",
		});
		assert.equal(methodCalls, 0);
	});
}

test("malformed v5 bridge payloads and live capability mutations are rejected safely with 0 TypeErrors", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pck-malformed-v5-"));
	t.after(() => {
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const canonical = R.canonicalDir(dir);
	const makeCandidate = (caps: unknown, route?: unknown) => ({
		version: 5,
		providerId: "provimux",
		agentDir: canonical,
		getReadingsCatalog: () => R.createReadingsCatalog(null, [], true),
		ensureReadingsProviders: async () => R.createReadingsCatalog(null, [], true),
		getCapabilities: () => caps,
		getModelRoute: () => route,
		getAllModelRoutes: () => (route ? new Map([["claude-fable-5-2", route]]) : new Map()),
		registerKeeperFetch: () => () => {},
		onStartupUpdate: () => () => {},
		onConfirmedTurnOutcome: () => () => {},
		warmGuard: {
			isAccountMarkedAgainst: () => false,
			getDeclaredLifetimes: () => undefined,
		},
	});

	const badCaps = [
		{ protocol: { supported: true, version: 3 }, rebindPending: false, getAuthHeaders: () => null },
		{
			protocol: { supported: true, version: 3 },
			rebindPending: false,
			keeperPinFormats: "messages",
			keeperOutcomesSupported: true,
			sessionRouteSupported: true,
			keeperMessagesUrl: null,
			keeperResponsesUrl: null,
			keeperFetchSupportedApis: [],
			endpoints: null,
			getAuthHeaders: () => null,
		},
		{
			protocol: { supported: true, version: 3 },
			rebindPending: false,
			keeperPinFormats: [],
			keeperOutcomesSupported: true,
			sessionRouteSupported: true,
			keeperMessagesUrl: null,
			keeperResponsesUrl: null,
			keeperFetchSupportedApis: "provimux-codex-responses",
			endpoints: null,
			getAuthHeaders: () => null,
		},
	];

	for (const caps of badCaps) {
		const bus = makeBus();
		const pi = makeFakePi(bus, { agentDir: dir });
		const bridge = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dir) });
		bridge.register();
		bus.emit("provimux:bridge:v5", {
			kind: "ready",
			version: 5,
			agentDir: canonical,
			bridge: makeCandidate(caps),
		});
		assert.equal(bridge.isConnected(), false);
		assert.equal(bridge.mismatch()?.kind, "malformed");
		bridge.dispose();
	}

	// Throwing getCapabilities at attach is rejected cleanly.
	{
		const bus = makeBus();
		const pi = makeFakePi(bus, { agentDir: dir });
		const bridge = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dir) });
		const throwing = makeCandidate(null);
		throwing.getCapabilities = () => {
			throw new TypeError("boom");
		};
		bridge.register();
		bus.emit("provimux:bridge:v5", { kind: "ready", version: 5, agentDir: canonical, bridge: throwing });
		assert.equal(bridge.isConnected(), false);
		assert.equal(bridge.mismatch()?.kind, "malformed");
		bridge.dispose();
	}

	// Valid bridge whose route lacks array `keeperPin` is sanitized out, and whose capabilities mutate later detaches cleanly.
	{
		const bus = makeBus();
		const pi = makeFakePi(bus, { agentDir: dir });
		const bridge = new ProvimuxBridgeClient({ pi, profile: getProfileRuntime(dir) });
		let mutated = false;
		const validCaps = {
			protocol: { supported: true, version: 3 },
			rebindPending: false,
			keeperPinFormats: ["messages"],
			keeperOutcomesSupported: true,
			sessionRouteSupported: true,
			keeperMessagesUrl: "http://127.0.0.1:8787/v1/provimux/keeper/messages",
			keeperResponsesUrl: null,
			keeperFetchSupportedApis: [],
			endpoints: null,
			getAuthHeaders: () => null,
		};
		const mutable = makeCandidate(validCaps, {
			modelId: "claude-fable-5-2",
			ownedBy: "anthropic",
			registeredApi: "anthropic-messages",
			accounts: [{ provider: "claude", kind: "oauth", priority: 10, host: null, forecast: null }],
		});
		mutable.getCapabilities = () => (mutated ? { ...validCaps, keeperPinFormats: undefined } : validCaps);
		bridge.register();
		bus.emit("provimux:bridge:v5", { kind: "ready", version: 5, agentDir: canonical, bridge: mutable });
		assert.equal(bridge.isConnected(), true);
		assert.equal(bridge.getModelRoute("claude-fable-5-2"), undefined, "missing account.keeperPin filtered out");
		assert.equal(bridge.getAllModelRoutes().size, 0, "missing account.keeperPin filtered out");

		mutated = true;
		assert.equal(bridge.getCapabilities(), undefined);
		assert.equal(bridge.isConnected(), false);
		assert.equal(bridge.mismatch()?.kind, "malformed");
		bridge.dispose();
	}
});
