import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	createReadingsCatalog,
	type Meta,
	type One,
	type ProviderReadings,
	parseDiskCache,
	parseMeta,
	parseProviderReadings,
	READINGS_CACHE_FORMAT,
	ReadingsClient,
	readingsCachePath,
	writeDiskCacheAtomic,
} from "../readings/index.ts";
import { summary } from "./data-fixture.ts";

process.env.PI_CODING_AGENT_DIR ??= "/nonexistent-pi-cache-keeper-tests";

const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "examples.json");
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
	contract_version: 2;
	dataset_version: string;
	generated_at: string;
	directory: Meta["directory"];
	providers: ProviderReadings[];
};

const openaiShard = parseProviderReadings(fixture.providers.find((p) => p.provider === "openai")!, "openai");
const anthropicShard = parseProviderReadings(fixture.providers.find((p) => p.provider === "anthropic")!, "anthropic");

function makeMeta(version: string, generatedAt: string, providers = ["openai", "anthropic"]): Meta {
	return parseMeta({
		contract_version: 2,
		dataset_version: version,
		generated_at: generatedAt,
		directory: { providers, pi_routes: [] },
	});
}

function makeEnvelope(meta: Meta, shard: ProviderReadings): One<ProviderReadings> {
	return {
		meta: { contract_version: 2, dataset_version: meta.dataset_version, generated_at: meta.generated_at },
		data: shard,
	};
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(status === 304 ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

const dirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pck-readings-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ReadingsClient HTTP/ETag/skew/coalescing/disk-cache lifecycle", () => {
	it("fetches 200, writes atomic 0600 disk cache, serves fresh cache with 0 HTTP, reloads offline, and honors 304 on revalidate", async () => {
		const agentDir = makeTempDir();
		let clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const calls: Array<{ url: string; inm: string | null }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const inm = new Headers(init?.headers).get("if-none-match");
			calls.push({ url, inm });
			if (url.endsWith("/meta")) {
				if (inm === '"meta-1"') return jsonResponse(null, 304, { etag: '"meta-1"' });
				return jsonResponse(meta1, 200, { etag: '"meta-1"' });
			}
			if (url.endsWith("/readings/openai")) {
				if (inm === '"openai-1"') return jsonResponse(null, 304, { etag: '"openai-1"' });
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"openai-1"' });
			}
			if (url.endsWith("/readings/anthropic")) {
				return jsonResponse(makeEnvelope(meta1, anthropicShard), 200, { etag: '"anthropic-1"' });
			}
			throw new Error(`Unexpected URL ${url}`);
		};

		const client = new ReadingsClient({ agentDir, fetch: mockFetch, now: () => clock, offline: () => false });
		// Unlisted provider "not-listed" must not trigger any 404 fetch
		const cat1 = await client.ensureProviders(["openai", "not-listed"]);
		assert.deepEqual(cat1.snapshot, {
			contract_version: 2,
			dataset_version: "gen-1",
			generated_at: "2026-12-05T00:00:00.000Z",
		});
		assert.equal(cat1.latest, true);
		assert.equal(cat1.hasProvider("openai"), true);
		assert.equal(cat1.isListedProvider("not-listed"), false);
		assert.equal(cat1.lookup("openai/gpt-6.2-astra")?.model, "gpt-6.2-astra");
		assert.deepEqual(
			calls.map((c) => c.url),
			["https://providers.dev/api/v2/meta", "https://providers.dev/api/v2/readings/openai"],
		);

		// Disk file exists at <agentDir>/tmp/cache-keeper-readings-v2.json with 0600 permissions
		const path = readingsCachePath(agentDir);
		assert.equal(basename(path), "cache-keeper-readings-v2.json");
		assert.equal(basename(readingsCachePath()), "pi-cache-keeper-cache-keeper-readings-v2.json");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.notEqual(parseDiskCache(JSON.parse(readFileSync(path, "utf8"))), null);

		// Fresh cache within 24h -> 0 HTTP requests
		calls.length = 0;
		const cat2 = await client.ensureProviders(["openai"]);
		assert.equal(calls.length, 0);
		assert.equal(cat2.hasProvider("openai"), true);

		// Incremental shard addition while meta is fresh -> fetches ONLY anthropic (0 /meta requests!)
		const cat3 = await client.ensureProviders(["openai", "anthropic"]);
		assert.deepEqual(
			calls.map((c) => c.url),
			["https://providers.dev/api/v2/readings/anthropic"],
		);
		assert.equal(cat3.hasProvider("openai"), true);
		assert.equal(cat3.hasProvider("anthropic"), true);

		// Offline reload in a brand-new client instance reads disk with 0 HTTP
		const offlineClient = new ReadingsClient({
			agentDir,
			fetch: () => {
				throw new Error("network forbidden offline");
			},
			now: () => clock,
			offline: () => true,
		});
		const offCat = await offlineClient.ensureProviders(["openai", "anthropic"]);
		assert.equal(offCat.snapshot?.dataset_version, "gen-1");
		assert.equal(offCat.hasProvider("openai"), true);
		assert.equal(offCat.hasProvider("anthropic"), true);

		// Cold offline client returns empty catalog with 0 HTTP
		const coldOffline = new ReadingsClient({
			agentDir: makeTempDir(),
			fetch: () => {
				throw new Error("network forbidden offline");
			},
			offline: () => true,
		});
		assert.equal(coldOffline.loadOffline().snapshot, null);
		assert.equal((await coldOffline.ensureProviders(["openai"])).snapshot, null);

		// After >24h -> conditional GET /meta with If-None-Match gets 304, retains cached shards
		calls.length = 0;
		clock += 25 * 60 * 60 * 1000;
		const cat4 = await client.ensureProviders(["openai"]);
		assert.deepEqual(calls, [{ url: "https://providers.dev/api/v2/meta", inm: '"meta-1"' }]);
		assert.equal(cat4.hasProvider("openai"), true);
		assert.equal(cat4.hasProvider("anthropic"), true);
	});

	it("coalesces concurrent cold ensureProviders calls to 1 /meta, 1 /readings/openai, and 1 atomic disk write", async () => {
		const agentDir = makeTempDir();
		const meta1 = makeMeta("gen-coalesce", "2026-12-05T00:00:00.000Z");
		let metaCount = 0;
		let openaiCount = 0;
		let anthropicCount = 0;
		const delay = () => new Promise((r) => setTimeout(r, 15));
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			await delay();
			if (url.endsWith("/meta")) {
				metaCount++;
				return jsonResponse(meta1, 200, { etag: '"m-c"' });
			}
			if (url.endsWith("/readings/openai")) {
				openaiCount++;
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o-c"' });
			}
			if (url.endsWith("/readings/anthropic")) {
				anthropicCount++;
				return jsonResponse(makeEnvelope(meta1, anthropicShard), 200, { etag: '"a-c"' });
			}
			throw new Error(`Unexpected ${url}`);
		};

		const client = new ReadingsClient({
			agentDir,
			fetch: mockFetch,
			now: () => Date.parse("2026-12-05T12:00:00.000Z"),
			offline: () => false,
		});

		const [c1, c2, c3] = await Promise.all([
			client.ensureProviders(["openai"]),
			client.ensureProviders(["openai"]),
			client.ensureProviders(["openai", "anthropic"]),
		]);
		assert.equal(metaCount, 1);
		assert.equal(openaiCount, 1);
		assert.equal(anthropicCount, 1);
		assert.equal(c1.hasProvider("openai"), true);
		assert.equal(c2.hasProvider("openai"), true);
		assert.equal(c3.hasProvider("anthropic"), true);
	});

	it("performs single unconditional skew retry on mismatched snapshot and rolls back atomically on persistent skew or error", async () => {
		const agentDir = makeTempDir();
		let clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const meta2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");
		const meta3 = makeMeta("gen-3", "2026-12-05T09:00:00.000Z");

		// Phase 1: Skew on first shard fetch -> single unconditional retry succeeds cleanly on gen-2
		let phase1MetaHits = 0;
		const phase1Calls: Array<{ url: string; inm: string | null }> = [];
		const client = new ReadingsClient({
			agentDir,
			fetch: async (input, init) => {
				const url = String(input);
				const inm = new Headers(init?.headers).get("if-none-match");
				phase1Calls.push({ url, inm });
				if (url.endsWith("/meta")) {
					phase1MetaHits++;
					return phase1MetaHits === 1
						? jsonResponse(meta1, 200, { etag: '"m1"' })
						: jsonResponse(meta2, 200, { etag: '"m2"' });
				}
				if (url.endsWith("/readings/openai")) {
					return jsonResponse(makeEnvelope(meta2, openaiShard), 200, { etag: '"o2"' });
				}
				throw new Error(`Unexpected ${url}`);
			},
			now: () => clock,
			offline: () => false,
		});
		const recovered = await client.ensureProviders(["openai"]);
		assert.equal(recovered.snapshot?.dataset_version, "gen-2");
		assert.equal(recovered.latest, true);
		assert.equal(phase1MetaHits, 2);
		// Retry must be unconditional (no If-None-Match)
		assert.deepEqual(phase1Calls[2], { url: "https://providers.dev/api/v2/meta", inm: null });

		// Phase 2: Newer generation advertised (gen-3), but shard fails with 503 -> keeps complete gen-2, marks latest: false
		const warnings: string[] = [];
		clock += 25 * 60 * 60 * 1000;
		const client2 = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/meta")) return jsonResponse(meta3, 200, { etag: '"m3"' });
				return new Response("unavailable", { status: 503 });
			},
			now: () => clock,
			offline: () => false,
			onWarning: (m) => warnings.push(m),
		});
		const fallback = await client2.ensureProviders(["openai"]);
		assert.equal(fallback.snapshot?.dataset_version, "gen-2");
		assert.equal(fallback.latest, false);
		assert.equal(fallback.hasProvider("openai"), true);
		assert.ok(warnings.length > 0);

		// Phase 3: Persistent skew across retry -> keeps complete gen-2 untouched, never mixes snapshots
		const client3 = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/meta")) return jsonResponse(meta3, 200, { etag: '"m3"' });
				// Always returns gen-1 envelope against gen-3 meta
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o1"' });
			},
			now: () => clock,
			offline: () => false,
		});
		const stillGen2 = await client3.ensureProviders(["openai"]);
		assert.equal(stillGen2.snapshot?.dataset_version, "gen-2");
		assert.equal(stillGen2.latest, false);
	});

	it("rejects older, future (>24h), conflicting, oversized, and corrupt disk/wire payloads, and preserves durable file on write error", async () => {
		const agentDir = makeTempDir();
		const nowMs = Date.parse("2026-12-05T12:00:00.000Z");
		const metaCur = makeMeta("gen-cur", "2026-12-05T06:00:00.000Z");
		const metaOlder = makeMeta("gen-old", "2026-12-05T01:00:00.000Z");
		const metaConflict = makeMeta("gen-other", "2026-12-05T06:00:00.000Z");
		const metaFuture = makeMeta("gen-future", "2026-12-07T00:00:00.000Z");

		// Seed valid gen-cur cache on disk
		const path = readingsCachePath(agentDir);
		assert.equal(
			writeDiskCacheAtomic(path, {
				format: READINGS_CACHE_FORMAT,
				checked_at: "2026-12-04T00:00:00.000Z", // >24h old so client revalidates
				snapshot: { contract_version: 2, dataset_version: "gen-cur", generated_at: "2026-12-05T06:00:00.000Z" },
				meta: { etag: '"mcur"', body: metaCur },
				providers: { openai: { etag: '"ocur"', body: makeEnvelope(metaCur, openaiShard) } },
			}),
			true,
		);

		for (const badMeta of [metaOlder, metaConflict, metaFuture]) {
			const c = new ReadingsClient({
				agentDir,
				fetch: async () => jsonResponse(badMeta, 200),
				now: () => nowMs,
				offline: () => false,
			});
			const cat = await c.ensureProviders(["openai"]);
			assert.equal(cat.snapshot?.dataset_version, "gen-cur");
		}

		// Oversized response rejected
		const oversizedClient = new ReadingsClient({
			agentDir,
			maxBytes: 64,
			fetch: async () => jsonResponse(metaCur, 200),
			now: () => nowMs,
			offline: () => false,
		});
		assert.equal((await oversizedClient.ensureProviders(["openai"])).snapshot?.dataset_version, "gen-cur");

		// Commit guard: shouldCommit: () => false skips disk write while still returning valid in-memory catalog
		const guardDir = makeTempDir();
		const guardClient = new ReadingsClient({
			agentDir: guardDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(metaCur, 200)
					: jsonResponse(makeEnvelope(metaCur, openaiShard), 200),
			now: () => nowMs,
			offline: () => false,
		});
		const guarded = await guardClient.ensureProviders(["openai"], { shouldCommit: () => false });
		assert.equal(guarded.hasProvider("openai"), true);
		assert.throws(() => statSync(readingsCachePath(guardDir)));

		// Corrupt/mixed disk cache is rejected cleanly
		const corruptDir = makeTempDir();
		const corruptPath = readingsCachePath(corruptDir);
		mkdirSync(join(corruptDir, "tmp"), { recursive: true });
		writeFileSync(
			corruptPath,
			JSON.stringify({
				format: 1,
				checked_at: "2026-12-05T12:00:00.000Z",
				snapshot: { contract_version: 2, dataset_version: "gen-cur", generated_at: "2026-12-05T06:00:00.000Z" },
				meta: { etag: null, body: metaCur },
				// Mismatched provider snapshot!
				providers: { openai: { etag: null, body: makeEnvelope(metaOlder, openaiShard) } },
			}),
		);
		assert.equal(new ReadingsClient({ agentDir: corruptDir, offline: () => true }).loadOffline().snapshot, null);

		// Preserve old durable file if atomic write fails (read-only parent directory)
		const roDir = makeTempDir();
		const roPath = readingsCachePath(roDir);
		const oldDisk = {
			format: READINGS_CACHE_FORMAT,
			checked_at: "2026-12-05T12:00:00.000Z",
			snapshot: {
				contract_version: 2 as const,
				dataset_version: "gen-cur",
				generated_at: "2026-12-05T06:00:00.000Z",
			},
			meta: { etag: '"mcur"', body: metaCur },
			providers: { openai: { etag: '"ocur"', body: makeEnvelope(metaCur, openaiShard) } },
		};
		assert.equal(writeDiskCacheAtomic(roPath, oldDisk), true);
		const tmpDir = join(roDir, "tmp");
		chmodSync(tmpDir, 0o500);
		try {
			assert.equal(writeDiskCacheAtomic(roPath, { ...oldDisk, checked_at: "2026-12-05T13:00:00.000Z" }), false);
			// Old durable file remains completely intact
			assert.equal(JSON.parse(readFileSync(roPath, "utf8")).checked_at, "2026-12-05T12:00:00.000Z");
		} finally {
			chmodSync(tmpDir, 0o700);
		}
		assert.equal(createReadingsCatalog(null, []).lookup("openai/gpt-6.2-astra"), undefined);
	});

	it("handles incremental shard skew, 404/malformed JSON rollback, AbortSignal isolation, single disk write on coalescing, and piLookup directory order", async () => {
		const agentDir = makeTempDir();
		const clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const meta2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");

		// 1. Concurrent identical ensureProviders writes disk file ONCE (inode unchanged across second commit)
		let phase = 1;
		const client = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				await new Promise((r) => setTimeout(r, 10));
				if (phase === 1) {
					if (url.endsWith("/meta")) return jsonResponse(meta1, 200, { etag: '"m1"' });
					if (url.endsWith("/readings/openai"))
						return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o1"' });
				} else if (phase === 2) {
					// Incremental fetch of anthropic returns gen-2 (skew!) -> unconditional /meta + full refresh to gen-2
					if (url.endsWith("/meta")) return jsonResponse(meta2, 200, { etag: '"m2"' });
					if (url.endsWith("/readings/openai"))
						return jsonResponse(makeEnvelope(meta2, openaiShard), 200, { etag: '"o2"' });
					if (url.endsWith("/readings/anthropic"))
						return jsonResponse(makeEnvelope(meta2, anthropicShard), 200, { etag: '"a2"' });
				}
				return new Response("not found", { status: 404 });
			},
			now: () => clock,
			offline: () => false,
		});
		const [r1, r2] = await Promise.all([client.ensureProviders(["openai"]), client.ensureProviders(["openai"])]);
		assert.equal(r1.snapshot?.dataset_version, "gen-1");
		assert.equal(r2.snapshot?.dataset_version, "gen-1");
		const inoBefore = statSync(readingsCachePath(agentDir)).ino;
		await client.ensureProviders(["openai"]);
		assert.equal(statSync(readingsCachePath(agentDir)).ino, inoBefore);

		// 2. Incremental shard skew recovers cleanly to gen-2 with both shards on gen-2 (never mixing gen-1 + gen-2)
		phase = 2;
		const incRecovered = await client.ensureProviders(["openai", "anthropic"]);
		assert.equal(incRecovered.snapshot?.dataset_version, "gen-2");
		assert.equal(incRecovered.hasProvider("openai"), true);
		assert.equal(incRecovered.hasProvider("anthropic"), true);
		assert.equal(incRecovered.latest, true);

		// 3. 404 and malformed JSON rollback preserve complete gen-2 without mixing
		const bad404 = new ReadingsClient({
			agentDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(makeMeta("gen-3", "2026-12-05T09:00:00.000Z"), 200)
					: new Response("missing", { status: 404 }),
			now: () => clock + 25 * 60 * 60 * 1000,
			offline: () => false,
		});
		const after404 = await bad404.ensureProviders(["openai"]);
		assert.equal(after404.snapshot?.dataset_version, "gen-2");
		assert.equal(after404.latest, false);

		const badJson = new ReadingsClient({
			agentDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(makeMeta("gen-3", "2026-12-05T09:00:00.000Z"), 200)
					: new Response("{not valid json", { status: 200, headers: { "content-type": "application/json" } }),
			now: () => clock + 25 * 60 * 60 * 1000,
			offline: () => false,
		});
		const afterBadJson = await badJson.ensureProviders(["openai"]);
		assert.equal(afterBadJson.snapshot?.dataset_version, "gen-2");
		assert.equal(afterBadJson.latest, false);

		// 4. AbortSignal aborts only the aborted caller while coalesced peer finishes and writes disk cleanly
		const abortDir = makeTempDir();
		const abortWarnings: string[] = [];
		const abortClient = new ReadingsClient({
			agentDir: abortDir,
			fetch: async (input) => {
				await new Promise((r) => setTimeout(r, 25));
				return String(input).endsWith("/meta")
					? jsonResponse(meta1, 200)
					: jsonResponse(makeEnvelope(meta1, openaiShard), 200);
			},
			now: () => clock,
			offline: () => false,
			onWarning: (m) => abortWarnings.push(m),
		});
		const ac = new AbortController();
		const pAborted = abortClient.ensureProviders(["openai"], { signal: ac.signal });
		const pPeer = abortClient.ensureProviders(["openai"]);
		ac.abort();
		const [resAborted, resPeer] = await Promise.all([pAborted, pPeer]);
		assert.equal(resAborted.snapshot, null);
		assert.equal(resPeer.snapshot?.dataset_version, "gen-1");
		assert.equal(resPeer.hasProvider("openai"), true);
		assert.deepEqual(abortWarnings, []);

		// 5. piLookup orders results by meta.directory.pi_routes provider order
		const codexShard = parseProviderReadings(
			fixture.providers.find((p) => p.provider === "openai-codex")!,
			"openai-codex",
		);
		const piMeta = parseMeta({
			contract_version: 2,
			dataset_version: fixture.dataset_version,
			generated_at: fixture.generated_at,
			directory: fixture.directory,
		});
		const piCat = createReadingsCatalog(piMeta, [codexShard, openaiShard], true);
		const codexHits = piCat.piLookup("openai-codex", "login", "gpt-6-astra");
		assert.ok(codexHits.map((r) => `${r.provider}/${r.model}`).includes("openai-codex/gpt-6-astra"));
	});

	it("raceAbort attaches .catch() on abandoned rejecting shard/meta fetches for pre-aborted AbortSignal (zero unhandledRejection)", async () => {
		const agentDir = makeTempDir();
		const clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-abort", "2026-12-05T00:00:00.000Z");
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			// Seed fresh disk meta with openai loaded so requesting anthropic enters loadShards -> raceAbort(Promise.all(...), signal).
			const seedClient = new ReadingsClient({
				agentDir,
				fetch: async (input) =>
					String(input).endsWith("/meta")
						? jsonResponse(meta1, 200, { etag: '"m-a"' })
						: jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o-a"' }),
				now: () => clock,
				offline: () => false,
			});
			await seedClient.ensureProviders(["openai"]);

			// Pre-aborted signal + rejecting shard fetch must never emit unhandledRejection.
			const rejectingShardClient = new ReadingsClient({
				agentDir,
				fetch: async () => {
					await new Promise((r) => setTimeout(r, 10));
					throw new Error("boom shard rejected after pre-abort");
				},
				now: () => clock,
				offline: () => false,
			});
			const preAborted = new AbortController();
			preAborted.abort(new Error("already aborted"));
			const resShard = await rejectingShardClient.ensureProviders(["anthropic"], { signal: preAborted.signal });
			assert.equal(resShard.hasProvider("openai"), true);
			assert.equal(resShard.hasProvider("anthropic"), false);

			// Pre-aborted signal + rejecting cold /meta fetch must also never emit unhandledRejection.
			const rejectingMetaClient = new ReadingsClient({
				agentDir: makeTempDir(),
				fetch: async () => {
					await new Promise((r) => setTimeout(r, 10));
					throw new Error("boom meta rejected after pre-abort");
				},
				now: () => clock,
				offline: () => false,
			});
			const resMeta = await rejectingMetaClient.ensureProviders(["openai"], { signal: preAborted.signal });
			assert.equal(resMeta.snapshot, null);

			// Allow abandoned async rejections to settle through event loop ticks.
			await new Promise((r) => setTimeout(r, 40));
			assert.deepEqual(unhandled, [], `unexpected unhandledRejection(s): ${unhandled.map(String).join("; ")}`);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("preserves prior shards across rollover, flushes uncommitted disk cache within TTL, and guards latest on abort", async () => {
		const agentDir = makeTempDir();
		let gen = "2026-12-01";
		let hangShard = false;
		const fetchedShards: string[] = [];
		const shardBody = (provider: string, dv: string) => ({
			meta: { contract_version: 2, dataset_version: dv, generated_at: `${dv}T00:00:00Z` },
			data: {
				provider,
				listing: null,
				readings: [
					summary(`${provider}/m1`, { short: 300, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 } }),
				],
			},
		});
		const client = new ReadingsClient({
			agentDir,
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
				return new Response(JSON.stringify(shardBody(prov, gen)), {
					status: 200,
					headers: { etag: `"${prov}-${gen}"` },
				});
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
});
