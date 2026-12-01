import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";

/**
 * providers.dev's answers, held as received: where they are fetched, kept and read back. Nothing here works a value
 * out. The values are read from these answers by providers.dev's own rules (reading.ts, through shown.ts), and only
 * there.
 */

/** Where the model data comes from: a public, read-only API. No key, no account. */
export const DATA_SOURCE = "https://providers.dev";
const DATA_API = `${DATA_SOURCE}/api/v1`;
/** providers.dev is asked again once the saved data is this old. */
export const DATA_MAX_AGE_MS = 24 * 60 * 60_000;
const PAGE_SIZE = 200;
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * How the saved answers are held. Saved data of another reading (or of none) is not read, and fetched again once, even
 * when the dataset has not changed. 6: providers.dev's answers held as received (the summaries of the providers read,
 * their listings, the match of Pi's providers), read by its rules R1 to R8; nothing worked out from them is saved.
 * 7: the summaries keep pricing.introductory (R4: the introductory price before its list_from), and a listing that could
 * not be read (any failure but a 404, or an answer that is not a listing) is not saved as published.
 */
export const DATA_READING = 7;

const storePath = () => join(getAgentDir(), "cache-keeper-models.json");
const modelsPath = () => join(getAgentDir(), "models.json");
const label = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
export const modelsPathLabel = () => label(modelsPath());

/** Prices in USD per million tokens, in the shape of pi's `cost`. */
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

/** What this extension put into models.json for one model. */
export interface Written {
	contextWindow?: number;
	maxTokens?: number;
	promptCache?: { short?: number; long?: number };
	cost?: Cost;
}

/**
 * Which providers.dev providers one of Pi's providers is (providers.dev's /api/v1/pi-providers): with an API key, and
 * with a subscription login. Several: one of them, not known which. Empty: not on providers.dev. null: Pi has no such way in.
 */
export interface PiProviderMatch {
	apiKey: string[] | null;
	login: string[] | null;
}
/** Pi provider id → its match. */
export type PiProviderMap = Record<string, PiProviderMatch>;

export interface DataStore {
	version: 1;
	/** providers.dev's match of Pi's providers, as last read; absent: never read (then no Pi provider has an entry). */
	piProviders?: PiProviderMap;
	/** When providers.dev was last asked, and the dataset it answered with. */
	checkedAt?: number;
	datasetVersion?: string;
	generatedAt?: string;
	/** How `providers` and `listings` are held (DATA_READING). */
	reading?: number;
	/** providers.dev provider id → the summaries of its entries (`/api/v1/entries?provider=…`), cut to the fields the rules read. */
	providers: Record<string, unknown[]>;
	/** providers.dev provider id → its listing (`/api/v1/listings/{provider}`), cut the same way; null: it has none. */
	listings: Record<string, unknown>;
	/** pi provider id → model id → where the model really comes from, as the extension serving it last said. */
	upstreams: Record<string, Record<string, Route>>;
	/** pi provider id → model id → what this extension wrote into models.json. */
	written: Record<string, Record<string, Written>>;
}

export const emptyStore = (): DataStore => ({ version: 1, providers: {}, listings: {}, upstreams: {}, written: {} });

const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

/** Only the keys named, of an object; anything else as it is. */
const pick = (value: unknown, keys: readonly string[]): unknown => (isPlainObject(value) ? Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]])) : value);

/**
 * A summary of `/api/v1/entries`, cut to the fields providers.dev's reading rules read (reading.ts), each as received:
 * which entry it is, its access and billing, the price in effect, the safe values, the measured lifetimes, the
 * cache-retention and service-tier controls, and Pi's ref. The safe price keeps only the statement it names (its
 * tiers by size, for an answer before the price in effect carried them).
 */
