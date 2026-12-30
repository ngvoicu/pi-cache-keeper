// Unit tests for safe one-time adoption of legacy `cache-keeper-models.json` ownership records
// (`legacy-record.ts`), including fail-closed preservation on non-ENOENT errors and held-lock behavior.
import assert from "node:assert/strict";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { settingsPath } from "../src/config.ts";
import { adoptLegacyRecord, adoptLegacyRecordLocked, legacyRecordPath } from "../src/legacy-record.ts";
import { loadWrittenOverrides, overridesStatePath, planOverrides, type Written } from "../src/models-overrides.ts";

const COST = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const modelsDoc = (override: Record<string, unknown>) => ({ providers: { p: { modelOverrides: { m: override } } } });
const writtenMap = (entry: Record<string, unknown>) => ({ p: { m: entry } });

function runCase(
	setup: {
		models?: Record<string, unknown> | string;
		legacy?: Record<string, unknown>;
		legacyRaw?: string;
		record?: Record<string, unknown>;
		recordRaw?: string;
	},
	check: (ctx: {
		dir: string;
		modelsTextBefore: string | undefined;
		legacyExists: boolean;
		recordExists: boolean;
		written: Record<string, Record<string, Written>>;
		readRaw: (file: string) => string;
	}) => void,
): void {
	const dir = mkdtempSync(join(tmpdir(), "pck-legacy-"));
	try {
		const modelsPath = join(dir, "models.json");
		const legacyPath = legacyRecordPath(dir);
		const recordPath = overridesStatePath(dir);
		if (setup.models !== undefined) {
			writeFileSync(
				modelsPath,
				typeof setup.models === "string" ? setup.models : `${JSON.stringify(setup.models, null, 2)}\n`,
			);
		}
		if (setup.legacyRaw !== undefined) {
			writeFileSync(legacyPath, setup.legacyRaw);
		} else if (setup.legacy !== undefined) {
			writeFileSync(
				legacyPath,
				JSON.stringify({
					version: 1,
					reading: 7,
					providers: {},
					listings: {},
					upstreams: {},
					written: setup.legacy,
				}),
			);
		}
		if (setup.recordRaw !== undefined) {
			writeFileSync(recordPath, setup.recordRaw);
		} else if (setup.record !== undefined) {
			writeFileSync(recordPath, JSON.stringify({ version: 1, written: setup.record }));
		}
		const modelsTextBefore = setup.models === undefined ? undefined : readFileSync(modelsPath, "utf8");
		adoptLegacyRecord(dir);
		if (modelsTextBefore !== undefined) {
			assert.equal(readFileSync(modelsPath, "utf8"), modelsTextBefore, "models.json must never be modified");
		}
		check({
			dir,
			modelsTextBefore,
			legacyExists: existsSync(legacyPath),
			recordExists: existsSync(recordPath),
			written: loadWrittenOverrides(dir),
			readRaw: (file) => readFileSync(join(dir, file), "utf8"),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("adoptLegacyRecord: edge cases for matching, user edits, merges, idempotency, malformed legacy, and comments", () => {
	// 1. No old file: nothing created.
	runCase({ models: modelsDoc({ maxTokens: 1 }) }, (r) => {
		assert.deepEqual(r.written, {});
		assert.equal(r.recordExists, false);
	});

	// 2. Unchanged values adopted verbatim, old file removed, mode 0600, version stays 1.
	runCase(
		{
			models: modelsDoc({ contextWindow: 9, maxTokens: 8, promptCache: { short: 150, long: 3600 }, cost: COST }),
			legacy: writtenMap({ contextWindow: 9, maxTokens: 8, promptCache: { short: 150, long: 3600 }, cost: COST }),
		},
		(r) => {
			assert.deepEqual(
				r.written,
				writtenMap({ contextWindow: 9, maxTokens: 8, cost: COST, promptCache: { short: 150, long: 3600 } }),
			);
			assert.equal(r.legacyExists, false);
			assert.equal(statSync(overridesStatePath(r.dir)).mode & 0o777, 0o600);
			assert.equal(JSON.parse(r.readRaw("cache-keeper-overrides.json")).version, 1);
		},
	);

	// 3. Field changed by user stays user's; unchanged rest is adopted.
	runCase(
		{
			models: modelsDoc({ contextWindow: 5, promptCache: { short: 150 } }),
			legacy: writtenMap({ contextWindow: 9, promptCache: { short: 150 } }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ promptCache: { short: 150 } }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 4. One cache tier changed by user: only the other tier is adopted.
	runCase(
		{
			models: modelsDoc({ promptCache: { short: 60, long: 3600 } }),
			legacy: writtenMap({ promptCache: { short: 150, long: 3600 } }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ promptCache: { long: 3600 } }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 5. Field removed by user is not adopted.
	runCase({ models: modelsDoc({ maxTokens: 8 }), legacy: writtenMap({ contextWindow: 9 }) }, (r) => {
		assert.deepEqual(r.written, {});
		assert.equal(r.legacyExists, false);
	});

	// 6. Current record wins for any field it already names.
	runCase(
		{
			models: modelsDoc({ contextWindow: 9 }),
			legacy: writtenMap({ contextWindow: 9 }),
			record: writtenMap({ contextWindow: 7 }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ contextWindow: 7 }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 7. Merges beside newer kinds of value (compat and future unknown fields).
	runCase(
		{
			models: modelsDoc({ promptCache: { short: 150 }, compat: { supportsLongCacheRetention: true } }),
			legacy: writtenMap({ promptCache: { short: 150 } }),
			record: writtenMap({ compat: { supportsLongCacheRetention: true }, futureField: "v2" }),
		},
		(r) => {
			assert.deepEqual(
				r.written,
				writtenMap({
					compat: { supportsLongCacheRetention: true },
					futureField: "v2",
					promptCache: { short: 150 },
				}),
			);
			assert.equal(r.legacyExists, false);
		},
	);

	// 8. Interrupted between save and unlink: idempotent on next start.
	runCase(
		{
			models: modelsDoc({ contextWindow: 9 }),
			legacy: writtenMap({ contextWindow: 9 }),
			record: writtenMap({ contextWindow: 9 }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ contextWindow: 9 }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 9. Stale legacy written back after a newer update is ignored for recorded fields.
	runCase(
		{
			models: modelsDoc({ promptCache: { short: 1800 } }),
			legacy: writtenMap({ promptCache: { short: 150 } }),
			record: writtenMap({ promptCache: { short: 1800 } }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ promptCache: { short: 1800 } }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 10. Cut-short legacy file: nothing taken, legacy file left in place.
	runCase(
		{
			models: modelsDoc({ contextWindow: 9 }),
			legacyRaw: '{"version":1,"written":{"p":{"m":{"contextW',
			record: writtenMap({ maxTokens: 8 }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ maxTokens: 8 }));
			assert.equal(r.legacyExists, true);
		},
	);

	// 11. Legacy file of another version: ignored, left in place.
	runCase(
		{
			models: modelsDoc({ contextWindow: 9 }),
			legacyRaw: '{"version":2,"written":{"p":{"m":{"contextWindow":9}}}}',
		},
		(r) => {
			assert.deepEqual(r.written, {});
			assert.equal(r.recordExists, false);
			assert.equal(r.legacyExists, true);
		},
	);

	// 12. Junk inside models.json providers/overrides is skipped while sound legacy entries (with unknown fields) adopt.
	runCase(
		{
			models: {
				providers: {
					p: { modelOverrides: { m: { contextWindow: 9 }, x: { maxTokens: 1 } } },
					q: null,
					r: { modelOverrides: "no" },
				},
			},
			legacy: {
				p: { m: { contextWindow: 9, unknownField: "ignored" } },
				q: { m: { maxTokens: 1 } },
				r: { m: {} },
			},
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ contextWindow: 9 }));
			assert.equal(r.legacyExists, false);
		},
	);

	// 13. models.json with comments: refused, old file kept for next start, current record not created.
	runCase(
		{
			models: '{ // mine\n "providers": {} }',
			legacy: writtenMap({ contextWindow: 9 }),
		},
		(r) => {
			assert.equal(r.legacyExists, true);
			assert.equal(r.recordExists, false);
		},
	);

	// 14. No models.json: nothing to own, old file removed.
	runCase({ legacy: writtenMap({ contextWindow: 9 }) }, (r) => {
		assert.deepEqual(r.written, {});
		assert.equal(r.legacyExists, false);
	});

	// 15. Reordered keys inside cost count as user's (safe side).
	runCase(
		{
			models: modelsDoc({ cost: { output: 10, input: 2, cacheRead: 0.1, cacheWrite: 2.5 } }),
			legacy: writtenMap({ cost: COST }),
		},
		(r) => {
			assert.deepEqual(r.written, {});
			assert.equal(r.legacyExists, false);
		},
	);

	// 16. Values of unknown origin (present in models.json, absent from both records) stay untouched.
	runCase(
		{
			models: modelsDoc({ contextWindow: 922_000, promptCache: { short: 150 } }),
			legacy: writtenMap({ promptCache: { short: 150 } }),
		},
		(r) => {
			assert.deepEqual(r.written, writtenMap({ promptCache: { short: 150 } }));
			assert.equal(r.legacyExists, false);
		},
	);
});

test("adoptLegacyRecord: EIO on current record leaves both files intact, and recovery preserves user revert and tracked fields", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-legacy-eio-"));
	try {
		const modelsPath = join(dir, "models.json");
		const legacyPath = legacyRecordPath(dir);
		const recordPath = overridesStatePath(dir);

		// Legacy had 272000; current record updated contextWindow to 128000 and tracks maxTokens 16000;
		// user manually reverted contextWindow in models.json back to 272000.
		const modelsBefore = `${JSON.stringify(modelsDoc({ contextWindow: 272_000, maxTokens: 16_000 }), null, 2)}\n`;
		const legacyBefore = JSON.stringify({
			version: 1,
			reading: 7,
			written: writtenMap({ contextWindow: 272_000 }),
		});
		const recordBefore = `${JSON.stringify({ version: 1, written: writtenMap({ contextWindow: 128_000, maxTokens: 16_000 }) })}\n`;

		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);
		writeFileSync(recordPath, recordBefore);

		// Step 1: simulated EIO reading cache-keeper-overrides.json must abort cleanly without touching either file.
		const realRead = fs.readFileSync;
		const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
			if (target === recordPath) throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
			return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(adoptLegacyRecord(dir), "failed");
			assert.equal(existsSync(legacyPath), true, "legacy file must remain untouched on EIO");
			assert.equal(existsSync(recordPath), true, "current record must remain untouched on EIO");
			assert.equal((realRead as typeof fs.readFileSync)(legacyPath, "utf8"), legacyBefore);
			assert.equal((realRead as typeof fs.readFileSync)(recordPath, "utf8"), recordBefore);
			assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);
		} finally {
			stub.mock.restore();
			syncBuiltinESMExports();
		}

		// Step 2: retry after EIO clears — current record wins (128000 stays, maxTokens 16000 stays), legacy removed.
		assert.equal(adoptLegacyRecord(dir), "adopted");
		assert.equal(adoptLegacyRecord(dir), "absent");
		assert.equal(existsSync(legacyPath), false, "legacy file removed once adoption succeeds");
		assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);
		assert.deepEqual(loadWrittenOverrides(dir), writtenMap({ contextWindow: 128_000, maxTokens: 16_000 }));

		// Step 3: subsequent refresh preserves user's manual 272000 while still updating tracked maxTokens.
		const plan = planOverrides(
			JSON.parse(modelsBefore),
			loadWrittenOverrides(dir),
			[{ provider: "p", id: "m" }],
			() => ({ contextWindow: 128_000, maxTokens: 32_000 }),
		);
		assert.deepEqual((plan.file.providers as Record<string, unknown>).p, {
			modelOverrides: { m: { contextWindow: 272_000, maxTokens: 32_000 } },
		});
		assert.deepEqual(plan.written, writtenMap({ maxTokens: 32_000 }));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adoptLegacyRecord: any non-ENOENT error on current record, legacy file, or models.json leaves all files untouched", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-legacy-failclosed-"));
	try {
		const modelsPath = join(dir, "models.json");
		const legacyPath = legacyRecordPath(dir);
		const recordPath = overridesStatePath(dir);
		const modelsBefore = `${JSON.stringify(modelsDoc({ contextWindow: 272_000 }), null, 2)}\n`;
		const legacyBefore = JSON.stringify({ version: 1, written: writtenMap({ contextWindow: 272_000 }) });

		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);

		// Corrupt, empty, non-object, unknown-version, and invalid-written current records all fail closed.
		for (const [label, badRecord] of [
			["truncated JSON", '{"version":1,"written":{"p":'],
			["empty file", ""],
			["null JSON", "null"],
			["array JSON", "[]"],
			["primitive JSON", '"bad"'],
			["unknown schema version", JSON.stringify({ version: 2, written: writtenMap({ maxTokens: 16_000 }) })],
			["missing version", JSON.stringify({ written: writtenMap({ maxTokens: 16_000 }) })],
			["non-object written", JSON.stringify({ version: 1, written: null })],
		] as const) {
			writeFileSync(recordPath, badRecord);
			adoptLegacyRecord(dir);
			assert.equal(existsSync(legacyPath), true, `${label}: legacy file kept`);
			assert.equal(readFileSync(legacyPath, "utf8"), legacyBefore, `${label}: legacy bytes unchanged`);
			assert.equal(readFileSync(recordPath, "utf8"), badRecord, `${label}: current record bytes unchanged`);
			assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, `${label}: models.json unchanged`);
		}

		// EACCES on current record fails closed on non-root POSIX.
		const validRecord = JSON.stringify({ version: 1, written: writtenMap({ maxTokens: 16_000 }) });
		writeFileSync(recordPath, validRecord);
		if (process.getuid?.() !== 0) {
			chmodSync(recordPath, 0o000);
			try {
				adoptLegacyRecord(dir);
				assert.equal(existsSync(legacyPath), true, "EACCES: legacy file kept");
				assert.equal(readFileSync(legacyPath, "utf8"), legacyBefore);
			} finally {
				chmodSync(recordPath, 0o600);
			}
			assert.equal(readFileSync(recordPath, "utf8"), validRecord, "EACCES: current record untouched");
		}

		// EIO on legacy file or models.json fails closed and leaves all files untouched.
		const realRead = fs.readFileSync;
		for (const targetPath of [legacyPath, modelsPath]) {
			const stub = mock.method(fs, "readFileSync", function (this: unknown, target: unknown, ...args: unknown[]) {
				if (target === targetPath) throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
				return (realRead as (...a: unknown[]) => unknown).call(fs, target, ...args);
			});
			syncBuiltinESMExports();
			try {
				adoptLegacyRecord(dir);
				assert.equal(existsSync(legacyPath), true);
				assert.equal((realRead as typeof fs.readFileSync)(legacyPath, "utf8"), legacyBefore);
				assert.equal((realRead as typeof fs.readFileSync)(recordPath, "utf8"), validRecord);
				assert.equal((realRead as typeof fs.readFileSync)(modelsPath, "utf8"), modelsBefore);
			} finally {
				stub.mock.restore();
				syncBuiltinESMExports();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adoptLegacyRecord: respects Pi's settings lock while held, then adopts cleanly once stale or released", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-legacy-lock-"));
	try {
		const lockPath = `${settingsPath(dir)}.lock`;
		const modelsPath = join(dir, "models.json");
		const legacyPath = legacyRecordPath(dir);
		const recordPath = overridesStatePath(dir);

		const modelsBefore = `${JSON.stringify(modelsDoc({ contextWindow: 922_000, maxTokens: 16_000, promptCache: { short: 150 } }), null, 2)}\n`;
		const legacyBefore = JSON.stringify({
			version: 1,
			written: writtenMap({ contextWindow: 922_000, promptCache: { short: 150 } }),
		});
		const recordBefore = `${JSON.stringify({ version: 1, written: writtenMap({ maxTokens: 16_000 }) })}\n`;
		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);
		writeFileSync(recordPath, recordBefore);

		// Hold a fresh lock: adoptLegacyRecord waits, aborts cleanly, and leaves all files untouched.
		mkdirSync(lockPath);
		const started = Date.now();
		assert.equal(adoptLegacyRecord(dir), "failed");
		assert.ok(Date.now() - started >= 2_900, "waited for Pi's settings lock");
		assert.equal(existsSync(lockPath), true, "active lock is not removed");
		assert.equal(existsSync(legacyPath), true, "legacy file kept while lock is held");
		assert.equal(readFileSync(legacyPath, "utf8"), legacyBefore);
		assert.equal(readFileSync(recordPath, "utf8"), recordBefore, "current record untouched while lock is held");
		assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);

		// Age the lock past the 10s stale threshold: adoptLegacyRecord takes it over, merges, and releases it.
		const stale = new Date(Date.now() - 11_000);
		utimesSync(lockPath, stale, stale);
		assert.equal(adoptLegacyRecord(dir), "adopted");
		assert.equal(adoptLegacyRecordLocked(dir), "absent");
		assert.equal(existsSync(lockPath), false, "lock released after adoption");
		assert.equal(existsSync(legacyPath), false, "legacy file removed after adoption");
		assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);
		assert.deepEqual(
			loadWrittenOverrides(dir),
			writtenMap({ contextWindow: 922_000, maxTokens: 16_000, promptCache: { short: 150 } }),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adoptLegacyRecordLocked: failing renameSync preserves cache-keeper-models.json intact and recovers on next start", () => {
	for (const withExistingRecord of [false, true]) {
		const dir = mkdtempSync(join(tmpdir(), "pck-legacy-rename-"));
		try {
			const modelsPath = join(dir, "models.json");
			const legacyPath = legacyRecordPath(dir);
			const recordPath = overridesStatePath(dir);

			const modelsBefore = `${JSON.stringify(modelsDoc({ contextWindow: 9, maxTokens: 8, promptCache: { short: 150 } }), null, 2)}\n`;
			const legacyBefore = JSON.stringify({
				version: 1,
				written: writtenMap({ contextWindow: 9, promptCache: { short: 150 } }),
			});
			const recordBefore = `${JSON.stringify({ version: 1, written: writtenMap({ maxTokens: 8 }) })}\n`;

			writeFileSync(modelsPath, modelsBefore);
			writeFileSync(legacyPath, legacyBefore);
			if (withExistingRecord) writeFileSync(recordPath, recordBefore);

			const realRename = fs.renameSync;
			let renameCalls = 0;
			const stub = mock.method(fs, "renameSync", function (this: unknown, src: unknown, dest: unknown) {
				if (dest === recordPath) {
					renameCalls++;
					throw Object.assign(new Error("simulated rename EIO"), { code: "EIO" });
				}
				return (realRename as (...a: unknown[]) => unknown).call(fs, src, dest);
			});
			syncBuiltinESMExports();
			try {
				assert.equal(adoptLegacyRecord(dir), "failed");
				assert.equal(renameCalls, 1, "saveWrittenOverrides attempted renameSync before unlink");
				assert.equal(existsSync(legacyPath), true, "legacy file stayed intact when renameSync failed");
				assert.equal(readFileSync(legacyPath, "utf8"), legacyBefore);
				assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);
				if (withExistingRecord) {
					assert.equal(readFileSync(recordPath, "utf8"), recordBefore, "existing record stayed intact");
				} else {
					assert.equal(existsSync(recordPath), false, "no partial overrides record created");
				}
				assert.deepEqual(
					readdirSync(dir).filter((name) => name.endsWith(".tmp")),
					[],
					"temporary file cleaned up on rename failure",
				);
			} finally {
				stub.mock.restore();
				syncBuiltinESMExports();
			}

			// Subsequent start completes cleanly once renameSync succeeds.
			assert.equal(adoptLegacyRecord(dir), "adopted");
			assert.equal(existsSync(legacyPath), false);
			assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore);
			assert.equal(statSync(recordPath).mode & 0o777, 0o600);
			assert.deepEqual(
				loadWrittenOverrides(dir),
				writtenMap(
					withExistingRecord
						? { maxTokens: 8, contextWindow: 9, promptCache: { short: 150 } }
						: { contextWindow: 9, promptCache: { short: 150 } },
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("adoptLegacyRecordLocked: aborts fail-closed on malformed written entries in cache-keeper-overrides.json or cache-keeper-models.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-legacy-malformed-written-"));
	try {
		const modelsPath = join(dir, "models.json");
		const legacyPath = legacyRecordPath(dir);
		const recordPath = overridesStatePath(dir);
		const modelsBefore = `${JSON.stringify(modelsDoc({ contextWindow: 9, promptCache: { short: 150 } }), null, 2)}\n`;
		const legacyBefore = JSON.stringify({
			version: 1,
			written: writtenMap({ contextWindow: 9, promptCache: { short: 150 } }),
		});

		writeFileSync(modelsPath, modelsBefore);
		writeFileSync(legacyPath, legacyBefore);

		const malformedCases = [
			["provider is null", { p: null }],
			["provider is string", { p: "x" }],
			["provider is array", { p: [] }],
			["model is null", { p: { m: null } }],
			["model is string", { p: { m: "x" } }],
			["model is array", { p: { m: [] } }],
			["other provider is null", { other: null, p: { m: { contextWindow: 9 } } }],
		] as const;

		// Malformed written entries in cache-keeper-overrides.json fail closed and keep all files intact.
		for (const [label, badWritten] of malformedCases) {
			const recordBefore = JSON.stringify({ version: 1, written: badWritten });
			writeFileSync(recordPath, recordBefore);
			assert.equal(adoptLegacyRecordLocked(dir), "failed", `current (${label}): locked call returns failed`);
			assert.equal(adoptLegacyRecord(dir), "failed", `current (${label}): startup call returns failed`);
			assert.equal(existsSync(legacyPath), true, `current (${label}): cache-keeper-models.json preserved`);
			assert.equal(readFileSync(legacyPath, "utf8"), legacyBefore, `current (${label}): legacy bytes unchanged`);
			assert.equal(
				readFileSync(recordPath, "utf8"),
				recordBefore,
				`current (${label}): current record bytes unchanged`,
			);
			assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, `current (${label}): models.json unchanged`);
		}

		// Malformed written entries in cache-keeper-models.json fail closed too (with or without an existing current record).
		for (const withExistingRecord of [false, true]) {
			const validRecord = `${JSON.stringify({ version: 1, written: writtenMap({ maxTokens: 8 }) })}\n`;
			if (withExistingRecord) writeFileSync(recordPath, validRecord);
			else rmSync(recordPath, { force: true });

			for (const [label, badWritten] of malformedCases) {
				const badLegacy = JSON.stringify({ version: 1, written: badWritten });
				writeFileSync(legacyPath, badLegacy);
				assert.equal(
					adoptLegacyRecordLocked(dir),
					"failed",
					`legacy [record=${withExistingRecord}] (${label}): locked call returns failed`,
				);
				assert.equal(
					adoptLegacyRecord(dir),
					"failed",
					`legacy [record=${withExistingRecord}] (${label}): startup call returns failed`,
				);
				assert.equal(existsSync(legacyPath), true, `legacy (${label}): cache-keeper-models.json preserved`);
				assert.equal(readFileSync(legacyPath, "utf8"), badLegacy, `legacy (${label}): legacy bytes unchanged`);
				assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, `legacy (${label}): models.json unchanged`);
				if (withExistingRecord) {
					assert.equal(
						readFileSync(recordPath, "utf8"),
						validRecord,
						`legacy (${label}): current record unchanged`,
					);
				} else {
					assert.equal(existsSync(recordPath), false, `legacy (${label}): current record not created`);
				}
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
