import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	checkpointSummary,
	keptStart,
	summaryLimitFailure,
	summaryPayload,
	trailingMessages,
	type RetentionWire,
	withRetentionSettings,
} from "../src/cached-request.ts";

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const entry = (id: string, message: AgentMessage) =>
	({ type: "message", id, parentId: null, timestamp: "", message }) as SessionEntry;
const none = new Set<string>();
const reason = (result: ReturnType<typeof summaryPayload>) => ("reason" in result ? result.reason : undefined);

test("a summary request that only appends turns and moves the cache breakpoint is sent as Pi built it", () => {
	const captured = {
		model: "m",
		system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
		max_tokens: 100,
		messages: [
			{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
			{ role: "system", content: [], output_config: { effort: "high" } },
		],
	};
	const rebuilt = {
		...captured,
		max_tokens: 90,
		messages: [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			{ role: "assistant", content: [{ type: "text", text: "hello" }] },
			{ role: "user", content: [{ type: "text", text: "summarize", cache_control: { type: "ephemeral" } }] },
		],
	};
	assert.deepEqual(summaryPayload(rebuilt, { payload: captured, key: "messages" }, none), {
		payload: rebuilt,
	});
});

test("a changed message or request field is reported with the text around the change, and nothing is sent", () => {
	const prefix = { payload: { model: "m", messages: [{ role: "user", content: "hi" }] }, key: "messages" };
	assert.deepEqual(
		summaryPayload(
			{
				model: "m",
				messages: [
					{ role: "user", content: "edited" },
					{ role: "user", content: "x" },
				],
			},
			prefix,
			none,
		),
		{
			reason: "message 0 differs",
			captured: '{"role":"user","content":"hi"}',
			rebuilt: '{"role":"user","content":"edited"}',
		},
	);
	assert.deepEqual(
		summaryPayload(
			{ model: "other", messages: [...prefix.payload.messages, { role: "user", content: "x" }] },
			prefix,
			none,
		),
		{ reason: 'request field "model" differs', captured: '"m"', rebuilt: '"other"' },
	);
	assert.deepEqual(summaryPayload("not a payload", prefix, none), {
		reason: "the provider payload is not an object",
	});
});

test("trailing messages are the branch entries after the captured transcript", () => {
	const prompt = user("fix the bug", 1);
	const reply = { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2 } as AgentMessage;
	const entries = [
		entry("a", prompt),
		{ type: "label", id: "l", parentId: "a", timestamp: "", targetId: "a", label: "x" } as SessionEntry,
		entry("b", reply),
	];
	assert.deepEqual(trailingMessages(entries, [prompt]), { messages: [reply] });
});

test("extension messages after the captured request are trailing, and one that ended it is found by its content and stamp", () => {
	const notice = (id: string, text: string, at: string) =>
		({
			type: "custom_message",
			id,
			parentId: null,
			timestamp: at,
			customType: "subagent-notify",
			content: text,
			display: true,
		}) as SessionEntry;
	const reply = {
		role: "assistant",
		content: [{ type: "text", text: "noted" }],
		timestamp: Date.parse("2026-10-21T10:00:06.000Z"),
	} as AgentMessage;
	const entries = [
		entry("u", user("go", 1)),
		notice("c1", "run done", "2026-10-21T10:00:05.000Z"),
		entry("a", reply),
		notice("c2", "run done", "2026-10-21T10:00:09.000Z"),
	];
	const sent = {
		role: "custom",
		customType: "subagent-notify",
		content: "run done",
		display: true,
		timestamp: Date.parse("2026-10-21T10:00:04.000Z"),
	} as AgentMessage;
	const result = trailingMessages(entries, [user("go", 1), sent]);
	assert.ok("messages" in result, JSON.stringify(result));
	assert.deepEqual(
		result.messages.map((message) => message.role),
		["assistant", "custom"],
	);
});

test("fields an earlier extension added to the agent's request are sent with the summary request", () => {
	const captured = { model: "gpt", service_tier: "priority", input: [{ role: "user", content: "hi" }] };
	const input = [...captured.input, { role: "user", content: "summarize" }];
	assert.deepEqual(summaryPayload({ model: "gpt", input }, { payload: captured, key: "input" }, none), {
		payload: { model: "gpt", service_tier: "priority", input },
	});
});

test("a GPT summary request states the turn's published lifetime, as the turn does, so the two still match", () => {
	const long: RetentionWire = { profile: "12h", settings: [ttl("12h")], clears: ["/prompt_cache_retention"] };
	const turn = { role: "user", content: [{ type: "input_text", text: "fix the bug" }] };
	const summarize = { role: "user", content: [{ type: "input_text", text: "summarize" }] };
	const developer = { role: "developer", content: "You are Pi." };
	// Both as Pi's adapter builds them under its long tier in explicit mode, then written as retention.ts writes them.
	const request = { model: "gpt-6.3-astra", prompt_cache_key: "session-1", prompt_cache_options: { ttl: "30m" } };
	const captured = withRetentionSettings({ ...request, input: [developer, turn] }, long);
	assert.deepEqual(captured, { ...request, prompt_cache_options: { ttl: "12h" }, input: [developer, turn] });
	const summary = withRetentionSettings({ ...request, input: [developer, turn, summarize] }, long);
	assert.deepEqual(summaryPayload(summary, { payload: captured, key: "input" }, none), {
		payload: { ...request, prompt_cache_options: { ttl: "12h" }, input: [developer, turn, summarize] },
	});
	// A summary left as Pi built it states another lifetime than the turn: it is not sent.
	assert.equal(
		reason(
			summaryPayload({ ...request, input: [developer, turn, summarize] }, { payload: captured, key: "input" }, none),
		),
		'request field "prompt_cache_options" differs',
	);
});

test("the kept start is the first kept message the request carries, with tool calls quoted and repeats counted from the end", () => {
	const call = (timestamp: number) =>
		({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "..." },
				{ type: "toolCall", id: `t${timestamp}`, name: "bash", arguments: { command: "ls" } },
			],
			timestamp,
		}) as AgentMessage;
	const entries = [
		{ type: "thinking_level_change", id: "k", parentId: null, timestamp: "", thinkingLevel: "high" } as SessionEntry,
		{ ...entry("a1", call(1)), parentId: "k" } as SessionEntry,
		{ ...entry("a2", call(2)), parentId: "a1" } as SessionEntry,
	];
	assert.deepEqual(keptStart(entries, "k", [user("start", 0), call(1), call(2)]), {
		text: '[tool call: bash {"command":"ls"}]',
		fromEnd: 2,
		count: 2,
	});
	const hidden = {
		role: "bashExecution",
		command: "git status",
		output: "",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext: true,
		timestamp: 4,
	} as AgentMessage;
	const afterHidden = [entry("b", hidden), { ...entry("n", user("next", 5)), parentId: "b" } as SessionEntry];
	assert.deepEqual(keptStart(afterHidden, "b", [hidden, user("next", 5)]), { text: "next", fromEnd: 1, count: 1 });
	const thinkingOnly = {
		role: "assistant",
		content: [{ type: "thinking", thinking: "..." }],
		timestamp: 3,
	} as AgentMessage;
	assert.equal(keptStart([entry("a3", thinkingOnly)], "a3", [thinkingOnly]), undefined);
});

