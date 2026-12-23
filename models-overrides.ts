/**
 * Pure models.json override planning, atomic persistence for owned overrides, gateway route view shapes,
 * and reported-id sanitization.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPlainObject } from "./cached-request.ts";
import { writeAtomic } from "./runtime.ts";

/** Where model data comes from: a public, read-only API. No key, no account. */
export const DATA_SOURCE = "https://providers.dev";
/** providers.dev is asked again once saved data is this old. */
export const DATA_MAX_AGE_MS = 24 * 60 * 60_000;

export const overridesStatePath = (agentDir: string) => join(agentDir, "cache-keeper-overrides.json");
const modelsPath = (agentDir: string) => join(agentDir, "models.json");
const label = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
export const modelsPathLabel = (agentDir: string) => label(modelsPath(agentDir));
export const overridesPathLabel = (agentDir: string) => label(overridesStatePath(agentDir));

/** Prices in USD per million tokens, in the shape of Pi's `cost`. */
export interface CostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}
export interface Cost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: CostTier[];
}

/** Pi's two cache switches, the only `compat` keys this extension writes (published-override.ts's `cacheSwitches`). */
export interface CacheSwitches {
	supportsExplicitPromptCacheMode?: boolean;
	supportsLongCacheRetention?: boolean;
}

/** What this extension put into `models.json` for one model. */
export interface Written {
	contextWindow?: number;
	maxTokens?: number;
	promptCache?: { short?: number; long?: number };
	cost?: Cost;
	compat?: CacheSwitches;
}

export type WrittenMap = Record<string, Record<string, Written>>;

/** One upstream view for a gateway model (from `provimux:bridge:v5` route or confirmed answer). */
export interface Upstream {
	/** The providers.dev provider of the entry, or the gateway upstream provider label. */
	provider: string;
	/** The model's id there, when it differs from the proxy's. */
	model?: string;
	/** Reached with a subscription login (true) or an API key (false); absent when unknown. */
	subscription?: boolean;
	/** The providers.dev entry named for this upstream (`provider/model`), or null if none. */
	entry?: string | null;
	/** Provimux's live marker of the account (`[as].<20 base32>`). */
	account?: string;
	/** Billing mode reported or forecast for this account (`"included"`, `"usage_credits"`, or null). */
	billingMode?: string | null;
}

/** One account listed by Provimux for a model (adapted from `provimux:bridge:v5` `GatewayAccountView`). */
export interface AccountRow {
	/** Provimux's marker of the account, where the forecast has one. */
	account?: string;
	/** A subscription login (true) or an API key (false); absent when unknown. */
	subscription?: boolean;
	/** The gateway's priority of the account (higher tries first; ties share a pool). */
	priority?: number;
	/** The entries its recorded answers named, newest first. */
	answered: string[];
	/** The entry the gateway expects for the model on this account; null where routing leaves a choice. */
	expected: string | null;
	/** What the gateway adds to a request on this account; `{}` = nothing, `null` = unknown rewrite. */
	adds: Record<string, string> | null;
	/** Forecast billing mode (`"included"`, `"usage_credits"`, or null). */
	billingMode?: string | null;
}

/** What may serve a gateway model from `provimux:bridge:v5`. */
export interface GatewayRouteSnapshot {
	upstreams: Upstream[];
	fallbacks?: Upstream[];
	accounts?: AccountRow[];
	registeredApi?: string;
}

/** How a model is reached: a subscription login ("sub"), an API key ("api"), or either. */
export type Via = "sub" | "api" | "sub or api";

/** Which kind of account the upstreams of a gateway answer were (shown beside "answered by"). */
export function accessVia(upstreams: readonly Upstream[]): Via {
	const kinds = new Set(upstreams.map((upstream) => upstream.subscription));
	if (kinds.size !== 1 || kinds.has(undefined)) return "sub or api";
	return kinds.has(true) ? "sub" : "api";
}

/** The access of a providers.dev entry as the footer words it; unknown: either. */
export const viaOf = (access: "subscription" | "api" | null): Via =>
	access === "subscription" ? "sub" : access === "api" ? "api" : "sub or api";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export type Json = Record<string, unknown>;

const positiveNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;
const finite = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
const RATES = ["input", "output", "cacheRead", "cacheWrite"] as const;
const validCost = (value: unknown): boolean =>
	isPlainObject(value) &&
	RATES.every((rate) => finite(value[rate])) &&
	(value.tiers === undefined ||
		(Array.isArray(value.tiers) &&
			value.tiers.every(
				(tier) => isPlainObject(tier) && finite(tier.inputTokensAbove) && RATES.every((rate) => finite(tier[rate])),
			)));

