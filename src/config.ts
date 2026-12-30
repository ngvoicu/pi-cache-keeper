import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";
import { isAzureRegion, parseAzureBindingKey, type AzureRegions, type AzureBillingRegion } from "./route-region.ts";

export interface CacheKeeperConfig {
	azureRegions: AzureRegions;
	cacheRetention: "short" | "long";
	/**
	 * Compact before the cache expires wherever the request has a published lifetime above zero, whatever its source, and
	 * the last answer confirms the cache (compact-policy.ts).
	 */
	compactBeforeExpiry: boolean;
	minContextTokens: number;
	/** Compact once the context fills this share of the model's window, 0 = off. */
	compactAtPercent: number;
	/** Compact once the context holds this many tokens, whatever the model's window, 0 = off. */
	compactAtTokens: number;
	/** Keep the prompt cache warm for this many minutes after Pi goes idle, 0 = off. */
	keepWarmMinutes: number;
	/** Read each model's input window, cache lifetimes and prices from providers.dev and put them into pi's models.json. */
	modelData: boolean;
}

export const DEFAULTS: Readonly<CacheKeeperConfig> = {
	azureRegions: {},
	cacheRetention: "short",
	compactBeforeExpiry: true,
	minContextTokens: 140_000,
	compactAtPercent: 90,
	compactAtTokens: 0,
	keepWarmMinutes: 0,
	modelData: true,
};