test("a field the provider keeps out of the cached prefix may differ only when named", () => {
	const captured = { model: "gpt", tool_choice: "auto", input: [{ role: "user", content: "hi" }] };
	const rebuilt = {
		...captured,
		tool_choice: "none",
		input: [...captured.input, { role: "user", content: "summarize" }],
	};
	const toolChoice = new Set(["tool_choice"]);
	assert.equal(
		reason(summaryPayload(rebuilt, { payload: captured, key: "input" }, none)),
		'request field "tool_choice" differs',
	);
	assert.deepEqual(summaryPayload(rebuilt, { payload: captured, key: "input" }, toolChoice), {
		payload: rebuilt,
	});
	const withEffort = {
		...captured,
		input: [...captured.input, { type: "configuration_update", reasoning: { effort: "high" } }],
	};
	assert.deepEqual(summaryPayload(rebuilt, { payload: withEffort, key: "input" }, toolChoice), {
		payload: rebuilt,
	});
});

test("a branch that no longer contains the captured transcript is rejected", () => {
	assert.deepEqual(trailingMessages([entry("a", user("other branch", 5))], [user("fix the bug", 1)]), {
		reason: "its last message is no longer on this branch",
	});
	const withSummary = [
		entry("a", user("fix the bug", 1)),
		{ type: "branch_summary", id: "s", parentId: "a", timestamp: "", summary: "...", fromId: "x" } as SessionEntry,
	];
	assert.deepEqual(trailingMessages(withSummary, [user("fix the bug", 1)]), {
		reason: "a branch_summary entry came after it",
	});
});

