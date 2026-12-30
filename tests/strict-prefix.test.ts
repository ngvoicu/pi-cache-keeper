// Bedrock quote-mismatch and strict prefix tests:
// - Bedrock Converse stays disabled in ADAPTERS/FETCH_APIS and maps to V3 `converse`, refusing Responses/Chat-only
//   and empty-`apis` entries even when model ID matches and lifetime is positive.
// - Strict prefix comparison rejects changed tool schema properties named `cache_control`, trailing
//   `configuration_update` shifts, missing top-level fields, and `previous_response_id` continuation IDs,
//   without leaking raw prompt/tool/secret canaries in mismatch reasons.
// - Non-strict prefix comparison also preserves `cache_control` keys inside tool schemas (`parameters`/`input_schema`).
import assert from "node:assert/strict";
import test from "node:test";
import { adapterOf } from "../src/adapters.ts";
import { summaryPayload, type Payload } from "../src/cached-request.ts";
import { FETCH_APIS, mayDispatch, REFUSED } from "../src/dispatch.ts";
import { warmPayload } from "../src/keep-warm.ts";
import { entrySupportsApi, piApiToReadingsApi, piRoute } from "../src/shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

// --------------------------------------------------------------------------------------- Bedrock quote-mismatch fix

test("Bedrock Converse stays disabled and non-converse or empty-apis entries never falsely approve at mayDispatch", () => {
	assert.equal(adapterOf("bedrock-converse-stream"), undefined);
	assert.ok(!FETCH_APIS.has("bedrock-converse-stream"));
	assert.equal(piApiToReadingsApi("bedrock-converse-stream"), "converse");

	const model = { provider: "amazon-bedrock", id: "us.example.model", api: "bedrock-converse-stream" };
	const baseValues = {
		window: 200_000,
		maxOutput: 8_192,
		short: 1800,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	};
	const route = piRoute(model, false);
	const common = {
		kind: "refresh" as const,
		modelDataOn: true,
		route,
		marker: null,
		size: 100_000,
		carried: null,
		evidence: "nothing" as const,
		serviceTier: null,
		at: "2026-12-20T16:00:00.000Z",
		api: "bedrock-converse-stream",
	};

	// Responses/Chat-only entry matching model ID must be refused for Converse.
	const nonConverse = catalogOf([
		summary("amazon-bedrock/us.example.model", { ...baseValues, apis: ["responses", "chat-completions"] }),
	]);
	assert.equal(
		entrySupportsApi(nonConverse.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		false,
	);
	const refusedNonConverse = mayDispatch({ ...common, data: nonConverse });
	assert.equal(refusedNonConverse.ok, false);
	assert.equal(refusedNonConverse.reason, `${REFUSED.operationMismatch} converse for amazon-bedrock/us.example.model`);

	// Omitted `apis` (decoded to `[]`) must also be refused (never invent coverage for unadvertised APIs).
	const noApisReading = summary("amazon-bedrock/us.example.model", { ...baseValues });
	delete (noApisReading as { apis?: unknown }).apis;
	const emptyApis = catalogOf([noApisReading]);
	assert.equal(
		entrySupportsApi(emptyApis.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		false,
	);
	const refusedEmpty = mayDispatch({ ...common, data: emptyApis });
	assert.equal(refusedEmpty.ok, false);
	assert.equal(refusedEmpty.reason, `${REFUSED.operationMismatch} converse for amazon-bedrock/us.example.model`);

	// Matching `apis: ["converse"]` approves at the pure quote layer only (adapter remains blocked).
	const converseCat = catalogOf([summary("amazon-bedrock/us.example.model", { ...baseValues, apis: ["converse"] })]);
	assert.equal(
		entrySupportsApi(converseCat.lookup("amazon-bedrock/us.example.model"), "bedrock-converse-stream"),
		true,
	);
	const approvedConverse = mayDispatch({ ...common, data: converseCat });
	assert.equal(approvedConverse.ok, true);
});

// --------------------------------------------------------------------------------------- Strict prefix regression fix

test("strict and schema prefix comparison rejects changed cache_control tool-schema properties and leaks no canaries", () => {
	const canary = "SECRET_SCHEMA_CANARY_9981";
	const base: Payload = {
		model: "gpt-6-astra",
		store: false,
		stream: true,
		max_output_tokens: 4096,
		tools: [
			{
				type: "function",
				name: "inspect",
				parameters: {
					type: "object",
					properties: {
						cache_control: { type: "string", description: `old-${canary}` },
					},
				},
			},
		],
		input: [
			{ role: "user", content: `prompt-${canary}` },
			{ type: "configuration_update", reasoning: { effort: "high" } },
		],
	};
	const changedTool: Payload = structuredClone(base);
	(
		(changedTool.tools as Record<string, unknown>[])[0]!.parameters as { properties: Record<string, unknown> }
	).properties.cache_control = {
		type: "string",
		description: `new-${canary}`,
	};
	(changedTool.input as unknown[]).push({ role: "user", content: "Summarize" });

	// Strict Codex mode rejects tool-schema `cache_control` edits without leaking canary text.
	const strictRes = summaryPayload(changedTool, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in strictRes);
	assert.equal(strictRes.reason, "strict request field mismatch");
	assert.ok(!JSON.stringify(strictRes).includes(canary), "no raw canary leaked in mismatch reason");

	// Non-strict mode also preserves `cache_control` inside tool JSON schemas.
	const nonStrictRes = summaryPayload(changedTool, { payload: base, key: "input" }, new Set(), false);
	assert.ok("reason" in nonStrictRes);
	assert.match(nonStrictRes.reason, /request field "tools" differs/);

	// Strict mode forbids skipping trailing `configuration_update`.
	const movedEffort: Payload = structuredClone(base);
	(movedEffort.input as unknown[]).pop();
	(movedEffort.input as unknown[]).push({ role: "user", content: "Summarize" });
	(movedEffort.input as unknown[]).push({ role: "user", content: "Now" });
	const effortRes = summaryPayload(movedEffort, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in effortRes);
	assert.equal(effortRes.reason, "strict prefix item 1 differs");

	// Strict mode forbids filling missing top-level fields.
	const missingStore: Payload = structuredClone(base);
	delete missingStore.store;
	(missingStore.input as unknown[]).push({ role: "user", content: "Summarize" });
	assert.ok("reason" in summaryPayload(missingStore, { payload: base, key: "input" }, new Set(), true));

	// Strict mode forbids `previous_response_id` continuation.
	const withPrev: Payload = structuredClone(base);
	withPrev.previous_response_id = "resp_prev_123";
	(withPrev.input as unknown[]).push({ role: "user", content: "Summarize" });
	const prevRes = summaryPayload(withPrev, { payload: base, key: "input" }, new Set(), true);
	assert.ok("reason" in prevRes);
	assert.match(prevRes.reason, /previous_response_id/);

	// Exact strict match with larger `max_output_tokens` and appended trailing item passes.
	const validSummary: Payload = structuredClone(base);
	validSummary.max_output_tokens = 8192;
	(validSummary.input as unknown[]).push({ role: "user", content: "Summarize" });
	const okRes = summaryPayload(validSummary, { payload: base, key: "input" }, new Set(), true);
	assert.ok("payload" in okRes);

	// Refresh payload rejects `previous_response_id`.
	const badRefresh = warmPayload("openai-codex-responses", { max_output_tokens: 16 }, withPrev);
	assert.ok("reason" in badRefresh);
	assert.match(badRefresh.reason, /previous_response_id/);
});
