// One clock, one warmer: the source holds the two questions apart. When does a cache expire is cache-clock.ts's alone;
// who warms a period, and what Pi's warming is told, is warm-period.ts's alone. The extension reads the cache in one
// place (`ClockView.look` in clock-view.ts) and names no lifetime or expiry of its own making.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("..", import.meta.url);
const source = (name: string) => readFileSync(new URL(name, root), "utf8");
const sources = readdirSync(root).filter((name) => name.endsWith(".ts"));
const imports = (text: string) =>
	[...text.matchAll(/^\s*import\s([^;]*?)\sfrom\s"([^"]+)";/gms)].map((m) => ({ names: m[1]!, from: m[2]! }));
const count = (text: string, piece: string) => text.split(piece).length - 1;
const methodBody = (text: string, name: string) => {
	const start = text.indexOf(`\t${name} = (`);
	assert.ok(start >= 0, `${name} is declared`);
	return text.slice(start, text.indexOf("\n\t};", start));
};
const fnBody = (text: string, name: string) => {
	const start = text.indexOf(`export function ${name}(`);
	assert.ok(start >= 0, `${name} is declared`);
	return text.slice(start, text.indexOf("\n}", start));
};

test("no extension module names a lifetime or expiry of its own making outside the clock layer", () => {
	const clockLayer = new Set(["cache-clock.ts", "cache-state.ts", "lifetime-evidence.ts"]);
	for (const name of sources.filter((n) => !clockLayer.has(n))) {
		const text = source(name);
		for (const { names, from } of imports(text)) {
			for (const forbidden of ["cacheState", "agrees", "shortestMs", "PeriodLifetime", "expiryOf"]) {
				assert.doesNotMatch(names, new RegExp(`\\b${forbidden}\\b`), `${name} imports ${forbidden} from ${from}`);
			}
		}
		for (const piece of ["as SendBy", ".expiresAt", ".refreshedAt", "piRefreshes", 'action: "stop"']) {
			assert.equal(count(text, piece), 0, `${name} contains ${piece}`);
		}
	}
});

test("the two owners do not see each other: the clock imports no warmer, the warmer no clock, no evidence and no cache state", () => {
	const from = (name: string) => imports(source(name)).map((i) => i.from);
	for (const module of ["./warm-period.ts", "./index.ts"])
		assert.ok(!from("cache-clock.ts").includes(module), `cache-clock.ts imports ${module}`);
	for (const module of ["./cache-clock.ts", "./lifetime-evidence.ts", "./cache-state.ts"])
		assert.ok(!from("warm-period.ts").includes(module), `warm-period.ts imports ${module}`);
});

test("one door per paid request, one read: dispatchStream in two places, cacheView in look, startFacts in startIdlePeriod", () => {
	const total = (piece: string) => sources.reduce((sum, name) => sum + count(source(name), piece), 0);
	assert.equal(total("registry.streamSimple("), 1, "the one call, inside paid-gate.ts dispatchStream");
	assert.equal(count(source("paid-gate.ts"), "registry.streamSimple("), 1);
	assert.equal(count(source("warm-runner.ts"), "dispatchStream("), 1, "the refresh");
	assert.equal(count(source("compact.ts"), "dispatchStream("), 1, "the cached summary");
	assert.equal(total("dispatchStream("), 2, "only the refresh and cached summary call dispatchStream");

	const nonClock = sources.filter((n) => n !== "cache-clock.ts");
	assert.equal(
		nonClock.reduce((s, n) => s + count(source(n), "cacheView("), 0),
		1,
	);
	assert.equal(count(methodBody(source("clock-view.ts"), "look"), "cacheView("), 1, "inside ClockView.look");

	assert.equal(
		nonClock.reduce((s, n) => s + count(source(n), "startFacts("), 0),
		1,
	);
	assert.equal(
		count(fnBody(source("warm-ownership.ts"), "startIdlePeriod"), "startFacts("),
		1,
		"inside startIdlePeriod",
	);
});