/** The values `/cache-keeper-settings` offers for compactAtPercent; 0 is "off". */
export const COMPACT_AT_PERCENTS = [0, 50, 60, 70, 75, 80, 85, 90, 95];
/** The values `/cache-keeper-settings` offers for compactAtTokens; 0 is "off". */
export const COMPACT_AT_TOKEN_CHOICES = [0, 150_000, 200_000, 300_000, 400_000, 500_000, 600_000, 800_000];
/** The values `/cache-keeper-settings` offers for minContextTokens. */
export const MIN_CONTEXT_CHOICES = [50_000, 100_000, 140_000, 200_000, 300_000, 500_000];
/** The values `/cache-keeper-settings` offers for keepWarmMinutes; 0 is "off". */
export const KEEP_WARM_CHOICES = [0, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
/** A cached summary request needs at least this many output tokens; with less room, Pi's compaction runs instead. */
export const MIN_SUMMARY_TOKENS = 16_000;
/** Room kept free for the summary instruction and token-count drift between Pi's estimate and the provider's count. */
const PROMPT_MARGIN_TOKENS = 4_000;

export const settingsPath = (agentDir: string) => join(agentDir, "settings.json");

function readSettings(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf8");
	return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** The key in pi's settings.json this extension reads and writes. */
export const SETTINGS_KEY = "cacheKeeper";

/** Whether `cacheKeeper.cacheRetention` is explicitly set in `agentDir/settings.json`. */
export function hasExplicitCacheRetention(agentDir: string): boolean {
	try {
		const saved = readSettings(settingsPath(agentDir))[SETTINGS_KEY];
		return isPlainObject(saved) && Object.hasOwn(saved, "cacheRetention") && saved.cacheRetention !== undefined;
	} catch {
		return false;
	}
}

/** Reject every spelling of a duplicate, even if one has a bad value. Never echo a malformed URL in a warning. */
function readAzureRegions(value: unknown): { azureRegions: AzureRegions; warning?: string } {
	if (value === undefined) return { azureRegions: DEFAULTS.azureRegions };
	const azureRegions: Record<string, AzureBillingRegion> = {};
	if (!isPlainObject(value)) return { azureRegions, warning: "cacheKeeper.azureRegions must be an object" };
	const seen = new Set<string>();
	const problems = new Set<string>();
	for (const [raw, region] of Object.entries(value)) {
		const key = parseAzureBindingKey(raw);
		if (!key) problems.add("expected https://host/deployment");
		else if (seen.has(key)) {
			delete azureRegions[key];
			problems.add("duplicate deployment after lowercasing the host");
		} else {
			seen.add(key);
			if (isAzureRegion(region)) azureRegions[key] = region;
			else problems.add("expected global, us, eu or apac");
		}
	}
	return problems.size
		? { azureRegions, warning: `cacheKeeper.azureRegions ignored invalid entries (${[...problems].join(", ")})` }
		: { azureRegions };
}

/**
 * The settings saved in `cacheKeeper` of `agentDir/settings.json` over the defaults, and the names of the keys there this
 * version does not know (an earlier or later version's): those are left out, and the file keeps them. A known key with a
 * bad value throws, except for individual Azure bindings, which are ignored with a warning.
 */
export function readConfig(agentDir: string): { config: CacheKeeperConfig; unknown: string[]; warning?: string } {
	const path = settingsPath(agentDir);
	const settings = readSettings(path);
	const saved: unknown = settings[SETTINGS_KEY];
	if (saved === undefined) return { config: { ...DEFAULTS }, unknown: [] };
	if (!isPlainObject(saved)) throw new Error(`${SETTINGS_KEY} in ${path} must be an object`);
	const unknown = Object.keys(saved).filter((name) => !Object.hasOwn(DEFAULTS, name));
	const {
		cacheRetention = DEFAULTS.cacheRetention,
		compactBeforeExpiry = DEFAULTS.compactBeforeExpiry,
		minContextTokens = DEFAULTS.minContextTokens,
		compactAtPercent = DEFAULTS.compactAtPercent,
		compactAtTokens = DEFAULTS.compactAtTokens,
		keepWarmMinutes = DEFAULTS.keepWarmMinutes,
		modelData = DEFAULTS.modelData,
	} = saved;
	const { azureRegions, warning } = readAzureRegions(saved.azureRegions);
	const values = {
		azureRegions,
		cacheRetention,
		compactBeforeExpiry,
		minContextTokens,
		compactAtPercent,
		compactAtTokens,
		keepWarmMinutes,
		modelData,
	};
	for (const name of Object.keys(DEFAULTS) as (keyof CacheKeeperConfig)[]) {
		const problem = valueProblem(name, values[name]);
		if (problem) throw new Error(`${SETTINGS_KEY}.${name} in ${path} ${problem}`);
	}
	return { config: values as CacheKeeperConfig, unknown, ...(warning ? { warning } : {}) };
}

export const loadConfig = (agentDir: string): CacheKeeperConfig => readConfig(agentDir).config;

/**
 * What the settings left out: keys of settings.json's `cacheKeeper` this version does not know, and keys of the
 * session's own settings entry it ignores. Undefined where nothing was left out.
 */
export function ignoredSettingsText(
	agentDir: string,
	unknown: readonly string[],
	ownIgnored: readonly string[],
	warning?: string,
): string | undefined {
	const parts = [
		...(warning ? [warning] : []),
		...(unknown.length > 0
			? [
					`${SETTINGS_KEY} in ${settingsPath(agentDir)} has keys this version does not know, ignored (the file keeps them): ${unknown.join(", ")}`,
				]
			: []),
		...(ownIgnored.length > 0
			? [
					`this session's own settings have keys this version ignores (unknown, the same for every session, or a bad value): ${ownIgnored.join(", ")}`,
				]
			: []),
	];
	return parts.length > 0 ? parts.join("; ") : undefined;
}

const wholeNumber = (value: unknown, max = Infinity): boolean =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

/** What is wrong with a value of a setting ("must be …"), or undefined when it is valid. */
function valueProblem(name: keyof CacheKeeperConfig, value: unknown): string | undefined {
	switch (name) {
		case "cacheRetention":
			return value === "short" || value === "long" ? undefined : 'must be "short" or "long"';
		case "compactBeforeExpiry":
		case "modelData":
			return typeof value === "boolean" ? undefined : "must be true or false";
		case "minContextTokens":
			return wholeNumber(value) ? undefined : "must be a whole number of tokens";
		case "compactAtPercent":
			return wholeNumber(value, 99) ? undefined : "must be a whole percentage from 1 to 99, or 0 for off";
		case "compactAtTokens":
			return wholeNumber(value) ? undefined : "must be a whole number of tokens, or 0 for off";
		case "keepWarmMinutes":
			return wholeNumber(value, 1440) ? undefined : "must be a whole number of minutes from 0 (off) to 1440";
	}
}

/**
 * The settings a session can set for itself, over the defaults: its own value wins for each key it set, every other key
 * follows the defaults. cacheRetention (applied per folder/session via request stream options without mutating
 * process-wide PI_CACHE_RETENTION) and modelData (Pi's models.json) are folder-level defaults shared by every session
 * in that agent folder.
 */
export const SESSION_KEYS = [
	"compactAtPercent",
	"compactAtTokens",
	"compactBeforeExpiry",
	"minContextTokens",
	"keepWarmMinutes",
] as const;
export type SessionKey = (typeof SESSION_KEYS)[number];
export type SessionSettings = Partial<Pick<CacheKeeperConfig, SessionKey>>;
/** The settings that stay the same for every session. */
export const GLOBAL_ONLY_KEYS = ["cacheRetention", "modelData", "azureRegions"] as const;
const isSessionKey = (name: string): name is SessionKey => (SESSION_KEYS as readonly string[]).includes(name);

/**
 * The custom entry (Pi's `appendEntry`, never sent to the model) that holds a session's own settings: `{ settings }`,
 * the whole set of the session's own values. The latest one on the current branch decides; `{ settings: {} }` is "back
 * to the defaults".
 */
export const SESSION_SETTINGS_TYPE = "cache-keeper-settings";

/**
 * The session's own values from one entry's data: only keys a session may set, with valid values. Anything else (a
 * global-only key, an unknown key, a bad value: another version's entry) is left out and named.
 */
export function readSessionSettings(data: unknown): { settings: SessionSettings; ignored: string[] } {
	const raw = isPlainObject(data) && isPlainObject(data.settings) ? data.settings : {};
	const settings: Record<string, unknown> = {};
	const ignored: string[] = [];
	for (const [name, value] of Object.entries(raw)) {
		if (isSessionKey(name) && valueProblem(name, value) === undefined) settings[name] = value;
		else ignored.push(name);
	}
	return { settings: settings as SessionSettings, ignored };
}

interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/** The session's own values on a branch (root to leaf): those of its latest settings entry, none without one. */
export function sessionSettingsOn(branch: readonly BranchEntry[]): { settings: SessionSettings; ignored: string[] } {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "custom" && entry.customType === SESSION_SETTINGS_TYPE)
			return readSessionSettings(entry.data);
	}
	return { settings: {}, ignored: [] };
}

