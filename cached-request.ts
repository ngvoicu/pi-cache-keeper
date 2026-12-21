import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";
import { adapterOf, ADAPTERS, type PayloadPath } from "./adapters.ts";
import {
	buildSessionProjection,
	convertToLlm,
	estimateTokens,
	serializeConversation,
	sessionEntryToContextMessages,
	type FileOperations,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const CONTEXT_FREE_ENTRY_TYPES = new Set(["custom", "label", "session_info", "usage", "thinking_level_change"]);
const ROWS = Object.values(ADAPTERS);
const MESSAGE_ARRAY_KEYS = [...new Set(ROWS.map((row) => row.prefixKey))];
/** What no cache keys on, in any format's payload: its output limit and its per-request values (an abort signal). */
const UNCACHED_PATHS: readonly PayloadPath[] = ROWS.flatMap((row) => [...row.limitPaths, ...row.perRequestPaths]);
/** Pi's summarizer prompt around the conversation (its system prompt and checkpoint format), in characters. */
export const PI_PROMPT_CHARS = 1_200;

export type Payload = Record<string, unknown>;

export interface CachedPrefix {
	payload: Payload;
	key: string;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function messageArrayKey(payload: Payload): string | undefined {
	return MESSAGE_ARRAY_KEYS.find((key) => Array.isArray(payload[key]));
}

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
	// Pi stamps a custom message's entry when it saves it, which can be after it was sent.
	if (a.role === "custom" && b.role === "custom")
		return a.customType === b.customType && JSON.stringify(a.content) === JSON.stringify(b.content);
	if (a.role !== b.role || a.timestamp !== b.timestamp) return false;
	return a.role !== "toolResult" || b.role !== "toolResult" || a.toolCallId === b.toolCallId;
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message") return sessionEntryToContextMessages(entry)[0];
	return undefined;
}

export function trailingMessages(
	entries: SessionEntry[],
	transcript: AgentMessage[],
): { messages: AgentMessage[] } | { reason: string } {
	const last = transcript.findLast((message) => message.role !== "system");
	const index = !last
		? -1
		: last.role === "custom"
			? entries.findIndex(
					(entry) =>
						entry.type === "custom_message" &&
						Date.parse(entry.timestamp) >= last.timestamp &&
						sameMessage(sessionEntryToContextMessages(entry)[0], last),
				)
			: entries.findLastIndex((entry) => entry.type === "message" && sameMessage(entry.message, last));
	if (index === -1) return { reason: "its last message is no longer on this branch" };
	const messages: AgentMessage[] = [];
	for (const entry of entries.slice(index + 1)) {
		const message = entryMessage(entry);
		if (message) messages.push(message);
		else if (
			entry.type === "compaction" &&
			transcript.some(
				(message) => message.role === "compactionSummary" && message.timestamp === Date.parse(entry.timestamp),
			)
		)
			continue;
		else if (!CONTEXT_FREE_ENTRY_TYPES.has(entry.type)) return { reason: `a ${entry.type} entry came after it` };
	}
	return { messages };
}

const SCHEMA_KEYS = new Set(["input_schema", "parameters", "properties", "patternProperties", "definitions", "$defs"]);

/** Deterministic sorted-key JSON serialization that NEVER strips `cache_control` or any other property. */
export function canonicalStrict(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalStrict).join(",")}]`;
	if (isPlainObject(value)) {
		const keys = Object.keys(value)
			.filter((k) => value[k] !== undefined)
			.sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStrict(value[k])}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

function canonical(value: unknown, inSchema = false): string {
	if (Array.isArray(value)) return `[${value.map((item) => canonical(item, inSchema)).join(",")}]`;
	if (isPlainObject(value)) {
		// Pi moves Anthropic's cache breakpoint to the newest message, never inside JSON schemas (tool data).
		const parts: string[] = [];
		for (const key of Object.keys(value)) {
			if (!inSchema && key === "cache_control") continue;
			const field = value[key];
			if (field === undefined) continue;
			parts.push(`${JSON.stringify(key)}:${canonical(field, inSchema || SCHEMA_KEYS.has(key))}`);
		}
		return `{${parts.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

export interface PrefixMismatch {
	reason: string;
	captured?: string;
	rebuilt?: string;
}

function difference(reason: string, captured: string, rebuilt: string): PrefixMismatch {
	let at = 0;
	while (at < captured.length && captured[at] === rebuilt[at]) at++;
	const from = Math.max(0, at - 40);
	return { reason, captured: captured.slice(from, at + 160), rebuilt: rebuilt.slice(from, at + 160) };
}

/**
 * The first field of two objects that differs, skipping `uncached` paths: a field holding one is compared field by
 * field below it (Gemini's `config` without its `maxOutputTokens` and `abortSignal`).
 */
function fieldDifference(
	captured: Payload,
	rebuilt: Payload,
	skip: (field: string) => boolean,
	uncached: readonly PayloadPath[],
	serialize: (value: unknown) => string,
	redactValues: boolean,
	at = "",
): PrefixMismatch | undefined {
	for (const field of new Set([...Object.keys(captured), ...Object.keys(rebuilt)])) {
		if (skip(field) || uncached.some((path) => path.length === 1 && path[0] === field)) continue;
		const below = uncached.filter((path) => path.length > 1 && path[0] === field).map((path) => path.slice(1));
		const [was, now] = [captured[field], rebuilt[field]];
		if (below.length > 0 && isPlainObject(was) && isPlainObject(now)) {
			const found = fieldDifference(was, now, () => false, below, serialize, redactValues, `${at}${field}.`);
			if (found) return found;
			continue;
		}
		const [wasText, nowText] = [serialize(was), serialize(now)];
		if (wasText !== nowText) {
			return redactValues
				? { reason: "strict request field mismatch" }
				: difference(`request field "${at}${field}" differs`, wasText, nowText);
		}
	}
	return undefined;
}

function prefixMismatch(
	captured: Payload,
	rebuilt: Payload,
	key: string,
	cacheNeutral: ReadonlySet<string>,
	strict = false,
): PrefixMismatch | undefined {
	if (strict && Object.hasOwn(rebuilt, "previous_response_id") && rebuilt.previous_response_id !== undefined) {
		return { reason: "continuation previous_response_id is not allowed" };
	}
	const serialize = strict ? canonicalStrict : canonical;
	const differs = fieldDifference(
		captured,
		rebuilt,
		(field) => field === key || (!strict && cacheNeutral.has(field)),
		strict ? [["max_output_tokens"]] : UNCACHED_PATHS,
		serialize,
		strict,
	);
	if (differs) return differs;
	const before = captured[key] as unknown[];
	const after = rebuilt[key];
	if (!Array.isArray(after))
		return { reason: strict ? "strict prefix array missing" : `request has no "${key}" array` };
	let end = before.length;
	// For non-strict adapters, trailing effort may move after the new turns; strict mode forbids any prefix shift.
	if (!strict) while (end > 0 && isTrailingEffort(before[end - 1])) end--;
	if (after.length <= end) return { reason: "request is shorter than the cached one" };
	for (let index = 0; index < end; index++) {
		const [was, now] = [serialize(before[index]), serialize(after[index])];
		if (was !== now)
			return strict
				? { reason: `strict prefix item ${index} differs` }
				: difference(`message ${index} differs`, was, now);
	}
	return undefined;
}

function isTrailingEffort(item: unknown): boolean {
	return isPlainObject(item) && (item.role === "system" || item.type === "configuration_update");
}

/** A published retention option as a request states it (`withRetentionSettings`; shown.ts's `retentionWire` builds it). */
export interface RetentionWire {
	/** The profile the option asks for (`"30m"`, `"12h"`, `"in_memory"` …). */
	readonly profile: string;
	/** Its settings in the request body. */
	readonly settings: ReadonlyArray<{ path: string; scope: string; value: unknown }>;
	/** The request lifetime fields it does not set: the entry's other options' and the two Pi's adapters write. */
	readonly clears: readonly string[];
}

const keysOf = (path: string): string[] =>
	path
		.split("/")
		.slice(1)
		.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));

