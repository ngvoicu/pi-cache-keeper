import assert from "node:assert/strict";
import test from "node:test";
import { cacheInstructions } from "../src/cache-sites.ts";
import { requestCache } from "../src/keep-warm.ts";

const ephemeral = (ttl?: string) => ({ type: "ephemeral", ...(ttl ? { ttl } : {}) });
const lookalikes = {
	prompt_cache_retention: "24h",
	prompt_cache_options: { ttl: "12h" },
	prompt_cache_breakpoint: { ttl: "30m" },
	cache_control: ephemeral("1h"),
};
const at = (payload: Record<string, unknown>) => cacheInstructions(payload).map((one) => one.at);

test("cache instructions are read on the request, the system prompt, messages, their blocks and a tool's own fields, in the request's order", () => {
	const anthropic = {
		model: "claude",
		system: [{ type: "text", text: "You are pi.", cache_control: ephemeral("1h") }],
		tools: [
			{
				name: "read",
				input_schema: { type: "object", properties: { o: { default: lookalikes } } },
				cache_control: ephemeral("1h"),
			},
		],
		messages: [
			{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "read", input: lookalikes }] },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t",
						content: [{ type: "text", text: "x", cache_control: ephemeral("1h") }],
					},
				],
			},
		],
	};
	assert.deepEqual(at(anthropic), [
		"system[0].cache_control",
		"tools[0].cache_control",
		"messages[1].content[0].content[0].cache_control",
	]);
	assert.deepEqual(requestCache(anthropic), {
		tier: "long",
		markers: at(anthropic).map((where) => ({ at: where, tier: "long", ms: 3_600_000 })),
		mixed: false,
	});

	const responses = {
		model: "gpt",
		prompt_cache_key: "k",
		prompt_cache_options: { ttl: "30m" },
		input: [
			{
				type: "additional_tools",
				role: "developer",
				tools: [{ type: "function", name: "read", parameters: { properties: { o: { default: lookalikes } } } }],
			},
			{
				role: "developer",
				content: [
					{ type: "input_text", text: "You are pi.", prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" } },
				],
			},
			{ type: "function_call", name: "read", arguments: JSON.stringify(lookalikes) },
		],
		tools: [
			{
				type: "function",
				name: "read",
				parameters: { type: "object", ...lookalikes, properties: { o: { examples: [lookalikes] } } },
			},
		],
		prompt_cache_retention: undefined,
	};
	assert.deepEqual(at(responses), [
		"prompt_cache_options",
		"input[1].content[0].prompt_cache_breakpoint",
		"prompt_cache_retention",
	]);
	const read = requestCache(responses);
	assert.equal(read.tier, "short");
	assert.equal(read.mixed, false);
	assert.equal(read.unreadable, undefined);
});

test("nothing inside a tool's schema, a tool call's arguments or another value is a cache instruction, at any depth", () => {
	let deep: Record<string, unknown> = { ...lookalikes, malformed: { cache_control: "not a marker" } };
	for (let i = 0; i < 6; i++) deep = { type: "object", properties: { [`p${i}`]: deep }, default: deep, items: [deep] };
	const chat = {
		model: "gpt",
		messages: [
			{ role: "system", content: "You are pi." },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ id: "c", type: "function", function: { name: "read", arguments: JSON.stringify(lookalikes) } },
				],
			},
			{ role: "tool", tool_call_id: "c", content: "ok" },
		],
		tools: [{ type: "function", function: { name: "read", parameters: deep } }],
		metadata: { prompt_cache_retention: "24h", nested: lookalikes },
	};
	assert.deepEqual(cacheInstructions(chat), []);
	assert.deepEqual(requestCache(chat), { tier: "short", markers: [], mixed: false });
});