/** The settings in effect: the session's own value for each key it set, the defaults for every other. */
export function settingsInEffect(defaults: CacheKeeperConfig, own: SessionSettings): CacheKeeperConfig {
	const merged = { ...defaults };
	for (const name of SESSION_KEYS) if (own[name] !== undefined) (merged as Record<string, unknown>)[name] = own[name];
	return merged;
}

/**
 * The session's own values with one key set (a value) or dropped (undefined), checked: a global-only or unknown key, or
 * a bad value, throws, and nothing changes.
 */
export function withSessionValue(own: SessionSettings, name: string, value: unknown): SessionSettings {
	if ((GLOBAL_ONLY_KEYS as readonly string[]).includes(name))
		throw new Error(`${name} is the same for every session: change it in the defaults`);
	if (!isSessionKey(name)) throw new Error(`${name} is not a setting a session can set`);
	const next: SessionSettings = { ...own };
	if (value === undefined) {
		delete next[name];
		return next;
	}
	const problem = valueProblem(name, value);
	if (problem) throw new Error(`${name} ${problem}`);
	(next as Record<string, unknown>)[name] = value;
	return next;
}

/** Whether two sets of a session's own values are the same. */
export function sameSessionSettings(a: SessionSettings, b: SessionSettings): boolean {
	return SESSION_KEYS.every((name) => a[name] === b[name]);
}