export function heldSummary(entry: Record<string, unknown>): Record<string, unknown> {
	const safe = isPlainObject(entry.safe) ? entry.safe : {};
	const price = isPlainObject(safe.price) ? safe.price : {};
	const statement = Array.isArray(price.sources) ? price.sources.filter(isPlainObject).filter((one) => one.source === price.source).map((one) => pick(one, ["source", "tiers"])) : [];
	const lifetimes = isPlainObject(entry.cache_lifetime) && Array.isArray(entry.cache_lifetime.lifetimes) ? entry.cache_lifetime.lifetimes.map((one) => pick(one, ["retention_profile", "basis", "client", "lifetime_s"])) : [];
	const controls = isPlainObject(entry.request_controls) && Array.isArray(entry.request_controls.items) ? entry.request_controls.items.filter((item) => isPlainObject(item) && (item.id === "cache.retention" || item.id === "service_tier")) : [];
	const safeValue = (key: string) => pick(safe[key], ["value", "at_least", "source", "date", "unknown_reason"]);
	return {
		...(pick(entry, ["ref", "provider", "model", "name", "access", "price_from", "price_at_publication", "pi"]) as Record<string, unknown>),
		// introductory (API 1.21.0): the introductory price, in effect before its list_from (R4).
		pricing: pick(entry.pricing, ["billing", "introductory"]),
		safe: { input_window: safeValue("input_window"), max_output: safeValue("max_output"), cache_short: safeValue("cache_short"), cache_long: safeValue("cache_long"), price: { source: price.source ?? null, date: price.date ?? null, sources: statement } },
		cache_lifetime: { lifetimes },
		request_controls: { items: controls },
	};
}

/** A listing of `/api/v1/listings/{provider}`, cut to what the rules read of its models (R7, rows 19 and 20). */
export function heldListing(listing: Record<string, unknown>): Record<string, unknown> {
	const models = Array.isArray(listing.models) ? listing.models.map((row) => pick(row, ["id", "entry", "context_window", "max_input", "max_output", "input_modalities", "reasoning"])) : null;
	return { provider: listing.provider, models };
}

/** A summary as the store holds it: one the rules can read (a ref and a provider, the parts they look into). */
const readableSummary = (one: unknown): boolean =>
	isPlainObject(one) && typeof one.ref === "string" && typeof one.provider === "string" && typeof one.model === "string" && isPlainObject(one.safe) && isPlainObject(one.pricing) && isPlainObject(one.price_at_publication) && isPlainObject(one.cache_lifetime) && isPlainObject(one.request_controls);

/**
 * Where a model reached through a proxy really comes from, as the extension serving it says (the UPSTREAMS_EVENT, see
 * docs/proxies.md); this extension knows no proxy itself.
 */
export interface Upstream {
	/** The providers.dev provider of the entry (the entry split at its first slash), or what the proxy calls the upstream. */
	provider: string;
	/** The model's id there, when it differs from the proxy's. */
	model?: string;
	/** Reached with a subscription login (true) or an API key (false); absent when not known. Said, never a value's source. */
	subscription?: boolean;
	/**
	 * The providers.dev entry the gateway named for this upstream (`provider/model`): every value of the model is read
	 * from providers.dev for it (R2). Absent or null: the gateway named none, so the model has no entry and no value.
	 */
	entry?: string | null;
	/**
	 * Provimux's marker of the account that answered (the answer's `X-Provimux-Account`, as pi-provimux tells it): what
	 * the gateway adds there is that account's row's, never another account's naming the same entry.
	 */
	account?: string;
}

/** What may serve a proxy model: one of `upstreams` (several: not known which), else, when they fail, one of `fallbacks`. */
export interface Route {
	upstreams: Upstream[];
	fallbacks?: Upstream[];
	/**
	 * Every account the gateway lists for the model, in its order (pi-provimux with Provimux's contract 2): what each
	 * states. Absent: none listed, and the upstreams and fallbacks name the entries.
	 */
	accounts?: AccountRow[];
}

/** One account the gateway lists for a model, as it states it. Told, never worked out. */
export interface AccountRow {
	/** Provimux's marker of the account, where the row has one. */
	account?: string;
	/** A subscription login (true) or an API key (false); absent when not known. */
	subscription?: boolean;
	/** The gateway's priority of the account (an integer; the highest free one is tried first, accounts sharing it take
	 * turns); absent where it gives none or it can't be read: unknown. */
	priority?: number;
	/** The entries its recorded answers named, newest first. */
	answered: string[];
	/** The entry the gateway expects for the model on this account; null where its routing leaves a choice. */
	expected: string | null;
	/**
	 * What the gateway adds to a request on this account, by providers.dev control id: `{ "cache.retention": "1h" }`; {}:
	 * nothing. null: the gateway states that what it adds is unknown (a payload rule it is configured with can reach the
	 * request's cache fields), so the lifetime the request gets is unknown (R5). Kept as told, through the stored routes.
	 */
	adds: Record<string, string> | null;
}

