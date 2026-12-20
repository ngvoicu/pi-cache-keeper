// Architecture invariants for pi-cache-keeper (PCKC-03 / PCKC-04):
// - index.ts <= 250 LOC of pure extension wiring
// - readings/cache.ts and all new/extracted production modules <= 450 LOC
// - strictly acyclic import graph across all production .ts files
// - zero legacy model-upstreams: protocol strings or /api/v1/ providers.dev references
// - at most one Symbol.for runtime host key (pi-cache-keeper.runtime.v3)
// - zero writes or deletions of process.env.PI_CACHE_RETENTION (or RETENTION_MARKER)
// - zero reads of Pi's built-in model catalog (`providers/all`, `pi-ai/models`, `getBuiltinModel`, `getModel(`, …)
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function listProdFiles(): string[] {
	const root = readdirSync(rootDir)
		.filter((f) => f.endsWith(".ts"))
		.sort();
	const readings = readdirSync(resolve(rootDir, "readings"))
		.filter((f) => f.endsWith(".ts"))
		.map((f) => `readings/${f}`)
		.sort();
	return [...root, ...readings];
}

const readProd = (rel: string) => readFileSync(resolve(rootDir, rel), "utf8");
const lineCount = (text: string) =>
	text.length === 0 ? 0 : text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;

test("index.ts is <= 250 LOC and readings/cache.ts + all extracted modules are <= 450 LOC", () => {
	const indexLines = lineCount(readProd("index.ts"));
	assert.ok(indexLines <= 250, `index.ts has ${indexLines} LOC (limit: 250)`);
	const cacheLines = lineCount(readProd("readings/cache.ts"));
	assert.ok(cacheLines <= 450, `readings/cache.ts has ${cacheLines} LOC (limit: 450)`);

	for (const rel of listProdFiles()) {
		const lines = lineCount(readProd(rel));
		assert.ok(lines <= 450, `${rel} has ${lines} LOC (limit: 450)`);
	}
});

test("zero circular imports across all production .ts files", () => {
	const files = listProdFiles();
	const fileSet = new Set(files);
	const adj = new Map<string, string[]>();
	const specRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;

	for (const rel of files) {
		const text = readProd(rel);
		const deps: string[] = [];
		const dir = posix.dirname(rel);
		for (const m of text.matchAll(specRe)) {
			const spec = m[1]!;
			const target = posix.normalize(dir === "." ? spec : posix.join(dir, spec));
			if (fileSet.has(target)) deps.push(target);
		}
		adj.set(rel, deps);
	}

	const color = new Map<string, 0 | 1 | 2>();
	const stack: string[] = [];
	const visit = (node: string) => {
		color.set(node, 1);
		stack.push(node);
		for (const next of adj.get(node) ?? []) {
			const state = color.get(next) ?? 0;
			if (state === 1) {
				const cycle = [...stack.slice(stack.indexOf(next)), next].join(" -> ");
				assert.fail(`circular import detected: ${cycle}`);
			}
			if (state === 0) visit(next);
		}
		stack.pop();
		color.set(node, 2);
	};

	for (const f of files) {
		if ((color.get(f) ?? 0) === 0) visit(f);
	}
});

test("zero legacy model-upstreams:, /api/v1/, /api/v2, retired bridge channels, or PI_CACHE_RETENTION mutation in production .ts files", () => {
	const files = listProdFiles();
	const symbolForSites: string[] = [];

	for (const rel of files) {
		const text = readProd(rel);
		assert.equal(text.includes("model-upstreams"), false, `${rel} references legacy model-upstreams`);
		assert.equal(text.includes("/api/v1/"), false, `${rel} references legacy /api/v1/`);
		assert.equal(text.includes("/api/v2"), false, `${rel} references legacy /api/v2`);
		assert.equal(text.includes("RETENTION_MARKER"), false, `${rel} references RETENTION_MARKER`);
		if (rel === "bridge-guard.ts") {
			const withoutRetired = text.replace(/export const RETIRED_BRIDGE_CHANNELS = \[[\s\S]*?\] as const;/, "");
			assert.doesNotMatch(
				withoutRetired,
				/provimux:bridge:v[0-4]\b/,
				`${rel} references retired bridge channel outside RETIRED_BRIDGE_CHANNELS`,
			);
		} else {
			assert.doesNotMatch(text, /provimux:bridge:v[0-4]\b/, `${rel} references retired bridge channel`);
		}

		// No assignment (`=`, `??=`, `||=`, `&&=`, etc. — excluding `===`/`!==`/`==`/`!=`) or `delete` on PI_CACHE_RETENTION.
		assert.doesNotMatch(
			text,
			/process\.env(?:\.PI_CACHE_RETENTION|\[\s*["']PI_CACHE_RETENTION["']\s*\])\s*(?:\?\?=|\|\|=|&&=|=(?!=))/,
			`${rel} assigns process.env.PI_CACHE_RETENTION`,
		);
		assert.doesNotMatch(
			text,
			/\bdelete\s+process\.env(?:\.PI_CACHE_RETENTION|\[\s*["']PI_CACHE_RETENTION["']\s*\])/,
			`${rel} deletes process.env.PI_CACHE_RETENTION`,
		);

		// Collect actual Symbol.for(...) call expressions (ignoring doc comments).
		const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		for (const m of stripped.matchAll(/Symbol\.for\(([^)]+)\)/g)) {
			symbolForSites.push(`${rel}:${m[1]!.trim()}`);
		}
	}

	assert.deepEqual(symbolForSites, ['runtime.ts:"pi-cache-keeper.runtime.v3"']);
});

test("zero production .ts files read Pi's built-in catalog: providers.dev's readings are the only model data", () => {
	// pi-provimux's own guard, the same pattern (its test/request-facts.test.ts `CATALOG_READ`): Pi's catalog modules and
	// `models` entry, and its lookups, including the `getModel`, `getModels` and `getProviders` of pi-ai's `compat` entry.
	const catalogUse =
		/providers\/(all|anthropic|openai)|pi-ai\/models|getBuiltinModel|builtinProviders|\bget(Model|Models|Providers)\(/;
	const hits = listProdFiles().flatMap((rel) =>
		readProd(rel)
			.split("\n")
			.flatMap((line, index) => (catalogUse.test(line) ? [`${rel}:${index + 1}: ${line.trim()}`] : [])),
	);
	assert.deepEqual(hits, []);
});

test("legacy reading.ts and model-data.ts are deleted", () => {
	const files = new Set(listProdFiles());
	assert.equal(files.has("reading.ts"), false, "reading.ts must be deleted");
	assert.equal(files.has("model-data.ts"), false, "model-data.ts must be deleted");
});

test("zero getAgentDir() references outside index.ts and erasable-only TypeScript syntax", () => {
	for (const rel of listProdFiles()) {
		const stripped = readProd(rel)
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		if (rel !== "index.ts") {
			assert.equal(
				stripped.includes("getAgentDir"),
				false,
				`${rel} must accept explicit agentDir instead of calling getAgentDir()`,
			);
		}
		assert.doesNotMatch(
			stripped,
			/\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\b/,
			`${rel} uses non-erasable constructor parameter property`,
		);
	}
});
