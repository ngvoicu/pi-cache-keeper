// Every retention option a dataset publishes, against the requests Pi's real adapters build: for each reading, each
// API it serves, each request shape Pi's adapter can build there (its compat switches) and each tier. A request-scope
// option is written with exactly its settings and reads back as its profile; an option with any setting in Pi's cache
// blocks (Claude's `cache_control`) is never written, and Pi's blocks already say what it publishes. The pinned
// examples run always; PCK_READINGS_DIR (a v3 folder with meta.json and readings/) runs a whole dataset as well.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import test from "node:test";
import { adapterPayload, systemAndUser } from "./keep-warm-cases.ts";
import { valueAt, withRetentionSettings, type Payload, type RetentionWire } from "../src/cached-request.ts";
import { cacheSites } from "../src/cache-sites.ts";
import { deriveResponsesPinCache } from "../src/keeper-pin.ts";
import { requestCache } from "../src/keep-warm.ts";
import * as R from "../readings/index.ts";
import { withOneLifetime } from "../src/request-retention.ts";
import { carriedLifetime, gatewayRoute, retentionWire } from "../src/shown.ts";

/** Pi's adapter for each API a reading names, and the compat switches that change what it builds there. */
const PI_SHAPES: Record<string, { api: string; compat: Record<string, unknown> }[]> = {
	messages: [{ api: "anthropic-messages", compat: {} }],
	responses: [
		{ api: "openai-responses", compat: { supportsExplicitPromptCacheMode: true } },
		{ api: "openai-responses", compat: { supportsExplicitPromptCacheMode: false } },
	],
	"chat-completions": [
		{ api: "openai-completions", compat: {} },
		{ api: "openai-completions", compat: { cacheControlFormat: "anthropic" } },
	],
};

interface Census {
	requests: number;
	written: number;
	untouched: Record<"content" | "no settings" | "no option", number>;
	keptPi: string[];
	/** Pi's cache markers compared with a content-block option's settings. */
	blocksCompared: number;
	/** Responses shapes other than a ttl alone, by what a keeper pin makes of them. */
	unpinnable: Record<string, number>;
	failures: string[];
}

/** Pi's markers in its cache blocks, as one published option's block settings read them (no `ttl` is five minutes). */
const blockValue = (node: Record<string, unknown>, path: string) =>
	path === "/cache_control/ttl" && isMarker(node) ? (valueAt(node, path) ?? "5m") : valueAt(node, path);
const isMarker = (node: Record<string, unknown>) => node.cache_control !== undefined;

async function census(catalog: R.ReadingsCatalog, shards: readonly R.ProviderReadings[]): Promise<Census> {
	const out: Census = {
		requests: 0,
		written: 0,
		untouched: { content: 0, "no settings": 0, "no option": 0 },
		keptPi: [],
		blocksCompared: 0,
		unpinnable: {},
		failures: [],
	};
	const fail = (what: string) => out.failures.push(what);
	for (const { provider, readings } of shards) {
		for (const { model: id } of readings) {
			const ref = `${provider}/${id}`;
			const reading = catalog.lookup(ref as R.Ref);
			if (!reading || reading.cache.retention.options.length === 0) continue;
			const route = gatewayRoute({ id: reading.model }, [
				{ provider, entry: ref, subscription: reading.access === "subscription" },
			]);
			for (const shape of reading.apis.flatMap((api) => PI_SHAPES[api] ?? [])) {
				const model = {
					provider,
					id: reading.model,
					api: shape.api,
					baseUrl: "https://gateway.invalid/v1",
					input: ["text"],
					reasoning: false,
					contextWindow: 200_000,
					maxTokens: 8_192,
					cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
					compat: shape.compat,
				};
				for (const tier of ["short", "long"] as const) {
					out.requests++;
					const at = `${ref} ${shape.api} ${JSON.stringify(shape.compat)} ${tier}`;
					const pi = await adapterPayload(model, { cacheRetention: tier }, systemAndUser);
					const wire = retentionWire(catalog, route, shape.api, tier);
					if (!wire) {
						out.untouched["no option"]++;
						continue;
					}
					const written = withRetentionSettings(pi, wire);
					if (wire.settings.length === 0 || wire.settings.some((s) => s.scope !== "request")) {
						out.untouched[wire.settings.length === 0 ? "no settings" : "content"]++;
						if (written !== pi) fail(`${at}: written though its option is not the request's alone`);
						const compared = checkBlocks(pi, wire, at, fail);
						out.blocksCompared += compared;
						// Pi's Messages adapter marks its blocks under either tier: the comparison is never empty there.
						if (shape.api === "anthropic-messages" && wire.settings.length > 0 && compared === 0)
							fail(`${at}: Pi marked no block to compare`);
						continue;
					}
					out.written++;
					checkWritten(catalog, route, shape.api, pi, written, wire, at, fail);
					const kept = withOneLifetime(pi, wire);
					if (kept === pi && written !== pi) {
						out.keptPi.push(at);
						if (!requestCache(written).mixed)
							fail(`${at}: Pi's request kept though the written one has one lifetime`);
					} else if (!isDeepStrictEqual(kept, written) || requestCache(written).mixed)
						fail(`${at}: two lifetimes sent`);
					if (shape.api === "openai-responses") {
						// What a pinned keeper request would carry as its terms: the ttl alone is the profile; any other
						// shape is counted (refused, or pinned with no lifetime of its own).
						const pin = deriveResponsesPinCache(written, { lifetime: { value: wire.profile } } as never);
						const ttlAlone = wire.settings.length === 1 && wire.settings[0]!.path === "/prompt_cache_options/ttl";
						if (ttlAlone && (!pin.ok || pin.cache !== wire.profile)) fail(`${at}: not pinned at ${wire.profile}`);
						if (!ttlAlone) {
							const outcome = pin.ok ? `pinned with cache ${pin.cache}` : pin.reason;
							out.unpinnable[outcome] = (out.unpinnable[outcome] ?? 0) + 1;
						}
					}
				}
			}
		}
	}
	return out;
}