/** How long a save waits for the settings lock, and when a lock left behind counts as stale (as Pi's proper-lockfile). */
const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 10_000;

/**
 * Runs `fn` holding Pi's settings lock on `path`: the directory `<path>.lock`, made and removed the way Pi's own settings
 * saves make it (proper-lockfile, `realpath: false`), so a save here and one of Pi's, or of this extension in another
 * window, never interleave. A lock older than 10 s is stale and taken over. Waits up to 3 s, synchronously as Pi does.
 */
export function withSettingsLock<T>(path: string, fn: () => T): T {
	const lock = `${path}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				stale = statSync(lock).mtimeMs < Date.now() - LOCK_STALE_MS;
			} catch {
				continue; // released meanwhile
			}
			if (stale) {
				try {
					rmdirSync(lock);
				} catch {
					// another one took it over first
				}
				continue;
			}
			if (Date.now() >= deadline)
				throw new Error(`${path} is being saved by another Pi window (its lock ${lock} is held); try again`);
			const until = Date.now() + 20;
			while (Date.now() < until) {
				// Wait synchronously, as Pi's own settings lock does.
			}
		}
	}
	try {
		return fn();
	} finally {
		try {
			rmdirSync(lock);
		} catch {
			// already gone
		}
	}
}

/**
 * Writes the given keys into `cacheKeeper` in the global settings file, keeping every other setting (keys this version
 * does not know among them), and returns the new config. The file is read, merged and written under Pi's settings lock
 * (`withSettingsLock`), and only the keys of `patch` (the ones this window changed) are written over what is on disk
 * then: a save in another window in between keeps its keys.
 */
export function saveConfig(patch: Partial<CacheKeeperConfig>, agentDir: string): CacheKeeperConfig {
	const path = settingsPath(agentDir);
	withSettingsLock(path, () => {
		const settings = readSettings(path);
		const source = settings[SETTINGS_KEY];
		const current = isPlainObject(source) ? source : {};
		settings[SETTINGS_KEY] = { ...current, ...patch };
		writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
	});
	return loadConfig(agentDir);
}

export function autoCompactionEnabled(trustedProjectDir: string | undefined, agentDir: string): boolean {
	const enabled = (path: string) => (readSettings(path).compaction as { enabled?: unknown } | undefined)?.enabled;
	const project =
		trustedProjectDir === undefined ? undefined : enabled(join(trustedProjectDir, CONFIG_DIR_NAME, "settings.json"));
	return (project ?? enabled(settingsPath(agentDir))) !== false;
}

interface WindowedModel {
	contextWindow: number;
	maxTokens: number;
}

/**
 * Output tokens a summary request may use: the model's output limit, reduced so the prompt and the summary fit the
 * context window (as Pi's own compaction does). Undefined when either limit is unknown (0): an unknown limit is never
 * taken for infinity.
 */
export function summaryBudget(model: WindowedModel, promptTokens: number): number | undefined {
	if (!(model.maxTokens > 0) || !(model.contextWindow > 0)) return undefined;
	const budget = Math.min(model.maxTokens, model.contextWindow - promptTokens - PROMPT_MARGIN_TOKENS);
	return Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : undefined;
}

/**
 * The context size at which compacting "when full" starts: `percent` of the model's window or the `tokens` cap,
 * whichever comes first. Undefined when both are off, or only the percentage is set and the window is unknown.
 */
export function fullThreshold(model: WindowedModel, percent: number, tokens = 0): number | undefined {
	const share = percent > 0 && model.contextWindow > 0 ? Math.floor((model.contextWindow * percent) / 100) : undefined;
	if (tokens <= 0) return share;
	return share === undefined ? tokens : Math.min(share, tokens);
}