/** The events: this extension asks proxy extensions where their models come from; they answer with the routes, and say what answered a request. */
export const REQUEST_EVENT = "model-upstreams:request";
export const UPSTREAMS_EVENT = "model-upstreams";
export const ANSWERED_EVENT = "model-upstreams:answered";
/** What answered, named further, just before ANSWERED_EVENT: `{ provider, model, entry, account? }` (pi-provimux). */
export const ENTRY_EVENT = "model-upstreams:answered-entry";

/** How a model is reached, as Pi or the proxy says: a subscription login ("sub"), an API key ("api"), or either. */
export type Via = "sub" | "api" | "sub or api";

/** Which kind of account the upstreams of a proxy's answer were, as the proxy said (shown beside "answered by"). */
export function accessVia(upstreams: Upstream[]): Via {
	const kinds = new Set(upstreams.map((upstream) => upstream.subscription));
	if (kinds.size !== 1 || kinds.has(undefined)) return "sub or api";
	return kinds.has(true) ? "sub" : "api";
}

/** The access of a providers.dev entry (row 4), as the footer words it; unknown: either. */
export const viaOf = (access: "subscription" | "api" | null): Via => (access === "subscription" ? "sub" : access === "api" ? "api" : "sub or api");

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

type Json = Record<string, unknown>;

/** A number Pi's models.json schema takes for a window, an output limit or a cache lifetime: finite and above 0. */
const positiveNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;
const finite = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
const RATES = ["input", "output", "cacheRead", "cacheWrite"] as const;
/** A cost Pi's schema takes: the four rates as numbers, and each tier with its threshold and the four rates. */
const validCost = (value: unknown): boolean =>
	isPlainObject(value) &&
	RATES.every((rate) => finite(value[rate])) &&
	(value.tiers === undefined || (Array.isArray(value.tiers) && value.tiers.every((tier) => isPlainObject(tier) && finite(tier.inputTokensAbove) && RATES.every((rate) => finite(tier[rate])))));

/**
 * The override fields of models.json this extension manages, with the parts of `promptCache` handled one by one, and
 * what Pi's schema (ModelConfig) takes for each: a value it rejects would make Pi refuse the whole file, so it is never
 * written (a lifetime of 0, a window or output limit that is not above 0); the extension keeps it for itself.
 */
const SLOTS: Array<{ get: (o: Written) => unknown; set: (o: Json, value: unknown) => void; remove: (o: Json) => void; read: (o: Json) => unknown; valid: (value: unknown) => boolean }> = [
	...(["contextWindow", "maxTokens", "cost"] as const).map((key) => ({
		valid: key === "cost" ? validCost : positiveNumber,
		get: (o: Written) => o[key],
		read: (o: Json) => o[key],
		set: (o: Json, value: unknown) => void (o[key] = value),
		remove: (o: Json) => void delete o[key],
	})),
	...(["short", "long"] as const).map((tier) => ({
		valid: positiveNumber,
		get: (o: Written) => o.promptCache?.[tier],
		read: (o: Json) => (isPlainObject(o.promptCache) ? o.promptCache[tier] : undefined),
		set: (o: Json, value: unknown) => {
			if (!isPlainObject(o.promptCache)) o.promptCache = {};
			(o.promptCache as Json)[tier] = value;
		},
		remove: (o: Json) => {
			if (!isPlainObject(o.promptCache)) return;
			delete o.promptCache[tier];
			if (Object.keys(o.promptCache).length === 0) delete o.promptCache;
		},
	})),
];

/** The values of `written` that are still in models.json as this extension wrote them. A changed one is the user's. */
export function ownedIn(override: unknown, written: Written | undefined): Written {
	const owned: Json = {};
	if (!written || !isPlainObject(override)) return owned;
	for (const slot of SLOTS) {
		const mine = slot.get(written);
		if (mine !== undefined && same(slot.read(override), mine)) slot.set(owned, mine);
	}
	return owned;
}

