import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	autoCompactionEnabled as autoCompactionEnabledAt,
	fullThreshold,
	hasChosenLong,
	loadConfig as loadConfigAt,
	RETIRED_KEYS,
	SESSION_KEYS,
	saveConfig as saveConfigAt,
	summaryBudget,
	type CacheKeeperConfig,
} from "../config.ts";
const currentDir = () => {
	const d = process.env.PI_CODING_AGENT_DIR;
	if (!d) throw new Error("test missing PI_CODING_AGENT_DIR");
	return d;
};
const loadConfig = (d = currentDir()) => loadConfigAt(d);
const saveConfig = (patch: Partial<CacheKeeperConfig>, d = currentDir()) => saveConfigAt(patch, d);
const autoCompactionEnabled = (project: string | undefined, d = currentDir()) => autoCompactionEnabledAt(project, d);

test("settings: compacting before expiry is on by default, a byte-order mark is allowed, unknown keys fail, and Pi's compaction switch is read project over global", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	const project = join(dir, "project");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.equal(loadConfig().compactBeforeExpiry, true);
		writeFileSync(
			settings,
			String.fromCharCode(0xfeff) +
				JSON.stringify({ cacheKeeper: { compactBeforeExpiry: false }, compaction: { enabled: false } }),
		);
		assert.equal(loadConfig().compactBeforeExpiry, false);
		assert.equal(autoCompactionEnabled(undefined), false);
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { compactBeforeExpiryy: true } }));
		assert.throws(loadConfig, /unknown keys: compactBeforeExpiryy/);
		assert.equal(autoCompactionEnabled(undefined), true);
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
		assert.equal(autoCompactionEnabled(project), false);
		writeFileSync(settings, JSON.stringify({ compaction: { enabled: false } }));
		writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true } }));
		assert.equal(autoCompactionEnabled(project), true);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings: compacting when full is on at 90% by default, takes a whole percentage or 0, and saving keeps every other setting", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.equal(loadConfig().compactAtPercent, 90);
		for (const bad of [100, -1, 85.5, "90"]) {
			writeFileSync(settings, JSON.stringify({ cacheKeeper: { compactAtPercent: bad } }));
			assert.throws(loadConfig, /compactAtPercent .* whole percentage/);
		}
		writeFileSync(
			settings,
			JSON.stringify({ theme: "dark", compaction: { enabled: true }, cacheKeeper: { minContextTokens: 200_000 } }),
		);
		const saved = saveConfig({ compactAtPercent: 80, cacheRetention: "short" });
		assert.deepEqual(saved, {
			cacheRetention: "short",
			compactBeforeExpiry: true,
			minContextTokens: 200_000,
			compactAtPercent: 80,
			compactAtTokens: 0,
			keepWarmMinutes: 0,
			modelData: true,
		});
		assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), {
			theme: "dark",
			compaction: { enabled: true },
			cacheKeeper: { minContextTokens: 200_000, compactAtPercent: 80, cacheRetention: "short" },
		});
		assert.equal(saveConfig({ compactAtPercent: 0 }).compactAtPercent, 0);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("long is recorded as chosen beside cacheKeeper: saved with long, taken out with short, kept through any other change", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	const file = () => JSON.parse(readFileSync(settings, "utf8"));
	try {
		assert.equal(hasChosenLong(dir), false, "no settings file");
		writeFileSync(settings, JSON.stringify({ theme: "dark", cacheKeeper: { cacheRetention: "long" } }));
		assert.equal(hasChosenLong(dir), false, "a saved long is no choice of it");
		saveConfigAt({ cacheRetention: "long" }, dir);
		assert.deepEqual(file(), { theme: "dark", cacheKeeper: { cacheRetention: "long" }, cacheKeeperLongChosen: true });
		assert.equal(hasChosenLong(dir), true);
		saveConfigAt({ keepWarmMinutes: 60 }, dir);
		assert.equal(hasChosenLong(dir), true, "another change keeps it");
		saveConfigAt({ cacheRetention: "short" }, dir);
		assert.equal(Object.hasOwn(file(), "cacheKeeperLongChosen"), false);
		assert.equal(hasChosenLong(dir), false);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("a summary may use the model's output limit, reduced so prompt and summary fit the window; when full starts at the given share of the window", () => {
	const opus = { contextWindow: 1_000_000, maxTokens: 128_000 };
	// 2026-11-07: a 984k-token session had ~12k left, too little; at 90% a summary has ~96k.
	assert.equal(summaryBudget(opus, 984_000), 12_000);
	assert.equal(summaryBudget(opus, 900_000), 96_000);
	assert.equal(summaryBudget(opus, 200_000), 128_000);
	assert.equal(summaryBudget(opus, 1_200_000), 0);
	// An unknown limit (0) is never taken for infinity: no budget at all.
	assert.equal(summaryBudget({ contextWindow: 0, maxTokens: 32_000 }, 500_000), undefined);
	assert.equal(summaryBudget({ contextWindow: 1_000_000, maxTokens: 0 }, 500_000), undefined);
	assert.equal(summaryBudget({ contextWindow: 0, maxTokens: 0 }, 500_000), undefined);
	assert.equal(fullThreshold(opus, 90), 900_000);
	assert.equal(fullThreshold({ contextWindow: 272_000, maxTokens: 128_000 }, 85), 231_200);
	assert.equal(fullThreshold(opus, 0), undefined);
	assert.equal(fullThreshold({ contextWindow: 0, maxTokens: 128_000 }, 90), undefined);
	// The token cap applies on any model; with the percentage, whichever comes first.
	assert.equal(fullThreshold(opus, 90, 400_000), 400_000);
	assert.equal(fullThreshold(opus, 30, 400_000), 300_000);
	assert.equal(
		fullThreshold({ contextWindow: 272_000, maxTokens: 128_000 }, 85, 400_000),
		231_200,
		"a cap above a small window changes nothing",
	);
	assert.equal(fullThreshold(opus, 0, 400_000), 400_000, "the cap alone");
	assert.equal(
		fullThreshold({ contextWindow: 0, maxTokens: 128_000 }, 90, 400_000),
		400_000,
		"the cap needs no declared window",
	);
	assert.equal(fullThreshold(opus, 0, 0), undefined);
});

test("settings: the token cap is off by default, takes a whole number of tokens, and is saved beside the percentage", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.equal(loadConfig().compactAtTokens, 0);
		for (const bad of [-1, 400_000.5, "400000", true]) {
			writeFileSync(settings, JSON.stringify({ cacheKeeper: { compactAtTokens: bad } }));
			assert.throws(loadConfig, /compactAtTokens .* whole number of tokens/);
		}
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { compactAtPercent: 70 } }));
		const saved = saveConfig({ compactAtTokens: 400_000 });
		assert.equal(saved.compactAtTokens, 400_000);
		assert.equal(saved.compactAtPercent, 70);
		assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).cacheKeeper, {
			compactAtPercent: 70,
			compactAtTokens: 400_000,
		});
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings: keeping the cache warm is off by default and takes whole minutes up to a day", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.equal(loadConfig().keepWarmMinutes, 0);
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { keepWarmMinutes: 120 } }));
		assert.equal(loadConfig().keepWarmMinutes, 120);
		for (const bad of [-1, 1441, 1.5, "60", true]) {
			writeFileSync(settings, JSON.stringify({ cacheKeeper: { keepWarmMinutes: bad } }));
			assert.throws(loadConfig, /keepWarmMinutes .* whole number of minutes/);
		}
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { minContextTokens: 200_000 } }));
		assert.equal(saveConfig({ keepWarmMinutes: 60 }).keepWarmMinutes, 60);
		assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).cacheKeeper, {
			minContextTokens: 200_000,
			keepWarmMinutes: 60,
		});
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings: only cacheKeeper is read; pi-cached-compaction's cachedCompaction is not, and a save leaves it alone", () => {
	const dir = mkdtempSync(join(tmpdir(), "pck-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const old = { cacheRetention: "short", compactAtPercent: 70 };
		writeFileSync(settings, JSON.stringify({ theme: "dark", cachedCompaction: old }));
		assert.deepEqual(loadConfig(), {
			cacheRetention: "long",
			compactBeforeExpiry: true,
			minContextTokens: 140_000,
			compactAtPercent: 90,
			compactAtTokens: 0,
			keepWarmMinutes: 0,
			modelData: true,
		});
		saveConfig({ keepWarmMinutes: 60 });
		assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), {
			theme: "dark",
			cachedCompaction: old,
			cacheKeeper: { keepWarmMinutes: 60 },
		});
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings: model data from providers.dev is on by default, takes true or false, and is saved beside the others", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.equal(loadConfig().modelData, true);
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { modelData: false } }));
		assert.equal(loadConfig().modelData, false);
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { modelData: "off" } }));
		assert.throws(loadConfig, /modelData .* must be true or false/);
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { compactAtPercent: 70 } }));
		assert.equal(saveConfig({ modelData: false }).modelData, false);
		assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).cacheKeeper, {
			compactAtPercent: 70,
			modelData: false,
		});
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