/** The value at JSON pointer `path` in `node` (`"/prompt_cache_options/ttl"`), or undefined where there is none. */
export function valueAt(node: unknown, path: string | PayloadPath): unknown {
	let at = node;
	for (const key of typeof path === "string" ? keysOf(path) : path) {
		if (!isPlainObject(at) || !Object.hasOwn(at, key)) return undefined;
		at = at[key];
	}
	return at;
}

/** `payload` with `value` at `keys`, objects made on the way; the same object where it already holds it. */
function withValue(payload: Payload, keys: readonly string[], value: unknown): Payload {
	const [head, ...rest] = keys as [string, ...string[]];
	if (rest.length === 0) return payload[head] === value ? payload : { ...payload, [head]: value };
	const child = isPlainObject(payload[head]) ? payload[head] : {};
	const next = withValue(child, rest, value);
	return next === payload[head] ? payload : { ...payload, [head]: next };
}

/** `payload` without the field at `keys`, and without an object it leaves empty; the same object where it has none. */
function without(payload: Payload, keys: readonly string[]): Payload {
	const [head, ...rest] = keys as [string, ...string[]];
	if (!Object.hasOwn(payload, head)) return payload;
	if (rest.length > 0) {
		const child = payload[head];
		if (!isPlainObject(child)) return payload;
		const next = without(child, rest);
		if (next === child) return payload;
		if (Object.keys(next).length > 0) return { ...payload, [head]: next };
	}
	const { [head]: _gone, ...kept } = payload;
	return kept;
}

