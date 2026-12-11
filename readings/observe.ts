import { evaluateReading } from "./evaluate.ts";
import { isClaudeTtl, isObj, isStr } from "./guards.ts";
import { match, normalizeFacts, type RawFacts } from "./select.ts";
import {
	type AccountForecast,
	type AnsweredAttempt,
	CLAUDE_TTLS,
	type ClaudeBlock,
	type ClaudeObservation,
	type ClaudeSettled,
	type ClaudeTtl,
	type ControlSetting,
	type Reading,
	type RequestFacts,
	type WriteTokens,
} from "./types.ts";
import { parseAnsweredAttempt } from "./validate.ts";

/** What names one attempt: the request, the attempt within it, the account and the entry that answered. */
type AttemptKey = Pick<AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry">;

const arrayOrEmpty = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The value at a JSON Pointer (RFC 6901), or `undefined` once the path leaves the objects. */
function atPointer(root: unknown, pointer: string): unknown {
	let value = root;
	for (const token of pointer.split("/").slice(1)) {
		const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
		value = isObj(value) && Object.hasOwn(value, key) ? value[key] : undefined;
	}
	return value;
}

/**
 * The cache facts a request body states: its cache hint (the most specific retention option whose settings it
 * carries, else `none`) and, for Vercel, its caching option.
 */
export function observeCacheBody(
	reading: Reading,
	facts: RawFacts,
	body: unknown,
	block?: unknown,
): Partial<RequestFacts> {
	if (!isObj(body)) return {};
	const normalized = normalizeFacts(facts);
	if (reading.provider === "vercel") {
		return {
			request_option: body.caching === "auto" ? "caching:auto" : "caching:other",
			cache_hint: isStr(body.cache_ttl) ? body.cache_ttl : "none",
		};
	}
	if (reading.provider === "openai" && normalized.api === "responses") {
		const ttl = atPointer(block, "/prompt_cache_breakpoint/ttl") ?? atPointer(body, "/prompt_cache_options/ttl");
		return { cache_hint: isStr(ttl) ? ttl : "none" };
	}
	const options = [...(reading.controls["cache.retention"].options ?? [])].sort(
		(a, b) => b.settings.length - a.settings.length,
	);
	const isCarried = (setting: ControlSetting) => {
		const target = setting.scope === "request" ? body : block;
		return setting.location === "body" && atPointer(target, setting.path) === setting.value;
	};
	const carried = options.find(
		({ when, settings }) => settings.length > 0 && match(when, normalized) === true && settings.every(isCarried),
	);
	return { cache_hint: carried?.value ?? "none" };
}

function markerTtl(marker: unknown): ClaudeTtl | null {
	if (!isObj(marker) || marker.type !== "ephemeral") return null;
	if (!Object.hasOwn(marker, "ttl")) return "5m";
	return isClaudeTtl(marker.ttl) ? marker.ttl : null;
}

/** The lifetime each `cache_control` marker of a Claude request asks for, in wire order; `null` when unreadable. */
export function captureBlockTtls(body: unknown): AnsweredAttempt["block_ttls"] {
	if (!isObj(body)) return null;
	const slots = [
		body,
		...arrayOrEmpty(body.tools),
		...arrayOrEmpty(body.system),
		...arrayOrEmpty(body.messages).flatMap((message) => (isObj(message) ? arrayOrEmpty(message.content) : [])),
	];
	return slots.flatMap((slot) => {
		if (!isObj(slot) || !Object.hasOwn(slot, "cache_control")) return [];
		return [markerTtl(slot.cache_control)];
	});
}

/**
 * The cache hint a Claude block will carry once this account's gateway has handled it, or `unknown_rewrite` when
 * that cannot be told.
 */