type Slot = {
	get: (o: Written) => unknown;
	set: (o: Json, value: unknown) => void;
	remove: (o: Json) => void;
	read: (o: Json) => unknown;
	valid: (value: unknown) => boolean;
};

/** One key of a nested object (`promptCache`, `compat`): the object is made on the first key and dropped with the last. */
function nestedSlot<Parent extends "promptCache" | "compat">(
	parent: Parent,
	key: keyof NonNullable<Written[Parent]>,
	valid: (value: unknown) => boolean,
): Slot {
	return {
		valid,
		get: (o) => (o[parent] as Record<string, unknown> | undefined)?.[key as string],
		read: (o) => (isPlainObject(o[parent]) ? o[parent][key as string] : undefined),
		set: (o, value) => {
			if (!isPlainObject(o[parent])) o[parent] = {};
			(o[parent] as Json)[key as string] = value;
		},
		remove: (o) => {
			const node = o[parent];
			if (!isPlainObject(node)) return;
			delete node[key as string];
			if (Object.keys(node).length === 0) delete o[parent];
		},
	};
}

export const SLOTS: Slot[] = [
	...(["contextWindow", "maxTokens", "cost"] as const).map((key) => ({
		valid: key === "cost" ? validCost : positiveNumber,
		get: (o: Written) => o[key],
		read: (o: Json) => o[key],
		set: (o: Json, value: unknown) => void (o[key] = value),
		remove: (o: Json) => void delete o[key],
	})),
	nestedSlot("promptCache", "short", positiveNumber),
	nestedSlot("promptCache", "long", positiveNumber),
	nestedSlot("compat", "supportsExplicitPromptCacheMode", (value) => typeof value === "boolean"),
	nestedSlot("compat", "supportsLongCacheRetention", (value) => typeof value === "boolean"),
];

/** The values of `written` still present verbatim in `models.json`. Anything changed belongs to the user. */
export function ownedIn(override: unknown, written: Written | undefined): Written {
	const owned: Json = {};
	if (!isPlainObject(written) || !isPlainObject(override)) return owned;
	for (const slot of SLOTS) {
		const mine = slot.get(written);
		if (mine !== undefined && same(slot.read(override), mine)) slot.set(owned, mine);
	}
	return owned;
}

export interface OverridePlan {
	/** New content of `models.json`; the input object is not mutated. */
	file: Json;
	written: WrittenMap;
	/** Models whose overrides changed. */
	changed: Array<{ provider: string; id: string }>;
}

/**
 * Plan `modelOverrides` updates for `models.json`, preserving user-edited fields and user-defined `models[]` fields,
 * while removing stale overrides previously written by this extension.
 */
