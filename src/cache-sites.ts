import { isPlainObject, type Payload } from "./cached-request.ts";

/**
 * Where a provider reads cache instructions in a request, and nowhere else. This is the one reading of those places,
 * shared by what the request's markers ask for (keep-warm.ts's `requestCache` and `payloadTier`) and by the value of
 * the route's cache-retention control the request carries (shown.ts's `carriedLifetime`):
 * - the request itself (`request`): `prompt_cache_retention`, `prompt_cache_options`, a top-level `cache_control`;
 * - each message (`message`): Anthropic's `system` blocks, `messages[i]`, the Responses API's `input[i]`;
 * - each content block of a message (`block`), and the blocks of a block's own `content` (a tool result's), and each
 *   block of a Responses `function_call_output` item's `output` (`input[i].output[j]`, where OpenAI documents a
 *   breakpoint);
 * - each tool definition (`tool`), its own fields only: `tools[i].cache_control` (Pi puts the marker on the last tool),
 *   Bedrock's `toolConfig.tools[i]`.
 * Never inside a tool's definition (`input_schema`, `parameters`, `function`: JSON schema, whose values and defaults
 * may be any JSON), a tool call's arguments (`input`, `arguments`), an `additional_tools` item's tools, or any other
 * value: a field named like a cache instruction there is data, not an instruction.
 */
export type CacheSiteScope = "request" | "message" | "block" | "tool";
export interface CacheSite {
	/** Its path in the request: "" for the request itself, `system[0]`, `messages[1].content[0]`, `tools[2]` … */
	at: string;
	scope: CacheSiteScope;
	node: Record<string, unknown>;
}
export interface CacheInstruction {
	key: string;
	value: unknown;
	/** Its path: `prompt_cache_options`, `system[0].cache_control`, `input[0].content[0].prompt_cache_breakpoint` … */
	at: string;
	scope: CacheSiteScope;
}

/** The instruction fields read at each kind of site. */
export const SITE_FIELDS: Readonly<Record<CacheSiteScope, readonly string[]>> = {
	request: ["cache_control", "prompt_cache_retention", "prompt_cache_options"],
	message: ["cache_control", "prompt_cache_breakpoint"],
	block: ["cache_control", "prompt_cache_breakpoint"],
	tool: ["cache_control"],
};

/**
 * Every site and every instruction field at it, in the request's own order (each object's fields as its keys come, a
 * list where its key comes), as a walk over the whole request found them before, restricted to the sites above.
 */
function walk(payload: Payload): { sites: CacheSite[]; instructions: CacheInstruction[] } {
	const sites: CacheSite[] = [];
	const instructions: CacheInstruction[] = [];
	const site = (node: Record<string, unknown>, at: string, scope: CacheSiteScope) => {
		sites.push({ at, scope, node });
		const path = (key: string) => (at ? `${at}.${key}` : key);
		for (const [key, value] of Object.entries(node)) {
			if (SITE_FIELDS[scope].includes(key)) instructions.push({ key, value, at: path(key), scope });
			else if (scope === "request") {
				if (key === "system" || key === "messages" || key === "input") list(value, key, "message");
				else if (key === "tools") list(value, key, "tool");
				else if (key === "toolConfig" && isPlainObject(value)) list(value.tools, "toolConfig.tools", "tool");
			} else if (key === "content" && scope !== "tool") list(value, path(key), "block");
			else if (key === "output" && scope === "message" && node.type === "function_call_output")
				list(value, path(key), "block");
		}
	};
	const list = (value: unknown, at: string, scope: CacheSiteScope) => {
		if (Array.isArray(value)) {
			value.forEach((item, i) => {
				if (isPlainObject(item)) site(item, `${at}[${i}]`, scope);
			});
		}
	};
	site(payload, "", "request");
	return { sites, instructions };
}

/** The places of a request where its provider reads cache instructions. */
export function cacheSites(payload: Payload): CacheSite[] {
	return walk(payload).sites;
}

/** Each cache-instruction field of the request, where its provider reads it, in the request's order. */
export function cacheInstructions(payload: Payload): CacheInstruction[] {
	return walk(payload).instructions;
}