/** Whether an option sets something, all of it on the whole request: the options `withRetentionSettings` writes. */
export const setsRequest = (wire: RetentionWire): boolean =>
	wire.settings.length > 0 && wire.settings.every((one) => one.scope === "request");

/**
 * The request with exactly the settings of the retention option providers.dev publishes for the tier in force: every
 * field the option sets, set; every other request lifetime field (`wire.clears`), removed. So a request states one
 * lifetime, the published one, whatever Pi's adapter built (its explicit mode's `ttl: "30m"`, its `24h`, or nothing).
 * The same object where nothing changes, and left as it is where the option sets nothing of the whole request (no
 * setting, or one on content blocks: Claude's `cache_control`, which Pi's adapter states itself).
 */
export function withRetentionSettings(payload: Payload, wire: RetentionWire): Payload {
	if (!setsRequest(wire)) return payload;
	let out = payload;
	for (const path of wire.clears) out = without(out, keysOf(path));
	for (const one of wire.settings) out = withValue(out, keysOf(one.path), one.value);
	return out;
}

/** The summary request: Pi's for the summary, checked against the cached request. Strict mode forbids missing-field fill, key stripping, trailing-item skipping, and continuation IDs. */
export function summaryPayload(
	params: unknown,
	prefix: CachedPrefix,
	cacheNeutral: ReadonlySet<string>,
	strict = false,
): { payload: Payload } | PrefixMismatch {
	if (!isPlainObject(params)) return { reason: "the provider payload is not an object" };
	if (strict) {
		const budget = params.max_output_tokens;
		if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1) {
			return { reason: "summary request lacks a valid positive max_output_tokens" };
		}
		return prefixMismatch(prefix.payload, params, prefix.key, new Set(), true) ?? { payload: params };
	}
	// An ordinary turn's limit or abort signal must never fill a missing summary field.
	const missing = Object.keys(prefix.payload).filter(
		(field) => !(field in params) && !UNCACHED_PATHS.some(([key]) => key === field),
	);
	const payload = { ...params, ...Object.fromEntries(missing.map((field) => [field, prefix.payload[field]])) };
	return prefixMismatch(prefix.payload, payload, prefix.key, cacheNeutral, false) ?? { payload };
}

/** Check the serialized body, including SDK field renames after Pi's payload hook. */
export function summaryLimitFailure(api: string, body: Payload | undefined, min: number, max: number) {
	let found = false;
	for (const [field, ...rest] of adapterOf(api)?.limitPaths ?? []) {
		const key = field === "config" ? "generationConfig" : field === "maxTokens" ? "max_tokens" : field;
		const limit = valueAt(body, [key, ...rest]);
		if (limit === undefined) continue;
		if (typeof limit !== "number" || !Number.isInteger(limit) || limit < min || limit > max)
			return `the summary request needs an integer output limit between ${min} and ${max} tokens`;
		found = true;
	}
	return found ? undefined : "the summary request carries no verifiable output limit";
}

