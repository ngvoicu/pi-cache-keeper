// Offline UI↔trigger parity and read-only verification for compact-before-expiry status across all 5 UI surfaces.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { ProvimuxBridgeClient } from "../bridge-client.ts";
import { CatalogSync } from "../catalog-sync.ts";
import { ClockView } from "../clock-view.ts";
import { registerCommands } from "../commands.ts";
import { compactBeforeExpiry } from "../compact-triggers.ts";
import { REFUSED } from "../dispatch.ts";
import { KeeperPinController } from "../keeper-pin.ts";
import { StatusNotes } from "../notes.ts";
import { PaidGate } from "../paid-gate.ts";
import { KeeperState } from "../profile-state.ts";
import { RouteReader } from "../route-reader.ts";
import { getProfileRuntime, resetProfileRuntime } from "../runtime.ts";
import { openSettingsMenu } from "../settings-ui.ts";
import { createFakeProvimuxBridge, storeForModels, writeStore } from "./data-fixture.ts";

const themeModule = await import(
	new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js", import.meta.url)
		.href
);
themeModule.initTheme("dark", false);

const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
const WITH_WRITE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 };
const HOUR = 3_600_000;

interface FixtureOptions {
	model?: {
		provider: string;
		id: string;
		api: string;
		promptCache?: { short?: number; long?: number };
		cost?: typeof WITH_WRITE;
	} | null;
	answer?: {
		cacheRead: number;
		cacheWrite: number;
		cacheWrite1h?: number;
		provider?: string;
		model?: string;
	} | null;
	contextTokens?: number | null;
	settings?: Record<string, unknown>;
	piAutoCompact?: boolean;
	registered?: { api?: string; streamSimple?: unknown };
	keepWarmActive?: boolean;
	stopped?: boolean;
	/** Served through a Provimux gateway (pi-provimux's bridge registered). */
	gateway?: boolean;
}

