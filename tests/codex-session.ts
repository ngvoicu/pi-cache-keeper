// The harness of the direct Codex session tests: Pi's real session, model runtime and Codex adapter with this extension
// loaded, a made-up ChatGPT login, and Codex's two transports answered in memory. A turn leaves over whichever one Pi
// chooses. Nothing else reaches a network, and the clock is mocked. Not a test file itself.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loginToken } from "./codex-login.ts";
import { store, summary, writeStore } from "./data-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pck-codex-session-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_CACHE_RETENTION;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Body = Record<string, Any>;

const { resetProcessModelData } = await import("./data-fixture.ts");
const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
const { decodeCodexBody } = await import("../src/codex-sse.ts");
const base = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/", import.meta.url);
const load = async (path: string): Promise<Any> => import(new URL(path, base).href);
const services = await load("agent-session-services.js");
const sessions = await load("session-manager.js");

export const MODEL = "gpt-6-astra";
export const LIFETIME_S = 1200;
const START = 100_000_000;
const CONTEXT_TOKENS = 150_000;

/** One complete Codex answer, as both transports stream it. */
export function answerEvents(id: string, text: string, ending: "response.completed" | "response.done"): Body[] {
	const item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			item_id: item.id,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text, annotations: [] }] },
		},
		{
			type: ending,
			response: {
				id,
				status: "completed",
				usage: {
					input_tokens: CONTEXT_TOKENS,
					output_tokens: 10,
					total_tokens: CONTEXT_TOKENS + 10,
					input_tokens_details: { cached_tokens: CONTEXT_TOKENS - 1_000, cache_write_tokens: 1_000 },
				},
			},
		},
	];
}

/** Codex in memory: what arrived over each transport, and how it answers. */
export class Backend {
	/** Each WebSocket opened, with the headers of its handshake. */
	readonly sockets: { url: string; headers: Record<string, string> }[] = [];
	/** Each request that arrived over a WebSocket. */
	readonly frames: Body[] = [];
	/** Each request that arrived over HTTP. */
	readonly posts: { url: string; headers: Headers; redirect: unknown; body: Body; at: number }[] = [];
	/** Every WebSocket fails to open. */
	refuseSockets = false;
	/** Answers an HTTP request instead of `answerEvents`. */
	onPost: (() => Response | Promise<Response>) | undefined;
	private answers = 0;

	private events(ending: "response.completed" | "response.done" = "response.completed"): Body[] {
		return answerEvents(`resp_${++this.answers}`, "Done.", ending);
	}

	/** An HTTP answer that ends in `ending`. */
	sse(ending: "response.completed" | "response.done" = "response.completed"): Response {
		const text = this.events(ending).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		return new Response(text.join(""), { headers: { "content-type": "text/event-stream" } });
	}

	readonly fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.endsWith("/codex/responses")) throw new Error(`no network in tests: ${url}`);
		const headers = new Headers(init?.headers);
		const body = decodeCodexBody(init?.body, headers.get("content-encoding"));
		assert.ok(body, "a Codex request carries a JSON body");
		this.posts.push({ url, headers, redirect: init?.redirect, body, at: Date.now() });
		return (await this.onPost?.()) ?? this.sse();
	};

	/** The `WebSocket` Pi's adapter opens. */
	socketClass(): typeof WebSocket {
		const backend = this;
		class Socket {
			readyState = 0;
			readonly listeners = new Map<string, Set<(event: unknown) => void>>();
			constructor(url: string, options: { headers: Record<string, string> }) {
				backend.sockets.push({ url, headers: options.headers });
				setImmediate(() => {
					if (backend.refuseSockets) return this.emit("error", { message: "connection refused" });
					this.readyState = 1;
					this.emit("open", {});
				});
			}
			emit(type: string, event: unknown) {
				for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
			}
			addEventListener(type: string, listener: (event: unknown) => void) {
				this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
			}
			removeEventListener(type: string, listener: (event: unknown) => void) {
				this.listeners.get(type)?.delete(listener);
			}
			send(data: string) {
				backend.frames.push(JSON.parse(data));
				const events = backend.events();
				setImmediate(() => {
					for (const event of events) this.emit("message", { data: JSON.stringify(event) });
				});
			}
			close() {
				this.readyState = 3;
			}
		}
		return Socket as unknown as typeof WebSocket;
	}
}

export interface CodexWindow {
	readonly codex: Backend;
	readonly session: Any;
	/** Sends one message and waits for its answer. */
	turn: (text: string) => Promise<void>;
	/** Lets `seconds` pass while Pi is idle. */
	idle: (seconds: number) => Promise<void>;
	/** Signs in as `account`; `serial` tells two tokens of one account apart. */
	signIn: (account: string, serial?: number) => Promise<void>;
	/** /cache-keeper's text. */
	status: () => Promise<string>;
	/** The session's latest compaction, and whether this extension wrote its summary. */
	compaction: () => { fromHook?: boolean } | undefined;
}

