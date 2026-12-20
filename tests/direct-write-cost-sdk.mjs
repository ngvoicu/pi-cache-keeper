// Run in a disposable copy with Pi 1.10.0, isolated HOME, TMPDIR and PI_CODING_AGENT_DIR,
// PI_OFFLINE=1, PI_CACHE_RETENTION=long and Node's network permission disabled.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

assert.equal(process.env.PI_OFFLINE, "1");
assert.equal(process.env.PI_CACHE_RETENTION, "long");
assert.equal(process.permission.has("net"), false);
const root = mkdtempSync(join(tmpdir(), "keeper-sdk-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const agentDir = join(root, "agent");
const cwd = join(root, "cwd");
Object.assign(process.env, { HOME: join(root, "home"), PI_CODING_AGENT_DIR: agentDir, TMPDIR: join(root, "tmp") });
for (const path of [cwd, agentDir, process.env.HOME, process.env.TMPDIR]) mkdirSync(path);
const packages = new URL("../node_modules/@earendil-works/", import.meta.url);
for (const name of ["pi-ai", "pi-agent-core", "pi-coding-agent", "pi-tui"]) {
	const { version } = JSON.parse(readFileSync(new URL(name + "/package.json", packages), "utf8"));
	assert.equal(version, "1.10.0", name);
}
const api = (path) => import(new URL("pi-coding-agent/dist/" + path + ".js", packages));
const { InMemoryCredentialStore } = await import(new URL("pi-ai/dist/auth/credential-store.js", packages));
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await api("index");
const { getUsageCostBreakdown } = await api("core/usage-totals");
const { FooterComponent } = await api("modes/interactive/components/footer");
const { InteractiveMode } = await api("modes/interactive/interactive-mode");
const { initTheme } = await api("modes/interactive/theme/theme");
initTheme("dark");
const { createCacheKeeperExtension } = await import("../index.ts");
const R = await import("../readings/index.ts");
const { contract_version, dataset_version, generated_at, directory, providers } = JSON.parse(
	readFileSync(new URL("fixtures/examples.json", import.meta.url)),
);
const snapshot = { contract_version, dataset_version, generated_at };
const data = providers.find((p) => p.provider === "openai");
mkdirSync(join(agentDir, "tmp"), { recursive: true });
writeFileSync(
	R.readingsCachePath(agentDir),
	JSON.stringify({
		format: R.READINGS_CACHE_FORMAT,
		snapshot,
		checked_at: new Date().toISOString(),
		meta: { body: { ...snapshot, directory }, etag: null },
		providers: { openai: { body: { meta: snapshot, data }, etag: null } },
	}),
);
const id = "gpt-6.3-astra";
const sent = [];
const observed = [];
const errors = [];
globalThis.fetch = async (url, init) => {
	assert.equal(String(url), "https://api.openai.com/v1/responses");
	const body = JSON.parse(init.body);
	assert.equal(body.model, id);
	const ttl = body.prompt_cache_options?.ttl;
	sent.push(ttl);
	const long = ttl === "12h" ? 7000 : 0;
	const response = {
		id: "resp_" + sent.length,
		model: id,
		status: "completed",
		output: [],
		service_tier: "default",
		usage: {
			input_tokens: 12000,
			output_tokens: 100,
			total_tokens: 12100,
			input_tokens_details: {
				cached_tokens: 4000,
				cache_write_tokens: 7000,
				cache_write_tokens_details: { ttl_30m_tokens: 7000 - long, ttl_12h_tokens: long },
			},
		},
	};
	const packet = { type: "response.completed", response };
	return new Response("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
};
async function open(sessionManager, enabled = true) {
	const config = {
		cacheKeeper: { modelData: enabled, keepWarmMinutes: 0, compactBeforeExpiry: false, compactAtPercent: 0 },
		cacheWarming: "off",
		retry: { enabled: false },
		compaction: { enabled: false },
		packages: [],
	};
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(config));
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	await modelRuntime.setRuntimeApiKey("openai", "sk-offline-test");
	const model = modelRuntime.getModel("openai", id);
	const later = (pi) =>
		pi.on("before_provider_request", ({ payload }) => {
			observed.push(payload.prompt_cache_options?.ttl);
			if (!enabled) return { ...payload, prompt_cache_options: { ttl: "12h" } };
			if (sent.length === 1) return { ...payload, prompt_cache_options: { ttl: "30m" } };
		});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Test.",
		disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
		extensionFactories: [createCacheKeeperExtension({ agentDir }), later],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model,
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager,
		tools: [],
		thinkingLevel: "off",
	});
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return session;
}
const fileEntries = (session) =>
	readFileSync(session.sessionManager.getSessionFile(), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
function check(session, turns) {
	const total = turns.reduce((sum, [, amount]) => sum + amount, 0);
	const usd = "$" + total.toFixed(3);
	const sessionManager = session.sessionManager;
	assert.deepEqual(errors, []);
	for (const entries of [fileEntries(session), sessionManager.getEntries()]) {
		assert.equal(entries.filter((e) => e.type === "usage").length, 0);
		const replies = entries
			.filter((e) => e.type === "message" && e.message.role === "assistant")
			.map((e) => e.message);
		assert.equal(replies.length, turns.length);
		for (const [responseId, cost] of turns) {
			const reply = replies.find((m) => m.responseId === responseId);
			assert.ok(reply, JSON.stringify(replies));
			assert.equal(reply.usage.input, 1000);
			assert.equal(reply.usage.cacheWrite, 7000);
			assert.equal(reply.usage.cost.cacheWrite, responseId === "resp_1" ? 0.14 : 0.07);
			assert.equal(reply.usage.cost.totalFromProvider, false);
			assert.ok(Math.abs(reply.usage.cost.total - cost) < 1e-10, JSON.stringify(reply.usage));
		}
		const byModel = getUsageCostBreakdown(entries);
		assert.equal(byModel.length, 1);
		assert.equal(byModel[0].key, "openai/" + id);
		assert.ok(Math.abs(byModel[0].cost - total) < 1e-10);
	}
	assert.ok(Math.abs(session.getSessionStats().cost - total) < 1e-10);
	const footer = new FooterComponent(session, {
		getGitBranch: () => null,
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
	});
	assert.ok(footer.render(300).join("").includes(usd));
	const parts = [];
	InteractiveMode.prototype.handleSessionCommand.call({
		session,
		sessionManager,
		settingsManager: session.settingsManager,
		chatContainer: { addChild: (component) => parts.push(...component.render(300)) },
		ui: { requestRender() {} },
	});
	assert.ok(parts.join("").includes(usd));
	console.log({ turns, total, rendered: usd });
}
const create = () => SessionManager.create(cwd, join(agentDir, "sessions"));
const s = await open(create());
const file = s.sessionManager.getSessionFile();
const turns = [["resp_1", 0.1536]];
await s.prompt("First");
assert.deepEqual(sent, ["12h"]);
check(s, turns);
await s.prompt("Second");
turns.push(["resp_2", 0.0836]);
assert.deepEqual(observed, ["12h", "12h"]);
assert.deepEqual(sent, ["12h", "30m"]);
check(s, turns);
await s.dispose();
const restored = await open(SessionManager.open(file));
check(restored, turns);
await restored.dispose();
const disabled = await open(create(), false);
await disabled.prompt("Control");
assert.deepEqual(sent, ["12h", "30m", "12h"]);
check(disabled, [["resp_3", 0.0836]]);
await disabled.dispose();
assert.equal(existsSync(join(agentDir, "models.json")), false);
console.log({ sent, observed });