function createFixture(opts: FixtureOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pcc-expiry-ui-"));
	const model =
		opts.model === null
			? undefined
			: ({
					provider: "anthropic",
					id: "claude-opus-5-5",
					api: "anthropic-messages",
					promptCache: { short: 300, long: 3600 },
					contextWindow: 1_000_000,
					maxTokens: 64_000,
					cost: WITH_WRITE,
					...opts.model,
				} as unknown as Model<Api>);
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "long",
				compactBeforeExpiry: true,
				minContextTokens: 140_000,
				keepWarmMinutes: opts.keepWarmActive ? 120 : 0,
				modelData: true,
				...opts.settings,
			},
			...(opts.piAutoCompact === false ? { compaction: { enabled: false } } : {}),
		}),
	);
	if (model) writeStore(dir, storeForModels([model as never]));

	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void> | void>();
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const events = {
		on(channel: string, fn: (data: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => set.delete(fn);
		},
		emit(channel: string, data: unknown) {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(data);
		},
	};
	const pi = {
		on: () => {},
		registerEntryRenderer: () => {},
		events,
		registerCommand: (name: string, cmd: { handler: (args: string, ctx: ExtensionCommandContext) => void }) =>
			commands.set(name, cmd.handler),
		appendEntry: () => {},
		getThinkingLevel: () => "high",
	};

	const profile = getProfileRuntime(dir);
	const state = new KeeperState(pi as never, profile);
	state.interactive = true;
	const bridge = new ProvimuxBridgeClient({ pi: pi as never, profile });
	const host = opts.gateway ? createFakeProvimuxBridge(events, { agentDir: dir }) : undefined;
	if (host) bridge.register();
	const routes = new RouteReader(state, bridge);
	const keeperPin = new KeeperPinController(bridge, routes.answers.provenAnswerOf, profile.summaryAttempts);
	const gate = new PaidGate(state, routes, keeperPin);
	const clock = new ClockView(state, routes);
	const catalogSync = new CatalogSync(state, bridge, routes, clock.showData);
	const notes = new StatusNotes(state, routes, clock, gate);
	registerCommands({ pi: pi as never, state, bridge, routes, catalogSync, clock, gate, startTimer: () => {} });

	const now = Date.now();
	const answerAt = now - 60_000;
	const user = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: answerAt - 1_000 };
	const branch: SessionEntry[] = [];
	if (opts.answer !== null) {
		const usage = {
			input: 10,
			output: 20,
			cacheRead: 199_000,
			cacheWrite: 1_000,
			cacheWrite1h: 1_000,
			...opts.answer,
		};
		branch.push(
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date(answerAt - 1_000).toISOString(),
				message: user,
			} as never,
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date(answerAt).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hello" }],
					timestamp: answerAt,
					stopReason: "stop",
					provider: opts.answer?.provider ?? model?.provider ?? "anthropic",
					model: opts.answer?.model ?? model?.id ?? "claude-opus-5-5",
					usage,
				},
			} as never,
		);
	}

	if (model && opts.answer !== null) {
		state.captured = {
			model,
			at: answerAt,
			tier: "long",
			transcript: [user as never],
			payload: {
				model: model.id,
				max_tokens: 64_000,
				messages: [{ role: "user", content: "hi" }],
				cache_control: { type: "ephemeral", ttl: "1h" },
			},
		};
	}

	if (model && (opts.keepWarmActive || opts.stopped)) {
		const key = `${model.provider}/${model.id}`;
		state.period = {
			since: answerAt,
			seen: undefined,
			idleSince: answerAt,
			onAtStart: Boolean(opts.keepWarmActive),
			taken: Boolean(opts.keepWarmActive),
			model: key,
			answeredAt: answerAt,
			warm: { phase: "waiting" },
			spending: { refreshes: 0, written: 0, spent: 0, unknown: false },
			...(opts.keepWarmActive
				? {
						fixed: { model: key, requested: "long" as const },
						budget: {
							refreshLimit: 11,
							writeLimit: 20_000,
							missCost: 1.2,
							refreshCost: 0.06,
							priced: true,
							readPriceUnknown: false,
						},
					}
				: {}),
			...(opts.stopped ? { stopped: { id: "s-1", at: now } } : {}),
		} as never;
	}

	const notices: string[] = [];
	let compacts = 0;
	const tokens =
		opts.contextTokens === null
			? undefined
			: opts.contextTokens !== undefined
				? opts.contextTokens
				: opts.answer === null
					? 0
					: 200_000;
	const theme = {
		fg: (_tone: string, text: string) => text,
		bg: (_t: string, text: string) => text,
		bold: (t: string) => t,
	};
	let renderedMenu = "";
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => (tokens === undefined ? undefined : { tokens }),
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "ui-parity-session",
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			isUsingOAuth: () => false,
			getProvider: () => undefined,
			getRegisteredProviderConfig: () => opts.registered,
			getAvailable: () => (model ? [model] : []),
		},
		compact: () => {
			compacts++;
		},
		ui: {
			theme,
			setStatus: () => {},
			notify: (text: string) => notices.push(text),
			custom: async (
				build: (
					tui: unknown,
					t: unknown,
					kb: unknown,
					done: () => void,
				) => { render: (w: number) => string[]; handleInput: (d: string) => void },
			) => {
				let finish = () => {};
				const done = new Promise<void>((resolve) => (finish = resolve));
				const component = build({ requestRender() {} }, theme, null, finish);
				// Move down to "Compact before the cache expires" (row index 3: Editing -> Compact when -> Or once -> Compact before).
				for (let i = 0; i < 3; i++) component.handleInput("\x1b[B");
				renderedMenu = component.render(400).map(plain).join("\n");
				component.handleInput("\x1b");
				await done;
			},
		},
	} as unknown as ExtensionCommandContext;

	const runCommand = async (name: string) => {
		notices.length = 0;
		await commands.get(name)?.("", ctx);
		return notices.join("\n");
	};
	const readSettingsDescription = async () => {
		renderedMenu = "";
		await openSettingsMenu(ctx, { pi: pi as never, state, bridge, catalogSync, clock, notes, startTimer: () => {} });
		return renderedMenu;
	};
	const trigger = () => {
		const view = clock.look(ctx);
		const result = compactBeforeExpiry({ state, routes, gate, clock }, ctx, 15_000, answerAt + HOUR, view, new Set());
		return { result, compacts, view };
	};
	const cleanup = () => {
		host?.dispose();
		bridge.dispose();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	};
	return { dir, state, routes, gate, clock, notes, ctx, runCommand, readSettingsDescription, trigger, cleanup };
}

