// Startup catalog staging, session replacement stability, multi-folder isolation with real Pi runtimes,
// and in-flight startup fetch surviving /reload to save only in its originating agentDir (readings + provimux:bridge:v4).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import test, { mock, type TestContext } from "node:test";
import * as R from "../readings/index.ts";
import {
	catalogOf,
	createFakeProvimuxBridge,
	type FixtureReading,
	store,
	summary,
	writeStore,
} from "./data-fixture.ts";
import { defaultModel, dir, inWindow, until, withSessionRuntime, writeDefaults, type Any } from "./session-runtime.ts";

process.env.ANTHROPIC_API_KEY = "sk-fixture";
const model = "anthropic/claude-sonnet-4-6";
const savedCatalog = (agentDir: string) => R.readingsCachePath(agentDir);
const savedFile = savedCatalog(dir);
const saved = () => JSON.parse(readFileSync(savedFile, "utf8")) as R.ReadingsDiskCache;
const match = { anthropic: { apiKey: ["anthropic"], login: null } };
const row = (short: number, input: number, provider = "anthropic") =>
	summary(`${provider}/claude-sonnet-4-6`, {
		window: 1_000_000,
		maxOutput: 64_000,
		short,
		long: 3600,
		cost: { input, output: 5 * input, cacheRead: input / 10, cacheWrite: 1.25 * input },
	});