// The measured-lifetime opt-in of 0.14 is gone: compactBeforeExpiry alone decides, on every format. A saved
// compactBeforeExpiryMeasured (any value) is read as none, never refused, and kept in the file as it was.
test("settings: a saved compactBeforeExpiryMeasured, the measured-lifetime opt-in of 0.14, is read as none; compactBeforeExpiry alone decides", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		for (const on of [true, false]) {
			for (const saved of [true, false, "yes", 1]) {
				const label = `compactBeforeExpiry ${on}, compactBeforeExpiryMeasured ${JSON.stringify(saved)}`;
				writeFileSync(
					settings,
					JSON.stringify({ cacheKeeper: { compactBeforeExpiry: on, compactBeforeExpiryMeasured: saved } }),
				);
				const config = loadConfig() as unknown as Record<string, unknown>;
				assert.equal(config.compactBeforeExpiryMeasured, undefined, label);
				assert.equal(config.compactBeforeExpiry, on, label);
				saveConfig({ keepWarmMinutes: 60 });
				assert.deepEqual(
					JSON.parse(readFileSync(settings, "utf8")).cacheKeeper,
					{ compactBeforeExpiry: on, compactBeforeExpiryMeasured: saved, keepWarmMinutes: 60 },
					`${label}: kept as it was`,
				);
			}
		}
		assert.ok(RETIRED_KEYS.has("compactBeforeExpiryMeasured"));
		assert.ok(!(SESSION_KEYS as readonly string[]).includes("compactBeforeExpiryMeasured"));
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

// 0.12 removed the fallback compaction model: a saved fallbackCompactionModel (any value) is read as none, never refused.
test("settings: a saved fallbackCompactionModel, the fallback compaction model removed in 0.12, is read as none", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		for (const saved of ["google/gemini-2.5-flash", "", "nope", 1]) {
			writeFileSync(
				settings,
				JSON.stringify({ cacheKeeper: { fallbackCompactionModel: saved, keepWarmMinutes: 60 } }),
			);
			const config = loadConfig() as unknown as Record<string, unknown>;
			assert.equal(config.fallbackCompactionModel, undefined, String(saved));
			assert.equal(config.keepWarmMinutes, 60);
		}
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings: coldCompactionModel, the setting's name in 0.10.0, is an unknown key", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-config-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		writeFileSync(settings, JSON.stringify({ cacheKeeper: { coldCompactionModel: "google/gemini-2.5-flash" } }));
		assert.throws(loadConfig, /cacheKeeper in .* has unknown keys: coldCompactionModel/);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

// The launch review's interleaving: window A reads settings.json to save compactAtPercent 75; before A writes, window B
// saves keepWarmMinutes 0 (keep-warm off). 0.11.4 wrote A's stale copy over it: keep-warm was on again (120). Now a save
// reads, merges and writes under Pi's settings lock and writes only its own keys, so B's save waits for A's and keeps both.
test("settings saves in two windows: one made while another is between its read and its write waits for it, and neither undoes the other's keys", async () => {
	const { spawn } = await import("node:child_process");
	const fs = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const dir = mkdtempSync(join(tmpdir(), "pcc-race-"));
	const settings = join(dir, "settings.json");
	const other = join(dir, "window-b.mjs");
	writeFileSync(
		other,
		`import { saveConfig } from ${JSON.stringify(new URL("../config.ts", import.meta.url).href)};\nsaveConfig({ keepWarmMinutes: 0 }, ${JSON.stringify(dir)});\n`,
	);
	writeFileSync(
		settings,
		JSON.stringify({ theme: "dark", cacheKeeper: { keepWarmMinutes: 120, compactAtPercent: 90 } }),
	);
	process.env.PI_CODING_AGENT_DIR = dir;
	const read = fs.readFileSync;
	let b: Promise<number | null> | undefined;
	fs.readFileSync = function (this: unknown, file: unknown, ...args: unknown[]) {
		const value = (read as (...a: unknown[]) => unknown).call(this, file, ...args);
		if (file === settings && !b) {
			// Window B saves now, while A holds what it read; A waits up to 2 s for B's write to land before it writes.
			const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", other], {
				env: { ...process.env, PI_CODING_AGENT_DIR: dir },
				stdio: "ignore",
			});
			b = new Promise((resolve) => child.on("exit", resolve));
			const until = Date.now() + 2_000;
			while (
				Date.now() < until &&
				!String((read as (...a: unknown[]) => unknown).call(fs, settings, "utf8")).includes('"keepWarmMinutes": 0')
			) {
				// A between its read and its write
			}
		}
		return value;
	} as typeof fs.readFileSync;
	syncBuiltinESMExports();
	try {
		saveConfig({ compactAtPercent: 75 });
		fs.readFileSync = read;
		syncBuiltinESMExports();
		assert.equal(await b, 0, "window B saved");
		const saved = JSON.parse(readFileSync(settings, "utf8"));
		assert.deepEqual(
			saved.cacheKeeper,
			{ keepWarmMinutes: 0, compactAtPercent: 75 },
			"keep-warm stays off, and A's change is kept",
		);
		assert.equal(saved.theme, "dark", "Pi's own settings are kept");
		assert.equal(fs.existsSync(`${settings}.lock`), false, "the lock is released");
	} finally {
		fs.readFileSync = read;
		syncBuiltinESMExports();
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});

test("settings saves wait for Pi's own settings lock, and take over one left behind (older than 10 s)", () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-lock-"));
	const settings = join(dir, "settings.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		writeFileSync(settings, "{}");
		mkdirSync(`${settings}.lock`);
		const started = Date.now();
		assert.throws(() => saveConfig({ keepWarmMinutes: 0 }), /is being saved by another Pi window/);
		assert.ok(Date.now() - started >= 2_900, "it waited");
		assert.equal(readFileSync(settings, "utf8"), "{}", "nothing written without the lock");
		const old = new Date(Date.now() - 11_000);
		utimesSync(`${settings}.lock`, old, old);
		assert.equal(saveConfig({ keepWarmMinutes: 0 }).keepWarmMinutes, 0);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
		rmSync(dir, { recursive: true });
	}
});