export interface CodexSessionOptions {
	/** Pi's `transport` setting; Pi's default where omitted. */
	transport?: string;
	/** This extension's settings. */
	keeper: Record<string, unknown>;
	/** Overrides of the built-in provider in models.json. */
	provider?: Record<string, unknown>;
	/** Source of an extension loaded before this one. */
	before?: string;
	/** An extension loaded after this one. */
	after?: (pi: ExtensionAPI) => void;
}

const turnLoop = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Runs `scenario` in a fresh Pi session on direct Codex. */
export async function withCodexSession(o: CodexSessionOptions, scenario: (w: CodexWindow) => Promise<void>) {
	const agentDir = mkdtempSync(join(dir, "agent-"));
	const cwd = join(agentDir, "project");
	mkdirSync(cwd);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const settingsPath = join(agentDir, "settings.json");
	const settings = JSON.stringify({
		cacheKeeper: { compactAtPercent: 0, minContextTokens: 100_000, ...o.keeper },
		compaction: { enabled: true, keepRecentTokens: 1 },
		retry: { enabled: false },
		packages: [],
		...(o.transport ? { transport: o.transport } : {}),
	});
	writeFileSync(settingsPath, settings);
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: o.provider ? { "openai-codex": o.provider } : {} }));
	const reading = summary(`openai-codex/${MODEL}`, {
		window: 272_000,
		maxOutput: 128_000,
		short: LIFETIME_S,
		apis: ["responses"],
		access: "subscription",
		billing: "per_use",
		retention: null,
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
	});
	resetProcessModelData();
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START });
	writeStore(agentDir, store([reading], { generatedAt: "1970-01-01T00:00:00.000Z" }));

	const codex = new Backend();
	const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
	globalThis.fetch = codex.fetch as typeof fetch;
	globalThis.WebSocket = codex.socketClass();
	const credentials = new InMemoryCredentialStore();
	const signIn = async (account: string, serial = 1) => {
		await credentials.modify("openai-codex", async () => ({
			type: "oauth",
			access: loginToken(account, serial),
			refresh: "refresh-fixture",
			expires: START + 30 * 24 * 3_600_000,
		}));
	};
	await signIn("acct-first");
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath });
	const extensionPaths = [new URL("../index.ts", import.meta.url).pathname];
	if (o.before) {
		extensionPaths.unshift(join(agentDir, "before.ts"));
		writeFileSync(extensionPaths[0]!, o.before);
	}
	const made = await services.createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntime,
		resourceLoaderOptions: {
			additionalExtensionPaths: extensionPaths,
			extensionFactories: o.after ? [o.after] : [],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
			systemPrompt: "Review code.",
		},
	});
	const { session } = await services.createAgentSessionFromServices({
		services: made,
		sessionManager: sessions.SessionManager.inMemory(cwd),
		model: modelRuntime.getModel("openai-codex", MODEL),
		thinkingLevel: "medium",
	});
	const notes: string[] = [];
	const errors: unknown[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			...session.extensionRunner.getUIContext(),
			theme: { fg: (_tone: string, text: string) => text, bg: (_t: string, x: string) => x, bold: (x: string) => x },
			notify: (text: string) => notes.push(text),
			setStatus: () => {},
		},
		onError: (error: unknown) => errors.push(error),
	});
	try {
		await scenario({
			codex,
			session,
			turn: async (text) => {
				// Two answers never share a millisecond, as Keeper tells them apart by it.
				mock.timers.tick(1_000);
				await session.prompt(text);
				await turnLoop();
				assert.equal(session.messages.at(-1)?.stopReason, "stop", session.messages.at(-1)?.errorMessage);
			},
			idle: async (seconds) => {
				for (let passed = 0; passed < seconds; passed += 5) {
					mock.timers.tick(5_000);
					await turnLoop();
				}
			},
			signIn,
			status: async () => {
				notes.length = 0;
				const runner = session.extensionRunner;
				await runner.getCommand("cache-keeper").handler("", runner.createCommandContext());
				return notes.join("\n");
			},
			compaction: () => session.sessionManager.getBranch().findLast((entry: Any) => entry.type === "compaction"),
		});
		assert.deepEqual(errors, [], "no extension handler failed");
		assert.equal(readFileSync(settingsPath, "utf8"), settings, "the user's settings are unchanged");
	} finally {
		session.dispose();
		await modelRuntime.dispose();
		mock.timers.reset();
		Object.assign(globalThis, real);
	}
}