const serveCatalog = async ({ failLaterMeta = false } = {}) => {
	const requests: string[] = [];
	const catalog = { version: "second", generatedAt: "1970-01-01T00:00:01.000Z", lifetime: 150, price: 9 };
	let unblock: () => void = () => {};
	let hold: Promise<void> | undefined;
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		requests.push(url.pathname);
		if (url.pathname === "/api/v3/meta") {
			if (requests.filter((path) => path === url.pathname).length === 1) await hold;
			else if (failLaterMeta) {
				res.statusCode = 503;
				res.end("{}");
				return;
			}
		}
		const snap: R.Snapshot = {
			contract_version: 3,
			dataset_version: catalog.version,
			generated_at: catalog.generatedAt,
		};
		res.setHeader("content-type", "application/json");
		if (url.pathname === "/api/v3/meta") {
			res.end(
				JSON.stringify({
					...snap,
					directory: {
						providers: ["anthropic"],
						pi_routes: [{ pi_provider: "anthropic", api_key: ["anthropic"], login: null }],
					},
				}),
			);
		} else if (url.pathname === "/api/v3/readings/anthropic") {
			res.end(
				JSON.stringify({
					meta: snap,
					data: { provider: "anthropic", readings: [row(catalog.lifetime, catalog.price)] },
				}),
			);
		} else {
			res.statusCode = 404;
			res.end("{}");
		}
	});
	const listen = (port: number) =>
		new Promise<boolean>((resolve, reject) => {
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
	while (port <= 18579 && !(await listen(port))) port++;
	assert.ok(port <= 18579, "an available local catalog port");
	const previous = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "https://providers.dev");
		assert.match(url.pathname, /^\/api\/v3\//);
		return new Promise<Response>((resolve, reject) => {
			const req = get(
				`http://127.0.0.1:${port}${url.pathname}${url.search}`,
				{ signal: init?.signal ?? undefined, headers: init?.headers as Record<string, string> },
				(res) => {
					let body = "";
					res.setEncoding("utf8");
					res.on("data", (chunk: string) => (body += chunk));
					res.on("end", () => resolve(new Response(body, { status: res.statusCode })));
					res.on("error", reject);
				},
			);
			req.on("error", reject);
		});
	};
	return {
		catalog,
		requests,
		holdMeta: () => {
			hold = new Promise((resolve) => {
				unblock = resolve;
			});
		},
		releaseMeta: () => {
			unblock();
			hold = undefined;
		},
		close: async () => {
			globalThis.fetch = previous;
			unblock();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
};

const traceOfRefresh = (
	log: Array<{
		action: string;
		lifetimeSeconds: number;
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	}>,
) => {
	const warm = log.find((record) => record.action === "warm");
	assert.ok(warm, "a refresh reached the local transport");
	return warm;
};

test("a startup refresh stages a shorter lifetime and higher price, while paid decisions and session replacements use the starting catalog", async () => {
	writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
	writeStore(dir, store([row(300, 3)], { piProviders: match, checkedAt: 1, datasetVersion: "first" }));
	const api = await serveCatalog();
	api.holdMeta();
	try {
		const { thrown } = await inWindow(
			async (w) => {
				await until(() => api.requests.includes("/api/v3/meta"), "the startup refresh to reach the stub");
				await w.answer();
				assert.match(w.footer() ?? "", /short 5m \(in use\).*api \$3\/\$15 per M/);
				api.releaseMeta();
				await until(() => saved().snapshot.dataset_version === "second", "the new catalog on disk");
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/);
				// Disk catalog shrank to 150 s while idle -> live disk lifetime check stops warming (0 refreshes),
				// while heldCatalog (`dataset first`) stays pinned across /reload, /new, /resume, /fork.
				await w.ticks(280);
				assert.equal(w.refreshCount(), 0);

				const file = w.manager().getSessionFile();
				const first = w
					.manager()
					.getBranch()
					.find((entry: { type: string }) => entry.type === "message").id;
				await w.runtime.session.reload();
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/reload");
				await w.runtime.newSession();
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/new");
				await w.runtime.switchSession(file);
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/resume");
				await w.runtime.fork(first, { position: "at" });
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/, "/fork");
			},
			{ keepSavedData: true, persisted: true },
		);
		assert.deepEqual(thrown, []);

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--input-type=module",
				"-e",
				String.raw`
			import assert from "node:assert/strict";
			import { readFileSync } from "node:fs";
			import { dir, inWindow, writeDefaults } from "./tests/session-runtime.ts";
			import { writeStore } from "./tests/data-fixture.ts";
			writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
			writeStore(dir, JSON.parse(readFileSync(0, "utf8")));
			const { thrown } = await inWindow(async (w) => {
				await w.answer();
				assert.match(
					w.footer(),
					/keep-warm: stopped \(route's lifetime unconfirmed\).*short 150s \(in use\).*api \$9\/\$45 per M/,
				);
				assert.doesNotMatch(w.footer(), /cache warm|left/);
				await w.ticks(300);
				assert.equal(w.refreshCount(), 0, "unconfirmed 150-second cache stops warming");
			}, { keepSavedData: true });
			assert.deepEqual(thrown, []);
		`,
			],
			{ input: readFileSync(savedFile), timeout: 15_000, cwd: new URL("..", import.meta.url) },
		);
	} finally {
		await api.close();
	}
});