/** A request-scope option: exactly its settings, none of the lifetime fields it clears, and it reads back as its profile. */
function checkWritten(
	catalog: R.ReadingsCatalog,
	route: ReturnType<typeof gatewayRoute>,
	api: string,
	pi: Payload,
	written: Payload,
	wire: RetentionWire,
	at: string,
	fail: (what: string) => void,
) {
	for (const { path, value } of wire.settings)
		if (valueAt(written, path) !== value) fail(`${at}: ${path} is ${JSON.stringify(valueAt(written, path))}`);
	for (const path of wire.clears) if (valueAt(written, path) !== undefined) fail(`${at}: ${path} left in`);
	assert.deepEqual(withRetentionSettings(written, wire), written, `${at}: written twice differs`);
	const carried = carriedLifetime(catalog, route, written, api);
	if (carried !== wire.profile) fail(`${at}: reads back as ${carried}, not ${wire.profile}`);
	const changed = Object.keys({ ...pi, ...written }).filter(
		(key) => JSON.stringify(pi[key]) !== JSON.stringify(written[key]),
	);
	const fields = new Set(
		[...wire.settings, ...wire.clears.map((path) => ({ path }))].map(({ path }) => path.split("/")[1]),
	);
	for (const key of changed) if (!fields.has(key)) fail(`${at}: ${key} changed beside the option's fields`);
}

/** An option in Pi's cache blocks: every block Pi marks says what the option publishes. */
function checkBlocks(pi: Payload, wire: RetentionWire, at: string, fail: (what: string) => void): number {
	const blockSettings = wire.settings.filter((s) => s.scope !== "request");
	const markers = cacheSites(pi).filter(({ node }) => isMarker(node));
	for (const { node, at: where } of markers)
		for (const s of blockSettings)
			if (blockValue(node, s.path) !== s.value)
				fail(
					`${at}: Pi's ${where || "request"} has ${s.path} ${JSON.stringify(valueAt(node, s.path))}, published ${s.value}`,
				);
	return blockSettings.length > 0 ? markers.length : 0;
}

const report = (name: string, result: Census) =>
	`${name}: ${result.requests} requests, ${result.written} written, untouched ${JSON.stringify(result.untouched)} (${result.blocksCompared} of Pi's markers compared), Pi's kept ${result.keptPi.length}, Responses pins beside a ttl alone ${JSON.stringify(result.unpinnable)}`;

const catalogOf = (meta: R.Meta, shards: R.ProviderReadings[]) =>
	[R.createReadingsCatalog(meta, shards, true), shards] as const;

test("census on the pinned examples: request-scope options written exactly, Claude's blocks never rewritten", async (t) => {
	const raw = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8"));
	const result = await census(...catalogOf(raw as R.Meta, raw.providers));
	t.diagnostic(report("examples", result));
	assert.deepEqual(result.failures, []);
	assert.ok(result.written > 0 && result.untouched.content > 0 && result.untouched["no settings"] > 0);
});

const datasetDir = process.env.PCK_READINGS_DIR;
if (datasetDir) {
	test("census on a whole dataset (PCK_READINGS_DIR)", async (t) => {
		assert.ok(existsSync(join(datasetDir, "meta.json")), `${datasetDir} holds no meta.json`);
		const meta = JSON.parse(readFileSync(join(datasetDir, "meta.json"), "utf8")) as R.Meta;
		const shards = readdirSync(join(datasetDir, "readings"))
			.filter((name) => name.endsWith(".json"))
			.map(
				(name) => JSON.parse(readFileSync(join(datasetDir, "readings", name), "utf8")).data as R.ProviderReadings,
			);
		const result = await census(...catalogOf(meta, shards));
		t.diagnostic(report(`dataset ${meta.dataset_version}`, result));
		assert.deepEqual(result.failures, []);
	});
}