test("a compaction entry the captured request already summarizes does not end the trailing messages", () => {
	const toolResult = user("tool output", 2);
	const call = { role: "assistant", content: [{ type: "text", text: "edit" }], timestamp: 4 } as AgentMessage;
	const compaction = (at: number) =>
		({
			type: "compaction",
			id: `c${at}`,
			parentId: null,
			timestamp: new Date(at).toISOString(),
			summary: "s",
			firstKeptEntryId: "a",
			tokensBefore: 1,
		}) as SessionEntry;
	const entries = [entry("a", user("fix the bug", 1)), entry("b", toolResult), compaction(3), entry("d", call)];
	const summary = { role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: 3 } as AgentMessage;
	assert.deepEqual(trailingMessages(entries, [summary, user("fix the bug", 1), toolResult]), { messages: [call] });
	assert.deepEqual(trailingMessages(entries, [user("fix the bug", 1), toolResult]), {
		reason: "a compaction entry came after it",
	});
});

const ttl = (value: string) => ({ path: "/prompt_cache_options/ttl", scope: "request", value });
const retention = (value: string) => ({ path: "/prompt_cache_retention", scope: "request", value });
const mode = { path: "/prompt_cache_options/mode", scope: "request", value: "implicit" };
/** A wire as shown.ts's `retentionWire` builds it: the option's settings, the other options' paths and Pi's two to clear. */
const wireOf = (
	profile: string,
	settings: RetentionWire["settings"],
	others: RetentionWire["settings"],
): RetentionWire => {
	const own = new Set(settings.map(({ path }) => path));
	const paths = [...others.map(({ path }) => path), "/prompt_cache_retention", "/prompt_cache_options/ttl"];
	return { profile, settings, clears: [...new Set(paths)].filter((path) => !own.has(path)) };
};
const gpt = { short: wireOf("30m", [ttl("30m")], [ttl("12h")]), long: wireOf("12h", [ttl("12h")], [ttl("30m")]) };
const meta = {
	short: wireOf("in_memory", [retention("in_memory")], [retention("24h")]),
	long: wireOf("24h", [retention("24h")], [retention("in_memory")]),
};
const qwen = {
	short: wireOf("5m", [mode, ttl("5m")], [mode, ttl("1h")]),
	long: wireOf("1h", [mode, ttl("1h")], [mode, ttl("5m")]),
};
const claudeLong = wireOf(
	"1h",
	[
		{ path: "/cache_control/type", scope: "content_block", value: "ephemeral" },
		{ path: "/cache_control/ttl", scope: "content_block", value: "1h" },
	],
	[],
);

