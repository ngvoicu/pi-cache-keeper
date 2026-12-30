// Direct Codex on explicit `transport: "sse"`, the whole extension over a mock runtime and fetch: keep-warm refresh
// (forced SSE, maxRetries: 0, redirect: "error"), cached /compact and compact before expiry after a proven turn, and
// none of them after a turn whose receipt does not match.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { Payload } from "../src/cached-request.ts";
import { CODEX_REFUSED, CODEX_SSE_URL, decodeCodexBody } from "../src/codex-sse.ts";
import { createCacheKeeperExtension, resetProfileRuntime } from "../index.ts";
import { assistantMsg, codexHeaders, codexModel, terminalEvent } from "./codex-login.ts";
import { store, summary, writeStore } from "./data-fixture.ts";

test("Direct Codex explicit SSE enables keep-warm, /compact, and compact-before-expiry end-to-end with real zstd mock fetch, then an unverified turn invalidates them", async (t) => {
	mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
	const dir = mkdtempSync(join(tmpdir(), "pck-codex-e2e-"));
	const settingsFile = join(dir, "settings.json");
	const writeCfg = (keepWarmMinutes: number, compactBeforeExpiry: boolean) =>
		writeFileSync(
			settingsFile,
			JSON.stringify({
				cacheKeeper: { keepWarmMinutes, compactBeforeExpiry, minContextTokens: 100_000, modelData: true },
			}),
		);
	writeCfg(120, false);

	const model = codexModel();
	// Give complete per_use rates so keep-warm can budget refreshes cleanly.
	const pricedReading = summary("openai-codex/gpt-6-astra", {
		window: 200_000,
		maxOutput: 16_384,
		short: 1200,
		apis: ["responses"],
		access: "subscription",
		billing: "per_use",
		retention: null,
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
	});
	writeStore(dir, store([pricedReading], { generatedAt: "1970-01-01T00:00:00.000Z" }));

	const realFetch = globalThis.fetch;
	const fetchCalls: Array<{ url: string; redirect: unknown; body: Payload }> = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const encoding = new Headers(init?.headers).get("content-encoding");
		const decoded = decodeCodexBody(init?.body, encoding);
		assert.ok(decoded, "outgoing Codex SSE body decoded");
		fetchCalls.push({ url, redirect: init?.redirect, body: decoded });
		return new Response("data: {}\n\n", { status: 200 });
	}) as typeof fetch;

	t.after(() => {
		globalThis.fetch = realFetch;
		mock.timers.reset();
		resetProfileRuntime(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	const sessionId = "codex-e2e-session";
	const clamped = sessionId;
	const userMsg = {
		role: "user",
		content: [{ type: "text", text: "Check cache_control schema" }],
		timestamp: 999_000,
	};
	const basePayload: Payload = {
		model: "gpt-6-astra",
		store: false,
		stream: true,
		prompt_cache_key: sessionId,
		max_output_tokens: 4096,
		tools: [
			{
				type: "function",
				name: "cfg",
				parameters: { type: "object", properties: { cache_control: { type: "string" } } },
			},
		],
		input: [{ role: "user", content: "Check cache_control schema" }],
	};
	const branch: unknown[] = [
		{ type: "message", id: "u1", parentId: null, timestamp: new Date(999_000).toISOString(), message: userMsg },
	];
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const keeperCalls: Array<{ transport: unknown; maxRetries: unknown; maxTokens: unknown }> = [];
	let seqId = 1;
	const runtime = {
		streamSimple: (_m: unknown, _c: unknown, opts: Record<string, unknown>) => {
			const respId = `resp-${seqId++}`;
			const isKeeper = opts.maxTokens === 1 || (opts.onPayload && opts.maxTokens !== 4096);
			if (isKeeper)
				keeperCalls.push({ transport: opts.transport, maxRetries: opts.maxRetries, maxTokens: opts.maxTokens });
			const result = (async () => {
				const raw =
					opts.maxTokens === 1
						? { ...basePayload, max_output_tokens: 16 }
						: isKeeper
							? {
									...basePayload,
									max_output_tokens: opts.maxTokens,
									input: [...(basePayload.input as unknown[]), { role: "user", content: "Summarize" }],
								}
							: basePayload;
				const next = (await (opts.onPayload as (p: unknown, m: unknown) => Promise<unknown>)?.(raw, model)) ?? raw;
				const wire = new Uint8Array(zstdCompressSync(JSON.stringify(next)));
				await ((opts.fetch as typeof fetch) ?? globalThis.fetch)(CODEX_SSE_URL, {
					method: "POST",
					headers: codexHeaders("acct-codex-1", clamped, { "content-encoding": "zstd" }),
					body: wire,
				});
				const usage = { input: 150_000, cached: 149_000, write: 1_000, output: 10 };
				await (opts.onProviderStreamEvent as (e: unknown, m: unknown) => Promise<void>)?.(
					terminalEvent(respId, usage),
					model,
				);
				return assistantMsg(
					respId,
					{ input: 0, cached: 149_000, write: 1_000, output: 10 },
					{
						timestamp: Date.now(),
						content: [{ type: "text", text: "Summary text" }],
					},
				);
			})();
			return { result: () => result };
		},
	};
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const notices: string[] = [];
	const ctx = {
		hasUI: true,
		cwd: dir,
		model,
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => false,
		getContextUsage: () => ({ tokens: 150_000 }),
		compact: (opts: { onComplete?: () => void }) => {
			void Promise.resolve(
				handlers.get("session_before_compact")?.(
					{
						reason: "threshold",
						signal: new AbortController().signal,
						branchEntries: [...branch],
						preparation: {
							tokensBefore: 150_000,
							firstKeptEntryId: "u1",
							messagesToSummarize: [userMsg],
							turnPrefixMessages: [],
							isSplitTurn: false,
							fileOps: { read: new Set(), written: new Set(), edited: new Set() },
							settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
						},
					},
					ctx,
				),
			).then(() => opts.onComplete?.());
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
		},
		ui: {
			theme: { fg: (_t: string, s: string) => s },
			setStatus: () => {},
			notify: (text: string) => notices.push(text),
		},
		modelRegistry: {
			runtime,
			streamSimple: runtime.streamSimple,
			getAvailable: () => [model],
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	};
	createCacheKeeperExtension({ agentDir: dir })({
		events: { on: () => () => {}, emit: () => {} },
		on: (ev: string, fn: (...args: unknown[]) => unknown) => handlers.set(ev, fn),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, command.handler),
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "off",
	} as never);

	const nextCompaction = async () => {
		const before = fetchCalls.length;
		await commands.get("cache-keeper")!("", ctx);
		assert.equal(fetchCalls.length, before, "preview sends nothing");
		return (
			notices
				.at(-1)
				?.split("\n")
				.find((line) => line.startsWith("next compaction: ")) ?? ""
		);
	};

	const runOrdinaryTurn = async (transport?: string, verified = true) => {
		handlers.get("context_with_system")?.({ messages: [userMsg] }, ctx);
		const msg = await runtime
			.streamSimple(
				model,
				{ messages: [userMsg] },
				{
					sessionId,
					...(transport ? { transport } : {}),
					maxTokens: 4096,
					onPayload: (p: unknown) => {
						handlers.get("before_provider_request")?.({ payload: p }, ctx);
						return p;
					},
				},
			)
			.result();
		if (!verified) msg.responseId = "different-receipt";
		handlers.get("message_end")?.({ message: msg }, ctx);
		branch.push({
			type: "message",
			id: `a-${seqId}`,
			parentId: "u1",
			timestamp: new Date(msg.timestamp).toISOString(),
			message: msg,
		});
	};

	const flush = async () => {
		for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
	};

	handlers.get("session_start")?.({}, ctx);
	await runOrdinaryTurn("sse");
	handlers.get("agent_settled")?.({}, ctx);
	await t.test("/cache-keeper previews a cached compaction after proven direct Codex SSE", async () => {
		assert.match(await nextCompaction(), /^next compaction: from the cache, as far as can be told now/);
	});
	// 1. Keep-warm owns the proven explicit SSE period (stops Pi's warmer) and sends 1 forced-SSE refresh at 1140s.
	assert.deepEqual(handlers.get("cache_warming_decision")?.({ action: "warm" }, ctx), { action: "stop" });
	for (let elapsed = 0; elapsed < 1_160_000; elapsed += 10_000) {
		mock.timers.tick(10_000);
		await flush();
	}
	assert.equal(keeperCalls.length, 1, "keep-warm sent 1 refresh");
	assert.deepEqual(keeperCalls[0], { transport: "sse", maxRetries: 0, maxTokens: 1 });
	assert.equal(fetchCalls.at(-1)?.redirect, "error");
	assert.equal(fetchCalls.at(-1)?.body.max_output_tokens, 16);

	// 2. Manual /compact uses forced-SSE cached summary path with redirect: "error".
	const manualCompact = async () =>
		(await handlers.get("session_before_compact")?.(
			{
				reason: "manual",
				signal: new AbortController().signal,
				branchEntries: [...branch],
				preparation: {
					tokensBefore: 150_000,
					firstKeptEntryId: "u1",
					messagesToSummarize: [userMsg],
					turnPrefixMessages: [],
					isSplitTurn: false,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
				},
			},
			ctx,
		)) as { compaction?: { summary: string } } | undefined;
	const compactRes = await manualCompact();
	assert.equal(compactRes?.compaction?.summary, "Summary text");
	assert.equal(keeperCalls.at(-1)?.transport, "sse");
	assert.equal(keeperCalls.at(-1)?.maxRetries, 0);
	assert.equal(fetchCalls.at(-1)?.redirect, "error");

	// 3. Compact before expiry triggers forced-SSE summary 20 s before expiry when keep-warm is off.
	writeCfg(0, true);
	handlers.get("session_compact")?.(
		{
			reason: "manual",
			fromExtension: true,
			compactionEntry: { id: "c1", tokensBefore: 150_000, summary: "Summary text" },
		},
		ctx,
	);
	await runOrdinaryTurn("sse");
	handlers.get("agent_settled")?.({}, ctx);
	const beforeExpiryCount = keeperCalls.length;
	for (let elapsed = 0; elapsed < 1_190_000; elapsed += 10_000) {
		mock.timers.tick(10_000);
		await flush();
	}
	assert.equal(keeperCalls.length, beforeExpiryCount + 1, "compact-before-expiry fired 1 summary");
	assert.equal(keeperCalls.at(-1)?.transport, "sse");
	assert.equal(fetchCalls.at(-1)?.redirect, "error");

	// An unproven turn must invalidate the previous proof, in both the preview and the actual manual hook.
	await t.test("/cache-keeper and /compact refuse an unverified turn", async () => {
		const before = keeperCalls.length;
		await runOrdinaryTurn("sse", false);
		handlers.get("agent_settled")?.({}, ctx);
		assert.equal(await nextCompaction(), `next compaction: Pi's own compaction, because ${CODEX_REFUSED.unverified}`);
		assert.equal(await manualCompact(), undefined);
		assert.equal(keeperCalls.length, before);
	});
	handlers.get("session_shutdown")?.({}, ctx);
});