function messagePreview(message: Message): string | undefined {
	let text: string | undefined;
	if (message.role === "user") {
		text = contentText(message.content);
	} else if (message.role === "assistant") {
		text = message.content
			.flatMap((block) =>
				block.type === "text"
					? [block.text]
					: block.type === "toolCall"
						? [`[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`]
						: [],
			)
			.join("\n");
	}
	text = text?.trim();
	if (!text) return undefined;
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

export interface KeptStart {
	text: string;
	fromEnd: number;
	count: number;
}

export function keptStart(
	entries: SessionEntry[],
	firstKeptEntryId: string,
	conversation: AgentMessage[],
): KeptStart | undefined {
	const projected = buildSessionProjection(entries).entries;
	const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (start === -1) return undefined;
	const sent = conversation.filter((message) => convertToLlm([message]).length > 0);
	let at = -1;
	for (const message of projected.slice(start).flatMap((entry) => entry.messages)) {
		at = sent.findLastIndex((candidate) => sameMessage(candidate, message));
		if (at !== -1) break;
	}
	if (at === -1) return undefined;
	const previews = convertToLlm(sent.slice(at)).map(messagePreview);
	const text = previews[0];
	return text
		? { text, fromEnd: previews.filter((preview) => preview === text).length, count: previews.length }
		: undefined;
}

export function summaryInstruction(kept: KeptStart, customInstructions: string | undefined): string {
	const repeated =
		kept.fromEnd > 1
			? ` Several kept messages begin with this text: it is number ${kept.fromEnd} of them, counting back from the end.`
			: "";
	const toolCalls = kept.text.includes("[tool call: ")
		? " Tool calls are written as [tool call: name arguments]."
		: "";
	const focus = customInstructions?.trim() ? `\n\nAdditional focus: ${customInstructions.trim()}` : "";
	return `Stop working on the task and do not call any tools. Write a structured context checkpoint summary of the earlier part of the conversation above. Another LLM will continue the work from your summary, followed by the last ${kept.count} messages of the conversation, which stay in context verbatim.

The kept messages start with the message that begins with the text below.${repeated}${toolCalls}

<kept-start>
${kept.text}
</kept-start>

Summarize only the messages before it, as if the conversation ended right there. Done lists only work finished before it. Whatever happens from that message on, including its tool calls, their results, and later replies, has not happened as far as your summary knows: leave it out, or list it under Next Steps if it was already planned.

If the conversation starts with an earlier summary, fold it into the new one: keep its facts, move finished items to Done, and update Next Steps.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages. Reply with the summary only, and stop it right before the message that begins with the <kept-start> text.${focus}`;
}

// Pi's chars/4 estimate is scaled by how the provider counted the summary request's messages.
export function piCompactionInput(
	{ messagesToSummarize, turnPrefixMessages, isSplitTurn, previousSummary }: SessionBeforeCompactEvent["preparation"],
	sent: AgentMessage[],
	sentTokens: number,
): number {
	const requestChars = (messages: AgentMessage[]) =>
		serializeConversation(convertToLlm(messages)).length + PI_PROMPT_CHARS;
	const splitTurn = isSplitTurn && turnPrefixMessages.length > 0;
	let chars = splitTurn ? requestChars(turnPrefixMessages) : 0;
	if (!splitTurn || messagesToSummarize.length > 0)
		chars += requestChars(messagesToSummarize) + (previousSummary?.length ?? 0);
	const estimated = sent.reduce((sum, message) => sum + estimateTokens(message), 0);
	return Math.ceil((chars / 4) * (sentTokens / estimated));
}

// Pi carries file lists forward only from its own compactions, so this merges the previous `details`.
export function checkpointSummary(
	text: string,
	fileOps: FileOperations,
	previousDetails: unknown,
): { summary: string; readFiles: string[]; modifiedFiles: string[] } {
	const read = new Set(fileOps.read);
	const modified = new Set([...fileOps.written, ...fileOps.edited]);
	if (isPlainObject(previousDetails)) {
		const { readFiles, modifiedFiles } = previousDetails;
		if (Array.isArray(readFiles)) for (const file of readFiles) if (typeof file === "string") read.add(file);
		if (Array.isArray(modifiedFiles))
			for (const file of modifiedFiles) if (typeof file === "string") modified.add(file);
	}
	const readFiles = [...read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	const sections = [
		text.replace(/<(read-files|modified-files)>[\s\S]*?<\/\1>/g, "").trim(),
		readFiles.length > 0 ? `<read-files>\n${readFiles.join("\n")}\n</read-files>` : "",
		modifiedFiles.length > 0 ? `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>` : "",
	];
	return { summary: sections.filter(Boolean).join("\n\n"), readFiles, modifiedFiles };
}