test("only the clock asks the evidence: no other source file calls agrees or shortestMs", () => {
	for (const name of sources.filter((n) => n !== "cache-clock.ts")) {
		const text = source(name).replace(/function (agrees|shortestMs)\(/g, "");
		assert.doesNotMatch(text, /\b(agrees|shortestMs)\(/, `${name} calls the evidence`);
	}
});

test("extension modules take from cache-state.ts only what is not the cache's reading", () => {
	const allowed = new Set([
		"DATA_LIFETIME",
		"cacheTier",
		"expiryEvidence",
		"latestWrite",
		"lifetimeFor",
		"lifetimeSourceText",
	]);
	for (const name of sources.filter((n) => n !== "cache-clock.ts" && n !== "cache-state.ts")) {
		const names = imports(source(name))
			.filter((i) => i.from === "./cache-state.ts")
			.flatMap((i) =>
				i.names
					.replace(/[{}]/g, "")
					.split(",")
					.map((n) => n.replace(/^\s*type\s+/, "").trim())
					.filter(Boolean),
			);
		for (const sym of names) {
			assert.ok(allowed.has(sym), `${name} imports disallowed ${sym} from cache-state.ts`);
		}
	}
});

test("no source file takes the cache state, the evidence or the clock as a whole: no namespace or dynamic import of them", () => {
	for (const name of sources) {
		const text = source(name);
		assert.doesNotMatch(
			text,
			/import\s*\*\s*as\s+\w+\s+from\s+"\.\/(cache-state|lifetime-evidence|cache-clock)\.ts"/,
			`${name}: namespace import`,
		);
		assert.doesNotMatch(
			text,
			/import\(\s*["'`]\.\/(cache-state|lifetime-evidence|cache-clock)\.ts/,
			`${name}: dynamic import`,
		);
	}
});

test("only the clock reads the cache state: no other source file calls cacheState", () => {
	for (const name of sources.filter((n) => n !== "cache-clock.ts")) {
		assert.doesNotMatch(
			source(name).replace(/function cacheState\(/g, ""),
			/\bcacheState\(/,
			`${name} calls cacheState`,
		);
	}
});

test("the period's starting lifetime, kept for the log, is read in one place only: the record of a hand-over", () => {
	const nonType = sources.filter((n) => n !== "state-types.ts");
	assert.equal(
		nonType.reduce((s, n) => s + count(source(n), ".logged"), 0),
		1,
	);
	assert.equal(count(methodBody(source("clock-view.ts"), "handTo"), ".logged"), 1);
});

test("a stop has one place each: only stop-record.ts names the record; covers and .stopped = live only in obeyStop; noteMessage and writeStop once", () => {
	for (const name of sources.filter((n) => n !== "stop-record.ts")) {
		assert.equal(count(source(name), "cache-keeper-stop.json"), 0, `${name} names the record`);
	}
	const nonStop = sources.filter((n) => n !== "stop-record.ts");
	assert.equal(
		nonStop.reduce((s, n) => s + count(source(n), "covers("), 0),
		1,
	);
	assert.equal(count(methodBody(source("clock-view.ts"), "obeyStop"), "covers("), 1, "inside obeyStop");
	assert.equal(
		nonStop.reduce((s, n) => s + count(source(n), ".stopped ="), 0),
		1,
	);
	assert.equal(count(methodBody(source("clock-view.ts"), "obeyStop"), ".stopped ="), 1, "inside obeyStop");
	assert.equal(
		nonStop.reduce((s, n) => s + count(source(n), "noteMessage("), 0),
		1,
	);
	assert.equal(count(source("session-lifecycle.ts"), "noteMessage("), 1);
	assert.equal(
		nonStop.reduce((s, n) => s + count(source(n), "writeStop("), 0),
		1,
	);
	assert.equal(count(source("commands.ts"), "writeStop("), 1, "the command");
});