export interface OverridePlan {
	/** The new content of models.json; the object passed in is not changed. */
	file: Json;
	written: DataStore["written"];
	/** The models whose overrides changed. */
	changed: Array<{ provider: string; id: string }>;
}

/**
 * Puts the wanted values into the `modelOverrides` of models.json. `want` gives, for each of `models`, what this
 * extension should hold there; it is told which of its earlier values are still in place. A field the user set is
 * never touched. A value this extension wrote earlier and no longer wants, or wrote for a model that is not in
 * `models` any more, is removed, which brings pi's own value back.
 */
export function planOverrides(
	file: Json,
	written: DataStore["written"],
	models: Array<{ provider: string; id: string }>,
	want: (provider: string, id: string, owned: Written) => Written,
): OverridePlan {
	const next: Json = structuredClone(file);
	if (!isPlainObject(next.providers)) next.providers = {};
	const providers = next.providers as Json;
	const nextWritten: DataStore["written"] = {};
	const changed: OverridePlan["changed"] = [];
	const visit = (provider: string, id: string, wanted: ((owned: Written) => Written) | undefined) => {
		const providerNode = isPlainObject(providers[provider]) ? providers[provider] : undefined;
		const overrides = providerNode && isPlainObject(providerNode.modelOverrides) ? providerNode.modelOverrides : undefined;
		const existing = overrides && isPlainObject(overrides[id]) ? overrides[id] : undefined;
		const owned = ownedIn(existing, written[provider]?.[id]);
		const desired = wanted ? wanted(owned) : {};
		const target: Json = existing ?? {};
		const kept: Json = {};
		// The user's own definition of the model (`providers.<p>.models[]`): a field set there is the user's, and an
		// override would hide it, so this extension writes none for it (and takes back one it wrote).
		const definitions = providerNode && Array.isArray(providerNode.models) ? providerNode.models : [];
		const defined = definitions.find((one): one is Json => isPlainObject(one) && one.id === id);
		let touched = false;
		for (const slot of SLOTS) {
			const wantedValue = slot.get(desired);
			// A value Pi's schema rejects is not written.
			const value = wantedValue !== undefined && slot.valid(wantedValue) && !(defined && slot.read(defined) !== undefined) ? wantedValue : undefined;
			const current = slot.read(target);
			const mine = slot.get(owned) !== undefined;
			// Set by the user: theirs to keep.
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
		for (const id of Object.keys(ids)) if (!seen.has(`${provider}\n${id}`)) visit(provider, id, undefined);
	}
	if (Object.keys(providers).length === 0 && !isPlainObject(file.providers)) delete next.providers;
	return { file: next, written: nextWritten, changed };
}

export function loadStore(): DataStore {
	try {
		const parsed: unknown = JSON.parse(readFileSync(storePath(), "utf8"));
		if (!isPlainObject(parsed) || parsed.version !== 1) return emptyStore();
		const part = (key: string) => (isPlainObject(parsed[key]) ? parsed[key] : {});
		// Answers held by another reading (an earlier version's values, worked out from the answers) are not read: the
		// next refresh fetches the answers again. The routes and what was written into models.json stay.
		const current = parsed.reading === DATA_READING;
		const providers: DataStore["providers"] = {};
		if (current) for (const [id, list] of Object.entries(part("providers"))) if (Array.isArray(list)) providers[id] = list.filter(readableSummary);
		return {
			version: 1,
			...(current ? { checkedAt: positive(parsed.checkedAt), datasetVersion: typeof parsed.datasetVersion === "string" ? parsed.datasetVersion : undefined, reading: DATA_READING } : {}),
			...(current && typeof parsed.generatedAt === "string" ? { generatedAt: parsed.generatedAt } : {}),
			...(isPlainObject(parsed.piProviders) ? { piProviders: readMatchMap(parsed.piProviders) } : {}),
			providers,
			listings: current ? (part("listings") as DataStore["listings"]) : {},
			upstreams: loadRoutes(parsed.upstreams),
			written: part("written") as DataStore["written"],
		};
	} catch {
		// Missing, cut short or from another version: start again; the next refresh fills it.
		return emptyStore();
	}
}

/** Writes a file whole: a temporary file beside it, then a rename, so a reader sees the old file or the new one. */
export function writeAtomic(path: string, text: string, mode?: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text, mode === undefined ? undefined : { mode });
	if (mode !== undefined) chmodSync(temporary, mode);
	renameSync(temporary, path);
}

