// The formats this extension re-sends since the capability table took them in, each through Pi's own adapter
// (`@earendil-works/pi-ai/api/<format>`), as Pi sends a turn: the adapter's payload carries the message array and the
// output limit where the format's row says, leaves through `options.fetch` (stopped there: nothing is sent), and
// takes a refresh and a summary built from it as the extension builds them, a changed request named where it differs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ADAPTERS } from "../src/adapters.ts";
import { messageArrayKey, summaryLimitFailure, summaryPayload, type Payload } from "../src/cached-request.ts";
import { decodeSyncBody } from "../src/keeper-pin-request.ts";
import { limitWithinCap, outputLimitPath, warmPayload } from "../src/keep-warm.ts";

const STOPPED = "stopped at the transport: nothing is sent in tests";
globalThis.fetch = (async () => {
	throw new Error("no network in tests");
}) as typeof fetch;
process.env.AZURE_OPENAI_BASE_URL = "https://fixture.openai.azure.com/openai/v1";

const piAi = new URL("../node_modules/@earendil-works/pi-ai/", import.meta.url);
const PI_VERSION: string = JSON.parse(readFileSync(new URL("package.json", piAi), "utf8")).version;
type CatalogModel = { provider: string; id: string; api: string; baseUrl: string; reasoning?: boolean };
const MODELS: Record<string, Record<string, CatalogModel>> = (
	await import(new URL("dist/models.generated.js", piAi).href)
).MODELS;
const ALL = Object.values(MODELS).flatMap((models) => Object.values(models));

type Adapter = {
	streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<unknown> };
};

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
/** A copy without the paths, as JSON reads it (an abort signal reads as `{}`). */
function without(payload: Payload, paths: readonly (readonly string[])[]): unknown {
	const copy = JSON.parse(JSON.stringify(payload)) as Payload;
	for (const path of paths) {
		const parent = path.slice(0, -1).reduce<unknown>((node, field) => (node as Payload)?.[field], copy);
		if (parent && typeof parent === "object") delete (parent as Payload)[path.at(-1)!];
	}
	return copy;
}

for (const api of [
	"azure-openai-responses",
	"mistral-conversations",
	"google-interactions",
	"google-generative-ai",
	"google-vertex",
]) {
	const model = ALL.find((one) => one.api === api && !one.reasoning) ?? ALL.find((one) => one.api === api);
	test(`${api} through Pi ${PI_VERSION}'s own adapter: the turn leaves through options.fetch; a refresh is the turn with only its limit and per-request values its own; a summary repeats the turn's prefix, and a changed request is named`, async () => {
		assert.ok(model, `pi ${PI_VERSION} has a model on ${api}`);
		const row = ADAPTERS[api]!;
		const adapter = (await import(`@earendil-works/pi-ai/api/${api}`)) as Adapter;
		const answer = {
			role: "assistant",
			content: [{ type: "text", text: "Hello." }],
			api,
			provider: model.provider,
			model: model.id,
			usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: {} },
			stopReason: "stop",
			timestamp: 2,
		};
		const system = (text: string) => ({ role: "system", content: text, timestamp: 0 });
		const turn = { messages: [system("You help."), user("Hi.", 1), answer, user("Go on.", 3)] };
		const sent: string[] = [];
		let body: Payload | undefined;
		const send = async (
			context: { messages: unknown[] },
			maxTokens: number,
			rebuild: (params: Payload) => Payload = (params) => params,
		): Promise<Payload> => {
			let payload: Payload | undefined;
			const result = (await adapter
				.streamSimple(model, context, {
					...(api === "google-interactions"
						? { headers: { authorization: "Bearer fixture" } }
						: { apiKey: "sk-fixture" }),
					maxTokens,
					maxRetries: 0,
					sessionId: "s1",
					signal: new AbortController().signal,
					onPayload: (params: Payload) => (payload = rebuild(params)),
					fetch: async (url: unknown, init?: RequestInit) => {
						body = decodeSyncBody(init?.body)?.parsed;
						sent.push(String(url));
						throw new Error(STOPPED);
					},
				})
				.result()) as { errorMessage?: string };
			assert.match(result.errorMessage ?? "", new RegExp(STOPPED), "stopped at the extension's fetch");
			return payload!;
		};

		const captured = await send(turn, 8192);
		assert.equal(sent.length, 1, "the turn left through options.fetch");
		const key = messageArrayKey(captured);
		assert.equal(key, row.prefixKey);
		assert.equal(outputLimitPath(api, captured), row.limitPaths[0]!.join("."));

		// A refresh: built for one token, the captured request with only that limit (and an abort signal) its own.
		let fresh: Payload | undefined;
		const refresh = await send(turn, 1, (params) => {
			fresh = params;
			return (warmPayload(api, params, captured) as { payload: Payload }).payload;
		});
		assert.equal(sent.length, 2, "the refresh left through options.fetch");
		assert.deepEqual(limitWithinCap(api, refresh), { ok: true });
		const uncached = [...row.limitPaths, ...row.perRequestPaths];
		assert.deepEqual(without(refresh, uncached), without(captured, uncached), "the turn's request, as it was sent");
		for (const path of row.perRequestPaths) {
			const at = (payload: Payload | undefined) =>
				path.reduce<unknown>((node, field) => (node as Record<string, unknown>)?.[field], payload);
			assert.ok(at(refresh) !== undefined && at(refresh) === at(fresh), `${path.join(".")} is the refresh's own`);
			assert.notEqual(at(refresh), at(captured));
		}

		// A summary: the conversation and one more user message, at the summary's own limit.
		const summaryFields = (payload: Payload) => summaryPayload(payload, { payload: captured, key: key! }, new Set());
		const summaryTurn = { ...turn, messages: [...turn.messages, user("Summarize.", 4)] };
		let built: ReturnType<typeof summaryPayload> | undefined;
		await send(summaryTurn, 16_000, (params) => {
			built = summaryFields(params);
			return "payload" in built ? built.payload : params;
		});
		assert.equal(summaryLimitFailure(api, body, 16_000, 16_000), undefined);
		assert.ok(built && "payload" in built, built && "reason" in built ? built.reason : "built");
		assert.equal((built.payload[key!] as unknown[]).length, (captured[key!] as unknown[]).length + 1);

		// Another system prompt is not the cached prefix: named where the format carries it.
		await send(
			{ messages: [system("You help, differently."), ...summaryTurn.messages.slice(1)] },
			16_000,
			(params) => {
				built = summaryFields(params);
				return params;
			},
		);
		const changed = built as { reason?: string } | undefined;
		assert.match(
			changed?.reason ?? "",
			/^(message 0 differs|request field "(config\.systemInstruction|system_instruction)" differs)$/,
		);
	});
}
