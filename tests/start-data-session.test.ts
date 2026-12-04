import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { summary, store, writeStore } from "./data-fixture.ts";
import { dir, inWindow, until, writeDefaults } from "./session-runtime.ts";

process.env.ANTHROPIC_API_KEY = "sk-fixture";
const model = "anthropic/claude-sonnet-4-6";
const savedFile = join(dir, "cache-keeper-models.json");
const saved = () => JSON.parse(readFileSync(savedFile, "utf8"));
const match = { anthropic: { apiKey: ["anthropic"], login: null } };
const row = (short: number, input: number) => summary(model, {
	window: 1_000_000, maxOutput: 64_000, short, long: 3600,
	cost: { input, output: 5 * input, cacheRead: input / 10, cacheWrite: 1.25 * input },
});

const serveCatalog = async () => {
	const requests: string[] = [];
	const catalog = { version: "second", lifetime: 150, price: 9 };
	let unblock: () => void = () => {};
	let hold: Promise<void> | undefined;
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		requests.push(url.pathname);
		if (url.pathname === "/api/v1/meta") await hold;
		const meta = { dataset_version: catalog.version };
		res.setHeader("content-type", "application/json");
		if (url.pathname === "/api/v1/meta") res.end(JSON.stringify({ meta, data: {} }));
		else if (url.pathname === "/api/v1/pi-providers") {
			res.end(JSON.stringify({ meta, next_offset: null, data: [{ pi_provider: "anthropic", api_key: { providers: ["anthropic"] }, login: null }] }));
		} else if (url.pathname === "/api/v1/entries" && url.searchParams.get("provider") === "anthropic") {
			res.end(JSON.stringify({ meta, next_offset: null, data: [row(catalog.lifetime, catalog.price)] }));
		} else {
			res.statusCode = 404;
			res.end("{}");
		}
	});
	const listen = (port: number) => new Promise<boolean>((resolve, reject) => {
		const failed = (error: NodeJS.ErrnoException) => {
			if (error.code === "EADDRINUSE") resolve(false);
			else reject(error);
		};
		server.once("error", failed);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", failed);
			resolve(true);
		});
	});
	let port = 18542;
	while (port <= 18559 && !(await listen(port))) port++;
	assert.ok(port <= 18559, "an available local catalog port");
	const previous = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "https://providers.dev");
		assert.match(url.pathname, /^\/api\/v1\//);
		return new Promise<Response>((resolve, reject) => {
			const req = get(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { signal: init?.signal ?? undefined, headers: init?.headers as Record<string, string> }, (res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => body += chunk);
				res.on("end", () => resolve(new Response(body, { status: res.statusCode })));
				res.on("error", reject);
			});
			req.on("error", reject);
		});
	};
	return {
		catalog,
		requests,
		holdMeta: () => { hold = new Promise((resolve) => { unblock = resolve; }); },
		releaseMeta: () => { unblock(); hold = undefined; },
		close: async () => {
			globalThis.fetch = previous;
			unblock();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		},
	};
};

const traceOfRefresh = (log: Array<{ action: string; lifetimeSeconds: number; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number } }>) => {
	const warm = log.find((record) => record.action === "warm");
	assert.ok(warm, "a refresh reached the local transport");
	return warm;
};

test("a startup refresh stages a shorter lifetime and higher price, while paid decisions and session replacements use the starting catalog", async () => {
	writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
	writeStore(dir, { ...store([row(300, 3)], { piProviders: match, checkedAt: 1 }), datasetVersion: "first" });
	const api = await serveCatalog();
	api.holdMeta();
	try {
		const { thrown } = await inWindow(async (w) => {
			await until(() => api.requests.includes("/api/v1/meta"), "the startup refresh to reach the stub");
			await w.answer();
			assert.match(w.footer() ?? "", /short 5m \(in use\).*api \$3\/\$15 per M/);
			api.releaseMeta();
			await until(() => saved().datasetVersion === "second", "the new catalog on disk");
			assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/);
			await w.ticks(274);
			assert.equal(w.refreshCount(), 0);
			await w.ticks(1);
			await until(() => w.refreshCount() === 1, "the refresh at 275 seconds");
			const refresh = traceOfRefresh(w.warmLog());
			assert.equal(refresh.lifetimeSeconds, 300);
			const usage = refresh.usage;
			assert.equal(usage.cacheRead, 120_000);
			const startCost = (usage.cacheRead * 0.30 + usage.cacheWrite * 3.75 + usage.input * 3 + usage.output * 15) / 1_000_000;
			assert.ok(Math.abs(usage.cost - startCost) < 1e-10, `booked ${usage.cost}, expected ${startCost} at the starting rates`);

			const file = w.manager().getSessionFile();
			const first = w.manager().getBranch().find((entry: { type: string }) => entry.type === "message").id;
			await w.runtime.session.reload();
			assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/reload");
			await w.runtime.newSession();
			assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/new");
			await w.runtime.switchSession(file);
			assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/resume");
			await w.runtime.fork(first, { position: "at" });
			assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/fork");
		}, { keepSavedData: true, persisted: true });
		assert.deepEqual(thrown, []);

		// Start a different OS process with the catalog the previous one saved.
		execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", String.raw`
			import assert from "node:assert/strict";
			import { existsSync, readFileSync } from "node:fs";
			import { dir, inWindow, writeDefaults } from "./tests/session-runtime.ts";
			import { writeStore } from "./tests/data-fixture.ts";
			writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
			writeStore(dir, JSON.parse(readFileSync(0, "utf8")));
			const { thrown } = await inWindow(async (w) => {
				await w.answer();
				assert.match(w.footer(), /route's lifetime unconfirmed.*short 150s \(in use\).*api \$9\/\$45 per M/);
				await w.ticks(300);
				assert.equal(w.refreshCount(), 0, "Pi handles the unconfirmed 150-second cache");
			}, { keepSavedData: true });
			assert.deepEqual(thrown, []);
		`], { input: readFileSync(savedFile), timeout: 15_000, cwd: new URL("..", import.meta.url) });
	} finally {
		await api.close();
	}
});

test("with no saved catalog, the first refresh fills it once and a manual refresh saves later values", async () => {
	writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
	const api = await serveCatalog();
	api.catalog.lifetime = 300;
	api.holdMeta();
	try {
		const { thrown } = await inWindow(async (w) => {
			await until(() => api.requests.includes("/api/v1/meta"), "the first catalog request");
			assert.match(await w.status(), /not fetched yet/);
			api.releaseMeta();
			await until(() => existsSync(savedFile) && saved().datasetVersion === "second", "the first saved catalog");
			assert.match(await w.status(), /cache 5 min.*\$9\/\$45.*dataset second/);
			Object.assign(api.catalog, { version: "third", lifetime: 45, price: 19 });
			const notice = await w.refreshData();
			assert.match(notice, /Provider data changed for anthropic/);
			assert.match(notice, /Before: .*\$9\/\$45[\s\S]*Next start: .*\$19\/\$95[\s\S]*Restart Pi to use them$/);
			assert.equal(saved().datasetVersion, "third");
			assert.match(await w.status(), /cache 5 min.*\$9\/\$45.*dataset second/);
			await w.answer();
			await w.ticks(275);
			await until(() => w.refreshCount() === 1, "the first catalog's 275-second refresh");
			assert.equal(traceOfRefresh(w.warmLog()).lifetimeSeconds, 300);
		}, { noData: true });
		assert.deepEqual(thrown, []);
	} finally {
		await api.close();
	}
});