test("a request states exactly the published option of its tier, whatever Pi's adapter built: one lifetime, written once", () => {
	const key = "0199-session";
	// Requests as Pi's Responses adapter builds them: its long tier in explicit mode, its long tier without it, its short.
	const piLongExplicit = { model: "m", prompt_cache_key: key, prompt_cache_options: { ttl: "30m" }, input: [] };
	const piLongRetention = { model: "m", prompt_cache_key: key, prompt_cache_retention: "24h", input: [] };
	const piShort = { model: "m", prompt_cache_key: key, input: [] };
	const cases: [string, Record<string, unknown>, RetentionWire, Record<string, unknown> | "same"][] = [
		["GPT-6 long, Pi in explicit mode", piLongExplicit, gpt.long, { prompt_cache_options: { ttl: "12h" } }],
		["GPT-6 long, Pi's 24h", piLongRetention, gpt.long, { prompt_cache_options: { ttl: "12h" } }],
		["GPT-6 long, Pi's short (tier lowered)", piShort, gpt.long, { prompt_cache_options: { ttl: "12h" } }],
		["GPT-6 short, Pi's short", piShort, gpt.short, { prompt_cache_options: { ttl: "30m" } }],
		["GPT-6 short, Pi in explicit mode", piLongExplicit, gpt.short, "same"],
		["Meta long, Pi's 24h", piLongRetention, meta.long, "same"],
		["Meta short, Pi's short", piShort, meta.short, { prompt_cache_retention: "in_memory" }],
		["Meta short, Pi in explicit mode", piLongExplicit, meta.short, { prompt_cache_retention: "in_memory" }],
		["Qwen long, Pi's 24h", piLongRetention, qwen.long, { prompt_cache_options: { mode: "implicit", ttl: "1h" } }],
		["Qwen short, Pi's short", piShort, qwen.short, { prompt_cache_options: { mode: "implicit", ttl: "5m" } }],
		["Claude long: content blocks, Pi's own", piShort, claudeLong, "same"],
		["no settings (Bedrock-style)", piLongExplicit, wireOf("1h", [], []), "same"],
	];
	for (const [label, before, wire, cache] of cases) {
		const after = withRetentionSettings(before, wire);
		if (cache === "same") assert.equal(after, before, `${label}: the same object`);
		else {
			const { prompt_cache_options: _o, prompt_cache_retention: _r, ...rest } = before;
			assert.deepEqual(after, { ...rest, ...cache }, label);
		}
		assert.equal(withRetentionSettings(after, wire), after, `${label}: written again, nothing changes`);
	}
});

test("only the lifetime fields go: a request's other prompt_cache_options stay, and nothing else of the request changes", () => {
	const turn = { role: "user", content: [{ type: "input_text", text: "fix the bug" }] };
	const request = {
		model: "gpt-6.3-astra",
		prompt_cache_key: "session-1",
		prompt_cache_options: { ttl: "30m", note: "kept" },
		prompt_cache_retention: "24h",
		input: [turn],
	};
	const after = withRetentionSettings(request, meta.long);
	assert.deepEqual(after, {
		model: "gpt-6.3-astra",
		prompt_cache_key: "session-1",
		prompt_cache_options: { note: "kept" },
		prompt_cache_retention: "24h",
		input: [turn],
	});
	assert.equal(after.input, request.input, "the input is not copied");
	assert.deepEqual(request.prompt_cache_options, { ttl: "30m", note: "kept" }, "the request Pi built is not changed");
});

test("the summary ends with one set of file lists, merged with the previous compaction's, even when the model copied the old ones", () => {
	const text = "## Goal\nEdit notes.\n\n<modified-files>\nold.txt\n</modified-files>";
	const fileOps = { read: new Set(["a.ts", "notes.txt"]), written: new Set<string>(), edited: new Set(["notes.txt"]) };
	const checkpoint = checkpointSummary(text, fileOps, { readFiles: ["b.ts"], modifiedFiles: ["old.txt"] });

	assert.equal(
		checkpoint.summary,
		"## Goal\nEdit notes.\n\n<read-files>\na.ts\nb.ts\n</read-files>\n\n<modified-files>\nnotes.txt\nold.txt\n</modified-files>",
	);
	assert.deepEqual(checkpoint.readFiles, ["a.ts", "b.ts"]);
	assert.deepEqual(checkpoint.modifiedFiles, ["notes.txt", "old.txt"]);
});

test("a missing summary limit cannot be borrowed from an ordinary request, and every serialized cap must fit", () => {
	const input = [{ role: "user", content: "Hi" }];
	const prefix = { key: "input", payload: { input, max_output_tokens: 20_000 } };
	const params = { input: [...input, { role: "user", content: "Summarize." }] };
	assert.deepEqual(summaryPayload(params, prefix, none), { payload: params });
	const check = (body: Record<string, unknown>) => summaryLimitFailure("openai-completions", body, 16_000, 16_046);
	for (const invalid of [undefined, null, "16000", Number.NaN, Number.POSITIVE_INFINITY, 15_999, 16_001.5, 16_047]) {
		assert.ok(check({ max_completion_tokens: invalid }));
	}
	assert.ok(check({ max_tokens: 16_000, max_completion_tokens: 15_999 }));
	assert.ok(check({ max_tokens: 16_047, max_completion_tokens: 16_000 }));
	assert.equal(check({ max_completion_tokens: 16_046 }), undefined);
});