test("a startup refresh that changes only price keeps quoting and booking refreshes at the starting catalog's price", async () => {
	writeDefaults({ keepWarmMinutes: 120, compactBeforeExpiry: false });
	writeStore(dir, store([row(300, 3)], { piProviders: match, checkedAt: 1, datasetVersion: "first" }));
	const api = await serveCatalog();
	api.catalog.lifetime = 300;
	api.catalog.price = 9;
	api.holdMeta();
	try {
		const { thrown } = await inWindow(
			async (w) => {
				await until(() => api.requests.includes("/api/v3/meta"), "the startup refresh to reach the stub");
				await w.answer();
				assert.match(w.footer() ?? "", /short 5m \(in use\).*api \$3\/\$15 per M/);
				api.releaseMeta();
				await until(() => saved().snapshot.dataset_version === "second", "the new catalog on disk");
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/);
				await w.ticks(274);
				assert.equal(w.refreshCount(), 0);
				await w.ticks(1);
				await until(() => w.refreshCount() === 1, "the refresh at 275 seconds");
				const refresh = traceOfRefresh(w.warmLog());
				assert.equal(refresh.lifetimeSeconds, 300);
				const usage = refresh.usage;
				assert.equal(usage.cacheRead, 120_000);
				const startCost =
					(usage.cacheRead * 0.3 + usage.cacheWrite * 3.75 + usage.input * 3 + usage.output * 15) / 1_000_000;
				assert.ok(Math.abs(usage.cost - startCost) < 1e-10, `booked ${usage.cost}, expected ${startCost}`);
				assert.match(await w.status(), /cache 5 min.*\$3\/\$15.*dataset first/);
			},
			{ keepSavedData: true, persisted: true },
		);
		assert.deepEqual(thrown, []);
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
		const { thrown } = await inWindow(
			async (w) => {
				await until(() => api.requests.includes("/api/v3/meta"), "the first catalog request");
				assert.match(await w.status(), /not fetched yet/);
				api.releaseMeta();
				await until(
					() => existsSync(savedFile) && saved().snapshot.dataset_version === "second",
					"the first saved catalog",
				);
				assert.match(await w.status(), /cache 5 min.*\$9\/\$45.*dataset second/);
				Object.assign(api.catalog, {
					version: "third",
					generatedAt: "1970-01-01T00:00:02.000Z",
					lifetime: 45,
					price: 19,
				});
				const notice = await w.refreshData();
				assert.match(notice, /Provider data changed for anthropic/);
				assert.match(notice, /Before: .*\$9\/\$45[\s\S]*Next start: .*\$19\/\$95[\s\S]*Restart Pi to use them$/);
				assert.equal(saved().snapshot.dataset_version, "third");
				assert.match(await w.status(), /cache 5 min.*\$9\/\$45.*dataset second/);
				// Manual refresh saved 45 s on disk -> live disk lifetime check declines warming (0 refreshes),
				// while status keeps showing the pinned `dataset second`.
				await w.answer();
				await w.ticks(280);
				assert.equal(w.refreshCount(), 0);
			},
			{ noData: true },
		);
		assert.deepEqual(thrown, []);
	} finally {
		await api.close();
	}
});

const modelId = "claude-sonnet-4-6";
const modelsFile = (agentDir: string) => join(agentDir, "models.json");
const agentFolder = (name: string, version: string, entries: FixtureReading[], checkedAt = 100_000_000) => {
	const folder = mkdtempSync(join(dir, `${name}-`));
	writeFileSync(
		join(folder, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "short",
				keepWarmMinutes: 120,
				compactAtPercent: 0,
				compactBeforeExpiry: false,
			},
			cacheWarming: "idle",
			packages: [],
		}),
	);
	writeStore(folder, store(entries, { piProviders: match, checkedAt, datasetVersion: version }));
	return folder;
};

const twoWindowClock = (t: TestContext, offline: boolean) => {
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000_000 });
	const savedOffline = process.env.PI_OFFLINE;
	if (offline) process.env.PI_OFFLINE = "1";
	else delete process.env.PI_OFFLINE;
	t.after(() => {
		mock.timers.reset();
		if (savedOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = savedOffline;
	});
};

async function useAgentDir<T>(agentDir: string, run: () => Promise<T>): Promise<T> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		return await run();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}