export function forecastClaudeBlock(
	forecast: AccountForecast,
	block: ClaudeBlock,
): { cache_hint?: string; unknown_rewrite: boolean } {
	if (block.ttl && block.preserved) return { cache_hint: block.ttl, unknown_rewrite: false };
	if (!block.preserved || forecast.adds === null) return { unknown_rewrite: true };
	const added = forecast.adds["cache.retention"];
	if (added && block.eligible === null) return { unknown_rewrite: true };
	const cacheHint = added && block.eligible ? added : (block.client_default ?? "none");
	return { cache_hint: cacheHint, unknown_rewrite: false };
}

function isAllowed(status: string | null): boolean {
	const normalized = status?.trim().toLowerCase();
	return normalized === "allowed" || normalized === "allowed_warning";
}

/** `included` when the answer was allowed, `usage_credits` when only its overage was; unknown otherwise. */
function claudeBillingMode(observation: ClaudeObservation): string | null {
	if (!observation.credential_attributed) return null;
	if (isAllowed(observation.status)) return "included";
	const rejected = observation.status?.trim().toLowerCase() === "rejected";
	if (rejected && isAllowed(observation.overage)) return "usage_credits";
	return null;
}

export function observeClaudeAnswer(
	attempt: AttemptKey & Pick<AnsweredAttempt, "api" | "write_tokens">,
	observation: ClaudeObservation,
): AnsweredAttempt {
	return parseAnsweredAttempt({
		...attempt,
		gateway_protocol: 3,
		billing_mode: claudeBillingMode(observation),
		block_ttls: captureBlockTtls(observation.body),
	});
}

/** When every marker asks for one lifetime and no other is reported, the whole write was at that lifetime. */
function attributeWrites(
	reported: WriteTokens | null,
	blockTtls: AnsweredAttempt["block_ttls"],
	totalWritten: number | null,
): WriteTokens | null {
	if (totalWritten === null || !blockTtls?.length) return reported;
	const ttl = blockTtls[0];
	if (!ttl || !blockTtls.every((each) => each === ttl)) return reported;
	const other = ttl === "5m" ? "1h" : "5m";
	if ((reported?.[ttl] ?? totalWritten) !== totalWritten) return reported;
	if ((reported?.[other] ?? 0) !== 0) return reported;
	return { "5m": 0, "1h": 0, [ttl]: totalWritten };
}

/** The dollars a write cost, lifetime by lifetime; `null` when a count or its rate is unknown. */
function writeCost(
	reading: Reading,
	facts: RawFacts,
	generatedAt: string,
	writeTokens: WriteTokens | null,
): number | null {
	if (writeTokens === null) return null;
	let usd = 0;
	for (const ttl of CLAUDE_TTLS) {
		const count = writeTokens[ttl];
		if (count === 0) continue;
		const rate = evaluateReading(reading, { ...facts, cache_hint: ttl }, generatedAt).price[3] ?? null;
		if (count == null || rate === null) return null;
		usd += (count * rate) / 1_000_000;
	}
	return usd;
}

/**
 * What a Claude answer's cache write settled at, once its attempt record is known to be the same attempt on this
 * reading's entry: the billing mode, the lifetimes asked for, the tokens written at each, and their cost.
 */
export function settleClaudeWrite(
	reading: Reading,
	facts: RawFacts,
	generatedAt: string,
	answered: AttemptKey,
	record: AnsweredAttempt,
	totalWritten: number | null,
): ClaudeSettled {
	const sameAttempt =
		answered.request_id === record.request_id &&
		answered.attempt_id === record.attempt_id &&
		answered.account === record.account &&
		answered.entry === record.entry &&
		record.entry === `${reading.provider}/${reading.model}`;
	if (!sameAttempt)
		return { settled_mode: null, billing: null, block_ttls: null, write_tokens: null, write_usd: null };
	const { block_ttls, billing_mode } = record;
	const actual = { ...facts, api: record.api, billing_mode };
	const billing = evaluateReading(reading, actual, generatedAt).billing;
	const write_tokens = attributeWrites(record.write_tokens, block_ttls, totalWritten);
	const write_usd = writeCost(reading, actual, generatedAt, write_tokens);
	return { settled_mode: billing_mode, billing, block_ttls, write_tokens, write_usd };
}