export function planOverrides(
	file: Json,
	written: WrittenMap,
	models: Array<{ provider: string; id: string }>,
	want: (provider: string, id: string, owned: Written) => Written,
): OverridePlan {
	const next: Json = structuredClone(file);
	if (!isPlainObject(next.providers)) next.providers = {};
	const providers = next.providers as Json;
	const nextWritten: WrittenMap = {};
	const changed: OverridePlan["changed"] = [];
	const visit = (provider: string, id: string, wanted: ((owned: Written) => Written) | undefined) => {
		const providerNode = isPlainObject(providers[provider]) ? providers[provider] : undefined;
		const overrides =
			providerNode && isPlainObject(providerNode.modelOverrides) ? providerNode.modelOverrides : undefined;
		const existing = overrides && isPlainObject(overrides[id]) ? overrides[id] : undefined;
		const prior = isPlainObject(written[provider]) ? written[provider][id] : undefined;
		const owned = ownedIn(existing, prior);
		const desired = wanted ? wanted(owned) : {};
		const target: Json = existing ?? {};
		// A newer version's window may have recorded kinds of value this one does not know: they stay recorded.
		const kept: Json = isPlainObject(prior) ? structuredClone(prior) : {};
		for (const slot of SLOTS) slot.remove(kept);
		const definitions = providerNode && Array.isArray(providerNode.models) ? providerNode.models : [];
		const defined = definitions.find((one): one is Json => isPlainObject(one) && one.id === id);
		let touched = false;
		for (const slot of SLOTS) {
			const wantedValue = slot.get(desired);
			const value =
				wantedValue !== undefined && slot.valid(wantedValue) && !(defined && slot.read(defined) !== undefined)
					? wantedValue
					: undefined;
			const current = slot.read(target);
			const mine = slot.get(owned) !== undefined;
			if (current !== undefined && !mine) continue;
			if (value === undefined) {
				if (mine) {
					slot.remove(target);
					touched = true;
				}
				continue;
			}
			if (!same(current, value)) {
				slot.set(target, value);
				touched = true;
			}
			slot.set(kept, value);
		}
		if (touched) {
			changed.push({ provider, id });
			if (!isPlainObject(providers[provider])) providers[provider] = {};
			const node = providers[provider] as Json;
			if (!isPlainObject(node.modelOverrides)) node.modelOverrides = {};
			const all = node.modelOverrides as Json;
			if (Object.keys(target).length > 0) all[id] = target;
			else delete all[id];
			if (Object.keys(all).length === 0) delete node.modelOverrides;
			if (Object.keys(node).length === 0) delete providers[provider];
		}
		if (Object.keys(kept).length > 0) (nextWritten[provider] ??= {})[id] = kept as Written;
	};
	const seen = new Set<string>();
	for (const { provider, id } of models) {
		seen.add(`${provider}\n${id}`);
		visit(provider, id, (owned) => want(provider, id, owned));
	}
	for (const [provider, ids] of Object.entries(written)) {
		if (!isPlainObject(ids)) continue;
		for (const id of Object.keys(ids)) if (!seen.has(`${provider}\n${id}`)) visit(provider, id, undefined);
	}
	if (Object.keys(providers).length === 0 && !isPlainObject(file.providers)) delete next.providers;
	return { file: next, written: nextWritten, changed };
}

/** One reading of an ownership record file (`cache-keeper-overrides.json` or legacy `cache-keeper-models.json`). */
export type RecordRead =
	| { readonly status: "ok"; readonly written: WrittenMap }
	| { readonly status: "missing" }
	| { readonly status: "error"; readonly reason: string };

/**
 * Read the `written` map of a version-1 record file.
 * Returns `missing` ONLY when the file does not exist (`ENOENT`); every other I/O, JSON, shape, or version error
 * returns `error` so write paths never mistake an unreadable file for an empty record.
 */
export function readRecord(path: string): RecordRead {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
		return { status: "error", reason: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	} catch {
		return { status: "error", reason: "it is not JSON" };
	}
	if (!isPlainObject(parsed)) return { status: "error", reason: "it does not hold a JSON object" };
	if (parsed.version !== 1) {
		return { status: "error", reason: `its version is not 1 (${JSON.stringify(parsed.version) ?? "none"})` };
	}
	if (!isPlainObject(parsed.written)) return { status: "error", reason: "it has no written object" };
	return { status: "ok", written: parsed.written as WrittenMap };
}

/** True when `value` is a two-level plain-object map (`written[provider][model]`), allowing unknown fields inside entries. */
export function isValidWrittenMap(value: unknown): value is WrittenMap {
	if (!isPlainObject(value)) return false;
	return Object.values(value).every((m) => isPlainObject(m) && Object.values(m).every(isPlainObject));
}

/**
 * Read ownership records for a write path: returns `{}` ONLY when `cache-keeper-overrides.json` does not exist
 * (`ENOENT`), and throws on any I/O, parse, shape, or version error so callers never overwrite valid tracking.
 */
export function readWrittenOverrides(agentDir: string): WrittenMap {
	const result = readRecord(overridesStatePath(agentDir));
	if (result.status === "ok" && isValidWrittenMap(result.written)) return result.written;
	if (result.status === "missing") return {};
	const reason = result.status === "error" ? result.reason : "it has malformed written entries";
	throw new Error(`${overridesPathLabel(agentDir)} could not be read (${reason}), so it is left as it is`);
}

/** Load ownership records of fields this extension wrote into `models.json` (read-only; `{}` when absent or unreadable). */
export function loadWrittenOverrides(agentDir: string): WrittenMap {
	const result = readRecord(overridesStatePath(agentDir));
	return result.status === "ok" && isValidWrittenMap(result.written) ? result.written : {};
}

/** Save ownership records of fields this extension wrote into `models.json` (mode 0600, keeping `version: 1`). */
export function saveWrittenOverrides(agentDir: string, written: WrittenMap): void {
	writeAtomic(overridesStatePath(agentDir), `${JSON.stringify({ version: 1, written })}\n`, 0o600);
}