/** What the saved data's file is now (its time and size), to tell when another window saved new answers; none: no file. */
export function storeStamp(): string | undefined {
	try {
		const stat = statSync(storePath());
		return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
	} catch {
		return undefined;
	}
}

export function saveStore(store: DataStore): void {
	writeAtomic(storePath(), `${JSON.stringify(store)}\n`);
}

/** models.json as an object; `{}` when there is none. Throws when it is not plain JSON (pi allows comments in it). */
export function readModelsFile(): Json {
	const path = modelsPath();
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf8");
	const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	if (!isPlainObject(parsed)) throw new Error("it does not hold an object");
	return parsed;
}

/** Keeps the file's permissions: models.json can hold API keys. */
export function writeModelsFile(file: Json): void {
	const path = modelsPath();
	const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
	writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`, mode);
}

export interface FetchResponse {
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
}
export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponse>;

async function getJson(fetchImpl: Fetch, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": "pi-cache-keeper", ...headers }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
	if (!response.ok) throw new HttpStatusError(`${url} answered ${response.status}`, response.status);
	return response.json();
}

/** An answer with an HTTP error status: 404 is an answer (none published), anything else a failure to read. */
class HttpStatusError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

/** A provider id as providers.dev writes them; anything else in its match is not read. */
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const idList = (value: unknown): string[] | null | undefined => {
	if (value === null) return null;
	if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && PROVIDER_ID.test(id))) return undefined;
	return [...new Set(value as string[])];
};

/** The saved match: each Pi provider whose two lists read, as saved. */
function readMatchMap(value: Record<string, unknown>): PiProviderMap {
	const map: PiProviderMap = {};
	for (const [id, one] of Object.entries(value)) {
		if (!PROVIDER_ID.test(id) || !isPlainObject(one)) continue;
		const apiKey = idList(one.apiKey);
		const login = idList(one.login);
		if (apiKey !== undefined && login !== undefined) map[id] = { apiKey, login };
	}
	return map;
}

/** One way in of /api/v1/pi-providers (`{ providers, … }` or null) as a list of ids; undefined when it can't be read. */
const wayIn = (value: unknown): string[] | null | undefined => (value === null ? null : isPlainObject(value) ? idList(value.providers) : undefined);

/**
 * providers.dev's match of Pi's providers (/api/v1/pi-providers, since its API 1.11.0), page by page. An item that
 * can't be read is left out, so its provider is looked up by Pi's id. Throws when the list can't be read.
 */
export async function fetchPiProviders(fetchImpl: Fetch, signal?: AbortSignal): Promise<PiProviderMap> {
	const map: PiProviderMap = {};
	for (let offset: number | undefined = 0, pages = 0; offset !== undefined && pages < 20; pages += 1) {
		const body = await getJson(fetchImpl, `${DATA_API}/pi-providers?limit=${PAGE_SIZE}&offset=${offset}`, {}, signal);
		if (!isPlainObject(body) || !Array.isArray(body.data)) throw new Error("providers.dev answered without a list of Pi's providers");
		for (const item of body.data) {
			if (!isPlainObject(item) || typeof item.pi_provider !== "string" || !PROVIDER_ID.test(item.pi_provider)) continue;
			const apiKey = wayIn(item.api_key);
			const login = wayIn(item.login);
			if (apiKey !== undefined && login !== undefined) map[item.pi_provider] = { apiKey, login };
		}
		offset = positive(body.next_offset);
	}
	// A list without one of Pi's providers is not the match (an answer of something else): the saved one stays.
	if (Object.keys(map).length === 0) throw new Error("providers.dev listed none of Pi's providers");
	return map;
}

export interface Dataset {
	datasetVersion?: string;
	generatedAt?: string;
	/** providers.dev's match of Pi's providers, as read now; undefined when it could not be read (the saved one stays). */
	piProviders?: PiProviderMap;
	/** Why the match could not be read, when it could not. */
	piProvidersError?: string;
	providers: DataStore["providers"];
	/** A provider whose listing could not be read is not among them (not held, read again at the next refresh). */
	listings: DataStore["listings"];
	/** False when the saved data was already this dataset, so nothing was downloaded. */
	downloaded: boolean;
}

const metaOf = (body: unknown): { version?: string; generatedAt?: string } => {
	const meta = isPlainObject(body) && isPlainObject(body.meta) ? body.meta : undefined;
	return {
		...(typeof meta?.dataset_version === "string" ? { version: meta.dataset_version } : {}),
		...(typeof meta?.generated_at === "string" ? { generatedAt: meta.generated_at } : {}),
	};
};

/**
 * providers.dev's answers for the providers `providerIds` names: the summaries of their entries and their listings,
 * held as received (cut to the fields the rules read). One small request tells whether the dataset changed, and one
 * more reads providers.dev's match of Pi's providers, which says which providers those are (a function `providerIds`
 * is given the match: the one just read, else the saved one, else none). When the dataset did not change and every
 * provider is already held, as this version holds them (DATA_READING), nothing else is fetched. Throws when
 * providers.dev cannot be read, so the caller keeps what it has; a match that can't be read only leaves the saved one in
 * use.
 */
export async function fetchDataset(
	providerIds: string[] | ((match: PiProviderMap | undefined) => string[]),
	saved: DataStore,
	fetchImpl: Fetch,
	options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<Dataset> {
	const meta = metaOf(await getJson(fetchImpl, `${DATA_API}/meta`, {}, options.signal));
	const datasetVersion = meta.version;
	let piProviders: PiProviderMap | undefined;
	let piProvidersError: string | undefined;
	try {
		piProviders = await fetchPiProviders(fetchImpl, options.signal);
	} catch (error) {
		// A failure of this one request: the saved match, else none (no Pi provider has an entry until it is read).
		if (options.signal?.aborted) throw error;
		piProvidersError = error instanceof Error ? error.message : String(error);
	}
	const matched = piProviders ? { piProviders } : piProvidersError ? { piProvidersError } : {};
	const ids = typeof providerIds === "function" ? providerIds(piProviders ?? saved.piProviders) : providerIds;
	const complete = saved.reading === DATA_READING && ids.every((id) => saved.providers[id] !== undefined && Object.hasOwn(saved.listings, id));
	const generatedAt = meta.generatedAt ?? saved.generatedAt;
	if (!options.force && complete && datasetVersion !== undefined && datasetVersion === saved.datasetVersion) {
		return {
			datasetVersion,
			...(generatedAt ? { generatedAt } : {}),
			...matched,
			providers: Object.fromEntries(ids.map((id) => [id, saved.providers[id]])),
			listings: Object.fromEntries(ids.map((id) => [id, saved.listings[id]])),
			downloaded: false,
		};
	}
	const providers: DataStore["providers"] = {};
	const listings: DataStore["listings"] = {};
	const one = async (id: string) => {
		const summaries: unknown[] = [];
		for (let offset: number | undefined = 0; offset !== undefined; ) {
			const body = await getJson(fetchImpl, `${DATA_API}/entries?provider=${encodeURIComponent(id)}&limit=${PAGE_SIZE}&offset=${offset}`, {}, options.signal);
			if (!isPlainObject(body) || !Array.isArray(body.data)) throw new Error(`providers.dev answered without a list for ${id}`);
			for (const entry of body.data) if (isPlainObject(entry) && typeof entry.model === "string") summaries.push(heldSummary(entry));
			offset = positive(body.next_offset);
		}
		providers[id] = summaries.filter(readableSummary);
		// The provider's listing (R7, rows 19 and 20). A provider without one (404) has none: nothing is taken from
		// elsewhere. One that could not be read (a 503, a timeout, the network) is not held, and so not taken for none:
		// the data is not complete, and the next refresh reads it again.
		try {
			const body = await getJson(fetchImpl, `${DATA_API}/listings/${encodeURIComponent(id)}`, {}, options.signal);
			// Only a listing is held: an answer that is not one (`{}`, no `data`) is not "none published", and is read again.
			if (isPlainObject(body) && isPlainObject(body.data) && typeof body.data.provider === "string" && (Array.isArray(body.data.models) || body.data.models === null)) listings[id] = heldListing(body.data);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			if (error instanceof HttpStatusError && error.status === 404) listings[id] = null;
		}
	};
	// A few at a time: the list is short, and a public API deserves a light touch.
	const queue = [...ids];
	await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
		for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
	}));
	return { datasetVersion, ...(generatedAt ? { generatedAt } : {}), ...matched, providers, listings, downloaded: true };
}

/** The most grapheme clusters a reported id keeps: what a terminal shows of it. */
export const REPORTED_ID_CLUSTERS = 64;
/** The most code points one cluster of a reported id keeps (a base character and a few marks). */
const REPORTED_ID_CLUSTER_POINTS = 4;
/** A hard cap in UTF-16 code units, whatever the clusters are made of. */
export const REPORTED_ID_CODE_UNITS = 256;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * An id a proxy reported (an upstream's provider or model), cleaned once, where the report is read, so that no later use
 * can print it raw: control and format characters (an escape sequence's ESC, a line break, a bidi override) and other
 * blanks become one space, the ends are trimmed, each grapheme cluster keeps at most a few code points, and the id at most
 * {@link REPORTED_ID_CLUSTERS} clusters and {@link REPORTED_ID_CODE_UNITS} code units (cut at its end with "…").
 * Undefined for what is not a string, or nothing once cleaned: that upstream can't be read.
 */
export function cleanReportedId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	// A string far beyond the caps is looked at only as far as they reach.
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
	// Room for the "…": one cluster and one code unit.
	if (cut) {
		while (kept.length > 0 && (kept.length > REPORTED_ID_CLUSTERS - 1 || units + 1 > REPORTED_ID_CODE_UNITS)) units -= (kept.pop() as string).length;
	}
	const out = kept.join("").trim();
	if (!out) return undefined;
	return cut ? `${out}…` : out;
}

const parseUpstream = (value: unknown): Upstream | undefined => {
	if (!isPlainObject(value)) return undefined;
	const provider = cleanReportedId(value.provider);
	if (!provider) return undefined;
	// A model id given but unreadable (an empty one included) makes the upstream unreadable too; none given, the
	// upstream's own model.
	const model = value.model === undefined ? undefined : cleanReportedId(value.model);
	if (value.model !== undefined && !model) return undefined;
	// The entry the gateway named, as a key: the one thing a value is read for (R2). One given and unreadable: none.
	const entry = value.entry === undefined ? undefined : value.entry === null ? null : (cleanEntryId(value.entry) ?? null);
	return {
		provider,
		...(model ? { model } : {}),
		...(typeof value.subscription === "boolean" ? { subscription: value.subscription } : {}),
		...(entry !== undefined ? { entry } : {}),
		...(typeof value.account === "string" && cleanReportedId(value.account) === value.account ? { account: value.account } : {}),
	};
};

/** The most code units an entry keeps; a longer one can't be read. Entries are keys: never cut, only refused. */
const ENTRY_ID_CODE_UNITS = 512;

/**
 * An entry a gateway named (`<provider>/<model>`), as a key: whole, with control and format characters (which no
 * entry has) as a space. Undefined for what is not a string, nothing once cleaned, or longer than any entry. It is cut
 * only where it is shown.
 */
export function cleanEntryId(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > ENTRY_ID_CODE_UNITS) return undefined;
	const plain = value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
	return plain || undefined;
}

/** An entry as `/cache-keeper` shows it: whole up to a line's width, else its start and its end. */
export function shownEntry(entry: string, columns = 120): string {
	if (entry.length <= columns) return entry;
	const half = Math.floor((columns - 1) / 2);
	return `${entry.slice(0, half)}…${entry.slice(-half)}`;
}

/** ENTRY_EVENT's payload: the entry an answer named (null: none) and its account. */
export function parseEntryEvent(value: unknown): { provider: string; model: string; entry: string | null; account?: string } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
	const entry = value.entry === null ? null : cleanEntryId(value.entry);
	if (entry === undefined && value.entry !== null) return { provider: value.provider, model: value.model, entry: null };
	const account = cleanReportedId(value.account);
	return { provider: value.provider, model: value.model, entry: entry ?? null, ...(account ? { account } : {}) };
}

const parseUpstreams = (value: unknown): Upstream[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const list = value.map(parseUpstream);
	// One that cannot be read may still serve the model: the whole list is not known.
	return list.every((one) => one !== undefined) ? (list as Upstream[]) : [];
};

/** A proxy model's route as an event gives it; undefined when it is not one. */
export function parseRoute(value: unknown): Route | undefined {
	if (!isPlainObject(value)) return undefined;
	const upstreams = parseUpstreams(value.upstreams);
	if (!upstreams) return undefined;
	const fallbacks = parseUpstreams(value.fallbacks);
	const accounts = parseAccountRows(value.accounts);
	return { upstreams, ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}), ...(accounts ? { accounts } : {}) };
}

/**
 * The accounts of a route as the gateway states them. A row that can't be read makes the list unread: which accounts
 * the gateway may try is then not known from it (the upstreams and fallbacks stand). Entries are cleaned as keys; an
 * `adds` value that is not a string is left out. `adds: null` stays null (unknown); absent, it adds nothing.
 */
function parseAccountRows(value: unknown): AccountRow[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const rows: AccountRow[] = [];
	for (const row of value) {
		if (!isPlainObject(row) || !Array.isArray(row.answered)) return undefined;
		const answered = row.answered.map(cleanEntryId);
		if (answered.some((one) => one === undefined)) return undefined;
		const expected = row.expected === null || row.expected === undefined ? null : cleanEntryId(row.expected);
		if (expected === undefined) return undefined;
		const adds: Record<string, string> | null = row.adds === null ? null : {};
		if (adds && isPlainObject(row.adds)) for (const [id, one] of Object.entries(row.adds)) if (typeof one === "string" && cleanEntryId(id) === id) adds[id] = one;
		const account = cleanReportedId(row.account);
		const priority = typeof row.priority === "number" && Number.isInteger(row.priority) ? row.priority : undefined;
		rows.push({ ...(account ? { account } : {}), ...(priority !== undefined ? { priority } : {}), ...(typeof row.subscription === "boolean" ? { subscription: row.subscription } : {}), answered: answered as string[], expected, adds });
	}
	return rows;
}

/**
 * The UPSTREAMS_EVENT payload: `{ provider, models: { [modelId]: Route } }`, every model of that provider. Anything
 * else the payload carries (Provimux's figures, from an older pi-provimux) is not read: values come from providers.dev.
 */
export function parseUpstreamsEvent(value: unknown): { provider: string; models: Record<string, Route> } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || !value.provider || !isPlainObject(value.models)) return undefined;
	const models: Record<string, Route> = {};
	for (const [id, route] of Object.entries(value.models)) {
		const parsed = parseRoute(route);
		if (parsed) models[id] = parsed;
	}
	return { provider: value.provider, models };
}

/**
 * The routes saved in cache-keeper-models.json: each pi provider's routes go through the same parser as an
 * UPSTREAMS_EVENT, so what is loaded is cleaned the same way (a hand-edited file included), and a route the parser
 * refuses is not loaded.
 */
function loadRoutes(value: unknown): DataStore["upstreams"] {
	const routes: DataStore["upstreams"] = {};
	if (!isPlainObject(value)) return routes;
	for (const [provider, models] of Object.entries(value)) {
		const parsed = parseUpstreamsEvent({ provider, models });
		if (parsed && Object.keys(parsed.models).length > 0) routes[provider] = parsed.models;
	}
	return routes;
}

/**
 * The ANSWERED_EVENT payload: `{ provider, model, upstreams }`, what served the last request to a proxy model. An empty
 * list (`upstreams: []`, or one with an upstream that can't be read) is kept: it says this answer's route is unknown.
 */
export function parseAnsweredEvent(value: unknown): { provider: string; model: string; upstreams: Upstream[] } | undefined {
	if (!isPlainObject(value) || typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
	const upstreams = parseUpstreams(value.upstreams);
	return upstreams ? { provider: value.provider, model: value.model, upstreams } : undefined;
}

/** A token count as the footer writes it: "272k", "1.5M". */
export const tokenCount = (count: number) => (count >= 1_000_000 ? `${Number((count / 1_000_000).toFixed(1))}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count));
