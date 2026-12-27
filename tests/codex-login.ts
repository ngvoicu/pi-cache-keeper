// A made-up ChatGPT login, and what direct Codex's requests and answers look like on it. Not a test file itself.
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";

/** An access token as ChatGPT issues them: a JWT that names the account. */
export const loginToken = (account: string, serial = 1) =>
	[
		"e30",
		Buffer.from(JSON.stringify({ serial, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString(
			"base64url",
		),
		"sig",
	].join(".");

export const codexModel = (baseUrl = "https://chatgpt.com/backend-api"): Model<Api> => ({
	id: "gpt-6-astra",
	name: "GPT-6 Astra",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
});

export const codexHeaders = (accountId: string, sessionId: string, extra: Record<string, string> = {}) => ({
	authorization: `Bearer ${loginToken(accountId)}`,
	"chatgpt-account-id": accountId,
	"openai-beta": "responses=experimental",
	accept: "text/event-stream",
	"content-type": "application/json",
	"session-id": sessionId,
	"x-client-request-id": sessionId,
	originator: "pi",
	...extra,
});

export const terminalEvent = (
	id: string,
	usage = { input: 1000, cached: 650, write: 100, output: 4 },
	type: "response.completed" | "response.incomplete" = "response.completed",
) => ({
	type,
	response: {
		id,
		status: type === "response.completed" ? "completed" : "incomplete",
		usage: {
			input_tokens: usage.input,
			output_tokens: usage.output,
			total_tokens: usage.input + usage.output,
			input_tokens_details: {
				cached_tokens: usage.cached,
				cache_write_tokens: usage.write,
			},
		},
	},
});

export const assistantMsg = (
	responseId: string,
	usage = { input: 250, cached: 650, write: 100, output: 4 },
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	api: "openai-codex-responses",
	provider: "openai-codex",
	model: "gpt-6-astra",
	responseId,
	stopReason: "stop",
	timestamp: 10_000,
	usage: {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cached,
		cacheWrite: usage.write,
		totalTokens: usage.input + usage.cached + usage.write + usage.output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	...overrides,
});