/** `models.json` as an object; `{}` ONLY when absent (`ENOENT`). Throws on I/O errors or non-plain JSON. */
export function readModelsFile(agentDir: string): Json {
	let text: string;
	try {
		text = readFileSync(modelsPath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	if (!isPlainObject(parsed)) throw new Error("it does not hold an object");
	return parsed;
}

/** Preserves existing file permissions because `models.json` may contain API keys. */
export function writeModelsFile(agentDir: string, file: Json): void {
	const path = modelsPath(agentDir);
	const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
	writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`, mode);
}

/** The most grapheme clusters a reported id keeps: what a terminal shows of it. */
export const REPORTED_ID_CLUSTERS = 64;
const REPORTED_ID_CLUSTER_POINTS = 4;
/** A hard cap in UTF-16 code units, whatever the clusters are made of. */
export const REPORTED_ID_CODE_UNITS = 256;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Sanitize an externally reported id (provider, model, account) once at ingestion:
 * strips control/format characters and collapses whitespace, caps code points per grapheme cluster,
 * and caps total clusters and UTF-16 code units with trailing `"…"`.
 */
export function cleanReportedId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const limit = REPORTED_ID_CODE_UNITS * REPORTED_ID_CLUSTER_POINTS * 2;
	const plain = value
		.slice(0, limit)
		.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ")
		.trim();
	const kept: string[] = [];
	let units = 0;
	let cut = value.length > limit;
	for (const { segment } of graphemes.segment(plain)) {
		const cluster = Array.from(segment).slice(0, REPORTED_ID_CLUSTER_POINTS).join("");
		if (kept.length >= REPORTED_ID_CLUSTERS || units + cluster.length > REPORTED_ID_CODE_UNITS) {
			cut = true;
			break;
		}
		kept.push(cluster);
		units += cluster.length;
	}
	if (cut) {
		while (kept.length > 0 && (kept.length > REPORTED_ID_CLUSTERS - 1 || units + 1 > REPORTED_ID_CODE_UNITS)) {
			units -= (kept.pop() as string).length;
		}
	}
	const out = kept.join("").trim();
	if (!out) return undefined;
	return cut ? `${out}…` : out;
}

const ENTRY_ID_CODE_UNITS = 512;

/** Sanitize a gateway-named entry key (`<provider>/<model>`). Refuses overlong strings instead of truncating. */
export function cleanEntryId(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > ENTRY_ID_CODE_UNITS) return undefined;
	const plain = value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
	return plain || undefined;
}

/** An entry formatted for `/cache-keeper` display: full up to `columns`, else start + `"…"` + end. */
export function shownEntry(entry: string, columns = 120): string {
	if (entry.length <= columns) return entry;
	const half = Math.floor((columns - 1) / 2);
	return `${entry.slice(0, half)}…${entry.slice(-half)}`;
}

/** Sanitize an upstream entry persisted inside a session custom entry. */
export function parseStoredUpstreams(value: unknown): Upstream[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: Upstream[] = [];
	for (const item of value) {
		if (!isPlainObject(item)) return [];
		const provider = cleanReportedId(item.provider);
		if (!provider) return [];
		const model = item.model === undefined ? undefined : cleanReportedId(item.model);
		if (item.model !== undefined && !model) return [];
		const entry =
			item.entry === undefined ? undefined : item.entry === null ? null : (cleanEntryId(item.entry) ?? null);
		const billingMode =
			item.billingMode === undefined
				? undefined
				: item.billingMode === null
					? null
					: (cleanReportedId(item.billingMode) ?? null);
		out.push({
			provider,
			...(model ? { model } : {}),
			...(typeof item.subscription === "boolean" ? { subscription: item.subscription } : {}),
			...(entry !== undefined ? { entry } : {}),
			...(typeof item.account === "string" && cleanReportedId(item.account) === item.account
				? { account: item.account }
				: {}),
			...(billingMode !== undefined ? { billingMode } : {}),
		});
	}
	return out;
}

/** A token count as the footer writes it: `"272k"`, `"1.5M"`. */
export const tokenCount = (count: number) =>
	count >= 1_000_000
		? `${Number((count / 1_000_000).toFixed(1))}M`
		: count >= 1000
			? `${Math.round(count / 1000)}k`
			: String(count);