test("UI↔trigger parity: wherever expiryState is blocked/waiting (unmet prerequisite) or off, compactBeforeExpiry skips; wherever it dispatches, expiryState is available", (t) => {
	const cases: {
		name: string;
		opts: FixtureOptions;
		expectedKind: "off" | "blocked" | "waiting" | "available";
		expectedTrigger: "compacting" | "skipped";
	}[] = [
		{
			name: "Anthropic 1h confirmed write, >= 140k context",
			opts: {},
			expectedKind: "available",
			expectedTrigger: "compacting",
		},
		{
			name: "Anthropic 1h confirmed write, 80k context (< 140k)",
			opts: { contextTokens: 80_000 },
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "Anthropic 1h confirmed write, unknown context size",
			opts: { contextTokens: null },
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "Anthropic before Turn 1",
			opts: { answer: null },
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "Anthropic pure-read turn (cacheWrite 0)",
			opts: { answer: { cacheRead: 200_000, cacheWrite: 0, cacheWrite1h: 0 } },
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "Direct Codex before Turn 1",
			opts: {
				model: {
					provider: "openai-codex",
					id: "gpt-6.2-sol",
					api: "openai-codex-responses",
					promptCache: { short: 1800, long: 1800 },
				},
				answer: null,
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "Direct Codex after answer",
			opts: {
				model: {
					provider: "openai-codex",
					id: "gpt-6.2-sol",
					api: "openai-codex-responses",
					promptCache: { short: 1800, long: 1800 },
				},
				answer: { cacheRead: 199_000, cacheWrite: 1_000 },
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "Provimux Codex before Turn 1 (with custom provider stream handler)",
			opts: {
				model: {
					provider: "provimux",
					id: "gpt-6.2-sol",
					api: "provimux-codex-responses",
					promptCache: { short: 1800, long: 1800 },
				},
				answer: null,
				registered: { api: "provimux-codex-responses", streamSimple: () => undefined },
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "Provimux Codex after answer",
			opts: {
				model: {
					provider: "provimux",
					id: "gpt-6.2-sol",
					api: "provimux-codex-responses",
					promptCache: { short: 1800, long: 1800 },
				},
				answer: { cacheRead: 199_000, cacheWrite: 1_000 },
				registered: { api: "provimux-codex-responses", streamSimple: () => undefined },
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "Custom extension stream handler on a FETCH_APIS model",
			opts: {
				registered: { api: "anthropic-messages", streamSimple: () => undefined },
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "OpenAI Responses before Turn 1",
			opts: {
				model: {
					provider: "openai",
					id: "gpt-6.2-sol",
					api: "openai-responses",
					promptCache: { short: 1800, long: 43200 },
				},
				answer: null,
			},
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "OpenAI Responses after answer (no write split)",
			opts: {
				model: {
					provider: "openai",
					id: "gpt-6.2-sol",
					api: "openai-responses",
					promptCache: { short: 1800, long: 43200 },
				},
				answer: { cacheRead: 199_000, cacheWrite: 1_000, cacheWrite1h: undefined },
			},
			expectedKind: "waiting",
			expectedTrigger: "skipped",
		},
		{
			name: "pi-claude-bridge",
			opts: {
				model: {
					provider: "claude-bridge",
					id: "claude-opus-5-5",
					api: "claude-bridge",
					promptCache: { short: 3600, long: 3600 },
				},
			},
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "No model selected",
			opts: { model: null, answer: null },
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "modelData off",
			opts: { settings: { modelData: false } },
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "Pi auto-compaction off",
			opts: { piAutoCompact: false },
			expectedKind: "blocked",
			expectedTrigger: "skipped",
		},
		{
			name: "compactBeforeExpiry preference off",
			opts: { settings: { compactBeforeExpiry: false } },
			expectedKind: "off",
			expectedTrigger: "skipped",
		},
	];

	for (const c of cases) {
		const f = createFixture(c.opts);
		t.after(f.cleanup);
		const view = f.clock.look(f.ctx);
		const uiState = f.notes.expiryState(f.ctx, view);
		assert.equal(uiState.kind, c.expectedKind, `${c.name}: expiryState.kind`);
		const { result, compacts } = f.trigger();
		assert.equal(result, c.expectedTrigger, `${c.name}: compactBeforeExpiry()`);
		if (
			uiState.kind === "blocked" ||
			uiState.kind === "off" ||
			(uiState.kind === "waiting" && uiState.cause !== "keep-warm")
		) {
			assert.equal(result, "skipped", `${c.name}: blocked/waiting UI must skip`);
			assert.equal(compacts, 0, `${c.name}: zero compactions`);
		}
		if (result === "compacting") {
			assert.equal(uiState.kind, "available", `${c.name}: dispatching trigger must report available in UI`);
			assert.equal(compacts, 1, `${c.name}: dispatched once`);
		}
	}
});

test("all 5 UI surfaces separate saved preference from live route status cleanly (no doubled clauses)", async (t) => {
	// 1. Anthropic 1h armed (all 5 surfaces)
	{
		const f = createFixture({ stopped: true });
		t.after(f.cleanup);
		const menu = await f.readSettingsDescription();
		assert.match(menu, /on Anthropic Messages it wrote its whole cache in that lifetime/);
		assert.match(
			menu,
			/Now on anthropic\/claude-opus-5-5: armed from 140k tokens \(context size, price gate and expiry are checked at send\)\./,
		);
		const status = await f.runCommand("cache-keeper");
		assert.match(
			status,
			/\ncompact before expiry: on, from 140k tokens of context \(armed on anthropic\/claude-opus-5-5; context size, price gate and expiry are checked at send\): in the last 20 s /,
		);
		assert.match(status, /\nstopped: .*; compacting before expiry still runs\n/);
		const stopReply = await f.runCommand("cache-keeper-stop");
		assert.match(
			stopReply,
			/\nCompacting before the cache expires still runs where it is on and the last answer confirms the cache \(compactBeforeExpiry\); it starts no warming again\.$/,
		);
		assert.match(
			f.notes.settingsListing(f.ctx),
			/\ncompactBeforeExpiry: true \[default\] · minContextTokens: 140000 \[default\] \(armed on anthropic\/claude-opus-5-5 from 140k tokens; context size, price gate and expiry are checked at send\)\n/,
		);
	}

	// 2. Anthropic pre-turn & small context (waiting)
	{
		const f = createFixture({ answer: null, stopped: true });
		t.after(f.cleanup);
		assert.match(
			await f.readSettingsDescription(),
			/Now on anthropic\/claude-opus-5-5: waiting — no answer of this model since the last compaction\./,
		);
		const status = await f.runCommand("cache-keeper");
		assert.match(
			status,
			/\ncompact before expiry: on, from 140k tokens of context; waiting on anthropic\/claude-opus-5-5: no answer of this model since the last compaction\n/,
		);
		assert.doesNotMatch(
			status.split("\n").find((l) => l.startsWith("stopped:"))!,
			/compacting before expiry still runs/,
		);
		assert.match(
			await f.runCommand("cache-keeper-stop"),
			/Not on this window's current cache \(anthropic\/claude-opus-5-5\): no answer of this model since the last compaction\.$/,
		);
		assert.match(
			f.notes.settingsListing(f.ctx),
			/compactBeforeExpiry: true \[default\] · minContextTokens: 140000 \[default\] \(waiting on anthropic\/claude-opus-5-5: no answer of this model since the last compaction\)/,
		);
	}
	{
		const f = createFixture({ contextTokens: 80_000, stopped: true });
		t.after(f.cleanup);
		assert.match(
			await f.readSettingsDescription(),
			/Now on anthropic\/claude-opus-5-5: waiting — the context holds 80k tokens, under minContextTokens \(140k\)\./,
		);
		const status = await f.runCommand("cache-keeper");
		assert.match(
			status,
			/\ncompact before expiry: on, from 140k tokens of context; waiting on anthropic\/claude-opus-5-5: the context holds 80k tokens, under minContextTokens \(140k\) — nothing is compacted before this cache expires\n/,
		);
		assert.doesNotMatch(
			status.split("\n").find((l) => l.startsWith("stopped:"))!,
			/compacting before expiry still runs/,
		);
	}

	// 3. Anthropic active keep-warm -> waiting, then /cache-keeper-stop -> armed
	{
		const f = createFixture({ keepWarmActive: true });
		t.after(f.cleanup);
		const before = f.notes.expiryState(f.ctx);
		assert.equal(before.kind, "waiting");
		assert.equal(before.cause, "keep-warm");
		assert.match(
			await f.runCommand("cache-keeper"),
			/waiting on anthropic\/claude-opus-5-5: keep-warm is still keeping this cache warm/,
		);
		await f.runCommand("cache-keeper-stop");
		const after = f.notes.expiryState(f.ctx);
		assert.equal(after.kind, "available");
		assert.match(await f.runCommand("cache-keeper"), /\nstopped: .*; compacting before expiry still runs/);
	}

	// 3. Direct Codex, Provimux Codex through a stream handler no Provimux bridge vouches for (another extension's) and
	// Provimux OpenAI Responses (no send-time pin): blocked even before Turn 1 across all 5 surfaces, zero doubled "so
	// this extension"
	// As a pattern; the menu wraps a long description at any space.
	const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+");
	for (const route of [
		{
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			api: "openai-codex-responses",
			blocker:
				"its requests (openai-codex-responses) go over a WebSocket, which the gate can't check at the moment they are sent, and whether a summary sent over HTTP reads the cache a WebSocket turn wrote is unmeasured",
		},
		{
			provider: "provimux",
			id: "gpt-6.2-sol",
			api: "provimux-codex-responses",
			registered: { api: "provimux-codex-responses", streamSimple: () => undefined },
			blocker:
				"an extension registered this model's provider with a stream handler of its own for its API, so the request may not go through the transport this extension checks at its send",
		},
		{
			provider: "provimux",
			id: "gpt-6.2-sol",
			api: "openai-responses",
			gateway: true,
			blocker:
				"Provimux has no send-time pin for openai-responses requests, so a change of account or cache rewrite in the gateway since Pi started would reach a summary unseen",
		},
	]) {
		const f = createFixture({
			model: { provider: route.provider, id: route.id, api: route.api, promptCache: { short: 1800, long: 1800 } },
			answer: null,
			registered: route.registered,
			stopped: true,
			gateway: route.gateway,
		});
		t.after(f.cleanup);
		const key = `${route.provider}/${route.id}`;
		const menu = await f.readSettingsDescription();
		assert.match(menu, new RegExp(`Now on ${key}: blocked — ${escaped(route.blocker)}\\.`));
		const status = await f.runCommand("cache-keeper");
		const line = status.split("\n").find((l) => l.startsWith("compact before expiry:"))!;
		assert.equal(
			line,
			`compact before expiry: on, but not on ${key}: ${route.blocker}${route.blocker.includes(", so ") ? ";" : ", so"} this extension does not compact before the cache expires here`,
		);
		// The line adds one clause of its own to the blocker's words (the registered handler's names the transport).
		const own = (text: string) => text.split("this extension").length - 1;
		assert.equal(own(line) - own(route.blocker), 1, "no doubled 'this extension' clause");
		const stoppedLine = status.split("\n").find((l) => l.startsWith("stopped:"))!;
		assert.doesNotMatch(stoppedLine, /compacting before expiry still runs/, "never claim it runs on Codex");
		const stopReply = await f.runCommand("cache-keeper-stop");
		assert.match(
			stopReply,
			new RegExp(
				`Compacting before the cache expires still runs in other windows where it is on and the last answer confirms the cache \\(compactBeforeExpiry\\); it starts no warming again\\. Not in this window \\(${key}\\): ${escaped(route.blocker)}\\.$`,
			),
		);
		assert.match(
			f.notes.settingsListing(f.ctx),
			new RegExp(
				`compactBeforeExpiry: true \\[default\\] · minContextTokens: 140000 \\[default\\] \\(blocked on ${key}: ${escaped(route.blocker)}\\)`,
			),
		);
	}

	// 4. OpenAI Responses after an answer whose request is not known: the use rule waits; stopped line omits "still runs"
	{
		const f = createFixture({
			model: {
				provider: "openai",
				id: "gpt-6.2-sol",
				api: "openai-responses",
				promptCache: { short: 1800, long: 43200 },
			},
			answer: { cacheRead: 199_000, cacheWrite: 1_000, cacheWrite1h: undefined },
			stopped: true,
		});
		t.after(f.cleanup);
		const menu = await f.readSettingsDescription();
		assert.match(
			menu,
			/Now on openai\/gpt-6\.2-sol: waiting — no answer of this model used the prompt cache since the session started or compacted, or since the model or branch changed, so which cache is alive is not known\./,
		);
		const status = await f.runCommand("cache-keeper");
		assert.match(
			status,
			/\ncompact before expiry: on, from 140k tokens of context; waiting on openai\/gpt-6\.2-sol: no answer of this model used the prompt cache since the session started or compacted, or since the model or branch changed, so which cache is alive is not known — nothing is compacted before this cache expires\n/,
		);
		const stoppedLine = status.split("\n").find((l) => l.startsWith("stopped:"))!;
		assert.doesNotMatch(stoppedLine, /compacting before expiry still runs/);
		const stopReply = await f.runCommand("cache-keeper-stop");
		assert.match(
			stopReply,
			/Not on this window's current cache \(openai\/gpt-6\.2-sol\): no answer of this model used the prompt cache since the session started or compacted, or since the model or branch changed, so which cache is alive is not known\.$/,
		);
	}

	// 5. Custom provider stream handler on FETCH_APIS route: no doubled ", so "
	{
		const f = createFixture({ registered: { api: "anthropic-messages", streamSimple: () => undefined } });
		t.after(f.cleanup);
		const line = (await f.runCommand("cache-keeper"))
			.split("\n")
			.find((l) => l.startsWith("compact before expiry:"))!;
		assert.equal(
			line,
			`compact before expiry: on, but not on anthropic/claude-opus-5-5: ${REFUSED.registeredHandler}; this extension does not compact before the cache expires here`,
		);
	}
});

test("UI status helpers are strictly read-only: never mutate state.paidHalted or state.modelDataSeenOff", async (t) => {
	const f = createFixture({ registered: { api: "anthropic-messages", streamSimple: () => undefined } });
	t.after(f.cleanup);
	// Flip modelData off on disk without calling state.modelDataOn(): read-only helpers must report blocked without latching modelDataSeenOff or paidHalted.
	writeFileSync(
		join(f.dir, "settings.json"),
		JSON.stringify({
			cacheKeeper: {
				cacheRetention: "long",
				compactBeforeExpiry: true,
				minContextTokens: 140_000,
				modelData: false,
			},
		}),
	);
	assert.equal(f.state.paidHalted, undefined);
	assert.equal(f.state.modelDataSeenOff, false);

	const state = f.notes.expiryState(f.ctx);
	assert.equal(state.kind, "blocked");
	assert.equal(state.scope, "setting");
	f.notes.expiryNote(f.ctx);
	f.notes.expiryNow(f.ctx);
	f.notes.expirySummary(f.ctx);
	f.notes.stopNote(f.ctx);
	f.notes.stopExpiryLine(f.ctx);
	f.notes.settingsListing(f.ctx);
	await f.readSettingsDescription();
	await f.runCommand("cache-keeper");
	await f.runCommand("cache-keeper-stop");

	assert.equal(f.state.paidHalted, undefined, "UI helpers must never call gate.quoteFor or set state.paidHalted");
	assert.equal(f.state.modelDataSeenOff, false, "UI helpers must never latch state.modelDataSeenOff");
});