for (const sharedModels of [false, true]) {
	const suffix = sharedModels ? " with shared models" : "";
	for (const [shortA, shortB] of [
		[300, 150],
		[150, 300],
	] as const) {
		test(`two agent directories keep their own paid gate (A ${shortA} s, B ${shortB} s)${suffix}`, async (t) => {
			twoWindowClock(t, true);
			const priceA = shortA === 300 ? 3 : 9;
			const priceB = shortB === 300 ? 3 : 9;
			const a = agentFolder("catalog-a", "folder-a", [row(shortA, priceA)]);
			const b = agentFolder("catalog-b", "folder-b", [row(shortB, priceB)]);
			if (sharedModels) writeFileSync(modelsFile(a), "{}");
			const first = await useAgentDir(a, () =>
				withSessionRuntime(a, async (firstWindow) => {
					assert.match(await firstWindow.status(), /dataset folder-a/);
					const second = await useAgentDir(b, () =>
						withSessionRuntime(
							b,
							async (secondWindow) => {
								assert.match(await firstWindow.status(), /dataset folder-a/);
								assert.match(await secondWindow.status(), /dataset folder-b/);
								await secondWindow.answer();
								assert.ok(secondWindow.footer()?.includes(`api $${priceB}/$${priceB * 5} per M`));
								await secondWindow.ticks(274);
								assert.equal(secondWindow.refreshCount(), 0);
								await secondWindow.ticks(1);
								if (shortB === 300) {
									await until(() => secondWindow.refreshCount() === 1, "B's refresh at 275 seconds");
									const refresh = traceOfRefresh(secondWindow.warmLog());
									assert.equal(refresh.lifetimeSeconds, 300);
									assert.equal(refresh.usage.cacheRead, 120_000);
									const { input, output, cacheRead, cacheWrite, cost } = refresh.usage;
									const expected =
										(priceB * (input + 5 * output + cacheRead / 10 + 1.25 * cacheWrite)) / 1_000_000;
									assert.ok(Math.abs(cost - expected) < 1e-10, `B booked ${cost}, expected ${expected}`);
									await secondWindow.ticks(25);
									assert.equal(secondWindow.refreshCount(), 1);
								} else {
									await secondWindow.ticks(25);
									assert.equal(secondWindow.refreshCount(), 0);
								}
							},
							{ modelsPath: sharedModels ? modelsFile(a) : undefined },
						),
					);
					assert.deepEqual(second.thrown, []);
				}),
			);
			assert.deepEqual(first.thrown, []);
		});
	}

	test(`a route in another agent directory cannot authorize warming a fallback account${suffix}`, async (t) => {
		twoWindowClock(t, true);
		const entries = ["alpha", "beta"].map((provider) => row(300, 3, provider));
		const cat = catalogOf(entries);
		const a = agentFolder("route-a", "route-a", entries);
		const b = agentFolder("route-b", "route-b", entries);
		const gwModel = { ...defaultModel, provider: "provimux", baseUrl: "http://127.0.0.1:18581" };
		for (const agentDir of sharedModels ? [a] : [a, b]) {
			writeFileSync(
				modelsFile(agentDir),
				JSON.stringify({
					providers: {
						provimux: {
							api: "anthropic-messages",
							apiKey: "sk-fixture",
							baseUrl: gwModel.baseUrl,
							models: [{ id: modelId, name: modelId, contextWindow: 1_000_000, maxTokens: 64_000 }],
						},
					},
				}),
			);
		}
		const mountBridge = (session: Any, agentDir: string, top: string, fallback: string) => {
			const ctrl = createFakeProvimuxBridge(session.resourceLoader.eventBus, {
				agentDir,
				keeperPinSupported: false,
				catalog: cat,
				routes: {
					[modelId]: {
						modelId,
						ownedBy: "anthropic",
						registeredApi: "anthropic-messages",
						accounts: [top, fallback].map((id, rank) => ({
							provider: id,
							kind: "apikey" as const,
							priority: 1 - rank,
							host: null,
							forecast: {
								gateway_protocol: 3 as const,
								account: `a.${id}`,
								model: modelId,
								answered: [],
								expected: `${id}/${modelId}` as R.Ref,
								adds: {},
								billing_mode: null,
							},
						})),
					},
				},
			});
			ctrl.emitReady();
			return ctrl;
		};
		const bridges = new Map<Any, ReturnType<typeof createFakeProvimuxBridge>>();
		const report = (session: Any) => {
			bridges.get(session)?.emitAttributed({ modelId, account: "a.beta", entry: `beta/${modelId}` as R.Ref });
		};
		const first = await useAgentDir(a, () =>
			withSessionRuntime(
				a,
				async (firstWindow) => {
					const brA = mountBridge(firstWindow.runtime.session, a, "beta", "alpha");
					bridges.set(firstWindow.runtime.session, brA);
					try {
						const second = await useAgentDir(b, () =>
							withSessionRuntime(
								b,
								async (secondWindow) => {
									const brB = mountBridge(secondWindow.runtime.session, b, "alpha", "beta");
									bridges.set(secondWindow.runtime.session, brB);
									try {
										await secondWindow.answer();
										assert.match(secondWindow.footer() ?? "", /answered by beta/);
										await secondWindow.ticks(300);
										assert.equal(secondWindow.refreshCount(), 0, "beta is B's fallback");
										await firstWindow.answer();
										await firstWindow.ticks(275);
										await until(
											() => firstWindow.refreshCount() === 1,
											"beta can warm A's cache as top account",
										);
									} finally {
										brB.dispose();
									}
								},
								{ model: gwModel, report, modelsPath: sharedModels ? modelsFile(a) : undefined },
							),
						);
						assert.deepEqual(second.thrown, []);
					} finally {
						brA.dispose();
					}
				},
				{ model: gwModel, report },
			),
		);
		assert.deepEqual(first.thrown, []);
	});

	test(`a startup fetch survives reload and saves only in its originating agent directory${suffix}`, async (t) => {
		twoWindowClock(t, false);
		const a = agentFolder("save-a", "old", [row(300, 3)], 1);
		const b = agentFolder("save-b", "old", [row(300, 3)], 1);
		const beforeB = readFileSync(savedCatalog(b));
		const beforeModelsB = sharedModels ? "{}" : undefined;
		if (beforeModelsB !== undefined) writeFileSync(modelsFile(b), beforeModelsB);
		const api = await serveCatalog({ failLaterMeta: true });
		const countMeta = () => api.requests.filter((p) => p === "/api/v3/meta").length;
		api.holdMeta();
		try {
			const first = await useAgentDir(a, () =>
				withSessionRuntime(
					a,
					async (firstWindow) => {
						await until(() => countMeta() === 1, "A's held startup request");
						await firstWindow.runtime.session.reload();
						// With shared per-profile standalone ReadingsClient, A's reload coalesces onto A's in-flight /meta;
						// B (distinct agentDir) triggers a fresh /meta that receives HTTP 503.
						const second = await useAgentDir(b, () =>
							withSessionRuntime(b, async (secondWindow) => {
								await until(
									() => countMeta() >= 2 && !!secondWindow.footer()?.includes("refresh failed"),
									"B's 503",
								);
								api.releaseMeta();
								await until(() => existsSync(modelsFile(a)), "the held startup fetch to finish saving in A");
								assert.equal(
									JSON.parse(readFileSync(savedCatalog(a), "utf8")).snapshot.dataset_version,
									"second",
								);
								const overrides = JSON.parse(readFileSync(modelsFile(a), "utf8")).providers.anthropic
									.modelOverrides[modelId];
								assert.equal(overrides.promptCache.short, 150);
								assert.equal(overrides.cost.input, 9);
								assert.deepEqual(readFileSync(savedCatalog(b)), beforeB);
								assert.equal(
									existsSync(modelsFile(b)) ? readFileSync(modelsFile(b), "utf8") : undefined,
									beforeModelsB,
								);
								assert.match(await firstWindow.status(), /dataset old/);
								assert.match(await secondWindow.status(), /dataset old[\s\S]*503/);
							}),
						);
						assert.deepEqual(second.thrown, []);
					},
					{ modelsPath: sharedModels ? modelsFile(b) : undefined },
				),
			);
			assert.deepEqual(first.thrown, []);
		} finally {
			await api.close();
		}
	});
}
