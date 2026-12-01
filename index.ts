import { createHash } from "node:crypto";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { calculateCost, contentText, type Api, type AssistantMessage, type Model, type Usage } from "@earendil-works/pi-ai";
import {
	compact,
	convertToLlm,
	getLastAssistantUsage,
	getLatestCompactionEntry,
	getSelectListTheme,
	getSettingsListTheme,
	keyHint,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, getKeybindings, Input, SettingsList, Text, type Component, type SettingItem } from "@earendil-works/pi-tui";
import { cacheTier, DATA_LIFETIME, expiryEvidence, latestWrite, lifetimeFor } from "./cache-state.ts";
import {
	fallbackChoiceParts,
	fallbackModelFit,
	fallbackModelLabel,
	fallbackModelParts,
	fallbackNeedTokens,
	fallbackRequestTokens,
	fallbackRowLines,
	fallbackUnusable,
	formatModelRef,
	modelSearchText,
	orderFallbackChoices,
	parseModelRef,
	summaryBody,
	type FallbackChoice,
	type FallbackRow,
	type LinePart,
} from "./fallback-compaction.ts";
import { estimate, FETCH_APIS, inTier, mayDispatch, unsentApi, missCostOf, REFUSED, refreshLimitOf, writeLimitOf, type Approved, type DispatchInput, type Estimate, type GatewayServing, type PaidKind, type Quote, type Verdict } from "./dispatch.ts";
import { cacheView, PeriodClock, startFacts, type CacheView, type StartFacts } from "./cache-clock.ts";
import { written } from "./lifetime-evidence.ts";
import {
	checkpointSummary,
	isPlainObject,
	keptStart,
	messageArrayKey,
	piCompactionInput,
	summaryInstruction,
	summaryPayload,
	trailingMessages,
	withLongSettings,
	withSharedPrefixCache,
	type CachedPrefix,
	type Payload,
	type PrefixMismatch,
} from "./cached-request.ts";
import {
	autoCompactionEnabled,
	COMPACT_AT_PERCENTS,
	COMPACT_AT_TOKEN_CHOICES,
	fullThreshold,
	KEEP_WARM_CHOICES,
	loadConfig,
	MIN_CONTEXT_CHOICES,
	MIN_SUMMARY_TOKENS,
	readSessionSettings,
	sameSessionSettings,
	saveConfig,
	SESSION_KEYS,
	SESSION_SETTINGS_TYPE,
	sessionSettingsOn,
	SETTINGS_KEY,
	settingsInEffect,
	summaryBudget,
	settingsPath,
	withSessionValue,
	withSettingsLock,
	type CacheKeeperConfig,
	type SessionKey,
	type SessionSettings,
} from "./config.ts";
import {
	appendTrace,
	comparison,
	describeTrace,
	formatDuration,
	formatRemaining,
	formatTokens,
	noticeOf,
	readTraces,
	SWITCHED_OFF,
	TRACE_PATH_LABEL,
	stopLabel,
	traceDetails,
	type ColdTrace,
	type CompactTrace,
	type TimerContext,
	type TraceEvent,
	type TraceRecord,
	type TraceUsage,
	type Trigger,
	type WarmStop,
	type WarmTrace,
} from "./trace.ts";
import {
	budgetReached,
	cachedShare,
	formatUsd,
	gateAllows,
	keepWarmLabel,
	keepWarmRule,
	MIN_WARM_CACHED_SHARE,
	WARM_LIMIT_RULE,
	limitWithinCap,
	outputLimitKey,
	payloadThinking,
	payloadTier,
	REPLAYABLE_APIS,
	requestCache,
	whyNotReplayable,
	spendingText,
	wantsWarm,
	warmLeadMs,
	warmPayload,
	type WarmBudget,
	type WarmSpending,
} from "./keep-warm.ts";
import {
	DATA_MAX_AGE_MS,
	DATA_READING,
	DATA_SOURCE,
	fetchDataset,
	parseAnsweredEvent,
	parseEntryEvent,
	parseUpstreamsEvent,
	type Upstream,
	ANSWERED_EVENT,
	ENTRY_EVENT,
	REQUEST_EVENT,
	UPSTREAMS_EVENT,
	loadStore,
	modelsPathLabel,
	storeStamp,
	planOverrides,
	readModelsFile,
	saveStore,
	viaOf,
	writeModelsFile,
	type DataStore,
	type Fetch,
	type PiProviderMap,
} from "./model-data.ts";
import {
	carriedLifetime,
	datasetOf,
	defaultLifetimeMs,
	endpointOf,
	fullyPriced,
	accountsRoute,
	namesOf,
	lowerBounds,
	profileValue,
	gatewayRoute,
	describeValues,
	longOption,
	piRoute,
	profileOf,
	publishedOverride,
	shownValues,
	tierLifetimes,
	valuedModel,
	type Route,
	type ShownValues,
} from "./shown.ts";
import { agentDirLabel, covers, firstSaid, noteMessage, readStop, rememberLoad, seenFor, stopPathLabel, writeStop, type StopRead } from "./stop-record.ts";
import { answerToPi, end, leave, mayLeave, onAgainst, settle, WAITING, warmer, type Warmer, type WarmPhase } from "./warm-period.ts";
import { formatFooter, lifetimesView, NOTE_ID_COLUMNS, sentView, servedText, servedView, tierInUse, type Countdown, type DataView, type FooterView, type KeepWarmView, type PriceView } from "./footer.ts";

/** A session's own value of a setting. */
type SessionValue = number | boolean | string;
/** The settings whose menu row steps through its values on Enter (the fallback compaction model opens a list instead). */
type CycledKey = Exclude<SessionKey, "fallbackCompactionModel">;

interface CapturedRequest {
	transcript: AgentMessage[];
	payload?: Payload;
	model: Model<Api>;
	at: number;
	/** The timestamp of the answer to this request, when that answer read or wrote the cache (message_end). */
	answeredAt?: number;
	/**
	 * The cache tier the request was sent for, recorded when it was captured: from the payload where it shows it
	 * (payloadTier), else the retention in force at that instant. A setting changed later does not change it.
	 */
	tier: "short" | "long";
	/**
	 * What the request's cache markers ask for (requestCache), where the payload was seen. Only the ownership decision
	 * and a period the extension keeps warm read the tier from here (R8).
	 */
	cache?: ReturnType<typeof requestCache>;
	/** The extension's shared-prefix cache (a 12-hour prefix) was applied: the request carries two cache lifetimes. */
	sharedPrefix?: boolean;
	/** When it was sent and when its answer ended, as places in the order of events (see `order`). */
	sentSeq?: number;
	answeredSeq?: number;
	/** Its answer says Pi re-sent the request in another form after the provider rejected it (RESENT_DIAGNOSTICS): the
	 * request captured here is not the one whose answer wrote the cache. */
	resent?: boolean;
}

/** What a proxy reported served a request of a model (ANSWERED_EVENT): the report whole, as one text, and when it came. */
interface RouteReport {
	at: number;
	/** Its place among the events that order a period's route: requests sent, answers ended, reports (see `order`). */
	seq: number;
	/** The model it is for, as `provider/id`. */
	key: string;
	/**
	 * The whole report, every field the proxy sent, keys in a fixed order: two reports are one route only when equal. A
	 * report that names no route (`upstreams: []`) is one of its own, equal to no other, an unnamed one included.
	 */
	identity: string;
	upstreams: Upstream[];
}
/** A value as JSON with its object keys sorted, so that equal reports read as equal text. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isPlainObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

/** A cache lifetime under this cannot carry a refresh: Pi's own warming keeps such a session, if anything does. */
const MIN_OWNED_LIFETIME_MS = 60_000;
// What Pi 1.5.2's Anthropic adapter adds to an answer whose request the provider rejected for its strict tools (a 400 over
// the provider's limits), after it re-sent the request without them: the answer's cache was written by the second form,
// not the request the extension saw first. Such a period is left to Pi. Later requests of the session are built without
// strict tools from the start, so they carry no such note and are captured as sent.
const RESENT_DIAGNOSTICS = new Set(["anthropic_strict_tools_fallback"]);
/**
 * The session entry that keeps, beside an answer, the providers.dev entry the gateway named for it (`{ model, at,
 * entry, upstreams }`, `at` the answer's timestamp), so what is shown after a resume, a model switch or `/tree` follows
 * that answer. Shown only: nothing the extension sends, books or writes into models.json reads it. Never drawn, never
 * sent to a model.
 */
const ANSWER_ROUTE_TYPE = "cache-keeper-answered";

/**
 * R9: per model (provider/id), how many refreshes in a row did not show a hit (a miss, or a refresh that settled without
 * reporting what it cost), and the models left to Pi's own warming
 * after two in a row, with when. A hit sets the run back to zero; /cache-keeper-warm clears both. A wrong lifetime
 * costs at most two missed refreshes, then nothing until the user starts warming again. Pi loads the extension again
 * (a new instance, its modules imported afresh) on /new, /resume, /fork and /reload, so the store is kept on
 * `globalThis` under a registered symbol: every instance in the process finds it, and it ends with the process. In
 * memory only.
 */
const WARM_MISSES = Symbol.for("pi-cache-keeper.warm-misses");
const MISSES_IN_A_ROW = 2;
/**
 * A refresh sent by the extension and not yet settled, per model, from any session of the process: while one is open,
 * no other refresh of that model leaves (it could be the second miss, not yet reported). A slow refresh settles when it
 * settles: the extension never cancels it for being slow, nor sends it again. One still open REFRESH_HOLD_MAX_MS after it
 * was sent stops holding the model back, so a stream that never settles cannot keep a model from being kept warm for
 * ever in later periods.
 */
const NO_USAGE = "the refresh reported no usage, so what it cost is unknown";
const NO_USAGE_CANCELLED = "the refresh was cancelled before it reported usage, so what it cost is unknown";
/** Why a refresh does not leave while another of the same period is out (see warm-period.ts). */
const OUT_REASON = "an earlier refresh of this idle period has not settled, and only a hit it reports lets the next one go out";
const SETTLING_REASON = "an earlier refresh of this model has not settled yet, and it may have missed the cache; tried again until the last safe moment";
const REFRESH_HOLD_MAX_MS = 10 * 60_000;
/** A refresh that did not show a hit and counts: a miss, or one that settled successfully without reported usage. */
type WithoutHit = "miss" | "unreported";
interface WarmMisses {
	counts: Map<string, number>;
	/** The kinds of the current run, the last two. */
	kinds: Map<string, WithoutHit[]>;
	fallback: Map<string, number>;
	/** What the two refreshes were that left a model to Pi. */
	fallbackKinds: Map<string, WithoutHit[]>;
	/** Per model: the refreshes on their way, by an id, with when each was sent. */
	inFlight: Map<string, Map<number, number>>;
}
function warmMissStore(): WarmMisses {
	const host = globalThis as Record<symbol, unknown>;
	const found = host[WARM_MISSES] as Partial<WarmMisses> | undefined;
	if (!(found?.counts instanceof Map) || !(found.fallback instanceof Map)) host[WARM_MISSES] = { counts: new Map(), fallback: new Map(), inFlight: new Map() };
	const store = host[WARM_MISSES] as WarmMisses;
	if (!(store.inFlight instanceof Map)) store.inFlight = new Map();
	if (!(store.kinds instanceof Map)) store.kinds = new Map();
	if (!(store.fallbackKinds instanceof Map)) store.fallbackKinds = new Map();
	return store;
}
let refreshIds = 0;

/**
 * One idle period, from one real answer (an answer that read or wrote the cache) to the next. With keep-warm on, either
 * the extension takes it at its start (`taken`, with a clock of its cache, cache-clock.ts) and keeps its cache warm,
 * telling Pi's own idle warming to stop, or Pi's warming decides alone, for the whole period: `notOwned` says why not.
 * Who warms a taken period is warm-period.ts's (`warmer`). The budget and what the refreshes have spent belong to the
 * period: only a new real answer starts them again, not a run that sent nothing.
 */
interface WarmPeriod {
	answeredAt?: number;
	/** When Pi went idle after the period's answer; the time limit counts from here. */
	idleSince: number;
	notOwned?: string;
	/** What the footer says of `notOwned`, in a few words; none where nothing is worth saying (no answer yet). */
	notOwnedLabel?: string;
	/** The session's model when the period started, as `provider/id`: the footer says nothing of the period for another. */
	model?: string;
	/** The extension took the period at its start: nothing kept it from it, and keep-warm read on then. */
	taken: boolean;
	/** The clock of a taken period's cache: the only thing that says when it expires. */
	clock?: PeriodClock;
	/** When the period's request was sent, as a place in the order of events: reports of its model since then are about
	 * its route. */
	since: number;
	/** What the log says of a taken period: its model and the lifetime it started with. */
	logged?: TimerContext;
	/**
	 * The period was the extension's until the evidence turned against its lifetime or its request was let go (see
	 * `changeHands`): it is Pi's from then on.
	 */
	handedOver?: "evidence" | "let go";
	/** The request of the period's answer; forgotten with the cached request (model switch, compaction, branch move). */
	request?: CapturedRequest;
	budget?: WarmBudget;
	/** The gate's quote for the period's request at its start: what each refresh must still rest on (entry, account). */
	quote?: Quote;
	spending: WarmSpending;
	/** Where the period's refreshes stand: waiting, one out, or ended (see warm-period.ts). Only its functions move it. */
	warm: WarmPhase;
	/** Why keeping warm ended for the rest of the period: a read of `warm`. */
	readonly ended?: { stop: WarmStop; reason: string };
	/** Keep-warm read on when the period started; a period started while it read off is never owned. */
	onAtStart: boolean;
	/** The expiry the refresh was decided for (sent, or too late), so it is not tried again for it. */
	doneFor?: number;
	/** The expiry for which "Pi is busy" was logged, so a refresh tried on every tick logs it once. */
	busyFor?: number;
	/**
	 * The id of the /cache-keeper-stop record the window had seen at the user's latest message when the period started
	 * (none: no record), set once (stop-record.ts). The period obeys a record that is not this one.
	 */
	seen: string | null;
	/** The stop the period obeys, set once (`obeyStop`): nothing warms it, the extension or Pi, for the rest of it. */
	stopped?: { id: string; at: number };
	/** What a taken period's cached request was written with, fixed at the period's start: the model and the cache tier. */
	fixed?: {
		model: string;
		tier: "short" | "long";
		requested: "short" | "long";
	};
}

interface CachedPath {
	request: CapturedRequest;
	prefix?: CachedPrefix;
	trailing: AgentMessage[];
	cache: CacheView;
}

/** The extension's one status in Pi's footer: the countdown, what went wrong, and the values in use (see footer.ts). */
const STATUS_KEY = "cache-keeper";
/** Why a period is Pi's once the extension let go of its request (a model switch, a branch move, a compaction). */
const REQUEST_LET_GO = "you switched the model or the branch, or the conversation was compacted, so the extension no longer has the request to re-send";
/** What the footer says of it, in a few words. */
const REQUEST_LET_GO_LABEL = "you switched model or branch, or compacted";
/**
 * The request forms whose cache markers `requestCache` reads: Anthropic Messages (`cache_control`) and OpenAI's Chat
 * Completions and Responses (Codex's and Azure's too). Pi's other adapters write theirs in forms it does not read
 * (Bedrock's `cachePoint`, Gemini's `cachedContent`), so for those the footer says nothing of what was sent.
 */
const MARKERS_READ: ReadonlySet<string> = new Set(["anthropic-messages", "openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses"]);
const httpFetch: Fetch = (url, init) => fetch(url, init);
const CARD_TYPE = "cache-keeper";
/** The saved entry of one refresh the extension sent: its line in the transcript, kept in the session (`{ level, text }`). */
const REFRESH_LINE_TYPE = "cache-keeper-refresh";
const PREFIX_MISMATCH = "pi-cache-keeper: request prefix differs from the cached request";
const BRIDGE_API = "claude-bridge";
const COMPACTION_ABORTED = "the compaction was aborted";
/**
 * Why this extension starts no compaction and sends no summary request for a model: providers.dev publishes no context
 * window for it. Pi may then compact after every answer (it reads an unknown window as 0); its own compaction runs, or
 * the model's extension cancels it.
 */
/** A refresh of the model data let go because model data was turned off: not a failure. */
class RefreshAborted extends Error {
	constructor() {
		super("model data from providers.dev was turned off");
	}
}
const WINDOW_UNKNOWN = "the model's context window is unknown (providers.dev publishes none for it)";
/** Why the extension takes no paid action: model data is off, so it knows no value from providers.dev. */
const MODEL_DATA_OFF_WARM = "model data from providers.dev is off, so this extension sends no refresh; keeping the cache warm is left to Pi";
/** Why no summary request is sent: a value it needs is not published (or model data is off). */
const OUTPUT_UNKNOWN = "the model's output limit is unknown (providers.dev publishes none for it)";
const PRICE_UNKNOWN_WARM = "providers.dev publishes no complete price for this request (input, output, cache read and cache write), so what a refresh costs and the miss it avoids are unknown; keeping the cache warm is left to Pi";
/** The cached path's reason where a taken period's expiry is unknown: Pi's own compaction runs, never the fallback model. */
const EXPIRY_UNKNOWN = "the prompt cache's expiry is unknown";
/** The model data was downloaded and is in use in this window, but could not be saved, or put into models.json. */
/**
 * How far new model data got before a step failed: not saved in cache-keeper-models.json; saved, with models.json as it
 * was; written into models.json, with Pi's models not reloaded; reloaded, with the model in use not selected again.
 */
type DataStage = "not saved" | "models.json unchanged" | "written, not loaded" | "loaded, not reselected";
class DataNotApplied extends Error {
	readonly stage: DataStage;
	constructor(stage: DataStage, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.stage = cause instanceof DataNotApplied ? cause.stage : stage;
	}
}
const FALLBACK_ROW_LABEL = "When the cache can't be used, compact with";
/** The fallback model list's first line, editing a session: drop its own value. Never a model reference (it has no slash). */
const FALLBACK_DEFAULT_PICK = "default";
const EXPIRY_LEAD_MS = 20_000;
const RETENTION_MARKER = "PI_CACHE_KEEPER_RETENTION";
const INTERACTIVE_OWNER = Symbol.for("pi-cache-keeper.interactive-long-retention");

// Only OpenAI keeps tool_choice out of the cached prefix; elsewhere changing it costs cache.
function isOpenAiResponses(model: Model<Api>): boolean {
	return model.provider === "openai" && model.api === "openai-responses";
}

/** The key the project's sessions share their prefix under, when Pi asks for the long retention. */
function sharedPrefixKey(cwd: string): string | undefined {
	if (process.env.PI_CACHE_RETENTION !== "long") return undefined;
	return `pi-${createHash("sha256").update(cwd).digest("hex").slice(0, 40)}`;
}

/**
 * A request's usage for the log and every text, at the ledger's estimate for it (never the cost Pi worked out from its
 * price); null: unknown.
 */
function traceUsage(usage: Usage, cost: number | null): TraceUsage {
	return { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost: cost ?? 0, ...(cost === null ? { costUnknown: true as const } : {}) };
}



function applyRetention(preferLong: boolean, interactive: boolean): void {
	const current = process.env.PI_CACHE_RETENTION;
	if (current !== undefined && process.env[RETENTION_MARKER] !== current) return;
	const host = globalThis as Record<symbol, unknown>;
	if (preferLong && interactive) {
		process.env.PI_CACHE_RETENTION = process.env[RETENTION_MARKER] = "long";
		host[INTERACTIVE_OWNER] = true;
	} else if (interactive || !host[INTERACTIVE_OWNER]) {
		delete process.env.PI_CACHE_RETENTION;
		delete process.env[RETENTION_MARKER];
		host[INTERACTIVE_OWNER] = false;
	}
}

/**
 * Per session id, how a refresh's line is saved in that session now: through the instance that runs it. Pi loads the
 * extension again on /reload, so a refresh sent by one instance can settle after the next took over the same session;
 * its line is saved through this, whichever instance sent it. Kept on `globalThis` for the process.
 */
const LINE_WRITERS = Symbol.for("pi-cache-keeper.line-writers");
interface LineWriter {
	hasUI: boolean;
	append: (line: { level: "info" | "warning"; text: string }) => void;
}
function lineWriters(): Map<string, LineWriter> {
	const host = globalThis as Record<symbol, unknown>;
	if (!(host[LINE_WRITERS] instanceof Map)) host[LINE_WRITERS] = new Map<string, LineWriter>();
	return host[LINE_WRITERS] as Map<string, LineWriter>;
}

/** A period changing hands: why, the end of its warming where it ended then, and the reason. */
type Handed = { stop?: WarmStop; reason: string; handedOver: "evidence" | "let go" };

/** A clock time for what the user reads: "14:02". */
const hhmm = (at: number) => new Date(at).toTimeString().slice(0, 5);

/** A row of the fallback compaction model's list: the value it picks, how it is drawn, and the text it is searched by. */
interface FallbackEntry {
	value: string;
	row: FallbackRow;
	search: string;
}

/**
 * The fallback compaction model's list, drawn as Pi's /model picker draws its models (Pi 1.6.0, model-selector.js
 * updateList): "→ " on the selected row and its id in the accent colour, "✓ " on the value in effect, the distinct name
 * and the `[provider]` badge muted; then the window, access and fit, muted. Its keys and its `maxVisible` rows around
 * the selection are Pi's select list's. Each row is laid out by fallbackRowLines: the id, name and badge whole, over a
 * second line where they need it; the window, access and fit cut first.
 */
function fallbackModelList(
	items: FallbackEntry[],
	current: string | undefined,
	searched: boolean,
	maxVisible: number,
	done: (value?: string) => void,
): Component & { handleInput: (data: string) => void } {
	// As Pi's picker: the list opens on the value in effect; a search selects its best match, the first.
	let selected = searched ? 0 : Math.max(0, items.findIndex((entry) => entry.value === current));
	let cached: { width: number; rows: LinePart[][][] } | undefined;
	const rowsAt = (width: number) => {
		if (cached?.width !== width) cached = { width, rows: fallbackRowLines(items.map((item) => item.row), width) };
		return cached.rows;
	};
	return {
		render: (width: number) => {
			const theme = getSelectListTheme();
			if (items.length === 0) return [theme.noMatch("  No matching models")];
			// As Pi's picker: the selection marker and the mark of the current model, 2 columns each; and, as Pi's select
			// list, 2 columns kept free at the right.
			const rows = rowsAt(Math.max(1, width - 6));
			const start = Math.max(0, Math.min(selected - Math.floor(maxVisible / 2), items.length - maxVisible));
			const end = Math.min(start + maxVisible, items.length);
			const lines: string[] = [];
			for (let i = start; i < end; i++) {
				const isSelected = i === selected;
				const draw = (part: LinePart) =>
					part.kind === "gap" ? part.text : part.kind === "id" || part.kind === "label" ? (isSelected ? theme.selectedText(part.text) : part.text) : theme.description(part.text);
				rows[i].forEach((parts, at) => {
					const marks = at > 0 ? "    " : `${isSelected ? theme.selectedPrefix("→ ") : "  "}${items[i].value === current ? theme.selectedPrefix("✓ ") : "  "}`;
					lines.push(`${marks}${parts.map(draw).join("")}`);
				});
			}
			if (start > 0 || end < items.length) lines.push(theme.scrollInfo(`  (${selected + 1}/${items.length})`.slice(0, Math.max(0, width - 2))));
			return lines;
		},
		invalidate: () => {
			cached = undefined;
		},
		handleInput: (data: string) => {
			const keys = getKeybindings();
			const last = items.length - 1;
			if (keys.matches(data, "tui.select.up")) selected = selected === 0 ? last : selected - 1;
			else if (keys.matches(data, "tui.select.down")) selected = selected === last ? 0 : selected + 1;
			else if (keys.matches(data, "tui.select.pageUp")) selected = Math.max(0, selected - maxVisible);
			else if (keys.matches(data, "tui.select.pageDown")) selected = Math.max(0, Math.min(last, selected + maxVisible));
			else if (keys.matches(data, "tui.select.confirm")) {
				const item = items[selected];
				if (item) done(item.value);
			} else if (keys.matches(data, "tui.select.cancel")) done();
		},
	};
}

export default function cacheKeeper(pi: ExtensionAPI) {
	// The /cache-keeper-stop record in place when the process first loaded the extension stops nothing (stop-record.ts).
	rememberLoad();
	// The defaults (cacheKeeper in the global settings), and this session's own values over them (the latest settings entry
	// on the current branch, read at session_start and after /tree; the menu changes it and saves it when it closes).
	let config = loadConfig();
	let own: SessionSettings = {};
	// The defaults as saved now: settings.json is read and parsed again at every decision that uses one (another window, or
	// another session of this process, may have saved them), in the menu and in /cache-keeper. A file that can't be read
	// or parsed leaves the last defaults that parsed. cacheRetention and modelData keep their own path (`config`): a change
	// of them is applied where it is made.
	let latest = config;
	const defaultsNow = (): CacheKeeperConfig => {
		try {
			latest = loadConfig();
		} catch {
			// The last defaults that parsed; read again at the next decision.
		}
		return latest;
	};
	const inEffect = (): CacheKeeperConfig => {
		const now = defaultsNow();
		const defaults = { ...config };
		for (const name of SESSION_KEYS) (defaults as Record<string, unknown>)[name] = now[name];
		return settingsInEffect(defaults, own);
	};

	let pendingTranscript: AgentMessage[] | undefined;
	let captured: CapturedRequest | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	// Set while a compaction the extension started itself is running.
	let ownTrigger: "expiry" | "full" | undefined;
	// The last "full" skip reason logged, so a context that stays past the mark logs each reason once.
	let lastFullSkip: string | undefined;
	// Set when compacting "when full" left the context past the mark, so it is not retried after every turn.
	let fullStuck: string | undefined;
	let compactionTrigger: Trigger | undefined;
	let decision: Extract<TraceRecord, { event: "compact" }> | undefined;
	let traceError: string | undefined;
	// Keeping the cache warm: the idle period (see WarmPeriod), whether an agent run is active (agent_start to
	// agent_settled), when this extension last refreshed the cache, the refresh in flight, and when Pi last decided to
	// refresh it itself.
	let period: WarmPeriod | undefined;
	// Whether keep-warm is on and for how long, from the saved settings, so a switch in any Pi window holds in every one
	// from the next decision on. Ownership, the decision handler, the countdown and the last gate all read it here.
	// Undefined when the settings cannot be read: then no refresh is sent and the handler returns nothing. A reading is
	// kept for the current millisecond (the countdown asks several times per tick); `fresh` reads again.
	let keepWarmRead: { at: number; value: { minutes: number } | undefined } | undefined;
	const keepWarmSetting = (fresh = false): { minutes: number } | undefined => {
		const now = Date.now();
		if (!fresh && keepWarmRead?.at === now) return keepWarmRead.value;
		let value: { minutes: number } | undefined;
		// This session's own value wins; without one, the defaults as saved now.
		if (own.keepWarmMinutes !== undefined) value = { minutes: own.keepWarmMinutes };
		else {
			try {
				value = { minutes: loadConfig().keepWarmMinutes };
			} catch {
				value = undefined;
			}
		}
		keepWarmRead = { at: now, value };
		return value;
	};
	const warmMinutes = (fresh = false) => keepWarmSetting(fresh)?.minutes ?? 0;
	// This session's own values change (read from the branch, or set in the menu): keep-warm is read again at once.
	// Compacting when full tries again once the mark in effect changed, whichever layer changed it (see `fullStuck`).
	const setOwn = (next: SessionSettings) => {
		own = next;
		keepWarmRead = undefined;
	};
	// The values saved on the current branch: what the menu compares with when it closes.
	let ownSaved: SessionSettings = {};
	const readOwn = (ctx: ExtensionContext) => {
		ownSaved = sessionSettingsOn(ctx.sessionManager.getBranch());
		setOwn(ownSaved);
	};
	// The /cache-keeper-stop record, read as the settings are: once per millisecond, `fresh` reads again.
	let stopRead: { at: number; value: StopRead } | undefined;
	const stopRecord = (fresh = false): StopRead => {
		const now = Date.now();
		if (!fresh && stopRead?.at === now) return stopRead.value;
		const value = readStop();
		stopRead = { at: now, value };
		return value;
	};
	// The request whose answer was the latest to read or write the cache: a later request that failed before using the
	// cache does not replace it.
	let answerRequest: CapturedRequest | undefined;
	let running = false;
	let warming: AbortController | undefined;
	let piWarmAt: number | undefined;
	// The session this instance runs (from its session_start), for what settles after its context went stale.
	let sessionId: string | undefined;
	// The expiries whose try to compact before them was spent, for the answer the countdown read them from: one try per
	// expiry, for every expiry that answer has had (a retention switched back returns to an expiry already tried), across
	// every start of the countdown. A new answer starts with none.
	const spent: { answer: number | undefined; expiries: Set<number> } = { answer: undefined, expiries: new Set() };
	const spentFor = (answer: number | undefined): Set<number> => {
		if (spent.answer !== answer) {
			spent.answer = answer;
			spent.expiries = new Set();
		}
		return spent.expiries;
	};
	// The one read of the cache everything reads (cache-clock.ts): the countdown and the footer, the refresh and its last
	// gate, compacting before expiry and its last check, the cached path's check, /cache-keeper and what Pi's warming is
	// told. For a period the extension took at its start, on its model and while the branch in front of the user still
	// holds its answer, the period's clock; otherwise exactly as with keep-warm off. The clock is told what is read now
	// (the route serving the model, the route's lifetime for the request's tier); what it says against the period goes to
	// who warms it (`changeHands`), recorded as a skip unless the caller takes it (`taken`). Its expiry is `sendBy`: where
	// it is unknown, nothing is sent.
	const look = (ctx: ExtensionContext, at: { model?: Model<Api>; entries?: SessionEntry[] } = {}, taken?: (handed: Handed) => void): CacheView => {
		lastCtx = ctx;
		const model = at.model ?? ctx.model;
		if (!model) return { regime: "plain", cached: false, replied: false };
		const entries = at.entries ?? ctx.sessionManager.getBranch();
		const key = `${model.provider}/${model.id}`;
		const p = period;
		// A taken period's model is read with what served it since its run started (its own report), else as configured.
		const mine = p?.taken === true && p.fixed?.model === key;
		const own = mine && p ? reportSince(model, p.since) : undefined;
		const served = servedModel(model);
		// The period's request carries the lifetime its values are read for.
		const asking = { request: (mine ? p?.request : undefined) ?? requestOf(model) };
		const routed = own ? servedModel(model, own.upstreams, asking) : configuredModel(model, asking);
		// The session's model is not the one the period's cached request was written with.
		if (p?.fixed && key !== p.fixed.model && model === ctx.model) handTo(ctx, p, { reason: `the model is now ${key}, the cached request was written with ${p.fixed.model}`, label: "the model changed" }, taken);
		const clock = p?.taken && p.fixed?.model === key ? p.clock : undefined;
		// The tier this model's latest request shows it asked for, as sent (not the retention Pi asks for now).
		// Before any request seen, the tier the gateway puts every request on, where it states one.
		const asked = (captured && `${captured.model.provider}/${captured.model.id}` === key ? shownTier(captured) : undefined) ?? gatewayTier(routeOf(model, lastServed(ctx, model)));
		const view = cacheView(
			served,
			entries,
			clock && p?.fixed ? { clock, on: warmMinutes() > 0, served: routed, routeKey: own?.identity ?? standIn(model), dataMs: lifetimeFor(routed, p.fixed.tier)?.ms, requested: p.fixed.requested } : undefined,
			asked,
		);
		if (p && view.regime === "period" && view.against) handTo(ctx, p, view.against, taken, view);
		return view;
	};
	// Why compacting before expiry may not rely on the cache's lifetime for `model` (cache-state.ts's expiryEvidence), on
	// the route that serves it and for the tier its latest request asked for; undefined where the evidence agrees.
	const expiryAgainst = (model: Model<Api>, entries: SessionEntry[]): string | undefined => {
		const key = `${model.provider}/${model.id}`;
		const asked = (captured && `${captured.model.provider}/${captured.model.id}` === key ? shownTier(captured) : undefined) ?? gatewayTier(routeOf(model, servedNow(model))) ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
		return expiryEvidence(servedModel(model), entries, asked);
	};
	// The last moment a refresh for a cache counted from `from` may leave: half the warm lead before its expiry.
	const lastSafeMoment = (from: number, lifetimeMs: number) => from + lifetimeMs - Math.floor(warmLeadMs(lifetimeMs, EXPIRY_LEAD_MS) / 2);
	// R9: each model's run of refreshes without a hit, and the models two in a row left to Pi (see WARM_MISSES).
	const misses = warmMissStore();
	// What the two refreshes without a hit were: misses, unreported ones, or one of each.
	const withoutHit = (kinds: readonly WithoutHit[] | undefined): string =>
		kinds?.every((k) => k === "miss") ? "both missed the cache" : kinds?.every((k) => k === "unreported") ? "neither reported what it cost" : "one missed the cache, one did not report what it cost";
	const fallbackLine = (model: string, at: number) =>
		`two refreshes in a row without a hit for ${model} (the last at ${new Date(at).toTimeString().slice(0, 5)}): ${withoutHit(misses.fallbackKinds.get(model))}, so it is left to Pi's own warming; /cache-keeper-warm starts keeping it warm again`;
	const fallbackFor = (model: Model<Api> | undefined): { key: string; at: number } | undefined => {
		const key = model && `${model.provider}/${model.id}`;
		const at = key === undefined ? undefined : misses.fallback.get(key);
		return key !== undefined && at !== undefined ? { key, at } : undefined;
	};
	// A refresh's evidence, counted per model: a miss, or a successful refresh that reported no prompt (what it cost is
	// unknown), adds one; a hit sets the run back to zero. The second in a row leaves the model to Pi (true once, when that
	// happens). Touches no session context.
	const recordRefresh = (model: string, verdict: "hit" | WithoutHit, at: number): boolean => {
		if (verdict === "hit") {
			misses.counts.delete(model);
			misses.kinds.delete(model);
			return false;
		}
		const count = (misses.counts.get(model) ?? 0) + 1;
		misses.counts.set(model, count);
		const kinds = [...(misses.kinds.get(model) ?? []), verdict].slice(-MISSES_IN_A_ROW);
		misses.kinds.set(model, kinds);
		if (count < MISSES_IN_A_ROW || misses.fallback.has(model)) return false;
		misses.fallback.set(model, at);
		misses.fallbackKinds.set(model, kinds);
		return true;
	};
	// Whether a refresh of this model, sent from any session of this process, is still on its way (see REFRESH_HOLD_MAX_MS).
	const unsettled = (model: string): boolean => {
		const open = misses.inFlight.get(model);
		if (!open) return false;
		const now = Date.now();
		for (const [id, sentAt] of open) if (now - sentAt >= REFRESH_HOLD_MAX_MS) open.delete(id);
		if (open.size === 0) misses.inFlight.delete(model);
		return open.size > 0;
	};
	// Why the extension cannot take a period, from facts that last for the period, with what the footer says of it in a
	// few words; else the clock of the period's cache.
	const whyNotOwned = (
		state: StartFacts | undefined,
		model: Model<Api> | undefined,
		route: { identity: string; changed?: "while out" | "after the answer" | "unnamed"; upstreams?: Upstream[] },
		ctx: ExtensionContext,
	): { reason: string; label?: string } | { clock: PeriodClock; quote: Quote } => {
		const no = (label: string | undefined, reason: string) => ({ reason, ...(label ? { label } : {}) });
		const fellBack = fallbackFor(model);
		// While it lasts the footer says it on its own; after /cache-keeper-warm the period stays Pi's until the next answer.
		if (fellBack) return no("until your next message", fallbackLine(fellBack.key, fellBack.at));
		if (state?.answeredAt === undefined) return no(undefined, "no answer has read or written the prompt cache yet");
		// A refresh is paid: the extension sends one only on values providers.dev publishes. With model data off it knows
		// none, whatever the answer reported.
		if (!modelDataOn()) return no("model data off", MODEL_DATA_OFF_WARM);
		// Before the lifetime: an unnamed route has no data of its own, and that is not why the period is Pi's.
		if (route.changed === "unnamed") return no("the route is unknown", "the proxy did not name the route that served the last answer, so which route's cache it wrote is not known");
		if (!state.lifetime) return no("no cache lifetime", "the cache lifetime is unknown");
		if (state.lifetime.ms < MIN_OWNED_LIFETIME_MS) return no("lifetime under a minute", `the cache lifetime (${formatDuration(state.lifetime.ms)}) is under a minute, the shortest this extension keeps warm`);
		// The same state the countdown reads: without a cached answer there is no expiry to keep warm.
		if (!state.cached) return no("last answer used no cache", "the last answer did not use the prompt cache");
		// R7 at the period's start: the period's own expiry (the answer's time, stamped when it started streaming, plus the
		// lifetime) leaves no time for a refresh when Pi goes idle: its last safe moment, the one the refresh timer uses,
		// has passed. A safe re-send can't be proven, so Pi's warming, which may have refreshed during the run, goes on.
		if (state.answeredAt !== undefined && Date.now() > lastSafeMoment(state.answeredAt, state.lifetime.ms)) {
			return no("no time to refresh", "the cache counted from the last answer, which started streaming more than one cache lifetime before its end, reached its last safe refresh moment before Pi went idle");
		}
		const request = answerRequest;
		if (!request || request.answeredAt !== state.answeredAt) return no("request not seen", "the request of the last answer was not captured");
		if (request.resent) {
			return no("request re-sent", "Pi re-sent the last answer's request in another form after the provider rejected it (strict tools over the provider's limits), so the request the extension saw is not the one whose cache the answer wrote");
		}
		if (!request.payload) return no("no request to re-send", `${request.model.api} requests cannot be re-sent`);
		// The same checks the refresh makes, on the payload as it was sent: only where a refresh is proven to go out with
		// its output capped (see REPLAYABLE_APIS) does the extension keep the cache warm and stop Pi's warming.
		if (!REPLAYABLE_APIS.has(request.model.api)) return no(`${request.model.api} not re-sent`, `this API's requests are not re-sent by the extension (${request.model.api})`);
		if (!messageArrayKey(request.payload)) return no("request not checkable", `the ${request.model.api} request has no message list the extension can check`);
		if (!outputLimitKey(request.payload)) return no("no output limit", "the request carries no output limit the extension can cap");
		const thinking = whyNotReplayable(request.payload);
		if (thinking) return no("thinking on", thinking);
		// R8: the tier is the one the request as sent asks for, never the setting. One lifetime for the whole request, the
		// one the period would fix; no attempt to work out another.
		const cache = request.cache ?? requestCache(request.payload);
		if (cache.unreadable) return no("unreadable cache marker", `the request carries a cache marker the extension does not read (${cache.unreadable})`);
		if (request.sharedPrefix || cache.mixed) return no("several cache lifetimes", "the request carries more than one cache lifetime");
		// The proxy reported different routes for the model during the answer's run (also between the answer and Pi going
		// idle): which cache the answer wrote is not known.
		if (route.changed === "while out") return no("the route changed", "the proxy reported different routes for this model while the last answer's request was out, so which route's cache it wrote is not known");
		if (route.changed === "after the answer") {
			return no("the route changed", "the proxy reported a route for this model after the last answer ended that is not the answer's own (or none for the answer itself), so which route's cache the answer wrote is not known");
		}
		// The period's lifetime, whether everything seen so far agrees with it, and whether it is the one the start facts
		// count with (cache-clock.ts, lifetime-evidence.ts): the clock of the period's cache, else why not.
		// providers.dev's values for the route that served the answer (else what may serve it), for the request as sent.
		const asking = { request, ...(state.answerPrompt !== undefined ? { tokens: state.answerPrompt } : {}) };
		const routed = route.upstreams ? servedModel(request.model, route.upstreams, asking) : configuredModel(request.model, asking);
		// The gate (dispatch.ts), as each refresh will meet it: model data, the one account and entry that served the
		// answer, its marker, and the whole price of this request at its size and lifetime. Refused, the period is Pi's.
		const gated = quoteFor("refresh", ctx, { model: request.model, request, size: state.answerPrompt ?? 0, ...(route.upstreams ? { served: route.upstreams } : {}) });
		if (!gated.ok) return no(refusalLabel(gated.reason), gated.reason === REFUSED.price ? PRICE_UNKNOWN_WARM : gated.reason);
		const tier = shownTier(request, route.upstreams) ?? cache.tier;
		const started = PeriodClock.start({ facts: state, api: request.model.api, cache, dataMs: lifetimeFor(routed, tier)?.ms, defaultMs: defaultMsOf(request.model, route.upstreams), routeKey: route.identity });
		if ("declined" in started) return started.declined;
		// Owned or left alone, never in between: where one refresh costs as much as the miss it avoids, the gate would
		// stop the first refresh, so the period is not taken from Pi at all.
		// providers.dev's prices are enough to say no: where they make a refresh cost as much as a miss, no budget makes it pay.
		if (refreshLimitOf(gated.quote) < 1) return no("a refresh costs a miss", "at this model's prices a refresh costs as much as a miss");
		return { clock: started.clock, quote: gated.quote };
	};
	// Pi is idle. After a run that brought a new real answer (or at a session's start) a new period starts; after one that
	// sent nothing, the period goes on, with its spending and its time limit.
	const goIdle = (ctx: ExtensionContext, fresh = false) => {
		lastCtx = ctx;
		running = false;
		let requested = answerRequest?.tier ?? answerRequest?.cache?.tier ?? "short";
		const model = ctx.model;
		// The route of the period's answer: the report of its model that came while the answer's request was out, between
		// its sending and the answer's end (none reported: the configured upstreams stand in). Reports in that window that
		// differ leave it unknown; so does a report of the model after the answer's end, before Pi went idle, that is not
		// the answer's own (or any, where none came for the answer): it may be another request's, on another route.
		const key = model ? `${model.provider}/${model.id}` : "";
		const asked = answerRequest && `${answerRequest.model.provider}/${answerRequest.model.id}` === key ? answerRequest : undefined;
		const sentSeq = asked?.sentSeq ?? order;
		const answeredSeq = asked?.answeredSeq ?? order;
		const ofModel = runLog.filter((r) => r.key === key);
		const inWindow = ofModel.filter((r) => r.seq > sentSeq && r.seq < answeredSeq);
		const reported = inWindow[0];
		const later = ofModel.filter((r) => r.seq > answeredSeq);
		// The period's tier, read on the row of the account its answer named (its additions included): the tier the request
		// reached the provider on, not the one read on every account the gateway lists when it was sent.
		if (reported && reported.upstreams.length === 1 && reported.upstreams[0]?.account && asked) requested = shownTier(asked, reported.upstreams) ?? requested;
		const route = {
			identity: reported?.identity ?? (model ? standIn(model) : "none reported"),
			// An answer whose report names no route (`upstreams: []`) has an unknown route: nothing is warmed on a guess.
			changed: reported?.upstreams.length === 0
				? ("unnamed" as const)
				: inWindow.some((r) => r.identity !== reported?.identity)
				? ("while out" as const)
				: later.some((r) => reported === undefined || r.identity !== reported.identity)
					? ("after the answer" as const)
					: undefined,
			...(reported ? { upstreams: reported.upstreams } : {}),
		};
		const asking = { request: answerRequest };
		const state = model ? startFacts(reported ? servedModel(model, reported.upstreams, asking) : configuredModel(model, asking), ctx.sessionManager.getBranch(), requested) : undefined;
		const answeredAt = state?.answeredAt;
		if (!fresh && period && (answeredAt === undefined || answeredAt === period.answeredAt)) return;
		// A real answer: evidence again, so paid actions may resume (a refusal ended them until now).
		paidHalted = undefined;
		const took = whyNotOwned(state, answerRequest?.model ?? ctx.model, route, ctx);
		const why = "reason" in took ? took : undefined;
		const clock = "clock" in took ? took.clock : undefined;
		const request = clock ? answerRequest : undefined;
		const onAtStart = warmMinutes(true) > 0;
		// The budget at the gate's quote for the period's request (its size, its lifetime, the account that served it): a
		// refresh's expected cost, and one cache miss.
		const startQuote = "quote" in took ? took.quote : undefined;
		// The period's limit, fixed here from the quote: as many refreshes as one cache miss pays for, and a tenth of the
		// context in reported cache writes. What the ledger books later never moves it.
		const budget: WarmBudget | undefined =
			request && startQuote ? { priced: true, refreshCost: startQuote.expected, missCost: missCostOf(startQuote), refreshLimit: refreshLimitOf(startQuote), writeLimit: writeLimitOf(startQuote.size) } : undefined;
		const fixed = request && model && clock ? { model: `${model.provider}/${model.id}`, tier: requested, requested } : undefined;
		period = {
			warm: WAITING,
			get ended() {
				return this.warm.phase === "ended" ? { stop: this.warm.stop, reason: this.warm.reason } : undefined;
			},
			answeredAt,
			idleSince: Date.now(),
			notOwned: why?.reason,
			...(why?.label ? { notOwnedLabel: why.label } : {}),
			...(model ? { model: `${model.provider}/${model.id}` } : {}),
			onAtStart,
			seen: seenFor(ctx.sessionManager.getSessionId()),
			since: sentSeq,
			taken: onAtStart && clock !== undefined && budget !== undefined && fixed !== undefined,
			...(clock ? { clock } : {}),
			...(fixed && state?.lifetime ? { logged: { model: fixed.model, lifetimeSeconds: state.lifetime.ms / 1000, lifetimeSource: state.lifetime.source } } : {}),
			request,
			budget,
			...(startQuote ? { quote: startQuote } : {}),
			spending: { spent: 0, refreshes: 0, written: 0 },
			fixed,
		};
	};
	// Who warms the period (warm-period.ts): the extension, nobody (warming ended, Pi's stays stopped), or Pi.
	const warmerOf = (p: WarmPeriod | undefined): Warmer =>
		p === undefined
			? "Pi"
			: warmer({
					stopped: p.stopped !== undefined,
					taken: p.taken,
					on: warmMinutes() > 0,
					// Two misses in a row on the period's model, also one reported after the period started.
					fellBack: p.fixed !== undefined && misses.fallback.has(p.fixed.model),
					handedOver: p.handedOver !== undefined,
					warm: p.warm,
				});
	// The extension keeps this period's cache warm, or kept it until its warming ended (Pi's warming stays stopped).
	// A stopped period the extension had taken is still its own here: it has the budget, the fixed values and the clock,
	// and `obeyStop` has ended its warming, so nothing is sent on it.
	const owns = (p: WarmPeriod | undefined): p is WarmPeriod & { budget: WarmBudget; fixed: NonNullable<WarmPeriod["fixed"]>; clock: PeriodClock } => {
		const who = warmerOf(p);
		return who === "the extension" || who === "nobody" || (who === "nobody, stopped" && p?.taken === true);
	};
	const abortWarm = () => {
		warming?.abort();
		warming = undefined;
	};

	// Every record goes to the log; each `warm` record is said too (what is logged is said): the line of a refresh that was
	// sent is kept in the session as a saved entry, so every refresh keeps its own line, also after a reload; every
	// other one is a notice.
	// It never throws: where the context is stale (a refresh settling after /reload), the record is for the session this
	// instance last ran, and a refresh's line is saved through the instance that runs that session now.
	const trace = <E extends TraceEvent>(ctx: ExtensionContext, event: E) => {
		let session: string;
		let live = true;
		try {
			session = ctx.sessionManager.getSessionId();
		} catch {
			live = false;
			session = sessionId ?? "";
		}
		const record = { ...event, at: new Date().toISOString(), session };
		try {
			appendTrace(record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ifSessionAlive(() => {
				if (ctx.hasUI && message !== traceError) ctx.ui.notify(`pi-cache-keeper could not write ${TRACE_PATH_LABEL}: ${message}`, "warning");
			});
			traceError = message;
		}
		if (record.event === "warm") {
			const warm = record as WarmTrace;
			const notice = noticeOf(warm, keepWarmLabel(warmMinutes()));
			if (notice && warm.refresh !== undefined) {
				// A live context writes through this instance, which runs the session; a stale one through the instance that
				// runs it now.
				if (live) {
					ownWriter.hasUI = ctx.hasUI;
					lineWriters().set(session, ownWriter);
				}
				keepLine(session, notice);
			}
			else if (notice) say(ctx, notice);
		}
		return record;
	};
	// A refresh's line, saved in the session (Pi's custom entry, drawn by the renderer below and again on reload), through
	// whichever instance runs that session now. Only where the session has an interface; never thrown out of.
	const keepLine = (session: string, notice: { level: "info" | "warning"; text: string }) => {
		const writer = lineWriters().get(session);
		if (!writer?.hasUI) return;
		try {
			writer.append({ level: notice.level, text: notice.text });
		} catch {
			// The session is gone: nothing to save it in.
		}
	};
	// This instance's writer, while it runs its session.
	const ownWriter: LineWriter = { hasUI: false, append: (line) => pi.appendEntry<{ level: "info" | "warning"; text: string }>(REFRESH_LINE_TYPE, line) };
	pi.registerEntryRenderer<{ level?: string; text?: string }>(REFRESH_LINE_TYPE, (entry, _options, theme) => {
		const text = entry.data?.text;
		if (typeof text !== "string" || !text) return undefined;
		return new Text(theme.fg(entry.data?.level === "warning" ? "warning" : "dim", text), 1, 0);
	});

	// The one door of the extension's notices about keeping warm and a stop: said where the session has an interface, and
	// never thrown out of (a session that is gone says nothing).
	const say = (ctx: ExtensionContext, notice: { level: "info" | "warning" | "error"; text: string }) => {
		if (!ctx.hasUI) return;
		ifSessionAlive(() => ctx.ui.notify(notice.text, notice.level));
	};

	const renderCard: Parameters<typeof pi.registerEntryRenderer<{ records: TraceRecord[] }>>[1] = (entry, { expanded }, theme) => {
		const records = entry.data?.records;
		if (!records?.length) return undefined;
		const byFallbackModel = records.some((record) => record.event === "compact" && record.outcome === "cold");
		const lines = [`${theme.fg("accent", byFallbackModel ? "fallback model compaction" : "cached compaction")}${expanded ? "" : `  ${theme.fg("muted", "(")}${keyHint("app.tools.expand", "for details")}${theme.fg("muted", ")")}`}`];
		for (const record of records) {
			const line = describeTrace(record);
			// A summary the fallback model wrote is not a warning: nothing went wrong.
			const missed = record.event === "failed" || (record.event === "compact" && record.outcome !== "cold" && (record.outcome !== "cached" || record.response?.usage.cacheRead === 0));
			lines.push(missed ? theme.fg("warning", line) : line);
			const versus = record.event === "compact" ? comparison(record) : undefined;
			if (versus) {
				const text = `         ${versus.text}`;
				lines.push(versus.ratio <= 0.95 ? theme.fg("success", text) : versus.ratio >= 1.05 ? theme.fg("warning", text) : text);
			}
			if (expanded && record.event === "compact") lines.push(...traceDetails(record).map((detail) => theme.fg("dim", `         ${detail}`)));
		}
		if (expanded) lines.push(theme.fg("dim", `log: ${TRACE_PATH_LABEL}`));
		return new Text(lines.join("\n"), 1, 0);
	};
	pi.registerEntryRenderer(CARD_TYPE, renderCard);
	const showCard = (records: TraceRecord[]) => pi.appendEntry<{ records: TraceRecord[] }>(CARD_TYPE, { records });

	// The footer (see footer.ts): the countdown as the timer last set it, the model's values as showData last read them,
	// and what keep-warm says now, fitted to the terminal's width. Pi is told only when the text changes.
	let countdown: Countdown | undefined;
	let modelView: Omit<FooterView, "countdown" | "keepWarm"> | undefined;
	// The regime of the countdown's reading when it started.
	let timerRegime: CacheView["regime"] | undefined;
	// The lifetime the footer's values were read with: in a taken period they are read again when the clock's changes.
	let shownLifetimeMs: number | undefined;
	let footerText: string | undefined;
	let onResize: (() => void) | undefined;
	// Pi's footer is as wide as the terminal; elsewhere (RPC, tests) nothing is fitted.
	const footerWidth = () => (process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : Number.POSITIVE_INFINITY);
	// What keep-warm says in the footer, while it is on: two misses in a row left the model to Pi (for as long as that
	// lasts, countdown or not), warming ended for this idle period and why (until your next message), the period is
	// Pi's and why, or keep-warm was switched on during the period.
	const keepWarmView = (model: Model<Api>): KeepWarmView | undefined => {
		const minutes = warmMinutes();
		if (minutes <= 0) return undefined;
		if (fallbackFor(model)) return { fallback: true };
		const p = period;
		// A period that started on another model (switched since) says nothing about this one; the setting still holds.
		if (!p || p.model !== `${model.provider}/${model.id}`) return { goal: { minutes } };
		if (owns(p)) {
			if (running) return { goal: { minutes } };
			if (p.ended) return { ended: { stop: p.ended.stop, limit: keepWarmLabel(minutes), amounts: spendingText(p.budget, p.spending) } };
			// The extension keeps this period warm: until when (the time limit counts from Pi going idle), and its budget.
			const budget = { spent: String(p.spending.refreshes), of: String(p.budget.refreshLimit), refreshes: true as const };
			return { goal: { minutes, until: p.idleSince + minutes * 60_000, budget } };
		}
		if (!p.onAtStart) return { pending: true };
		return p.notOwnedLabel ? { leftToPi: p.notOwnedLabel } : { goal: { minutes } };
	};
	const renderFooter = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const model = ctx.model;
		const text = model ? formatFooter({ countdown, keepWarm: keepWarmView(model), stopped: period?.stopped !== undefined && !running, ...modelView }, footerWidth(), (piece, tone) => ctx.ui.theme.fg(tone, piece)) : undefined;
		if (text === footerText) return;
		footerText = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	};
	const stopTimer = (ctx: ExtensionContext, render = true) => {
		clearInterval(ticker);
		ticker = undefined;
		countdown = undefined;
		if (render) renderFooter(ctx);
	};
	const forget = (ctx: ExtensionContext) => {
		pendingTranscript = undefined;
		captured = answerRequest = undefined;
		// Nothing to keep warm until the next real answer: a period the extension kept warm is Pi's from now (R7), also
		// when its model comes back (a switch away and back without a message), where the request is not known again.
		// The period's clock stays: its cache is the same cache.
		const p = period;
		if (p) handTo(ctx, p, { reason: REQUEST_LET_GO, label: REQUEST_LET_GO_LABEL }, undefined, undefined, "let go");
		if (p) p.request = undefined;
		abortWarm();
		stopTimer(ctx);
	};

	// A compaction can outlive its session (Pi exiting, /new, /reload). Pi then calls back with a ctx that throws on
	// use, and an error thrown from a callback takes the whole process down with exit code 1.
	const ifSessionAlive = (action: () => void) => {
		try {
			action();
		} catch {
			// The session this compaction belonged to is gone; there is nothing left to update.
		}
	};

	// Model data from providers.dev: its answers, held as received (model-data.ts), and every value read from them by
	// providers.dev's rules (shown.ts). The footer, keep-warm and compaction read those values, never Pi's model's own;
	// what providers.dev publishes is also written into the modelOverrides of pi's models.json, for Pi's own warming and
	// compaction.
	let data = loadStore();
	// The saved answers as this window last read or saved them: where another window saved newer ones (its own refresh),
	// they are read here too, at the next value read. This window's routes and what it wrote stay its own.
	let dataStamp = storeStamp();
	// The record of what this extension wrote into models.json (`written`) is shared by every window: it is read, merged
	// and written under Pi's settings lock, and only applyData changes it. Any other save keeps the record on disk, so a
	// window holding an older copy never erases what another window wrote.
	const saveData = (next: DataStore) => {
		withSettingsLock(settingsPath(), () => {
			saveStore({ ...next, written: loadStore().written });
			dataStamp = storeStamp();
		});
		data = { ...data, written: loadStore().written };
	};
	const followDisk = () => {
		const stamp = storeStamp();
		if (stamp === dataStamp) return;
		dataStamp = stamp;
		const disk = loadStore();
		data = { ...disk, upstreams: data.upstreams };
	};
	let dataRefresh: Promise<DataSummary> | undefined;
	let dataError: string | undefined;
	// Why providers.dev's match of Pi's providers could not be read at the last refresh, when it could not.
	let matchError: string | undefined;
	// The session's context, for the events other extensions send (they come without one).
	let sessionCtx: ExtensionContext | undefined;
	let upstreamsChanged = false;
	interface DataSummary {
		/** How many models' entries in models.json changed. */
		models: number;
		downloaded: boolean;
	}

	// Whether Pi reaches a model on its own provider with a subscription login (Pi's fact: the login in use is one), else
	// with an API key. Pi's answer is the same for every model of a provider, so one pass over the models asks pi once
	// per provider.
	const subscriptionReader = (ctx: ExtensionContext) => {
		const registry = ctx.modelRegistry;
		const subscriptions = new Map<string, boolean>();
		return (model: Model<Api>): boolean => {
			let subscription = subscriptions.get(model.provider);
			if (subscription === undefined) {
				subscription = registry.isUsingOAuth(model) && registry.getProvider(model.provider)?.auth.oauth?.isSubscription === true;
				subscriptions.set(model.provider, subscription);
			}
			return subscription;
		};
	};
	// The context the extension last read the cache with (look), else the session's: whose registry says how Pi signed in.
	let lastCtx: ExtensionContext | undefined;
	const subscriptionNow = (model: Model<Api>): boolean => {
		const ctx = lastCtx ?? sessionCtx;
		try {
			return ctx ? subscriptionReader(ctx)(model) : false;
		} catch {
			return false;
		}
	};
	// providers.dev's answers as the reader takes them; with model data off, none: every value is unknown.
	const NO_DATA = datasetOf({ providers: {}, listings: {} });
	const dataset = () => {
		if (!config.modelData) return NO_DATA;
		followDisk();
		return datasetOf(data);
	};
	// The route of a model (shown.ts): behind a proxy, `served` (an answer's upstreams, which name the answering entry
	// alone) with what the gateway states it adds on an account naming that entry; else the accounts the gateway lists,
	// each as it states itself (the entries its answers named, else the one it expects, and what it adds); else every
	// upstream and fallback the proxy may try. On Pi's own provider, the provider and the way Pi signed in.
	const routeOf = (model: Model<Api>, served?: Upstream[], subscribed: (model: Model<Api>) => boolean = subscriptionNow): Route => {
		const routes = data.upstreams[model.provider];
		const listed = routes?.[model.id]?.accounts;
		if (served) {
			const route = gatewayRoute(model, served);
			if (!listed || route.kind !== "provimux") return route;
			// What the gateway adds is the answering account's: the row of its marker. Without a marker, every account the
			// gateway lists naming that entry may have answered, each with what it adds there (R8).
			const accounts = route.accounts.flatMap((account, i) => {
				const ref = account.answered[0];
				const marker = served[i]?.account;
				const own = marker ? listed.filter((row) => row.account === marker) : [];
				const rows = own.length === 1 ? own : ref ? listed.filter((row) => namesOf(row).includes(ref)) : [];
				return rows.length === 0 ? [account] : rows.map((row) => ({ ...account, adds: { ...row.adds } }));
			});
			return { ...route, accounts };
		}
		if (routes) {
			const route = routes[model.id];
			if (route?.accounts) return accountsRoute(model, route.accounts);
			return gatewayRoute(model, route ? [...route.upstreams, ...(route.fallbacks ?? [])] : []);
		}
		return piRoute(model, subscribed(model));
	};
	/** A request, as far as providers.dev's rules read it: its size, the lifetime and the service tier it carries. */
	interface Asked {
		tokens?: number;
		/** The request as sent, where seen: the lifetime and service tier it carries are read from it. */
		request?: { payload?: Payload; tier: "short" | "long" };
		/**
		 * The cache lifetime the request reached the provider with, where the answer shows it (R5: its whole write went to
		 * the 1-hour cache, as something on the way asked for the hour): in place of the one the request carries.
		 */
		lifetime?: string;
	}
	/**
	 * What a model is, by providers.dev (shown.ts): the route, the values for a request (its size, the lifetime and service
	 * tier it carries; now), and Pi's model with those values in place of its own, for everything this extension shows,
	 * counts or decides with. Requests are sent with Pi's own model, never this one.
	 */
	const readFor = (model: Model<Api>, served?: Upstream[], asked: Asked = {}, subscribed?: (model: Model<Api>) => boolean): { route: Route; values: ShownValues; model: Model<Api> } => {
		const held = dataset();
		const route = routeOf(model, served, subscribed);
		const at = new Date().toISOString();
		const request = asked.request;
		const carried = asked.lifetime ?? (request?.payload ? carriedLifetime(held, route, request.payload) : undefined);
		const tier = typeof request?.payload?.service_tier === "string" ? request.payload.service_tier : null;
		const values = shownValues(held, route, { input_tokens: asked.tokens ?? 0, lifetime: carried ?? null, service_tier: tier, at });
		const lifetimes = tierLifetimes(held, route, at, request && carried !== undefined ? { tier: request.tier, value: carried } : undefined);
		return { route, values, model: valuedModel(model, values, lifetimes) };
	};
	// The tier a request asked for: the profile of the lifetime it carries, as the route's data names it (row 17), else as
	// its cache markers show it (payloadTier); undefined where it shows none.
	const shownTier = (request: { model: Model<Api>; payload?: Payload } | undefined, served?: Upstream[]): "short" | "long" | undefined => {
		if (!request?.payload) return undefined;
		const held = dataset();
		// Through a gateway, once an answer names its account, on that account's row (its additions included), never on
		// every account the gateway lists.
		const route = routeOf(request.model, served ?? servedNow(request.model));
		const carried = carriedLifetime(held, route, request.payload);
		const profile = carried === undefined ? undefined : profileOf(held, route, carried);
		return profile ?? payloadTier(request.model.api, request.payload);
	};
	// The size of a request for its price tier (R3): its input tokens, cached ones included, as the model's latest answer
	// reported them; never Pi's context total, which counts that answer's output too. Undefined before any answer.
	const inputTokensOf = (entries: SessionEntry[], model: { provider: string; id: string }): number | undefined => {
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "compaction") return undefined;
			if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.provider !== model.provider || entry.message.model !== model.id) continue;
			const usage = entry.message.usage;
			const input = usage.input + usage.cacheRead + usage.cacheWrite;
			if (input > 0) return input;
		}
		return undefined;
	};
	// The tier the gateway puts a request on where it states it adds a cache lifetime on an account of the route (R5: its
	// value comes after the client's): the profile of a request with none, on every entry the route reaches.
	const gatewayTier = (route: Route): "short" | "long" | undefined =>
		route.kind === "provimux" && route.accounts.some((account) => account.adds["cache.retention"] !== undefined) ? profileOf(dataset(), route, null) : undefined;
	// The request of a model as the extension saw it last, where it is that model's.
	const requestOf = (model: Model<Api>) => (captured && captured.model.provider === model.provider && captured.model.id === model.id ? captured : undefined);
	// The model's default lifetime by its route (row 16), for a request that carries none.
	const defaultMsOf = (model: Model<Api>, served?: Upstream[]) => defaultLifetimeMs(dataset(), routeOf(model, served));

	// What served the last request to a proxy model, as its extension said. The values are those of the entries it named:
	// what may serve it until an answer names its entry, then that answer's entry.
	// Kept per model: a report about another model never replaces this one's (a model switch forgets them all).
	const answeredBy = new Map<string, Upstream[]>();
	const answeredFor = (model: { provider: string; id: string } | undefined): Upstream[] | undefined => (model ? answeredBy.get(`${model.provider}/${model.id}`) : undefined);
	const entriesKey = (upstreams: Upstream[]) => upstreams.map((one) => one.entry ?? "").sort().join(" ");
	// What answered (`upstreams`, by default the last answer reported for any model), when it is not one of the upstreams
	// the proxy tries first: a fallback, or an entry it did not name for the model.
	const servedOtherwise = (model: Model<Api> | undefined, upstreams = answeredFor(model)): Upstream[] | undefined => {
		const route = model ? data.upstreams[model.provider]?.[model.id] : undefined;
		// An answer that named nothing is no other account: its values are unknown, and the footer says no entry was named.
		if (!model || !upstreams || !route || upstreams.length === 0) return undefined;
		return entriesKey(upstreams) === entriesKey(route.upstreams) ? undefined : upstreams;
	};
	// The model with providers.dev's values for what served it: `served` where given (a taken period's own report), else
	// the last answer reported for it, else what may serve it. `asked`: the request, where its values depend on it.
	// The answer is the one the footer shows (lastServed: the report in this process, else the last answer's record on the
	// branch), so the footer, compaction and keep-warm read one answer, also after a resume.
	const servedModel = (model: Model<Api>, served?: Upstream[], asked: Asked = { request: requestOf(model) }): Model<Api> => readFor(model, served ?? servedNow(model), asked).model;
	const servedNow = (model: Model<Api>): Upstream[] | undefined => {
		const ctx = sessionCtx ?? lastCtx;
		return ctx ? lastServed(ctx, model) : answeredFor(model);
	};
	// Whether providers.dev publishes a context window for the model as it is served now: without one this extension
	// starts no compaction and sends no summary request (WINDOW_UNKNOWN).
	const windowKnown = (model: Model<Api> | undefined): boolean => model !== undefined && servedModel(model).contextWindow > 0;
	// Why a summary by a model can't be paid for on values providers.dev publishes: its window, its output limit, else its
	// price, not published (a subscription providers.dev says has no per-token price is a published price). Undefined: both are.
	const summaryValuesUnknown = (values: ShownValues): string | undefined =>
		values.window === null || values.window <= 0
			? "providers.dev publishes no context window for it"
			: values.max_output === null || values.max_output <= 0
			? "providers.dev publishes no output limit for it"
			: values.billing !== "not_applicable" && !fullyPriced(values.price)
				? "providers.dev publishes no complete price for it (input, output, cache read and cache write)"
				: undefined;
	// ---- The one gate of every paid action (dispatch.ts): what it reads, fresh, at the moment of sending.
	// Model data seen off, in memory or on disk, latches: no paid action until the session starts again.
	let modelDataSeenOff = false;
	const modelDataOn = (): boolean => {
		if (modelDataSeenOff) return false;
		let onDisk: boolean;
		try {
			onDisk = loadConfig().modelData;
		} catch {
			// Settings that can't be read: no paid action now (not latched: nothing was seen off).
			return false;
		}
		if (!config.modelData || !onDisk) modelDataSeenOff = true;
		return !modelDataSeenOff;
	};
	// A refusal (every one but the budget's) ends paid actions until the next real answer: no resume inside an idle period.
	let paidHalted: string | undefined;
	// The ledger's estimate of the extension's last summary (null: unknown), for the compaction's result record.
	let lastBooked: number | null | undefined;
	interface QuoteAsk {
		model: Model<Api>;
		request?: { payload?: Payload; model?: Model<Api> };
		/** The request's own input tokens. */
		size: number;
		/** What answered (else what the extension knows serves the model now). */
		served?: Upstream[];
		expected?: DispatchInput["expected"];
		budget?: DispatchInput["budget"];
		/** The lifetime evidence, where it is not the model's latest answer's (a fallback's own write). */
		evidence?: DispatchInput["evidence"];
	}
	const quoteFor = (kind: PaidKind, ctx: ExtensionContext | undefined, ask: QuoteAsk): Verdict => {
		// Halted by a refusal since the last real answer: the same refusal, until the next answer.
		if (paidHalted) return { ok: false, reason: paidHalted, halt: false };
		const input = dispatchInput(kind, ctx, ask);
		const verdict = "ok" in input ? input : mayDispatch(input);
		if (!verdict.ok && verdict.halt) paidHalted = verdict.reason;
		return verdict;
	};
	// What the gate reads, fresh: for a gateway's model, every account it lists (with their priorities) and the latest
	// answer's account and entry, never a route narrowed to one account beforehand (the gate decides which serves).
	const dispatchInput = (kind: PaidKind, ctx: ExtensionContext | undefined, ask: QuoteAsk): DispatchInput | Extract<Verdict, { ok: false }> => {
		{
			const held = dataset();
			const served = ask.served ?? servedNow(ask.model);
			const route = routeOf(ask.model, served);
			const marker = served && served.length === 1 ? (served[0]?.account ?? null) : null;
			const listed = data.upstreams[ask.model.provider];
			const gateway: GatewayServing | undefined = listed
				? { model: ask.model.id, rows: listed[ask.model.id]?.accounts, answer: served && served.length === 1 ? { marker, entry: served[0]?.entry ?? null } : undefined }
				: undefined;
			const payload = ask.request?.payload;
			const read = payload ? carriedLifetime(held, route, payload) : null;
			// Undefined: several values, or no entry to say where to look (then the gate finds no entry).
			const several = read === undefined && shownValues(held, route, { input_tokens: 0, lifetime: null, service_tier: null, at: new Date().toISOString() }).entries.length > 0;
			if (several) return { ok: false as const, reason: "the request carries more than one cache lifetime", halt: true };
			const carried = read ?? null;
			let branch: SessionEntry[] = [];
			try {
				branch = (ctx ?? sessionCtx ?? lastCtx)?.sessionManager.getBranch() ?? [];
			} catch {
				// A session that is gone: no evidence.
			}
			return {
				kind,
				modelDataOn: modelDataOn(),
				data: held,
				route,
				marker,
				...(gateway ? { gateway } : {}),
				...(ask.expected ? { expected: ask.expected } : {}),
				size: ask.size,
				carried,
				evidence: ask.evidence !== undefined ? ask.evidence : latestWrite(branch, ask.model),
				serviceTier: typeof payload?.service_tier === "string" ? payload.service_tier : null,
				at: new Date().toISOString(),
				...(ask.budget ? { budget: ask.budget } : {}),
			};
		}
	};
	// A paid request whose own answer came from another account than its quote's (a fallback took it): paid actions stop
	// until the next real answer (the bound: at most one refresh or summary answered by the fallback).
	const fellToFallback = (kind: PaidKind, quote: Quote, model: Model<Api>): { reason: string } | undefined => {
		const answer = answeredFor(model);
		const now = answer && answer.length === 1 ? answer[0] : undefined;
		if (!now || quote.marker === null || (now.account ?? null) === quote.marker) return undefined;
		const reason = `the ${kind} was answered by another account (${now.account ?? "not named"}) than ${quote.marker}; ${REFUSED.fallback}`;
		paidHalted = reason;
		return { reason };
	};
	// The ledger, display only: one call's cost estimated at providers.dev's published prices from its own reported usage
	// (dispatch.ts's estimate): its own size's tier, its writes by bucket, the prices of the entry that answered it (the
	// latest answer of the model: through a gateway, the answering account). Null: unknown. It decides nothing.
	const ledger = (kind: PaidKind, ctx: ExtensionContext | undefined, model: Model<Api>, usage: Usage | undefined, request?: QuoteAsk["request"]): Estimate | null => {
		if (!usage) return null;
		const answer = answeredFor(model);
		let input: ReturnType<typeof dispatchInput>;
		try {
			input = dispatchInput(kind, ctx, { model, ...(request ? { request } : {}), size: usage.input + usage.cacheRead + usage.cacheWrite, ...(answer ? { served: answer } : {}), evidence: written(usage) });
		} catch {
			return null;
		}
		return "ok" in input ? null : estimate(input, usage);
	};
	// Pi's record of an extension summary: its usage with the ledger's estimate as its cost (Pi stores the hook's usage as
	// given); an unknown estimate leaves Pi's figure.
	const withEstimate = (usage: Usage, cost: Estimate | null): Usage => (cost ? { ...usage, cost: { ...cost, totalFromProvider: false } as Usage["cost"] } : usage);
	// The only two places a paid request leaves this extension; each takes a quote the gate approved (`Approved` is made
	// by mayDispatch alone). A source test checks that no streamSimple or ctx.compact call is anywhere else.
	const dispatchStream = (_approved: Approved, registry: ExtensionContext["modelRegistry"], ...args: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>) => registry.streamSimple(...args);
	const dispatchCompact = (_approved: Approved, ctx: ExtensionContext, options: Parameters<ExtensionContext["compact"]>[0]) => ctx.compact(options);
	// The footer's few words for a refusal.
	const refusalLabel = (reason: string): string =>
		reason === REFUSED.modelDataOff
			? "model data off"
			: reason === REFUSED.severalAccounts || reason === REFUSED.severalEntries || reason === REFUSED.pool
				? "several accounts"
				: reason.startsWith(REFUSED.routeChanged)
					? "route changed"
					: reason === REFUSED.budget
						? "budget"
						: reason.endsWith(REFUSED.fallback)
							? "fallback account"
							: reason === REFUSED.noMarker || reason === REFUSED.unlisted || reason === REFUSED.noRows || reason === REFUSED.priority
								? "account unknown"
								: reason === REFUSED.noEntry
									? "no entry"
									: "price unknown";
	// The model with the values of what may serve it, before any answer (the period's route where none was reported).
	const configuredModel = (model: Model<Api>, asked: Asked = { request: requestOf(model) }): Model<Api> => readFor(model, undefined, asked).model;
	// The long option of a model's route for its request's endpoint (row 15), where providers.dev publishes one.
	const longFor = (model: Model<Api>) => longOption(dataset(), routeOf(model), endpointOf(model));
	// The shared prefix, with Pi asking for the long retention: under the project's key, for the lifetime of the route's
	// long option for the request's endpoint, where it is set at the prompt cache's own fields (OpenAI's explicit mode).
	const sharedFor = (model: Model<Api>, cwd: string): { key: string; ttl: string } | undefined => {
		const key = sharedPrefixKey(cwd);
		const long = key ? longFor(model) : null;
		return key && long && long.settings.some((one) => one.path === "/prompt_cache_options/ttl") ? { key, ttl: long.value } : undefined;
	};
	// ---- What answered, by its providers.dev entry.
	// A gateway that names the entry of each answer (Provimux, through pi-provimux) says it just before its report: the
	// answer's upstream then names that entry, and its values are read for it. Each answer's entry is kept with it (in
	// memory, and once as a session entry after it), so that after a resume the footer reads the entry the last answer
	// named.
	interface NamedAnswer {
		entry: string | null;
		upstreams: Upstream[];
	}
	// What pi-provimux said just before a report (ENTRY_EVENT), joined to it; the latest named report of the run.
	let namedNext: ReturnType<typeof parseEntryEvent>;
	let liveNamed: { key: string; named: NamedAnswer; seq: number } | undefined;
	// The named answers of this process, by `provider/id timestamp`; and when each model's last answer ended.
	const namedAnswers = new Map<string, NamedAnswer>();
	const answerEnds = new Map<string, number>();
	const lastAnswerOf = (entries: SessionEntry[], model: { provider: string; id: string }): { index: number; at: number } | undefined => {
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const { provider, model: id, stopReason, timestamp } = entry.message;
			if (provider !== model.provider || id !== model.id || stopReason === "error" || stopReason === "aborted") continue;
			return { index: i, at: timestamp };
		}
		return undefined;
	};
	// An answer's record, found by the answer it belongs to (wherever it sits in the session, not on the branch below it).
	const recordOf = (ctx: ExtensionContext, key: string, at: number): NamedAnswer | undefined => {
		const kept = namedAnswers.get(`${key} ${at}`);
		if (kept) return kept;
		let all: SessionEntry[];
		try {
			all = ctx.sessionManager.getEntries();
		} catch {
			return undefined;
		}
		for (let i = all.length - 1; i >= 0; i--) {
			const entry = all[i] as SessionEntry & { customType?: string; data?: { model?: unknown; at?: unknown; entry?: unknown; upstreams?: unknown } };
			if (entry.type !== "custom" || entry.customType !== ANSWER_ROUTE_TYPE || entry.data?.model !== key || entry.data.at !== at) continue;
			const [provider, ...id] = key.split("/");
			const parsed = parseAnsweredEvent({ provider, model: id.join("/"), upstreams: entry.data.upstreams });
			const named = parseEntryEvent({ provider, model: id.join("/"), entry: entry.data.entry });
			if (!parsed || !named) return undefined;
			const answer = { entry: named.entry, upstreams: parsed.upstreams };
			namedAnswers.set(`${key} ${at}`, answer);
			return answer;
		}
		return undefined;
	};
	// The named answer the shown values follow for a model: its named report while a run is out, or where it came after the
	// model's last answer ended (a refresh) and is still the latest report the footer reads (`answered`); else the model's
	// own last answer on the branch, by its record. None for a model no proxy serves.
	const namedFor = (ctx: ExtensionContext, model: { provider: string; id: string }): NamedAnswer | undefined => {
		if (!data.upstreams[model.provider]) return undefined;
		const key = `${model.provider}/${model.id}`;
		const latest = liveNamed?.key === key && answeredFor(model) === liveNamed.named.upstreams ? liveNamed : undefined;
		if (latest && (running || latest.seq > (answerEnds.get(key) ?? -1))) return latest.named;
		let branch: SessionEntry[];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			return undefined;
		}
		const last = lastAnswerOf(branch, model);
		return last ? recordOf(ctx, key, last.at) : undefined;
	};
	// The upstreams of a named answer, each naming the answer's entry.
	const namedUpstreams = (named: NamedAnswer): Upstream[] => (named.upstreams.length > 0 ? named.upstreams : [{ provider: named.entry?.split("/")[0] ?? "" }]).map((one) => ({ ...one, entry: named.entry }));
	// What served the model last, for what is shown: the answer reported in this process, else its last answer's record.
	const lastServed = (ctx: ExtensionContext, model: Model<Api>): Upstream[] | undefined => {
		const reported = answeredFor(model);
		if (reported) return reported;
		const named = namedFor(ctx, model);
		return named ? namedUpstreams(named) : undefined;
	};
	// After an answer: its named report kept with it (in memory, and once as a session entry after it, for a resume).
	const keepNamed = (ctx: ExtensionContext) => {
		const model = ctx.model;
		if (!model) return;
		try {
			const key = `${model.provider}/${model.id}`;
			const last = lastAnswerOf(ctx.sessionManager.getBranch(), model);
			const named = last && namedAnswers.get(`${key} ${last.at}`);
			if (!last || !named) return;
			const written = ctx.sessionManager.getEntries().some((entry) => {
				const custom = entry as SessionEntry & { customType?: string; data?: { model?: unknown; at?: unknown } };
				return custom.type === "custom" && custom.customType === ANSWER_ROUTE_TYPE && custom.data?.model === key && custom.data.at === last.at;
			});
			if (!written) pi.appendEntry<{ model: string; at: number; entry: string | null; upstreams: Upstream[] }>(ANSWER_ROUTE_TYPE, { model: key, at: last.at, entry: named.entry, upstreams: named.upstreams });
		} catch {
			// A session that is gone keeps nothing.
		}
	};

	// What served a request of each model (`provider/id`), as a proxy reported it (ANSWERED_EVENT): the latest report,
	// whole, with when it arrived. A report for one model never stands for another, and a model switch keeps them. The
	// route's identity a taken period compares is the whole report (every field the proxy sent), not the model-data lookup
	// it leads to: a subscription login and an API key of one upstream are different routes, with caches of their own.
	const reports = new Map<string, RouteReport>();
	// The order of the events that place a report with a request: a request sent, its answer ended, a report arrived. A
	// report carries no request id, so whether it is a request's own goes by where it falls in this order.
	let order = 0;
	// The reports of the current run (since its agent_start, or since the extension loaded), in order. The period a run's
	// answer starts takes its route from here.
	let runLog: RouteReport[] = [];
	// Where no report of the model arrived in the period's run: "none reported", and the route's configured upstreams
	// stand in, read now.
	const standIn = (model: { provider: string; id: string }): string => {
		const upstreams = data.upstreams[model.provider]?.[model.id]?.upstreams;
		return upstreams ? canonical({ provider: model.provider, model: model.id, upstreams }) : "none reported";
	};
	// What serves a taken period's model now: the latest report of it since the period's request was sent, else the
	// stand-in.
	const reportSince = (model: { provider: string; id: string }, since: number): RouteReport | undefined => {
		const report = reports.get(`${model.provider}/${model.id}`);
		return report && report.seq > since ? report : undefined;
	};

	// The model's values for the footer: the cache lifetimes and the tier in use, what the last request asked for, the
	// price, and what providers.dev has to say. Every value is providers.dev's for what served the model (shown.ts), or
	// one the extension has: the lifetime the countdown runs on, the request as it was sent.
	const modelViewOf = (ctx: ExtensionContext, model: Model<Api>): Omit<FooterView, "countdown" | "keepWarm"> => {
		lastCtx = ctx;
		const entries = ctx.sessionManager.getBranch();
		const bridge = model.api === BRIDGE_API;
		const fetched = data.checkedAt !== undefined;
		const request = requestOf(model);
		const lastAnswer = lastServed(ctx, model);
		// The same last answer as everything else reads (also after a resume).
		const otherwise = servedOtherwise(model, lastAnswer);
		// providers.dev's values for what served the model last (else what may serve it), for the request it sent last.
		const read = readFor(model, lastAnswer, { request, tokens: inputTokensOf(entries, model) });
		const served = read.model;
		const values = read.values;
		// The model's own tier in use, once it has made a request in this session (its answer on the branch, or a request
		// the extension saw): as a period the extension took for this model fixed it (whoever warms it now), else the tier
		// its own answers reported, else the one Pi asks for. Claude Code picks the tier for the bridge model.
		const p = period;
		const key = `${model.provider}/${model.id}`;
		// The one read: in a taken period, its clock's lifetime, for the countdown, "(in use)" and "sent" alike.
		const view = look(ctx, { model, entries });
		shownLifetimeMs = view.lifetime?.ms;
		const inPeriod = view.regime === "period" && p?.fixed !== undefined;
		const fixed = inPeriod ? p?.fixed : undefined;
		const asked = request !== undefined || entries.some((e) => e.type === "message" && e.message.role === "assistant" && e.message.provider === model.provider && e.message.model === model.id);
		// The model's own tier as the answer's write bucket names it (the countdown's, where it is this model's).
		// Before its first request, the tier the gateway puts every request on, where it states what it adds there (R5: its
		// value comes after the client's): the profile of that value on every entry the route reaches.
		const addedTier = bridge || asked ? undefined : gatewayTier(read.route);
		const ownTier = !asked || bridge ? addedTier : fixed ? fixed.tier : cacheTier(entries, model, shownTier(request));
		// The tier the countdown runs on: with keep-warm off, the latest tier any model's answer reported, which after a
		// model switch can be another model's.
		const countdownTier = fixed ? fixed.tier : cacheTier(entries, undefined, shownTier(request));
		const counted = view.lifetime;
		const cache = request?.payload && MARKERS_READ.has(model.api) ? (request.cache ?? requestCache(request.payload)) : undefined;
		const retention = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
		// The tier marked "(in use)": the one the request asked for where this route's lifetime for it is the countdown's
		// (a route can write its short tier as a one-hour cache), else see tierInUse. Display only.
		const countdownMs = counted?.ms;
		// A period the extension took for this model knows the tier its request asked for, also once the request itself is
		// forgotten (a model switch and back).
		const askedTier = cache ? (shownTier(request) ?? cache.tier) : fixed?.requested;
		// A period's tier, where its lifetime is the route's for one tier only (a request that states no lifetime, kept warm
		// for the hour its answer reported, is named by the long tier, as with keep-warm off).
		const periodTier = (tier: "short" | "long"): "short" | "long" => {
			const ms = (one: "short" | "long") => (served.promptCache?.[one] === undefined ? undefined : (served.promptCache[one] as number) * 1000);
			const matching = (["short", "long"] as const).filter((one) => ms(one) === counted?.ms);
			return matching.length === 1 && ms(tier) !== undefined && ms(tier) !== counted?.ms ? matching[0] : tier;
		};
		const ownTierShown = fixed && ownTier !== undefined ? periodTier(ownTier) : ownTier;
		const tier = ownTierShown === undefined ? undefined : tierInUse({ asked: askedTier, countdownMs, route: served.promptCache, retention, fallback: ownTierShown });
		const declared = tier === undefined ? undefined : served.promptCache?.[tier];
		// A lifetime the provider reported (a whole 5-minute or 1-hour write) is the one shown for the countdown's tier, over
		// what the data gives for it.
		const reportedHere = tier === countdownTier && counted?.source === "reported by the provider" ? counted.ms / 1000 : undefined;
		const inUse = fixed ? counted && counted.ms / 1000 : (reportedHere ?? declared ?? (tier === countdownTier && counted && counted.source !== DATA_LIFETIME ? counted.ms / 1000 : undefined));
		const lifetimes = lifetimesView(served.promptCache, { tier, seconds: inUse });
		// The model's last write since the last compaction was all of it 1-hour writes (Anthropic's split, where reported).
		const wholeHour = cache !== undefined && latestWrite(entries, model) === "hour";
		const sent = cache && tier ? sentView(cache, { tier, ms: inUse === undefined ? undefined : inUse * 1000, ...(wholeHour ? { wholeHour } : {}) }, served.promptCache, retention) : undefined;
		const { input, output } = values.price;
		const price: PriceView = {
			// The entry's access (row 4); none for Claude Code through the bridge, which picks it.
			...(bridge ? {} : { via: viaOf(values.access) }),
			...(values.entries.length > 0 ? { billing: values.billing } : {}),
			...(values.price_from ? { priceFrom: values.price_from } : {}),
			...(input !== null && output !== null ? { rates: { input, output } } : {}),
		};
		const dataView: DataView = {};
		if (config.modelData) {
			if (!fetched && dataError !== undefined) dataView.fetch = "failed";
			else if (!fetched && process.env.PI_OFFLINE) dataView.fetch = "offline";
			if (fetched && dataError !== undefined) dataView.staleMs = Date.now() - (data.checkedAt as number);
			if (fetched && values.entries.length === 0) {
				// Behind a proxy: the entries it named (none: it named none); else no entry for the model.
				if (read.route.kind === "provimux") dataView.noData = read.route.accounts.length === 0 ? [null] : read.route.accounts.map((one) => one.answered[0] ?? null);
				else dataView.noEntry = true;
			}
			if (otherwise) dataView.served = servedView(otherwise);
		}
		// The countdown on another tier than the model's own, or counted from another model's answer (also where this model
		// has made no request yet, as after a switch and /reload, /resume or /fork): said beside it, so the two are not
		// read as one.
		const otherTier = !fixed && ((ownTier !== undefined && countdownTier !== ownTier) || latestAnswerIsOthers(entries, key)) ? countdownTier : undefined;
		return { lifetimes, ...(sent ? { sent } : {}), ...(otherTier ? { countdownTier: otherTier } : {}), price, data: dataView };
	};
	// Whether the answer the countdown counts from is another model's. Read as `cacheState` reads it where the extension
	// does not keep the period warm (the only case this is asked for): the latest answer that did not fail or get
	// aborted, where it read or wrote the cache; a failed or aborted one is skipped, whatever it read.
	const latestAnswerIsOthers = (entries: SessionEntry[], key: string): boolean => {
		let latest: string | undefined;
		for (const entry of entries) {
			if (entry.type === "compaction") latest = undefined;
			else if (entry.type === "message" && entry.message.role === "assistant") {
				const { stopReason, usage, provider, model } = entry.message;
				if (stopReason === "error" || stopReason === "aborted") continue;
				latest = usage.cacheRead + usage.cacheWrite > 0 ? `${provider}/${model}` : undefined;
			}
		}
		return latest !== undefined && latest !== key;
	};
	const showData = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const model = ctx.model;
		modelView = model ? modelViewOf(ctx, model) : undefined;
		renderFooter(ctx);
	};

	// Brings models.json in line with the saved data: what providers.dev publishes for Pi's own providers' models. With
	// the setting off, only a cleanup: this extension's own earlier values are taken out, and nothing else is written.
	const applyData = async (ctx: ExtensionContext): Promise<number> => {
		const registry = ctx.modelRegistry;
		const models = config.modelData ? registry.getAvailable() : [];
		const byKey = new Map(models.map((model) => [`${model.provider}\n${model.id}`, model]));
		let file: Record<string, unknown>;
		const subscribed = subscriptionReader(ctx);
		const held = dataset();
		const at = new Date().toISOString();
		// What providers.dev publishes for each model on Pi's own provider, and nothing else; a proxy's models are
		// registered by its extension, which reads providers.dev itself, so nothing is written for them. models.json and
		// the record of what this extension wrote there are read, planned and written under Pi's settings lock, from the
		// record on disk: another window's writes are this extension's too, never taken for the user's.
		const plan = withSettingsLock(settingsPath(), () => {
			try {
				file = readModelsFile();
			} catch (error) {
				throw new Error(`${modelsPathLabel()} is not plain JSON (${error instanceof Error ? error.message : String(error)}), so it is left as it is`);
			}
			const disk = loadStore();
			const planned = planOverrides(file, disk.written, models, (provider, id) => {
				const model = byKey.get(`${provider}\n${id}`);
				return model && !data.upstreams[provider] ? publishedOverride(held, routeOf(model, undefined, subscribed), at) : {};
			});
			if (planned.changed.length > 0) writeModelsFile(planned.file);
			if (JSON.stringify(disk.written) !== JSON.stringify(planned.written)) saveStore({ ...disk, written: planned.written });
			dataStamp = storeStamp();
			return planned;
		});
		// From here models.json has the new values (where any changed): a failure says how far they got.
		const after = (stage: DataStage, step: () => Promise<void> | void) =>
			Promise.resolve()
				.then(step)
				.catch((error: unknown) => {
					throw new DataNotApplied(plan.changed.length > 0 ? stage : "models.json unchanged", error);
				});
		await after("written, not loaded", async () => {
			// The record is on disk already (above); answers another window saved since are kept.
			followDisk();
			data = { ...data, written: plan.written };
			if (plan.changed.length > 0) await registry.refresh({ providers: [...new Set(plan.changed.map((one) => one.provider))], allowNetwork: false });
		});
		if (plan.changed.length === 0) return 0;
		// The session holds the model as it was; selecting it again picks up the new values. setModel resets the
		// thinking level and makes the extension forget the last request, so it waits for an idle moment.
		await after("loaded, not reselected", async () => {
			const current = ctx.model;
			if (current && ctx.isIdle() && plan.changed.some((one) => one.provider === current.provider && one.id === current.id)) {
				const fresh = registry.find(current.provider, current.id);
				const level = pi.getThinkingLevel();
				if (fresh && (await pi.setModel(fresh))) {
					pi.setThinkingLevel(level);
					// After an await: the session may be gone.
					ifSessionAlive(() => startTimer(ctx));
				}
			}
		});
		return plan.changed.length;
	};

	// Which providers.dev providers hold the entries of the models pi can use right now: for a model on Pi's own provider,
	// those providers.dev's match of Pi's providers gives for it and the way Pi signed in (`match`; none read yet: none);
	// behind a proxy, those of the entries it named, its fallbacks' included, so their values are at hand when they answer.
	const neededProviders = (ctx: ExtensionContext, match: PiProviderMap | undefined): string[] => {
		const needed = new Set<string>();
		const subscribed = subscriptionReader(ctx);
		const add = (ref: string | null | undefined) => {
			const slash = ref ? ref.indexOf("/") : -1;
			if (ref && slash > 0) needed.add(ref.slice(0, slash));
		};
		for (const model of ctx.modelRegistry.getAvailable()) {
			const route = data.upstreams[model.provider];
			if (route) {
				const own = route[model.id];
				for (const upstream of [...(own?.upstreams ?? []), ...(own?.fallbacks ?? [])]) add(upstream.entry);
				for (const row of own?.accounts ?? []) for (const ref of [...row.answered, row.expected]) add(ref);
				continue;
			}
			const way = match?.[model.provider];
			for (const id of (subscribed(model) ? way?.login : way?.apiKey) ?? []) needed.add(id);
		}
		// The entry the last answer named, where a proxy said it only then.
		for (const upstreams of answeredBy.values()) for (const upstream of upstreams) add(upstream.entry);
		return [...needed].sort();
	};

	// The refresh in flight, aborted when model data is turned off: its requests end, and none starts after.
	let dataAbort: AbortController | undefined;
	// Model data on, in this window and on disk now (another window may have turned it off).
	const dataOnNow = (): boolean => {
		try {
			return config.modelData && loadConfig().modelData;
		} catch {
			return false;
		}
	};
	const refreshData = (ctx: ExtensionContext, force: boolean): Promise<DataSummary> => {
		if (dataRefresh) return dataRefresh;
		const controller = new AbortController();
		dataAbort = controller;
		const run: Promise<DataSummary> = (async () => {
			// No request leaves once model data is off (in this window's menu, or in another window's, read from disk).
			const guarded: Fetch = (url, init) => (controller.signal.aborted || !dataOnNow() ? Promise.reject(new RefreshAborted()) : httpFetch(url, init));
			let dataset: Awaited<ReturnType<typeof fetchDataset>>;
			try {
				dataset = await fetchDataset((match) => neededProviders(ctx, match), data, guarded, { force, signal: controller.signal });
			} catch (error) {
				if (controller.signal.aborted || !dataOnNow()) throw new RefreshAborted();
				throw error;
			}
			if (controller.signal.aborted || !dataOnNow()) throw new RefreshAborted();
			// providers.dev's match of Pi's providers: the one just read, else the one saved before.
			const piProviders = dataset.piProviders ?? data.piProviders;
			data = {
				...data,
				...(piProviders ? { piProviders } : {}),
				providers: dataset.providers,
				listings: dataset.listings,
				datasetVersion: dataset.datasetVersion,
				...(dataset.generatedAt ? { generatedAt: dataset.generatedAt } : {}),
				reading: DATA_READING,
				checkedAt: Date.now(),
			};
			matchError = dataset.piProvidersError;
			// From here the new data is in use in this window: a failure says what became of it.
			try {
				saveData(data);
			} catch (error) {
				throw new DataNotApplied("not saved", error);
			}
			try {
				return { models: await applyData(ctx), downloaded: dataset.downloaded };
			} catch (error) {
				throw new DataNotApplied("models.json unchanged", error);
			}
		})().finally(() => {
			// A refresh aborted when model data was turned off was let go then: a newer one is not this one.
			if (dataRefresh === run) dataRefresh = undefined;
			if (dataAbort === controller) dataAbort = undefined;
		});
		dataRefresh = run;
		return run;
	};

	// Runs a refresh and reports it: in the log, in the footer, and (when asked for, or when something changed) as a notice.
	const refreshAndReport = async (ctx: ExtensionContext, force: boolean, announce: boolean) => {
		try {
			const summary = await refreshData(ctx, force);
			dataError = undefined;
			ifSessionAlive(() => {
				trace(ctx, { event: "data", action: summary.models > 0 ? "updated" : "unchanged", models: summary.models, dataset: data.datasetVersion, downloaded: summary.downloaded });
				showData(ctx);
				if (!ctx.hasUI || (!announce && summary.models === 0)) return;
				const changed = summary.models > 0 ? `${summary.models} model${summary.models === 1 ? "" : "s"} updated in ${modelsPathLabel()}` : `no model's values changed in ${modelsPathLabel()}`;
				const current = ctx.model ? `\nThis model: ${describeRead(readFor(ctx.model, lastServed(ctx, ctx.model)))}` : "";
				ctx.ui.notify(`Model data from ${DATA_SOURCE}: ${changed}${announce ? current : ""}`, "info");
			});
		} catch (error) {
			// Turned off while it ran (aborted): nothing failed, nothing is said, whatever the setting is now.
			if (error instanceof RefreshAborted || !config.modelData) return;
			dataError = error instanceof Error ? error.message : String(error);
			const text =
				!(error instanceof DataNotApplied)
					? `pi-cache-keeper could not fetch the model data from providers.dev: ${dataError}. The data fetched before stays in use; /cache-keeper-refresh tries again.`
					: error.stage === "not saved"
						? `pi-cache-keeper fetched the model data from providers.dev but could not save it: ${dataError}. This window's footer and /cache-keeper use the new data until it ends; ${modelsPathLabel()} was not changed. /cache-keeper-refresh tries again.`
						: error.stage === "models.json unchanged"
							? `pi-cache-keeper fetched and saved the model data from providers.dev but could not put it into ${modelsPathLabel()}: ${dataError}. ${modelsPathLabel()} keeps the values it had; the footer and /cache-keeper use the new data. /cache-keeper-refresh tries again.`
							: error.stage === "written, not loaded"
								? `pi-cache-keeper wrote the new model data into ${modelsPathLabel()}, but Pi has not loaded it: ${dataError}. Pi uses the new values when it next reloads its models (at the latest at its next start); the footer and /cache-keeper use the new data now.`
								: `pi-cache-keeper wrote the new model data into ${modelsPathLabel()} and Pi loaded it, but selecting the model in use again failed: ${dataError}. It takes the new values when you select it again, or at Pi's next start; the footer and /cache-keeper use the new data now.`;
			ifSessionAlive(() => {
				trace(ctx, { event: "data", action: "failed", reason: dataError });
				showData(ctx);
				if (ctx.hasUI && announce) ctx.ui.notify(text, "warning");
			});
		}
	};

	// Where a proxy's models come from changed: what is new to look up is fetched (when this session may fetch);
	// otherwise models.json follows at once.
	const followUpstreams = (ctx: ExtensionContext, afterRefresh = false) => {
		upstreamsChanged = false;
		if (!config.modelData) return;
		// A refresh already running looked for what was needed before: look again when it ends (once, so a failing
		// refresh is not tried again and again).
		if (dataRefresh && !afterRefresh) {
			void dataRefresh.then(
				() => followUpstreams(ctx, true),
				() => followUpstreams(ctx, true),
			);
			return;
		}
		ifSessionAlive(() => {
			const missing = neededProviders(ctx, data.piProviders).some((provider) => data.providers[provider] === undefined);
			if (missing && ctx.hasUI && !process.env.PI_OFFLINE) void refreshAndReport(ctx, false, false);
			else if (data.checkedAt !== undefined) void applyData(ctx).then(() => ifSessionAlive(() => showData(ctx)), () => {});
		});
	};

	// At the start of an interactive session: ask providers.dev again when the saved data is a day old, was read by an
	// earlier version (DATA_READING), or when pi can now use a provider it has no data for. Never waited for, and never
	// in PI_OFFLINE mode.
	const refreshDataIfDue = (ctx: ExtensionContext) => {
		// Turned off by hand in settings.json: this extension's own earlier values are taken out of models.json, as the
		// menu does. No network, no new value.
		if (!config.modelData && Object.keys(loadStore().written).length > 0) void applyData(ctx).then(() => ifSessionAlive(() => showData(ctx)), () => {});
		if (!config.modelData || !ctx.hasUI || process.env.PI_OFFLINE) return;
		const due = data.checkedAt === undefined || Date.now() - data.checkedAt > DATA_MAX_AGE_MS || data.reading !== DATA_READING || neededProviders(ctx, data.piProviders).some((provider) => data.providers[provider] === undefined || !Object.hasOwn(data.listings, provider));
		if (due) void refreshAndReport(ctx, false, false);
	};

	// `timer` (the model and lifetime) is logged with keep-warm on; with it off the records are as they were.
	// "postponed" when only a passing reason stood in the way (Pi busy or a message queued), so the countdown tries again
	// on its next tick; "skipped" when a lasting one did, which spends the try for this expiry. `traced` holds the reasons
	// this countdown has already written to the trace, each written once. `expiresAt` is the expiry tried for: a failed
	// compaction starts the countdown again with that expiry spent, not whatever expiry is read by then.
	const compactBeforeExpiry = (
		ctx: ExtensionContext,
		remainingMs: number,
		expiresAt: number,
		traced: Set<string>,
		timer: TimerContext = {},
	): "compacting" | "postponed" | "skipped" => {
		if (!inEffect().compactBeforeExpiry) return "skipped";
		const secondsLeft = Math.ceil(remainingMs / 1000);
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		const skip = (reason: string, outcome: "postponed" | "skipped" = "skipped") => {
			if (!traced.has(reason)) trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens, ...timer });
			traced.add(reason);
			return outcome;
		};
		let compactionOn: boolean;
		try {
			compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined);
		} catch (error) {
			return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
		// Only where the model's latest answer reported its whole write in the lifetime declared for the tier asked.
		const against = ctx.model ? expiryAgainst(ctx.model, ctx.sessionManager.getBranch()) : "no model";
		if (against) return skip(`${against}: compacting is left to Pi`);
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages", "postponed");
		if (contextTokens === undefined) return skip("the context size is unknown");
		const { minContextTokens } = inEffect();
		if (contextTokens < minContextTokens) {
			return skip(`the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(minContextTokens)})`);
		}
		const check = checkCachedPath(ctx, ctx.sessionManager.getBranch(), ctx.model);
		if ("reason" in check) return skip(check.reason);
		// Only a summary request the gate can quote again at its send (never through pi-claude-bridge).
		if (!check.prefix || !FETCH_APIS.has(check.request.model.api)) return skip(unsentApi(check.request.model.api));
		// The gate, last: the compaction it starts ends in a paid summary request.
		const verdict = ctx.model ? quoteFor("summary", ctx, { model: ctx.model, request: check.request, size: contextTokens }) : undefined;
		if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
		trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens, ...timer });
		ownTrigger = "expiry";
		stopTimer(ctx);
		if (ctx.hasUI) {
			ctx.ui.notify(`Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`, "info");
		}
		dispatchCompact(verdict.quote, ctx, {
			onComplete: () => {
				ownTrigger = undefined;
			},
			onError: () => {
				ownTrigger = undefined;
				ifSessionAlive(() => {
					if (ctx.isIdle()) startTimer(ctx, expiresAt);
				});
			},
		});
		return "compacting";
	};

	// After a turn, compacts once the context passes compactAtPercent of the window or the compactAtTokens cap,
	// whichever comes first, so a summary still fits beside it
	// and the cache the turn just wrote is warm. Returns whether a compaction started.
	const compactWhenFull = (ctx: ExtensionContext): boolean => {
		// In print and JSON mode nothing follows a settled run: the process is exiting, so a compaction started here is
		// cut off before its request is sent. There, Pi's own between-turn check (compaction.reserveTokens) starts
		// compaction during the run, and session_before_compact still writes that summary from the cache.
		if (!ctx.hasUI) return false;
		const { compactAtPercent, compactAtTokens } = inEffect();
		// The mark in effect: a compaction that left the context past it is not tried again until it changes.
		const mark = `${compactAtPercent}:${compactAtTokens}`;
		// The window is providers.dev's for the model (row 12): unknown, no compaction of this extension's at all, not even
		// by the token cap (WINDOW_UNKNOWN).
		const valued = ctx.model ? servedModel(ctx.model) : undefined;
		const threshold = valued && valued.contextWindow > 0 ? fullThreshold(valued, compactAtPercent, compactAtTokens) : undefined;
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		if (threshold === undefined || contextTokens === undefined || contextTokens < threshold) {
			lastFullSkip = undefined;
			fullStuck = undefined;
			return false;
		}
		const cap = compactAtTokens > 0 && threshold === compactAtTokens ? compactAtTokens : undefined;
		const base = { contextTokens, threshold, percent: compactAtPercent, ...(cap === undefined ? {} : { tokens: cap }) };
		const skip = (reason: string) => {
			if (reason !== lastFullSkip) trace(ctx, { event: "full", action: "skip", reason, ...base });
			lastFullSkip = reason;
			return false;
		};
		if (fullStuck === mark) return skip("the last compaction left the context past the mark (raise compactAtPercent or compactAtTokens, or keep fewer recent tokens)");
		let compactionOn: boolean;
		try {
			compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined);
		} catch (error) {
			return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
		// The gate, last: the compaction it starts ends in a paid summary request.
		const verdict = ctx.model ? quoteFor("summary", ctx, { model: ctx.model, request: requestOf(ctx.model), size: contextTokens }) : undefined;
		if (!verdict?.ok) return skip(verdict?.reason ?? "no model");
		lastFullSkip = undefined;
		trace(ctx, { event: "full", action: "compact", ...base });
		ownTrigger = "full";
		stopTimer(ctx);
		if (ctx.hasUI) {
			const past = cap === undefined ? `${compactAtPercent}% of the model's window` : `your ${formatTokens(cap)}-token cap`;
			ctx.ui.notify(`The context holds ${formatTokens(contextTokens)} tokens, past ${past}. Compacting now, while the cache is warm.`, "info");
		}
		dispatchCompact(verdict.quote, ctx, {
			onComplete: () => {
				ownTrigger = undefined;
				ifSessionAlive(() => {
					const after = ctx.getContextUsage()?.tokens;
					fullStuck = after !== undefined && after !== null && after >= threshold ? mark : undefined;
				});
			},
			onError: () => {
				ownTrigger = undefined;
				fullStuck = mark;
				ifSessionAlive(() => {
					if (ctx.isIdle()) startTimer(ctx);
				});
			},
		});
		return true;
	};

	// What the log and the footer say about a period's budget and why warming ended.
	const budgetRecord = (p: WarmPeriod & { budget: WarmBudget }): WarmTrace["budget"] => ({
		unit: "count",
		refreshes: p.spending.refreshes,
		limit: p.budget.refreshLimit,
		written: p.spending.written,
		writeLimit: p.budget.writeLimit,
		spent: p.spending.unknown ? null : p.spending.spent,
		missCost: p.budget.missCost,
	});
	const endedStatus = (p: WarmPeriod & { budget: WarmBudget }): string | undefined =>
		p.ended && `keep-warm ended (${stopLabel(p.ended.stop, keepWarmLabel(warmMinutes()))}): ${spendingText(p.budget, p.spending)}`;
	const warmBase = (ctx: ExtensionContext, p: WarmPeriod, expiresAt: number, timer: TimerContext) => ({
		event: "warm" as const,
		secondsLeft: Math.ceil((expiresAt - Date.now()) / 1000),
		contextTokens: ctx.getContextUsage()?.tokens ?? undefined,
		idleMinutes: Math.floor((Date.now() - p.idleSince) / 60_000),
		...timer,
	});
	// Keeping warm ends for the rest of the period, once: returns the fields of the one record that says so.
	const endWarm = (p: WarmPeriod, stop: WarmStop, reason: string): { stop: WarmStop; reason: string } | Record<string, never> => {
		if (p.ended) return {};
		p.warm = end(p.warm, stop, reason);
		return { stop, reason };
	};
	const budgetReason = (p: WarmPeriod & { budget: WarmBudget }, gate: boolean): string => {
		const { budget, spending } = p;
		const said = gate ? "another refresh would pass the limit" : "the limit is reached";
		if (spending.written >= budget.writeLimit) {
			return `the refreshes since the last answer wrote ${formatTokens(spending.written)} tokens to the cache, a tenth of the context (${formatTokens(budget.writeLimit * 10)}) or more; ${said}`;
		}
		return `${spending.refreshes} refreshes since the last answer, as many as one cache miss (${formatUsd(budget.missCost)}) pays for at ${formatUsd(budget.refreshCost)} a refresh; ${said}`;
	};
	const limitReason = () => `the cache lasts to the end of the ${keepWarmLabel(warmMinutes())} limit after Pi went idle`;

	// Evidence against a taken period's lifetime, or its request let go (warm-period.ts's `onAgainst`): the extension's
	// period ends its warming ("unable") and is Pi's from then on; one whose warming ended on its time limit or as
	// "unable" is Pi's; one ended for good (budget, a miss, an unreported or failed refresh) stays as it is. Returns the
	// fields of the record that says warming ended, once.
	const changeHands = (p: WarmPeriod, against: { reason: string; label: string }, why: "evidence" | "let go"): Handed | Record<string, never> => {
		const what = onAgainst(warmerOf(p), p.warm);
		if (what === "stays") return {};
		const ended = what === "end and hand over" ? endWarm(p, "unable", against.reason) : {};
		p.notOwned = against.reason;
		p.notOwnedLabel = against.label;
		p.handedOver = why;
		return { ...ended, reason: against.reason, handedOver: why };
	};
	// The same, with the record of the end (a skip, at the expiry read), unless the caller takes it (`taken`).
	const handTo = (
		ctx: ExtensionContext,
		p: WarmPeriod,
		against: { reason: string; label: string },
		taken?: (handed: Handed) => void,
		view?: CacheView,
		why: "evidence" | "let go" = "evidence",
	) => {
		const changed = changeHands(p, against, why);
		if (!("handedOver" in changed)) return;
		const handed = changed as Handed;
		if (taken) return taken(handed);
		trace(ctx, { ...warmBase(ctx, p, view?.sendBy ?? Date.now(), p.logged ?? {}), action: "skip", ...handed, budget: budgetRecord(p as WarmPeriod & { budget: WarmBudget }) });
	};

	// The only place a period becomes stopped: where the /cache-keeper-stop record in place is not the one the period's
	// window had seen when it started (stop-record.ts). Nothing while there is no period, a run is going on, or it is
	// already stopped; an unreadable record stops nothing here (the last gate refuses on it). A period the extension took
	// ends its warming, logged once; then the footer.
	// `reading`: a reading the caller has just made (the last gate), so one reading decides both whether the record can be
	// read and whether it stops the period.
	const obeyStop = (ctx: ExtensionContext, fresh = false, reading?: StopRead) => {
		const p = period;
		if (!p || running || p.stopped) return;
		const record = reading !== undefined ? reading : stopRecord(fresh);
		if (!record || "unreadable" in record || !covers(record, p.seen)) return;
		p.stopped = { id: record.id, at: record.at };
		let amounts: string | undefined;
		if (p.taken && p.budget) {
			const ended = endWarm(p, "stopped", `given at ${hhmm(record.at)}`);
			if ("stop" in ended) {
				const sendBy = look(ctx).sendBy;
				trace(ctx, { ...warmBase(ctx, p, sendBy ?? Date.now(), p.fixed ? { model: p.fixed.model } : {}), action: "skip", ...ended, budget: budgetRecord({ ...p, budget: p.budget }) });
			}
			amounts = spendingText(p.budget, p.spending);
		}
		renderFooter(ctx);
		// Said once per stop and session, when the window learns of it: not again after /reload, nor for a later period that
		// starts stopped. The window that gave the command has said it already.
		if (ctx.hasUI && firstSaid(ctx.sessionManager.getSessionId(), record.id)) {
			say(ctx, { level: "info", text: `Warming is stopped in this window until your next message: /cache-keeper-stop was given at ${hhmm(record.at)}.${amounts ? ` This idle period's refreshes: ${amounts}.` : ""}` });
		}
	};

	// A period left to Pi's own warming from its start, with keep-warm on: said when its reason is not the one this instance
	// last said for the model, so once for a session that stays as it is; again after a period the extension took. Not
	// where the footer says nothing either (no label: no answer has used the cache yet), nor for a stopped period.
	let lastLeft: string | undefined;
	const noteLeft = (ctx: ExtensionContext) => {
		const p = period;
		if (!p) return;
		if (p.taken) {
			lastLeft = undefined;
			return;
		}
		if (p.stopped || !p.onAtStart || !p.notOwnedLabel || p.notOwned === undefined) return;
		const key = `${p.model} ${p.notOwnedLabel}`;
		if (key === lastLeft) return;
		lastLeft = key;
		const sendBy = look(ctx).sendBy;
		trace(ctx, { event: "warm", action: "left", reason: p.notOwned, secondsLeft: sendBy === undefined ? 0 : Math.ceil((sendBy - Date.now()) / 1000), ...(p.model ? { model: p.model } : {}) });
	};

	// The time limit takes effect: the expiry the cache's clock gives already lasts to `idleSince + keepWarmMinutes` or
	// beyond (the answer's own lifetime covers the window), so no refresh goes out in this period. Recorded when it
	// happens, from the expiry just read; without one, no limit is declared. A refresh of the extension's that carries the
	// cache there says so itself.
	const noteLimit = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext) => {
		const p = period;
		if (!owns(p) || p.ended || running || wantsWarm(expiresAt, p.idleSince, warmMinutes())) return;
		trace(ctx, { ...warmBase(ctx, p, expiresAt, timer), action: "skip", ...endWarm(p, "limit", limitReason()), budget: budgetRecord(p) });
	};

	// The last gate: the only way a refresh payload leaves. Called as the last thing in the payload hook, after which only
	// the reservation and the return follow. It checks, in this order, on a fresh read: the refresh was not cancelled;
	// keep-warm is still on in the current settings; the period is the one the refresh was started for and has not
	// ended; the model is the period's, and the cache's clock, read here, says nothing against the period and gives an
	// expiry; Pi is idle and nothing is queued; the last safe moment, from that expiry, has not passed; the payload's output limit is within the API's proven refresh limit. "hold": a
	// passing reason, tried again per R2 (a cancelled refresh, by the run that cancelled it); "refuse": withheld for good,
	// and warming ends for the period where it has not ended yet.
	type GateVerdict = { pass: true; sendBy: number } | { hold: "cancelled" | "busy" | "late" | "settling" | "out"; reason: string } | { refuse: string; ended?: Handed; stop?: WarmStop };
	const lastGate = (
		ctx: ExtensionContext,
		p: WarmPeriod & { fixed: NonNullable<WarmPeriod["fixed"]> },
		signal: AbortSignal,
		api: string,
		payload: Payload | undefined,
		unbuilt?: string,
	): GateVerdict => {
		if (signal.aborted) return { hold: "cancelled", reason: "the refresh was cancelled before it went out" };
		const setting = keepWarmSetting(true);
		if (!setting) return { refuse: "the settings could not be read" };
		if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
		if (period !== p) return { refuse: "a new idle period started" };
		// A /cache-keeper-stop, read afresh once: that one reading decides both conditions. Unreadable never lets a refresh
		// out; a stop it shows stops the period, which the next line refuses.
		const stop = stopRecord(true);
		if (stop && "unreadable" in stop) return { refuse: "the stop record could not be read" };
		obeyStop(ctx, false, stop);
		if (p.ended) return { refuse: `keep-warm ended: ${p.ended.reason}` };
		// One of this period's refreshes is out: nothing else leaves for the period until it settles.
		if (!mayLeave(p.warm)) return { hold: "out", reason: OUT_REASON };
		// Two misses in a row on this model since the period started (another period's refresh): it is Pi's now.
		const fellBackAt = misses.fallback.get(p.fixed.model);
		if (fellBackAt !== undefined) return { refuse: fallbackLine(p.fixed.model, fellBackAt) };
		// An earlier refresh of this model has not settled: it may be the second miss. Held, and tried again.
		// An earlier refresh of this model from another period or session has not settled: it may be the second miss.
		if (unsettled(p.fixed.model)) return { hold: "settling", reason: SETTLING_REASON };
		// The model the period's cached request was written with, and the cache's clock read at the door: evidence against
		// the period refuses it, and the period is Pi's from now (warming ends, said where the refresh settles).
		let ended: Handed | undefined;
		const model = ctx.model;
		const now = model && `${model.provider}/${model.id}`;
		if (now !== p.fixed.model) {
			const drift = { reason: now ? `the model is now ${now}, the cached request was written with ${p.fixed.model}` : `there is no model now, the cached request was written with ${p.fixed.model}`, label: "the model changed" };
			handTo(ctx, p, drift, (handed) => (ended = handed));
			return { refuse: drift.reason, ...(ended ? { ended } : {}) };
		}
		const view = look(ctx, {}, (handed) => (ended = handed));
		if (view.against) return { refuse: view.against.reason, ...(ended ? { ended } : {}) };
		if (view.sendBy === undefined || !view.lifetime) return { refuse: "the cache's expiry is unknown" };
		// The time limit in effect now (the session's own, or the default as saved now): a cache that lasts to its end is not
		// refreshed, also when the limit was shortened while this refresh was being prepared.
		if (!wantsWarm(view.sendBy, p.idleSince, setting.minutes)) return { refuse: limitReason(), stop: "limit" };
		if (running || !ctx.isIdle() || ctx.hasPendingMessages()) return { hold: "busy", reason: "Pi is busy or has queued messages" };
		// The last safe moment, from the expiry read here: half the warm lead before it.
		const lastSafe = view.sendBy - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2);
		if (Date.now() > lastSafe) return { hold: "late", reason: "the cache was about to expire before the refresh went out" };
		if (!payload) return { refuse: unbuilt ?? "the refresh payload could not be built" };
		const cap = limitWithinCap(api, payload);
		if ("reason" in cap) return { refuse: cap.reason };
		return { pass: true, sendBy: view.sendBy };
	};
	// The check at the send itself: called by the refresh's transport (`fetch`) right before it hands the request on, with
	// no wait between. Keep-warm still on, and the expiry the last gate read still under the time limit in effect, both
	// read afresh (the session's own value, else the default as saved now). A change saved at the very instant the
	// request leaves applies from the next refresh.
	const sendCheck = (p: WarmPeriod, sendBy: number): { refuse: string; stop?: WarmStop } | undefined => {
		const setting = keepWarmSetting(true);
		if (!setting) return { refuse: "the settings could not be read" };
		if (setting.minutes <= 0) return { refuse: "keep-warm was turned off" };
		// Model data turned off since the period started: no paid action on values the extension no longer reads.
		if (!config.modelData) return { refuse: MODEL_DATA_OFF_WARM };
		if (!wantsWarm(sendBy, p.idleSince, setting.minutes)) return { refuse: limitReason(), stop: "limit" };
		return undefined;
	};

	// Keep-warm now reads off (in this window or another) in a period that started while it read on and was kept warm by
	// the extension: warming ends there, said once. Pi's own warming may already have been stopped for the period.
	const noteSwitchOff = (ctx: ExtensionContext, expiresAt: number, timer: TimerContext) => {
		const p = period;
		if (!p || !p.taken || p.handedOver || !p.budget || p.ended || running) return;
		const budget = p.budget;
		const reason = keepWarmSetting() ? SWITCHED_OFF : "the settings could not be read";
		trace(ctx, { ...warmBase(ctx, p, expiresAt, timer), action: "skip", ...endWarm(p, "unable", reason), budget: budgetRecord({ ...p, budget }) });
	};

	// Shortly before the cache expires, while Pi is idle in a period the extension owns, inside the keep-warm window and
	// the budget, re-sends the period's request exactly as it was sent with a one-token answer, so the cache entry is
	// read and its lifetime starts again. Called on every tick from `warmLead` before expiry: a refresh held back for a
	// passing reason (Pi busy, a message queued, Pi's own refresh from the run just ended still in flight) is tried again
	// until the last safe moment, half the lead before expiry; a lasting reason ends warming for the period.
	const keepWarm = (ctx: ExtensionContext, timer: TimerContext) => {
		const p = period;
		// Only while waiting: with one of the period's refreshes out, or warming ended, nothing leaves.
		if (!owns(p) || !mayLeave(p.warm) || running) return;
		// The cache's clock, read here: evidence against the period ends its warming; without an expiry nothing is sent.
		const view = look(ctx);
		if (p.ended || view.sendBy === undefined || !view.lifetime) return;
		const expiresAt: number = view.sendBy;
		if (p.doneFor === expiresAt || !wantsWarm(expiresAt, p.idleSince, warmMinutes())) return;
		const base = warmBase(ctx, p, expiresAt, timer);
		const lastSafe = expiresAt - Math.floor(warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS) / 2); // as lastSafeMoment
		if (Date.now() > lastSafe) {
			p.doneFor = expiresAt;
			trace(ctx, { ...base, action: "skip", hold: "late", reason: "too late: less than half the warm lead is left before the cache expires, so a refresh would likely arrive after it" });
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			if (p.busyFor !== expiresAt) trace(ctx, { ...base, action: "skip", hold: "busy", reason: "Pi is busy or has queued messages; tried again until the last safe moment" });
			p.busyFor = expiresAt;
			return;
		}
		// An earlier refresh of this model, from any session of this process, is still on its way: held (the last gate
		// checks it again just before sending).
		if (unsettled(p.fixed.model)) {
			if (p.busyFor !== expiresAt) trace(ctx, { ...base, action: "skip", hold: "settling", reason: SETTLING_REASON });
			p.busyFor = expiresAt;
			return;
		}
		const check = checkRequestPath(ctx, ctx.sessionManager.getBranch(), ctx.model, p.request);
		if ("reason" in check) {
			trace(ctx, { ...base, action: "skip", ...endWarm(p, "unable", check.reason), budget: budgetRecord(p) });
			return;
		}
		if (!gateAllows(p.budget, p.spending)) {
			trace(ctx, { ...base, action: "skip", ...endWarm(p, "budget", budgetReason(p, true)), budget: budgetRecord(p) });
			return;
		}
		// The gate (dispatch.ts) on what this refresh rests on: the period's entry and account, its price, its limit (the
		// refreshes sent before this one, and what they wrote).
		const ask = (refreshes: number): QuoteAsk => ({
			model: check.request.model,
			request: check.request,
			size: p.quote?.size ?? 0,
			...(p.quote ? { expected: { entry: p.quote.entry, marker: p.quote.marker } } : {}),
			budget: { refreshes, refreshLimit: p.budget.refreshLimit, written: p.spending.written, writeLimit: p.budget.writeLimit },
		});
		const approved = quoteFor("refresh", ctx, ask(p.spending.refreshes));
		if (!approved.ok) {
			const stop: WarmStop = approved.reason === REFUSED.budget ? "budget" : "unable";
			trace(ctx, { ...base, action: "skip", ...endWarm(p, stop, approved.reason), budget: budgetRecord(p) });
			return;
		}
		p.doneFor = expiresAt;
		const { request } = check;
		// The quote the refresh is sent and booked at: the gate's at the moment it leaves.
		let sentQuote: Quote = approved.quote;
		const sent = request.payload as Payload;
		const { budget, spending } = p;
		let out = false;
		let late = false;
		let held = false;
		let settling = false;
		// Held because another refresh of this period was out (two prepared at once): it never left.
		let waitingOut = false;
		let refused: string | undefined;
		// Warming ended at the last gate, on evidence against the period: said where the refresh settles.
		let refusedEnded: Handed | undefined;
		// How warming ends where it was refused for a reason of its own (the time limit).
		let refusedStop: WarmStop | undefined;
		// Its number in the period, once it leaves.
		let refreshNo = 0;

		// Set once the last gate passed: the expiry it read, for the check at the send, made once.
		let passedFor: number | undefined;
		let checkedAtSend = false;
		const controller = new AbortController();
		warming = controller;
		// Its entry among the model's refreshes on their way, once it goes out (see REFRESH_HOLD_MAX_MS).
		const refreshId = ++refreshIds;
		const open = misses.inFlight.get(p.fixed.model) ?? new Map<number, number>();
		const started = Date.now();
		// The level the cached request was sent with, as its payload shows it.
		const thinkingLevel = payloadThinking(request.model.api, sent);
		// It goes out once the last gate passed: counted among the period's refreshes. `takeBack` undoes it where the check at
		// the send stops it.
		let leftFrom: { before: WarmPeriod["warm"]; after: WarmPeriod["warm"] } | undefined;
		const goesOut = () => {
			out = true;
			// The moment it leaves is the one its hit, if it reports one, counts the period's expiry from.
			const before = p.warm;
			p.warm = leave(p.warm, refreshId, Date.now());
			leftFrom = { before, after: p.warm };
			open.set(refreshId, Date.now());
			misses.inFlight.set(p.fixed.model, open);
			spending.refreshes += 1;
			refreshNo = spending.refreshes;
		};
		const takeBack = () => {
			out = false;
			if (leftFrom && p.warm === leftFrom.after) p.warm = leftFrom.before;
			open.delete(refreshId);
			if (open.size === 0 && misses.inFlight.get(p.fixed.model) === open) misses.inFlight.delete(p.fixed.model);
			spending.refreshes -= 1;
			refreshNo = 0;
		};
		void (async () => {
			let response: AssistantMessage | undefined;
			let error: string | undefined;
			try {
				response = await dispatchStream(approved.quote, ctx.modelRegistry, request.model, { messages: convertToLlm(request.transcript) }, {
						reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
						maxTokens: 1,
						maxRetries: 0,
						// Repeats the last request; it must not replace the conversation's provider-side thread state.
						...({ disableContinuation: true } as object),
						sessionId: ctx.sessionManager.getSessionId(),
						signal: controller.signal,
						onPayload: (params: unknown) => {
							const built = warmPayload(params, sent);
							const payload = "payload" in built ? built.payload : undefined;
							// The last gate, the last check; nothing is reserved before it passes.
							let verdict: GateVerdict;
							try {
								verdict = lastGate(ctx, p, controller.signal, request.model.api, payload, "reason" in built ? built.reason : undefined);
							} catch {
								// The session's context is gone (/new, /reload, Pi exiting): nothing leaves.
								verdict = { refuse: "the session ended before the refresh went out" };
							}
							if ("hold" in verdict) {
								if (verdict.hold === "busy") held = true;
								if (verdict.hold === "settling") settling = true;
								if (verdict.hold === "out") waitingOut = true;
								if (verdict.hold === "late") late = true;
								throw new Error(verdict.reason);
							}
							if ("refuse" in verdict) {
								refused = verdict.refuse;
								refusedEnded = verdict.ended;
								refusedStop = verdict.stop;
								throw new Error(verdict.refuse);
							}
							// The adapter sends the request after this returns: the check at the send is in `fetch`.
							passedFor = verdict.sendBy;
							goesOut();
							return payload;
						},
						// The refresh's transport: the check at the send, then, with nothing awaited in between, the request leaves.
						fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
							if (passedFor !== undefined && out && !checkedAtSend) {
								checkedAtSend = true;
								let last: ReturnType<typeof sendCheck>;
								try {
									last = sendCheck(p, passedFor);
								} catch {
									last = { refuse: "the session ended before the refresh went out" };
								}
								if (last) {
									takeBack();
									refused = last.refuse;
									refusedStop = last.stop;
									return Promise.reject(new Error(last.refuse));
								}
								// The gate again, read fresh at the send: nothing is awaited between it and the request leaving.
								const atSend = quoteFor("refresh", ctx, ask(spending.refreshes - 1));
								if (!atSend.ok) {
									takeBack();
									refused = atSend.reason;
									refusedStop = atSend.reason === REFUSED.budget ? "budget" : "unable";
									return Promise.reject(new Error(atSend.reason));
								}
								sentQuote = atSend.quote;
							}
							return globalThis.fetch(input, init);
						},
					}).result();
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
			// Settled: no longer holds this model's other refreshes back.
			open.delete(refreshId);
			if (open.size === 0 && misses.inFlight.get(p.fixed.model) === open) misses.inFlight.delete(p.fixed.model);
			if (warming === controller) warming = undefined;
			const reportedPrompt = response?.usage ? response.usage.input + response.usage.cacheRead + response.usage.cacheWrite : 0;
			const used0 = response?.usage;
			// Its own answer came from another account (a fallback took it): paid actions stop until the next real answer.
			const fell = out && reportedPrompt > 0 && used0 ? fellToFallback("refresh", sentQuote, request.model) : undefined;
			// The ledger (display only): its own usage at the answering entry's published prices; never Pi's own figure.
			// One that left without reporting usage cost something unknown.
			const booked = !out ? 0 : used0 && used0.input + used0.cacheRead + used0.cacheWrite + used0.output > 0 ? ledger("refresh", ctx, request.model, used0, request) : null;
			if (booked === null) spending.unknown = true;
			else if (booked) spending.spent += booked.total;
			// The token rule counts what it reported writing, whatever it cost.
			if (out && used0 && used0.cacheWrite > 0) spending.written += used0.cacheWrite;
			// Its reported size in another price tier than the one it was quoted at: the quote no longer holds for the next.
			const tierMoved = out && reportedPrompt > 0 && !inTier(sentQuote.tier, reportedPrompt);
			const used = response?.usage;
			const usage = out && used && used.input + used.cacheRead + used.cacheWrite + used.output > 0 ? traceUsage(used, booked === null ? null : booked ? booked.total : 0) : undefined;
			const seconds = (Date.now() - started) / 1000;
			const aborted = controller.signal.aborted || response?.stopReason === "aborted";
			const failed = !aborted && !held && !settling && !waitingOut && !refused && !late && (!response || response.stopReason === "error");
			const failure = error ?? response?.errorMessage ?? "the request failed";
			// Whatever the outcome: once the period's spending reached its limit, warming ends.
			const reached = () => (out && budgetReached(budget, spending) ? endWarm(p, "budget", budgetReason(p, false)) : undefined);
			// What the refresh shows, however it ended: only reported usage with a prompt is evidence. Under 90% of the
			// prompt read from the cache is a miss, the rest a hit; without a prompt in the usage it is neither.
			const prompt = out && used ? used.input + used.cacheRead + used.cacheWrite : 0;
			const share = used && prompt > 0 ? used.cacheRead / prompt : undefined;
			const verdict = share === undefined ? undefined : share < MIN_WARM_CACHED_SHARE ? "miss" : "hit";
			const missReason = `the refresh read only ${Math.floor(100 * (share ?? 0))}% from the cache, so it wrote the context again`;
			// Recorded here, without the session's context, which may be gone (/new, /reload, Pi exiting): the model's run of
			// misses (two in a row and it is left to Pi), the period's end, the timer's bookkeeping.
			// A refresh that settled successfully without a prompt in its usage counts too; one cancelled or failed before it
			// reported any does not.
			const unreported = out && verdict === undefined && !aborted && !failed;
			const fellBack = verdict ? recordRefresh(p.fixed.model, verdict, started) : unreported ? recordRefresh(p.fixed.model, "unreported", started) : false;
			let ended: ReturnType<typeof endWarm> | Partial<Handed> | undefined;
			// The refresh's own report goes to the period's clock first, whatever else follows and whether or not the session
			// is still there: what it wrote, and, below, the hit it reported, counted from when it left.
			if (out && used) p.clock.wrote(written(used));
			// Inside a period the next refresh goes out only after the one before it reported a hit (see warm-period.ts): a hit,
			// however the refresh ended afterwards, moves the period back to waiting, and the cache counts from its send time;
			// one that settled any other way (a miss, a failure or a cancellation before it reported, no prompt in its usage)
			// ends it.
			if (out) {
				// A miss ends warming as a miss, whatever it wrote (the token rule is for writes that hits add up to).
				ended = verdict === "miss" ? undefined : reached();
				const why: [WarmStop, string] | undefined =
					verdict === "hit"
						? undefined
						: verdict === "miss"
							? ["missed", failed ? `${missReason} before it failed: ${failure}` : missReason]
							: failed
								? ["failed", failure]
								: ["unknown", aborted ? NO_USAGE_CANCELLED : NO_USAGE];
				const before = p.warm;
				const settled = settle(p.warm, refreshId, why ? { hit: false, stop: why[0], reason: why[1] } : { hit: true });
				p.warm = settled.state;
				if (settled.hitSentAt !== undefined) p.clock.hit(settled.hitSentAt);
				if (!ended && why && p.warm !== before) ended = { stop: why[0], reason: why[1] };
				if (!ended && fell) ended = endWarm(p, "unable", fell.reason);
				if (!ended && tierMoved) {
					const reason = `the refresh's size (${formatTokens(reportedPrompt)}) is not in the price tier it was quoted at, so its price is not known before it leaves`;
					paidHalted = reason;
					ended = endWarm(p, "unable", reason);
				}
			} else if (refused) ended = refusedEnded ?? endWarm(p, refusedStop ?? "unable", refused);
			else if (failed) ended = endWarm(p, "failed", failure);
			// Then the cache's clock is read, where the session is alive: a refresh that read 95% and wrote the rest into a cache
			// of another lifetime is a hit for the budget and still evidence against the period's lifetime. Against it, the
			// period changes hands as warm-period.ts says (said in this refresh's record).
			let after: CacheView | undefined;
			ifSessionAlive(() => {
				after = look(ctx, {}, (handed) => (ended = { ...ended, ...handed }));
			});
			// A refresh the fallback answered: what is said is the bound, whatever the clock read of the route since.
			if (fell && ended) ended = { ...ended, reason: fell.reason };
			// Tried again for the same expiry only when it never left; a refresh that left is never sent again.
			if (!out && (aborted || held || settling || waitingOut) && p.doneFor === expiresAt) p.doneFor = undefined;
			const fallback = fellBack ? { leftToPi: fallbackLine(p.fixed.model, started) } : {};
			// What the refresh's records carry of it: its number, and what its usage showed.
			const sentAs = out ? { refresh: refreshNo, ...(verdict ? { verdict } : {}) } : {};
			// The model left to Pi after two refreshes in a row without a hit: said after the refresh's own line.
			const sayFellBack = () => {
				if (fellBack) {
					say(ctx, {
						level: "warning",
						text: `Two refreshes in a row without a hit for ${p.fixed.model} (${withoutHit(misses.fallbackKinds.get(p.fixed.model))}), so pi-cache-keeper stopped keeping it warm; Pi's own warming takes over. /cache-keeper-warm starts it again.`,
					});
				}
			};
			// A real request started (or the session moved on); it refreshes the cache itself. What went out stays counted.
			// If that run sent nothing, the refresh for this expiry is tried again, as for any passing hold-up.
			if (aborted) {
				if (!out) return;
				ifSessionAlive(() => {
					trace(ctx, { ...base, action: "cancelled", seconds, ...ended, reason: "a new request or a change of session cancelled it", usage, budget: budgetRecord(p), ...fallback, ...sentAs });
					sayFellBack();
					// A hit reported before the cancellation: the period waits for the next expiry, counted from it.
					if (verdict === "hit" && period === p && !running && ctx.isIdle()) startTimer(ctx);
				});
				return;
			}
			ifSessionAlive(() => {
				if (waitingOut) {
					// It settles first; a hit lets the next one go out.
				} else if (settling) {
					// Tried again on the next ticks, until the last safe moment.
					if (p.busyFor !== expiresAt) trace(ctx, { ...base, action: "skip", seconds, hold: "settling", reason: SETTLING_REASON });
					p.busyFor = expiresAt;
				} else if (held) {
					// Tried again on the next ticks, as any passing hold-up.
					if (p.busyFor !== expiresAt) trace(ctx, { ...base, action: "skip", seconds, hold: "busy", reason: "Pi got busy or a message was queued while the refresh was being prepared, so it was withheld; tried again until the last safe moment" });
					p.busyFor = expiresAt;
				} else if (refused) {
					// Withheld for good; warming ends with the reason where it has not ended yet.
					trace(ctx, { ...base, action: "skip", seconds, ...ended, reason: refused, budget: budgetRecord(p) });
				} else if (late) {
					trace(ctx, { ...base, action: "skip", seconds, hold: "late", reason: "too late: the cache was about to expire before the refresh went out, so it was not sent" });
				} else if (failed) {
					// Said by its record: a hit reported before the failure kept the cache warm, and says so.
					trace(ctx, { ...base, action: "failed", seconds, ...ended, reason: failure, usage, budget: budgetRecord(p), ...fallback, ...sentAs });
					sayFellBack();
				} else {
					// The time limit, from the expiry just read.
					const until = after?.sendBy;
					const limit = !ended && until !== undefined && !wantsWarm(until, p.idleSince, warmMinutes()) ? endWarm(p, "limit", limitReason()) : undefined;
					trace(ctx, { ...base, action: verdict === "miss" ? "missed" : "warm", seconds, ...(ended ?? limit), usage, budget: budgetRecord(p), ...fallback, ...sentAs });
					sayFellBack();
				}
				if (ctx.isIdle()) startTimer(ctx);
			});
		})();
	};

	// The countdown. It takes the cache's reading as it is. A taken period's reading picks the branch (`regime`): the
	// period's, whoever warms it; otherwise exactly as with keep-warm off. Where a taken period's expiry has passed or is
	// unknown (its route changed, or its lifetime can't be read any more), nothing is refreshed or compacted, and the timer
	// goes on reading the cache, so that a change of regime (keep-warm switched off or on, here or in another window) is
	// seen: the countdown then starts again from that reading. Where Pi warms such a period and nothing seen says its
	// cache is gone yet (`goneBy`), the countdown shows that, for display only: nothing is sent on it.
	// `triedFor`: the expiry whose try to compact before it is already spent (a failed compaction's); any other expiry the
	// countdown reads gets its own try. The spent expiries are the window's (`spent`, per answer), so every start of the
	// countdown carries them, whatever starts it (a run that sent nothing, a refresh landing, a change of regime).
	const startTimer = (ctx: ExtensionContext, triedFor?: number) => {
		stopTimer(ctx, false);
		const first = look(ctx);
		if (triedFor !== undefined) spentFor(first.answeredAt).add(triedFor);
		timerRegime = first.regime;
		if (first.regime === "period" && first.lifetime?.ms !== shownLifetimeMs) {
			modelView = ctx.hasUI && ctx.model ? modelViewOf(ctx, ctx.model) : modelView;
		}
		// As with keep-warm off: no expiry, no countdown.
		if (first.regime !== "period" && first.sendBy === undefined) return renderFooter(ctx);
		let view = first;
		let expiresAt: number | undefined = first.sendBy;
		let warmLead = first.lifetime ? warmLeadMs(first.lifetime.ms, EXPIRY_LEAD_MS) : 0;
		const timer: TimerContext = {
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			lifetimeSeconds: first.lifetime && first.lifetime.ms / 1000,
			lifetimeSource: first.lifetime?.source,
		};
		let ticks = 0;
		// One try per expiry, from the expiry read now: when it moves (Pi's own refresh, the period's facts), the new one
		// gets its own. A try postponed by a passing reason is made again on the next tick, while the cache lives.
		const skipsTraced = new Set<string>();
		let warmChecked = false;
		// What the countdown shows: the expiry anything may be sent on, or, where Pi warms the period on a route that has not
		// been seen to change and that has passed, the moment nothing seen says the cache is alive any more.
		const shown = (now: number): number | undefined => {
			const who = warmerOf(period);
			// A stopped period is read as Pi's are: its cache lasts as long as anything seen says, Pi's refreshes before the
			// stop included.
			const pis = who === "Pi" || who === "Pi, handed over" || who === "nobody, stopped";
			if (view.regime === "period" && pis && view.unknown !== "the route changed" && (expiresAt === undefined || expiresAt <= now) && view.goneBy !== undefined && view.goneBy > now) return view.goneBy;
			return expiresAt;
		};
		// Read the cache again; false where the regime changed and the countdown started again.
		const read = (): boolean => {
			view = look(ctx);
			if (view.regime !== timerRegime) {
				startTimer(ctx);
				return false;
			}
			if (view.regime === "period") {
				expiresAt = view.sendBy;
				// A taken period's lead follows the lifetime read now, and so does the lifetime the footer marks in use.
				if (view.lifetime) warmLead = warmLeadMs(view.lifetime.ms, EXPIRY_LEAD_MS);
				if (view.lifetime?.ms !== shownLifetimeMs) showData(ctx);
			} else expiresAt = view.sendBy ?? expiresAt;
			return true;
		};
		const tick = () => {
			obeyStop(ctx);
			const near = (at: number | undefined) => at !== undefined && at - Date.now() <= Math.max(EXPIRY_LEAD_MS, warmLead);
			if ((++ticks % 15 === 0 || near(expiresAt) || near(shown(Date.now()))) && !read()) return;
			const now = Date.now();
			const remaining = expiresAt === undefined ? 0 : expiresAt - now;
			const showing = shown(now);
			const keepWarmOn = warmMinutes() > 0;
			if (keepWarmOn && expiresAt !== undefined && remaining > 0 && !warming) noteLimit(ctx, expiresAt, timer);
			// One of the period's refreshes is out (also after a run that sent nothing cancelled it): wait for it to settle.
			const out = period?.warm.phase === "out";
			if (!keepWarmOn) noteSwitchOff(ctx, expiresAt ?? now, timer);
			countdown = warming ? { state: "refreshing" } : showing !== undefined && showing > now ? { state: "warm", ms: showing - now } : { state: "cold" };
			renderFooter(ctx);
			if (remaining <= 0) {
				// Expired, unknown, or the timer ran this late: nothing is refreshed or compacted from a cache that is gone. As
				// with keep-warm off the countdown stops; a taken period's goes on reading (above).
				if (view.regime !== "period") {
					clearInterval(ticker);
					ticker = undefined;
				}
			} else if (warming) {
				// Wait for the refresh; it restarts the countdown when it lands.
			} else if (!keepWarmOn || view.regime !== "period") {
				// Keep-warm off, or a period the extension did not take: as with keep-warm off.
				if (remaining <= warmLead && !warmChecked) {
					warmChecked = true;
				} else if (expiresAt !== undefined && remaining <= EXPIRY_LEAD_MS && !spentFor(view.answeredAt).has(expiresAt)) {
					// Pi's own refresh may still be in flight; its usage entry moves the expiry when it lands.
					if (piWarmAt !== undefined && Date.now() - piWarmAt < 30_000) return;
					if (compactBeforeExpiry(ctx, remaining, expiresAt, skipsTraced) !== "postponed") spentFor(view.answeredAt).add(expiresAt);
				}
			} else {
				// A taken period, whoever warms it: its refresh where the extension warms it, and compacting before the expiry
				// its own facts give (Pi's refreshes do not move it, so nothing waits for them).
				if (remaining <= warmLead) keepWarm(ctx, timer);
				if (!warming && !out && expiresAt !== undefined && remaining <= EXPIRY_LEAD_MS && !spentFor(view.answeredAt).has(expiresAt)) {
					if (compactBeforeExpiry(ctx, remaining, expiresAt, skipsTraced, timer) !== "postponed") spentFor(view.answeredAt).add(expiresAt);
				}
			}
		};
		// A tick runs outside any event of Pi's: if this session's context is gone (/new, /reload, Pi exiting before
		// session_shutdown stopped it), the timer stops instead of throwing out of a callback, which would end Pi.
		const own = setInterval(() => {
			try {
				tick();
			} catch {
				clearInterval(own);
				if (ticker === own) ticker = undefined;
			}
		}, 1000);
		ticker = own;
		own.unref();
		tick();
	};

	pi.on("context_with_system", (event) => {
		pendingTranscript = [...event.messages];
	});
	pi.on("before_provider_request", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;
		if (!ctx.model || !isPlainObject(event.payload)) return;
		// Pi asks for the long retention: where providers.dev publishes a long option for the route and this request's
		// endpoint (row 15), it is carried as stated; nowhere else.
		const shared = sharedFor(ctx.model, ctx.cwd);
		let payload = shared ? withSharedPrefixCache(event.payload, shared.key, shared.ttl) : event.payload;
		const sharedPrefix = payload !== event.payload;
		const long = process.env.PI_CACHE_RETENTION === "long" ? longFor(ctx.model) : null;
		if (long) payload = withLongSettings(payload, long.settings);
		if (transcript) {
			const tier = shownTier({ model: ctx.model, payload }) ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short");
			captured = { transcript, payload, model: ctx.model, at: Date.now(), tier, cache: requestCache(payload), sharedPrefix, sentSeq: ++order };
		}
		return payload === event.payload ? undefined : payload;
	});
	pi.on("message_start", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;
		if (transcript && event.message.role === "assistant" && ctx.model?.api === BRIDGE_API) {
			captured = { transcript, model: ctx.model, at: Date.now(), tier: process.env.PI_CACHE_RETENTION === "long" ? "long" : "short", sentSeq: ++order };
		}
	});
	// Which answer the captured request got, so a keep-warm period knows the request of its real answer.
	pi.on("message_end", (event) => {
		const message = event.message;
		// Shown only: the named report of this answer's model since its previous answer is this answer's (a report comes
		// with an attempt's first byte, the attempt that answered last).
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			const key = `${message.provider}/${message.model}`;
			const since = answerEnds.get(key) ?? -1;
			answerEnds.set(key, order);
			if (liveNamed && liveNamed.key === key && liveNamed.seq > since) namedAnswers.set(`${key} ${message.timestamp}`, liveNamed.named);
		}
		if (message.role !== "assistant" || !captured || captured.answeredAt !== undefined) return;
		if (message.usage.cacheRead + message.usage.cacheWrite <= 0) return;
		captured.answeredAt = message.timestamp;
		captured.answeredSeq = ++order;
		if (message.diagnostics?.some((d) => RESENT_DIAGNOSTICS.has(d.type))) captured.resent = true;
		answerRequest = captured;
	});
	pi.on("session_start", (_event, ctx) => {
		sessionCtx = ctx;
		// A session (re)started: model data seen off no longer latches, and paid actions wait for no answer of the last one.
		modelDataSeenOff = false;
		paidHalted = undefined;
		sessionId = ctx.sessionManager.getSessionId();
		// This session's own settings (a resumed or forked session's latest entry on its branch), before anything reads them.
		readOwn(ctx);
		ownWriter.hasUI = ctx.hasUI;
		lineWriters().set(sessionId, ownWriter);
		// A new session, a reload or a restart starts a new idle period (its state is in memory).
		goIdle(ctx, true);
		obeyStop(ctx, true);
		noteLeft(ctx);
		applyRetention(config.cacheRetention === "long", ctx.hasUI);
		startTimer(ctx);
		// Another Pi window may have refreshed the data since this one loaded it.
		data = loadStore();
		showData(ctx);
		if (upstreamsChanged && !dataRefresh) followUpstreams(ctx);
		refreshDataIfDue(ctx);
		// Proxy extensions answer with where their models come from (UPSTREAMS_EVENT).
		if (config.modelData) pi.events.emit(REQUEST_EVENT, {});
		// The footer is fitted to the terminal's width again when it changes.
		if (ctx.hasUI && !onResize) {
			onResize = () => {
				const current = sessionCtx;
				if (current) ifSessionAlive(() => renderFooter(current));
			};
			process.stdout.on("resize", onResize);
		}
	});
	// One warmer per idle period. What a decision of Pi's own warming that arrives while the window is idle (between
	// agent_settled and agent_start, and Pi idle) is told is warm-period.ts's (`answerToPi`): stopped where the extension
	// keeps the period warm itself, or kept it until its warming ended; for a period handed over to Pi, stopped only once
	// nothing seen says its cache is alive. In any other state, and with keep-warm off, nothing: Pi's decision stands.
	pi.on("cache_warming_decision", (event, ctx) => {
		const p = period;
		// A fresh read of the saved setting: a switch-off in any window holds from this decision on.
		keepWarmSetting(true);
		// And of the stop record, before the cache is read, so a stopped period is not handed over at this decision.
		obeyStop(ctx, true);
		// The cache's clock read afresh first (Pi's refreshes since the answer, the route now): evidence against the period
		// changes its hands before Pi is answered.
		const idle = !running && ctx.isIdle();
		const view = idle && p?.taken ? look(ctx) : undefined;
		const who = warmerOf(period);
		const action = answerToPi({ warmer: who, idle, goneBy: view?.goneBy, now: Date.now() });
		if (action && p) {
			const given = p.stopped && `/cache-keeper-stop (given at ${hhmm(p.stopped.at)}) holds until your next message`;
			trace(ctx, {
				...warmBase(ctx, p, view?.sendBy ?? Date.now(), {
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					lifetimeSeconds: view?.lifetime && view.lifetime.ms / 1000,
					lifetimeSource: view?.lifetime?.source,
				}),
				action: "pi-stopped",
				reason: `${
					who === "nobody, stopped" && given
						? given
						: who === "Pi, handed over"
							? "this idle period's cache is gone by everything seen, Pi's own refreshes included, so a refresh would write it again"
							: "this extension keeps this idle period's cache warm"
				} (Pi would have ${event.action === "warm" ? "refreshed" : "stopped"})`,
				// A budget only where the extension took the period.
				...(p.taken && p.budget ? { budget: budgetRecord({ ...p, budget: p.budget }) } : {}),
			});
			return { action };
		}
		if (event.action === "warm") piWarmAt = Date.now();
		return undefined;
	});
	// The user's message (Pi's `input`: typed, over RPC, or sent in the user's name by another extension; idle, steering or
	// a follow-up): the stop record in place now is the one this session has seen. An unreadable one samples nothing. The
	// input goes on unchanged.
	pi.on("input", (_event, ctx) => {
		const record = stopRecord(true);
		if (record === null || !("unreadable" in record)) noteMessage(ctx.sessionManager.getSessionId(), record?.id ?? null);
		return undefined;
	});
	pi.on("agent_start", (_event, ctx) => {
		liveNamed = undefined;
		// A run starts: the reports that come from now on are about its requests.
		runLog = [];
		abortWarm();
		// The idle period, its spending and its time limit stay: they end only when this run brings a new real answer.
		running = true;
		stopTimer(ctx, false);
		// Keep the countdown's place during a request, so it does not appear and vanish with each turn.
		if (ctx.hasUI && ctx.model && look(ctx).lifetime) countdown = { state: "running" };
		renderFooter(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		goIdle(ctx);
		keepNamed(ctx);
		obeyStop(ctx, true);
		noteLeft(ctx);
		// The latest answer may say which cache tier it wrote.
		showData(ctx);
		if (!compactWhenFull(ctx)) startTimer(ctx);
	});
	pi.on("session_compact", (event, ctx) => {
		const entry = event.compactionEntry;
		const result = trace(ctx, {
			event: "result",
			trigger: compactionTrigger ?? event.reason,
			by: event.fromExtension ? "extension" : "pi",
			entryId: entry.id,
			tokensBefore: entry.tokensBefore,
			// The extension's summary at the quote it was booked at; Pi's own at providers.dev's price for the model.
			usage: entry.usage ? traceUsage(entry.usage, event.fromExtension && lastBooked !== undefined ? lastBooked : ctx.model ? calculateCost(servedModel(ctx.model), { ...entry.usage, cost: { ...entry.usage.cost } }).total : 0) : undefined,
			summaryChars: entry.summary.length,
		});
		// Pi redraws the chat after this handler returns; appending now would put the card above the summary.
		const records = decision ? [decision, result] : [result];
		setTimeout(() => ifSessionAlive(() => showCard(records)), 0);
		decision = undefined;
		compactionTrigger = undefined;
		forget(ctx);
		showData(ctx);
	});
	pi.on("session_compact_failed", (event, ctx) => {
		const failed = trace(ctx, { event: "failed", trigger: compactionTrigger ?? event.reason, aborted: event.aborted, error: event.errorMessage });
		if (decision) showCard(decision.outcome === "cancelled" && event.aborted ? [decision] : [decision, failed]);
		decision = undefined;
		compactionTrigger = undefined;
	});
	// A proxy extension says where its models come from (see docs/proxies.md): at its start, and when its list changes.
	pi.events.on(UPSTREAMS_EVENT, (payload) => {
		// The routes only: the entries the proxy named. Any values it sends (an older pi-provimux's figures) are not read.
		const event = parseUpstreamsEvent(payload);
		if (!event || JSON.stringify(data.upstreams[event.provider]) === JSON.stringify(event.models)) return;
		// Answers another window saved since are kept: only the routes change.
		followDisk();
		data = { ...data, upstreams: { ...data.upstreams, [event.provider]: event.models } };
		saveData(data);
		if (sessionCtx) followUpstreams(sessionCtx);
		// Before this extension's session started: done then.
		else upstreamsChanged = true;
	});
	// What pi-provimux says of an answer just before its report: the providers.dev entry it named, and the account.
	pi.events.on(ENTRY_EVENT, (payload) => {
		namedNext = parseEntryEvent(payload);
	});
	// And what served a request.
	pi.events.on(ANSWERED_EVENT, (payload) => {
		const parsed = parseAnsweredEvent(payload);
		const said = namedNext && parsed && namedNext.provider === parsed.provider && namedNext.model === parsed.model ? namedNext : undefined;
		namedNext = undefined;
		const ctx = sessionCtx;
		if (!parsed) return;
		// The entry the gateway named for this answer, just before it, is the answer's upstream's where its report names one
		// upstream and no entry (a pi-provimux whose reports carry none): R2, the entry as the gateway names it.
		// The account it named is the answering account (its marker), for what the gateway adds there.
		const one = said && parsed.upstreams.length === 1 ? parsed.upstreams[0] : undefined;
		const event = one ? { ...parsed, upstreams: [{ ...one, ...(one.entry === undefined ? { entry: said?.entry } : {}), ...(one.account === undefined && said?.account ? { account: said.account } : {}) }] } : parsed;
		// An answer whose route the proxy says it can't name (`upstreams: []`): this answer's values are unknown, never
		// those of what the gateway expects for the model; for a period it is a route of its own, unlike any other (below).
		const unnamed = event.upstreams.length === 0;
		// Shown only: this report, named by its entry (or named as none), is the run's latest for its model; one not named
		// ends a named one.
		const reportKey = `${event.provider}/${event.model}`;
		if (said && event.upstreams.length > 0) liveNamed = { key: reportKey, named: { entry: said.entry, upstreams: event.upstreams }, seq: order + 1 };
		else if (unnamed) liveNamed = { key: reportKey, named: { entry: null, upstreams: event.upstreams }, seq: order + 1 };
		else if (liveNamed?.key === reportKey) liveNamed = undefined;
		answeredBy.set(`${event.provider}/${event.model}`, event.upstreams);
		// Kept per model, whole, with when it came; and among the current run's reports.
		const key = `${event.provider}/${event.model}`;
		const seq = ++order;
		const report: RouteReport = { at: Date.now(), seq, key, identity: unnamed ? `a route the proxy did not name (#${seq})` : `${canonical(payload)}${event.upstreams.length === 1 && event.upstreams[0]?.account ? ` account ${event.upstreams[0].account}` : ""}`, upstreams: event.upstreams };
		reports.set(key, report);
		runLog.push(report);
		// The period's clock is told the route that served its model, also where nothing reads it before it changes again;
		// a report about another model never touches it.
		const p = period;
		if (p?.clock && p.taken && p.fixed?.model === key) p.clock.served(report.identity);
		if (ctx) ifSessionAlive(() => showData(ctx));
		// An answer that names an entry of a provider not held yet: its answers are fetched (where this session fetches).
		const unheld = event.upstreams.some((upstream) => {
			const slash = upstream.entry ? upstream.entry.indexOf("/") : -1;
			return slash > 0 && data.providers[(upstream.entry as string).slice(0, slash)] === undefined;
		});
		if (ctx && unheld && config.modelData) ifSessionAlive(() => followUpstreams(ctx));
	});
	pi.on("model_select", (_event, ctx) => {
		answeredBy.clear();
		forget(ctx);
		showData(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		// Shown only: the branch now selected decides what answered, not a refresh's report from before the move.
		liveNamed = undefined;
		// Another branch may hold other settings of the session's own: the latest entry on the branch now decides, from here
		// on as a change made in the menu would.
		readOwn(ctx);
		forget(ctx);
		startTimer(ctx);
		// The request the footer says was sent is forgotten with the branch.
		showData(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		sessionCtx = undefined;
		if (sessionId !== undefined && lineWriters().get(sessionId) === ownWriter) lineWriters().delete(sessionId);
		if (onResize) process.stdout.off("resize", onResize);
		onResize = undefined;
		abortWarm();
		stopTimer(ctx, false);
		footerText = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	const checkCachedPath = (ctx: ExtensionContext, entries: SessionEntry[], model: Model<Api> | undefined): CachedPath | { reason: string } => checkRequestPath(ctx, entries, model, captured);
	// The same check for a given request: a keep-warm period checks the request of its own answer.
	const checkRequestPath = (ctx: ExtensionContext, entries: SessionEntry[], model: Model<Api> | undefined, request: CapturedRequest | undefined): CachedPath | { reason: string } => {
		if (!request) return { reason: "no request since the session started or compacted, or since the model or branch changed" };
		if (model?.provider !== request.model.provider || model.id !== request.model.id) return { reason: "the model changed since the last request" };
		let prefix: CachedPrefix | undefined;
		if (request.payload) {
			const key = messageArrayKey(request.payload);
			if (!key) return { reason: `${request.model.api} requests are not supported` };
			prefix = { payload: request.payload, key };
		}
		const trailing = trailingMessages(entries, request.transcript);
		if ("reason" in trailing) return { reason: `the conversation changed since the last request: ${trailing.reason}` };
		const cache = look(ctx, { model: request.model, entries });
		if (!cache.cached) return { reason: "the last request did not use the prompt cache" };
		// A taken period's cache whose expiry is unknown: nothing is sent on it.
		if (cache.unknown) return { reason: `${EXPIRY_UNKNOWN}: ${cache.unknown}` };
		if (cache.sendBy !== undefined && Date.now() >= cache.sendBy) return { reason: "the prompt cache has expired" };
		return { request, prefix, trailing: trailing.messages, cache };
	};

	// The fallback compaction model named by `ref`, if this session can hand it a summary now (before anything is measured):
	// not the session's own model, listed by Pi, of an API that can take the request, and with credentials.
	const fallbackCandidate = (ctx: ExtensionContext, ref: string): { model: Model<Api> } | { why: string } => {
		const parsed = parseModelRef(ref);
		if (!parsed) return { why: "it is not a model reference" };
		if (ctx.model?.provider === parsed.provider && ctx.model.id === parsed.id) return { why: "it is the session's own model" };
		const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
		if (!model) return { why: "Pi no longer lists it" };
		const unusable = fallbackUnusable(model);
		if (unusable) return { why: unusable };
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) return { why: `Pi has no credentials for ${model.provider}` };
		return { model };
	};

	// What this session would send a fallback model now, in tokens: the context as it stands, as text the way Pi's summarizer
	// writes it (an upper bound: a compaction sends only the part before the messages it keeps). Undefined where the
	// session can't be read.
	const fallbackSessionNeed = (ctx: ExtensionContext): number | undefined => {
		try {
			const messages = ctx.sessionManager.buildSessionProjection().messages;
			return fallbackNeedTokens(fallbackRequestTokens({ messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined }));
		} catch {
			return undefined;
		}
	};
	// One model as the menu and /cache-keeper show it: its window, its price at the size needed or that it is a
	// subscription, and whether it holds this session now.
	const fallbackChoiceOf = (model: Model<Api>, need: number | undefined, subscribed?: (model: Model<Api>) => boolean): FallbackChoice => {
		const unusable = fallbackUnusable(model);
		// providers.dev's window, output limit, price at the size needed and access, for what may serve the model.
		const { values, model: valued } = readFor(model, undefined, need === undefined ? {} : { tokens: need }, subscribed);
		const { input, output } = values.price;
		// What a summary by it needs, published or not: the list says it as the compaction does (a request the gate can't
		// check at its send first).
		const paid = unusable ? undefined : FETCH_APIS.has(model.api) ? summaryValuesUnknown(values) : unsentApi(model.api);
		return {
			ref: formatModelRef(model),
			...(model.name ? { name: model.name } : {}),
			...(values.window !== null ? { window: values.window } : {}),
			...(input !== null && output !== null && values.billing !== "not_applicable" ? { price: { input, output } } : {}),
			subscription: values.access === "subscription",
			// The fit the compaction itself uses (fallbackModelFit), so the two can't disagree.
			...(unusable ? { unusable } : paid ? { unusable: paid } : need === undefined ? {} : { fit: fallbackModelFit(valued, need).fit }),
		};
	};
	// A pick Pi can't use now: the model is gone, or its credentials are (the setting is kept).
	const fallbackUnavailable = (ctx: ExtensionContext, ref: string): boolean => {
		const parsed = parseModelRef(ref);
		const model = parsed && ctx.modelRegistry.find(parsed.provider, parsed.id);
		return !model || !ctx.modelRegistry.hasConfiguredAuth(model);
	};
	const fallbackNote = (ctx: ExtensionContext): string => {
		const ref = inEffect().fallbackCompactionModel;
		const mark = ownMark("fallbackCompactionModel");
		if (!ref) return `off${mark}: when the cache can't be read, Pi's own compaction writes the summary on this session's model`;
		const candidate = fallbackCandidate(ctx, ref);
		// As Pi's picker names it: "devin/claude-opus-5-5 [provimux]".
		const shown = fallbackModelLabel(ref);
		if ("why" in candidate) return `${shown}${mark} · ${fallbackUnavailable(ctx, ref) ? "not available now" : "can't be used"}: ${candidate.why}`;
		const { model } = candidate;
		// No prediction: whether it writes a summary depends on the part Pi cuts off at that compaction.
		const parts = fallbackModelParts(fallbackChoiceOf(model, undefined, subscriptionReader(ctx)));
		if (!FETCH_APIS.has(model.api)) return `${shown}${mark} · ${parts.join(" · ")} · can't be used: ${unsentApi(model.api)}`;
		const valued = readFor(model, undefined, {}, subscriptionReader(ctx)).model;
		if (!(valued.contextWindow > 0)) return `${shown}${mark} · ${parts.join(" · ")} · can't be used: providers.dev publishes no context window for it`;
		const paid = summaryValuesUnknown(readFor(model, undefined, {}, subscriptionReader(ctx)).values);
		if (paid) return `${shown}${mark} · ${parts.join(" · ")} · can't be used: ${paid}`;
		const never = fallbackModelFit(valued, 0).fit;
		if (!never.fits && never.never) return `${shown}${mark} · ${parts.join(" · ")} · can't be used: ${never.why}`;
		return `${shown}${mark} · ${parts.join(" · ")} · whether it writes a summary is decided at each compaction, from the part Pi cuts off`;
	};

	// Why a reply of the fallback compaction model is no summary, or undefined: anything but a normal stop (an error, an abort,
	// the output limit, a tool call, whatever text came before it), or no text once the file lists are taken out.
	const replyFailure = (reply: AssistantMessage): string | undefined => {
		if (reply.stopReason === "toolUse" || reply.content.some((block) => block.type === "toolCall")) return "the model called a tool instead of writing the summary";
		if (reply.stopReason === "length") return "the summary hit the output limit";
		if (reply.stopReason === "aborted") return `its request ended early (aborted)${reply.errorMessage ? `: ${reply.errorMessage}` : ""}`;
		if (reply.stopReason === "error") return `its request failed: ${reply.errorMessage ?? "unknown error"}`;
		if (reply.stopReason !== "stop") return `its request ended with ${reply.stopReason}`;
		if (!summaryBody(contentText(reply.content))) return "it returned no summary text";
		return undefined;
	};

	// A summary request's transport at its send (pi-ai's StreamOptions.fetch, which every adapter of FETCH_APIS hands its
	// HTTP request to): `check` reads the gate again, fresh, and nothing is awaited between it and the request leaving.
	// Refused, the request does not leave. `sent` is told each time a request really goes out through it.
	const sendChecked = (check: () => string | undefined, sent: () => void, own?: typeof fetch) => (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		let why: string | undefined;
		try {
			why = check();
		} catch (error) {
			why = error instanceof Error ? error.message : String(error);
		}
		if (why) return Promise.reject(new Error(why));
		sent();
		return (own ?? globalThis.fetch)(input, init);
	};
	// A paid request that went out without passing the transport above (an adapter that ignored it): nothing more is sent
	// until the next real answer.
	const BYPASSED_SEND = "a summary request left without the gate's check at its send (its adapter did not use the transport this extension passed), so paid actions stop until your next message";

	// The summary by the fallback compaction model, where the cached path can't write it: Pi's own compact() with the picked
	// model, beside the session (its model and thinking level are not touched). `base` is the compaction's record with the
	// cached path's reason. `ownStarted`: a compaction this extension started (before expiry, when full) has one exit for
	// every refusal and failure, a cancel; Pi's own (its threshold, /compact) is left to Pi's summarizer where this one
	// writes none.
	const fallbackSummary = async (ctx: ExtensionContext, event: SessionBeforeCompactEvent, base: CompactTrace, ownStarted: boolean) => {
		const ref = inEffect().fallbackCompactionModel;
		const cold: ColdTrace | undefined = ref ? { model: ref } : undefined;
		const leave = (why?: string) => {
			if (cold && why) cold.skipped = why;
			decision = trace(ctx, { ...base, outcome: ownStarted ? "cancelled" : "fallback", ...(cold ? { cold } : {}) });
			return ownStarted ? { cancel: true } : undefined;
		};
		if (!ref || !cold) return leave();
		const skip = (why: string) => leave(why);
		const cancel = () => {
			cold.skipped = COMPACTION_ABORTED;
			decision = trace(ctx, { ...base, outcome: "cancelled", reason: COMPACTION_ABORTED, cold });
			return { cancel: true };
		};
		const { preparation, signal } = event;
		if (signal.aborted) return cancel();
		const candidate = fallbackCandidate(ctx, ref);
		if ("why" in candidate) return skip(candidate.why);
		const { model } = candidate;
		// Only on an API whose request the gate can quote again at its send.
		if (!FETCH_APIS.has(model.api)) return skip(unsentApi(model.api));
		cold.needTokens = fallbackNeedTokens(fallbackRequestTokens(preparation, event.customInstructions));
		// providers.dev's values for the model (its window and output limit decide the fit; Pi sends the request).
		const read = readFor(model, undefined, { tokens: cold.needTokens }, subscriptionReader(ctx));
		cold.via = viaOf(read.values.access);
		// A summary by the fallback model is paid: its output limit and its price must be published (as the list says).
		const paid = summaryValuesUnknown(read.values);
		if (paid) return skip(paid);
		if (read.model.contextWindow > 0) cold.window = read.model.contextWindow;
		// The fit the menu shows (fallbackModelFit): the output cap is the one the fit assumed, passed with every request, less
		// what the lowest thinking level adds.
		const { fit, thinking } = fallbackModelFit(read.model, cold.needTokens);
		cold.thinking = thinking;
		if (!fit.fits) return skip(fit.why);
		cold.maxTokens = fit.maxTokens;
		// Pi's credentials at request time, through the registry. Each reply is checked before Pi's summarizer sees it: one
		// that doesn't end in a normal stop, or holds no summary once the file lists are taken out, is a failure, and nothing
		// more is sent (a split turn's prefix included).
		let failure: string | undefined;
		// The gate's refusal of a request to the fallback model (before it is built, or at its send).
		let refusedBy: string | undefined;
		// The ledger's estimate of each reply (a split turn's prefix is a request of its own); null: one is unknown.
		let booked: number | null = 0;
		let parts: Estimate | null = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		cold.requests = 0;
		const transport: StreamFn = (target, context, options) => {
			if (signal.aborted) throw new Error(COMPACTION_ABORTED);
			if (failure) throw new Error(failure);
			const quote = () => quoteFor("summary", ctx, { model: target as Model<Api>, size: cold.needTokens ?? 0 });
			// The gate, before the request is built; again at its send.
			const approved = quote();
			if (!approved.ok) {
				refusedBy = approved.reason;
				throw new Error(approved.reason);
			}
			// Counted once it is really dispatched: it went out through the transport at its send.
			let dispatched = false;
			const sent = () => {
				if (dispatched) return;
				dispatched = true;
				cold.requests = (cold.requests ?? 0) + 1;
			};
			const stream = dispatchStream(approved.quote, ctx.modelRegistry, target, context, {
				...options,
				maxTokens: Math.min(options?.maxTokens ?? Infinity, fit.maxTokens),
				fetch: sendChecked(
					() => {
						const again = quote();
						if (again.ok) return undefined;
						refusedBy = again.reason;
						return again.reason;
					},
					sent,
					options?.fetch,
				),
			});
			const checked = stream.result().then((reply) => {
				const tokens = reply.usage ? reply.usage.input + reply.usage.output + reply.usage.cacheRead + reply.usage.cacheWrite : 0;
				if (tokens > 0) {
					// Its answer came from another account than the quote's (a gateway's fallback): paid actions stop.
					const fell = fellToFallback("summary", approved.quote, target as Model<Api>);
					if (fell) failure = fell.reason;
					if (!dispatched) paidHalted = BYPASSED_SEND;
					const one = ledger("summary", ctx, target as Model<Api>, reply.usage);
					booked = booked === null || one === null ? null : booked + one.total;
					parts = parts === null || one === null ? null : { input: parts.input + one.input, output: parts.output + one.output, cacheRead: parts.cacheRead + one.cacheRead, cacheWrite: parts.cacheWrite + one.cacheWrite, total: parts.total + one.total };
				}
				failure = failure ?? replyFailure(reply);
				if (failure) throw new Error(failure);
				return reply;
			});
			checked.catch(() => {});
			return { result: () => checked } as unknown as ReturnType<StreamFn>;
		};
		const started = Date.now();
		let result: Awaited<ReturnType<typeof compact>>;
		try {
			// No API key of the extension's own, no headers, no retry policy (one attempt), and no session id: Pi's summarizer
			// gives the request a routing id of its own and asks for no cache.
			result = await compact(preparation, model, undefined, undefined, event.customInstructions, signal, thinking, transport);
		} catch (error) {
			if (signal.aborted) return cancel();
			return skip(refusedBy ?? failure ?? `its request failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (signal.aborted) return cancel();
		// Checked again on the whole: no summary once the file lists are taken out is no summary.
		const body = summaryBody(result.summary);
		if (!body) return skip("it returned no summary text");
		const checkpoint = checkpointSummary(result.summary, preparation.fileOps, getLatestCompactionEntry(event.branchEntries)?.details);
		const usage: Usage = result.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		// The ledger (display only): each request at its own usage, summed.
		lastBooked = booked;
		cold.response = { seconds: (Date.now() - started) / 1000, usage: traceUsage(usage, booked), summaryChars: body.length };
		decision = trace(ctx, { ...base, outcome: "cold", cold });
		return {
			compaction: {
				summary: checkpoint.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: withEstimate(usage, parts),
				details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
			},
		};
	};

	pi.on("session_before_compact", async (event, ctx) => {
		// Before expiry, Pi's own compaction would pay full price for nothing urgent, so a failed cached path cancels;
		// when full, Pi's compaction is still wanted.
		const fromExpiry = ownTrigger === "expiry";
		const trigger: Trigger = ownTrigger ?? event.reason;
		compactionTrigger = trigger;
		const { preparation } = event;
		const record: CompactTrace = {
			event: "compact",
			trigger,
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none",
			outcome: "cached",
			tokensBefore: preparation.tokensBefore,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
		};
		// One exit for a compaction this extension started (before expiry, when full): every refusal and failure is a cancel,
		// never Pi's summarizer on its behalf (`fullStuck` keeps compacting when full from trying again in a loop; Pi still
		// compacts at its own threshold). Pi's own (its threshold, its /compact) runs as Pi's where this one writes nothing.
		const ownStarted = ownTrigger !== undefined;
		const refused = (reason: string) => {
			decision = trace(ctx, { ...record, outcome: ownStarted ? "cancelled" : "fallback", reason });
			return ownStarted ? { cancel: true } : undefined;
		};
		// Where the cached path can't write the summary: before expiry, the compaction is cancelled; else the fallback compaction
		// model writes it where one is set and can (when this extension started it, a cancel where it can't).
		const fallBack = async (reason: string, mismatch?: PrefixMismatch) => {
			const diff = mismatch?.captured === undefined ? undefined : { captured: mismatch.captured, rebuilt: mismatch.rebuilt };
			if (fromExpiry) {
				decision = trace(ctx, { ...record, outcome: "cancelled", reason, mismatch: diff });
				return { cancel: true };
			}
			// An unknown lifetime or expiry is never a reason to use the fallback compaction model.
			if (reason.startsWith(EXPIRY_UNKNOWN)) {
				decision = trace(ctx, { ...record, outcome: ownStarted ? "cancelled" : "fallback", reason, mismatch: diff });
				return ownStarted ? { cancel: true } : undefined;
			}
			return fallbackSummary(ctx, event, { ...record, reason, mismatch: diff }, ownStarted);
		};
		// The gate: a summary request is paid. Refused, no summary request of this extension's, by the cache or the fallback
		// model.
		const first = ctx.model ? quoteFor("summary", ctx, { model: ctx.model, request: requestOf(ctx.model), size: preparation.tokensBefore }) : undefined;
		if (!first?.ok) return refused(first?.reason ?? "no model");
		if (event.reason === "overflow") return fallBack("the last request overflowed the context window");
		const check = checkCachedPath(ctx, event.branchEntries, ctx.model);
		if ("reason" in check) return fallBack(check.reason);
		const { request, prefix, trailing, cache } = check;
		// Only a request the gate can quote again at its send: never through pi-claude-bridge, or on an API whose adapter
		// takes no transport of this extension's.
		if (!prefix || !FETCH_APIS.has(request.model.api)) return fallBack(unsentApi(request.model.api));
		const lastUsage = getLastAssistantUsage(event.branchEntries);
		record.lastRequest = {
			secondsAgo: Math.round((Date.now() - request.at) / 1000),
			messages: request.transcript.length,
			promptTokens: lastUsage && lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
			newMessages: trailing.length,
		};
		record.cache = {
			lifetimeSeconds: cache.lifetime && cache.lifetime.ms / 1000,
			source: cache.lifetime?.source,
			expiresInSeconds: cache.sendBy === undefined ? undefined : Math.round((cache.sendBy - Date.now()) / 1000),
		};

		// The window is providers.dev's for the model (row 12): unknown, no budget by window.
		const budget = summaryBudget(servedModel(request.model, undefined, { request }), preparation.tokensBefore);
		if (budget !== undefined && budget < MIN_SUMMARY_TOKENS) {
			return fallBack(`only ${formatTokens(budget)} tokens of the context window are left for the summary (it needs ${formatTokens(MIN_SUMMARY_TOKENS)})`);
		}
		// An unknown window or output limit is never taken for infinity: no summary request.
		if (budget === undefined) return fallBack(OUTPUT_UNKNOWN);
		const maxTokens = budget;

		const kept = keptStart(event.branchEntries, preparation.firstKeptEntryId, [...request.transcript, ...trailing]);
		if (!kept) return fallBack("no kept message in the request has text to mark where the summary ends");
		const instruction: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: summaryInstruction(kept, event.customInstructions) }],
			timestamp: Date.now(),
		};

		let mismatch: PrefixMismatch | undefined;
		// Compacting before expiry has a last gate, as a refresh does: the summary is only worth sending while the cache is
		// warm, so the cache's clock is read again just before the request leaves (after its preparation, a credential
		// lookup say), and once the cache has expired, or its expiry became unknown, the request does not leave and the
		// compaction is cancelled.
		let expiredAtGate: string | undefined;
		const gate = () => {
			if (!fromExpiry) return;
			let view: CacheView | undefined;
			try {
				// A taken period's cache is read on the branch as it is now (a refresh of Pi's recorded during the preparation
				// counts); otherwise on the entries the compaction started with, as with keep-warm off.
				const live = look(ctx, { model: request.model, entries: ctx.sessionManager.getBranch() });
				view = live.regime === "period" ? live : look(ctx, { model: request.model, entries: event.branchEntries });
			} catch {
				view = undefined;
			}
			const against = expiryAgainst(request.model, ctx.sessionManager.getBranch());
			if (!against && view?.sendBy !== undefined && Date.now() < view.sendBy) return;
			expiredAtGate = against ? `${against}, read again before the summary request left: compacting is left to Pi` : view?.unknown ? `the prompt cache's expiry became unknown before the summary request left: ${view.unknown}` : "the prompt cache expired before the summary request left";
			throw new Error(expiredAtGate);
		};
		const thinkingLevel = pi.getThinkingLevel();
		const controller = new AbortController();
		const disableTools = isOpenAiResponses(request.model);
		const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
		const shared = sharedFor(request.model, ctx.cwd);
		const requestInfo = { thinking: thinkingLevel, bridgeFork: false, toolChoiceNone: disableTools, sharedPrefix: false };
		record.request = requestInfo;
		// The gate, before the request is built; at its send (`fetch`) it is read again, fresh.
		const ask = (): Verdict => quoteFor("summary", ctx, { model: request.model, request, size: preparation.tokensBefore });
		const approved = ask();
		if (!approved.ok) return refused(approved.reason);
		let refusedAtSend: string | undefined;
		let leftThroughSend = false;
		const started = Date.now();
		const sent = [...request.transcript, ...trailing, instruction];
		let response: AssistantMessage;
		try {
			response = await dispatchStream(approved.quote, ctx.modelRegistry, request.model, { messages: convertToLlm(sent) }, {
				reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
				maxTokens,
				sessionId: ctx.sessionManager.getSessionId(),
				signal: AbortSignal.any([event.signal, controller.signal]),
				...(disableTools ? { toolChoice: "none" as const } : {}),
				onPayload: (params: unknown) => {
					gate();
					const built = summaryPayload(params, prefix, shared, cacheNeutral);
					requestInfo.sharedPrefix = built.sharedPrefix;
					if ("reason" in built) {
						mismatch = built;
						throw new Error(PREFIX_MISMATCH);
					}
					return built.payload;
				},
				// The check at the send: the cache's clock (before expiry) and the gate, read fresh, nothing awaited between them
				// and the request leaving.
				fetch: sendChecked(
					() => {
						gate();
						const again = ask();
						if (again.ok) return undefined;
						refusedAtSend = again.reason;
						return again.reason;
					},
					() => {
						leftThroughSend = true;
					},
				),
			}).result();
		} catch (error) {
			if (expiredAtGate) return fallBack(expiredAtGate);
			if (refusedAtSend) return refused(refusedAtSend);
			return fallBack(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (refusedAtSend) return refused(refusedAtSend);
		const summary = contentText(response.content).trim();
		const reported = response.usage && response.usage.input + response.usage.cacheRead + response.usage.cacheWrite + response.usage.output > 0;
		if (reported && !leftThroughSend) paidHalted = BYPASSED_SEND;
		// Its answer came from another account than the quote's (a gateway's fallback): paid actions stop.
		if (reported) fellToFallback("summary", approved.quote, request.model);
		// The ledger (display only): its own usage at the answering entry's published prices.
		const cost = reported ? ledger("summary", ctx, request.model, response.usage, request) : null;
		lastBooked = cost ? cost.total : null;
		record.response = {
			stopReason: response.stopReason,
			seconds: (Date.now() - started) / 1000,
			usage: traceUsage(response.usage, reported ? lastBooked : 0),
			summaryChars: summary.length,
			error: mismatch ? undefined : response.errorMessage,
		};

		if (expiredAtGate) return fallBack(expiredAtGate);
		if (response.stopReason === "aborted") {
			decision = trace(ctx, { ...record, outcome: "cancelled", reason: COMPACTION_ABORTED });
			return { cancel: true };
		}
		if (mismatch) return fallBack(mismatch.reason, mismatch);
		if (response.stopReason === "error") return fallBack(response.errorMessage ?? "the summary request failed");
		if (response.stopReason === "length") return fallBack("the summary hit the output limit");
		if (response.stopReason === "toolUse") return fallBack("the model called a tool instead of writing the summary");
		if (!summary) return fallBack("the model returned no summary text");

		const checkpoint = checkpointSummary(summary, preparation.fileOps, getLatestCompactionEntry(event.branchEntries)?.details);
		const promptTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
		if (promptTokens > 0) {
			const piInput = piCompactionInput(preparation, sent, promptTokens);
			const piUsage: Usage = { ...response.usage, input: piInput, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: { ...response.usage.cost } };
			// At providers.dev's price for the model and that request's size.
			record.piEstimate = { input: piInput, cost: calculateCost(servedModel(request.model, undefined, { request, tokens: piInput }), piUsage).total };
		}
		decision = trace(ctx, record);

		return {
			compaction: {
				summary: checkpoint.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				// Pi stores this usage as given: its cost is the ledger's estimate (unknown: Pi's own figure).
				usage: withEstimate(response.usage, cost),
				details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
			},
		};
	});

	const percentLabel = (percent: number) => (percent === 0 ? "off" : `${percent}%`);
	const capLabel = (tokens: number) => (tokens === 0 ? "off" : `${formatTokens(tokens)} tokens`);
	// `marked`: each value shown says where it comes from, " (this session)" after one of the session's own (/cache-keeper).
	// `blocked`: why this extension's own compactions can't run now (Pi's automatic compaction off), where that is known.
	const fullNote = (model: Model<Api> | undefined, marked = false, blocked?: string): string => {
		const { compactAtPercent: percent, compactAtTokens: cap } = inEffect();
		const m = (name: SessionKey) => (marked ? ownMark(name) : "");
		if (percent === 0 && cap === 0) {
			const mine = marked ? (["compactAtPercent", "compactAtTokens"] as const).filter((name) => own[name] !== undefined) : [];
			const from = mine.length === 2 ? " (this session)" : mine.length === 1 ? ` (${mine[0]} this session's, ${mine[0] === "compactAtPercent" ? "compactAtTokens" : "compactAtPercent"} the default)` : "";
			return `off${from}: this extension doesn't compact as the context fills; Pi's own automatic compaction, where it is on in Pi's settings, starts at its threshold (by default when the window is nearly full), often with too little room left to summarize from the cache`;
		}
		const piOff = blocked ? `; but ${blocked}, so this extension doesn't compact as the context fills either` : "";
		// The window is providers.dev's for the model (row 12).
		const valued = model ? servedModel(model) : undefined;
		const at = valued && valued.contextWindow > 0 ? fullThreshold(valued, percent, cap) : undefined;
		if (!model) {
			const marks = [percent > 0 ? `at ${percent}%${m("compactAtPercent")} of the window` : "", cap > 0 ? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}` : ""];
			return `${marks.filter(Boolean).join(" or ")}; no model is selected${piOff}`;
		}
		if (at === undefined || !valued) {
			const marks = [percent > 0 ? `at ${percent}%${m("compactAtPercent")} of the window` : "", cap > 0 ? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}` : ""];
			return `${marks.filter(Boolean).join(" or ")}, but providers.dev publishes no window for the current model, so this extension compacts nothing on it${piOff}`;
		}
		const byCap = cap > 0 && at === cap;
		const budget = summaryBudget(valued, at);
		const room = budget === undefined ? "" : `, leaving ${formatTokens(budget)} for the summary`;
		const tight = budget !== undefined && budget < MIN_SUMMARY_TOKENS ? `, too little to summarize from the cache: pick a lower ${byCap ? "token cap" : "percentage"} in /cache-keeper-settings` : "";
		const mark = byCap ? `at the ${formatTokens(cap)}-token cap from your settings${m("compactAtTokens")}` : `at ${percent}%${m("compactAtPercent")} of the window: ${formatTokens(at)} of ${formatTokens(valued.contextWindow)} tokens`;
		return `${mark} on ${model.provider}/${model.id}${room}${tight}${piOff}`;
	};
	const expiryNote = (marked = false, blocked?: string) => {
		const { compactBeforeExpiry, minContextTokens } = inEffect();
		const m = (name: SessionKey) => (marked ? ownMark(name) : "");
		if (!compactBeforeExpiry) return `off${m("compactBeforeExpiry")}: this extension does not compact an idle session before its cache expires`;
		if (blocked) return `on${m("compactBeforeExpiry")}, but ${blocked}, so this extension does not compact before the cache expires either`;
		return `on${m("compactBeforeExpiry")}, from ${formatTokens(minContextTokens)} tokens of context${m("minContextTokens")}: in the last ${EXPIRY_LEAD_MS / 1000} s before the cache expires, while Pi is idle with no message queued and the cache can be read, it starts a compaction from the still-warm cache; when that succeeds, your next message writes a summary and the recent messages again, not the whole session`;
	};
	// Why this extension's own compactions (when full, before expiry) can't run now: they run only where Pi's automatic
	// compaction is on, read from Pi's settings as the compactions read them.
	const compactionBlocked = (ctx: ExtensionContext): string | undefined => {
		try {
			return autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined) ? undefined : "Pi's automatic compaction is off in its settings";
		} catch {
			return "Pi's settings could not be read";
		}
	};
	// The retention in force, and what providers.dev publishes the model's route takes (rows 15 and 16).
	const retentionNote = (model: Model<Api> | undefined): string => {
		if (model?.api === BRIDGE_API) return "set by Claude Code";
		const retention = process.env.PI_CACHE_RETENTION ?? "short";
		const here = model ? `${model.provider}/${model.id}` : undefined;
		if (retention === "long") {
			const long = model ? longFor(model) : null;
			const option = !here ? "" : long ? `; for ${here} providers.dev publishes the long option ${long.value}` : `; for ${here} providers.dev publishes no long option for this request's endpoint, so none is asked for beyond what Pi's adapter sends`;
			return `long: Pi asks for the longer cache where its adapter for the provider can (writing it can cost more)${option}`;
		}
		if (retention === "short") {
			const ms = model ? defaultMsOf(model) : undefined;
			return `short: Pi asks for its default cache${here ? ` (for ${here} providers.dev publishes ${ms === undefined ? "no default lifetime" : `a default of ${formatDuration(ms)}`})` : ""}`;
		}
		return retention;
	};
	const keepWarmNote = (model: Model<Api> | undefined) => {
		const minutes = warmMinutes(true);
		if (minutes <= 0) return "off: this extension sends no refresh while you are away; Pi's own warming works as usual";
		// Model data off: no paid action of this extension's, whatever an answer reports (as the footer says).
		if (!modelDataOn()) return `on, but ${MODEL_DATA_OFF_WARM}`;
		const p = period;
		const price = model ? readFor(model, undefined, { request: requestOf(model) }).values.price : undefined;
		const rule = keepWarmRule(minutes, p?.budget ? p.budget.priced : !price || fullyPriced(price), p?.budget ? p.budget.readPriceUnknown === true : price !== undefined && price.input !== null && !fullyPriced(price));
		if (!p || running) return rule;
		const fellBack = fallbackFor(model);
		const line = fellBack && fallbackLine(fellBack.key, fellBack.at);
		// While a stop holds, the rule alone (the `stopped:` line says the rest), unless warming had ended for another reason
		// before it, which is still true.
		if (p.stopped && (!p.ended || p.ended.stop === "stopped")) return line ? `${rule}; ${line}` : rule;
		if (p.notOwned !== undefined) return `${rule}; ${line && p.notOwned === line ? line : `this session is left to Pi's own warming: ${p.notOwned}`}`;
		if (!owns(p)) return line ? `${rule}; ${line}` : rule;
		const window = line ? `; ${line}` : "";
		if (p.ended) return `${rule}; ${endedStatus(p)}, until your next message (${p.ended.reason})${window}`;
		return `${rule}; so far ${spendingText(p.budget, p.spending)}`;
	};

	// What /cache-keeper says of a stop, only where there is something to say: the stop this window obeys, or a record that
	// can't be read.
	const stopNote = (): string | undefined => {
		const read = stopRecord(true);
		if (read && "unreadable" in read) {
			return `the stop record (${stopPathLabel()}) can't be read: ${read.unreadable}; the extension sends no refresh while that lasts, and /cache-keeper-stop writes it again`;
		}
		const p = period;
		if (!p?.stopped || running) return undefined;
		const expiry = inEffect().compactBeforeExpiry ? "; compacting before expiry still runs" : "";
		const amounts = p.taken && p.budget ? `; this idle period's refreshes: ${spendingText(p.budget, p.spending)}` : "";
		return `by /cache-keeper-stop at ${hhmm(p.stopped.at)}, until your next message: nothing is sent to keep this window's cache warm, and Pi's own warming is told to stop when it asks${expiry}${amounts}`;
	};

	// A read in words, a lower bound said as "at least".
	const describeRead = (read: { route: Route; values: ShownValues }): string => describeValues(read.values, lowerBounds(dataset(), read.route, read.values));
	const dataNote = (ctx: ExtensionContext): string => {
		if (!config.modelData) return "off. Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi.";
		const failed = dataError ? `; the last refresh failed: ${dataError}` : "";
		const checked = data.checkedAt === undefined ? `not fetched yet${failed}; /cache-keeper-refresh fetches it` : `dataset ${data.datasetVersion?.slice(0, 8) ?? "unknown"}, checked ${formatDuration(Date.now() - data.checkedAt)} ago${failed}; /cache-keeper-refresh fetches it again`;
		const model = ctx.model;
		if (!model) return `no model (${checked})`;
		// What may serve the model, and, where another route answered, what answered.
		// At the request's own size (R3): the input tokens the model's latest answer reported, as the footer reads them.
		const size = inputTokensOf(ctx.sessionManager.getBranch(), model);
		const configured = readFor(model, undefined, { request: requestOf(model), ...(size !== undefined ? { tokens: size } : {}) });
		let found = describeRead(configured);
		const last = lastServed(ctx, model);
		const route = data.upstreams[model.provider]?.[model.id];
		// Where the gateway lists its accounts, what it adds is the answering account's: the last answer is said too.
		if (last && (!route || route.accounts !== undefined || entriesKey(last) !== entriesKey([...route.upstreams, ...(route.fallbacks ?? [])]))) {
			const answer = readFor(model, last, { request: requestOf(model), tokens: inputTokensOf(ctx.sessionManager.getBranch(), model) });
			// The account by its marker, where the gateway named it.
			const marker = last.length === 1 && last[0]?.account ? ` via account ${last[0].account}` : "";
			found += `; the last answer came from ${servedText(servedView(last, NOTE_ID_COLUMNS))}${marker}: ${describeRead(answer)}. The footer shows the last answer's values`;
		}
		// A model Pi uses directly: which providers.dev provider it is, by providers.dev's match of Pi's providers.
		if (configured.route.kind !== "provimux") {
			const subscription = configured.route.kind === "pi_login";
			const way = data.piProviders?.[model.provider];
			const providers = way ? (subscription ? way.login : way.apiKey) : undefined;
			const how = subscription ? "with a subscription login" : "with an API key";
			const match = !data.piProviders
				? `providers.dev's match of Pi's providers has not been read yet, so Pi's ${model.provider} has no entry`
				: !providers || providers.length === 0
					? `providers.dev's match of Pi's providers has no provider for Pi's ${model.provider} ${how}`
					: `Pi's ${model.provider} ${how} is ${providers.join(" or ")} on providers.dev${providers.length > 1 ? " (one of them, not known which: the smallest window and lifetime, the dearest whole price)" : ""}`;
			const unread = matchError ? ` (the match could not be read at the last refresh: ${matchError}; ${data.piProviders ? "the one read before is used" : "none is used"})` : "";
			found += `; ${match}${unread}`;
		}
		return `${found} (${checked})`;
	};

	// A session's own value, as the menu and the transcript say it.
	const valueLabel = (name: SessionKey, value: SessionValue): string => {
		// A model as Pi's picker names it, "devin/claude-opus-5-5 [provimux]"; the value saved stays "provimux/devin/claude-opus-5-5".
		if (name === "fallbackCompactionModel") return value === "" ? "off" : fallbackModelLabel(String(value));
		if (name === "compactAtPercent") return percentLabel(value as number);
		if (name === "compactAtTokens") return capLabel(value as number);
		if (name === "compactBeforeExpiry") return value ? "on" : "off";
		if (name === "minContextTokens") return formatTokens(value as number);
		return keepWarmLabel(value as number);
	};
	// The default as saved now: keep-warm is read afresh (a change in another window holds here too), the others as loaded.
	const defaultOf = (name: SessionKey): SessionValue => defaultsNow()[name];
	const ownKeys = (values: SessionSettings = own) => SESSION_KEYS.filter((name) => values[name] !== undefined);
	// "keepWarmMinutes 4 h (default off), compactAtPercent 80% (default 90%)".
	const describeOwn = (values: SessionSettings, withDefaults: boolean) =>
		ownKeys(values)
			.map((name) => `${name} ${valueLabel(name, values[name] as SessionValue)}${withDefaults ? ` (default ${valueLabel(name, defaultOf(name))})` : ""}`)
			.join(", ");
	// " (this session)" after what one of the session's own values decides.
	const ownMark = (name: SessionKey) => (own[name] !== undefined ? " (this session)" : "");

	// A change of the session's own settings, shown where it was made and again on resume (never sent to the model).
	pi.registerEntryRenderer<{ settings?: unknown }>(SESSION_SETTINGS_TYPE, (entry, _options, theme) => {
		const values = readSessionSettings(entry.data).settings;
		const text = ownKeys(values).length > 0
			? `pi-cache-keeper · this session's own settings: ${describeOwn(values, false)}; every other setting follows the defaults`
			: "pi-cache-keeper · this session follows the defaults again";
		return new Text(theme.fg("dim", text), 1, 0);
	});

	// Outside the TUI: both layers, and what is in effect.
	const settingsListing = (ctx: ExtensionContext): string => {
		const layer = (name: SessionKey) => {
			const mine = own[name];
			const shown = (value: SessionValue) => (value === "" ? '""' : String(value));
			return mine === undefined ? `${shown(defaultOf(name))} [default]` : `${shown(mine)} [this session; default ${shown(defaultOf(name))}]`;
		};
		return [
			`pi-cache-keeper settings: the defaults for all sessions (${SETTINGS_KEY} in ~/.pi/agent/settings.json), and over them this session's own values (saved in the session); /cache-keeper-settings in the TUI changes either`,
			`compactAtPercent: ${layer("compactAtPercent")} · compactAtTokens: ${layer("compactAtTokens")} (${fullNote(ctx.model)})`,
			`compactBeforeExpiry: ${layer("compactBeforeExpiry")} · minContextTokens: ${layer("minContextTokens")}`,
			`keepWarmMinutes: ${layer("keepWarmMinutes")} (${keepWarmNote(ctx.model)})`,
			`fallbackCompactionModel: ${layer("fallbackCompactionModel")} (${fallbackNote(ctx)})`,
			`cacheRetention: ${config.cacheRetention} (all sessions)`,
			`modelData: ${config.modelData} (all sessions) (${config.modelData ? `from providers.dev: ${dataNote(ctx)}` : "off"})`,
			ownKeys().length > 0 ? `This session's own: ${describeOwn(own, true)}; every other setting follows the defaults.` : "This session has no settings of its own: every setting follows the defaults.",
		].join("\n");
	};

	// What follows a change of a setting in effect, whichever layer it was made in.
	const afterChange = (ctx: ExtensionCommandContext, names: string[]) => {
		if (names.includes("keepWarmMinutes")) {
			keepWarmSetting(true);
			showData(ctx);
			// Keep-warm switched on or off changes how a taken period's cache is read: the countdown starts again from
			// that reading (from another window, the countdown sees it when it reads next).
			if (!running && ctx.isIdle() && ctx.model && timerRegime !== undefined && look(ctx).regime !== timerRegime) startTimer(ctx);
		}
	};

	const DEFAULT_SUFFIX = " · default";
	const OWN_SUFFIX = " · this session";
	const SESSION_SCOPE = "this session";
	const DEFAULTS_SCOPE = "defaults for all sessions";

	const openSettings = async (ctx: ExtensionCommandContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(settingsListing(ctx), "info");
			return;
		}
		// The menu opens on this session; the defaults are one Enter away, on the first row.
		let scope: "session" | "defaults" = "session";
		const choicesOf = (name: CycledKey, current: SessionValue): (number | boolean)[] => {
			if (name === "compactBeforeExpiry") return [true, false];
			const offered = { compactAtPercent: COMPACT_AT_PERCENTS, compactAtTokens: COMPACT_AT_TOKEN_CHOICES, minContextTokens: MIN_CONTEXT_CHOICES, keepWarmMinutes: KEEP_WARM_CHOICES }[name];
			return [...new Set([...offered, current as number])].sort((a, b) => a - b);
		};
		const ROWS: { name: CycledKey; label: string; describe: () => string }[] = [
			{
				name: "compactAtPercent",
				label: "Compact when the context is",
				describe: () => `After a turn, once the context fills this share of the model's window, compact from the warm cache so the summary still fits beside it. Now ${fullNote(ctx.model)}.`,
			},
			{
				name: "compactAtTokens",
				label: "Or once it holds",
				describe: () =>
					"Also compact after a turn once the context holds this many tokens, on any model, whichever comes first. Every request reads the whole context from the cache, so a smaller context makes each request cheaper; older detail is summarized sooner.",
			},
			{
				name: "compactBeforeExpiry",
				label: "Compact before the cache expires",
				describe: () => "In the last 20 s before the prompt cache expires, when Pi is idle and its automatic compaction is on, compact from the still-warm cache instead of paying to write the whole session again with your next message.",
			},
			{
				name: "keepWarmMinutes",
				label: "Keep the cache warm when idle",
				describe: () =>
					`Up to this long after Pi goes idle, re-send the last request with a one-token answer shortly before the cache expires, so your next message still reads it cheaply. A refresh that hits reads at least 90% of its prompt from the cache (at about a tenth of the input price on Anthropic). The limit: ${WARM_LIMIT_RULE}; a model without every price published (input, output, cache read and write) gets no refresh from this extension. What the refreshes cost is shown as an estimate at providers.dev's published prices, and decides nothing. While keep-warm is on, this extension is the only thing that keeps an idle cache warm, and Pi's own idle warming is told to stop; Pi still warms during a run. Sessions this extension cannot refresh itself are left to Pi's own warming: no cache lifetime or one under a minute, or a request that cannot be re-sent (Claude through pi-claude-bridge, Claude's budget-based thinking, or an API other than Anthropic Messages, OpenAI Completions and OpenAI Responses, whose answer the extension cannot cap). When warming ends, compact before expiry, where it is on, can compact before the cache expires. /cache-keeper-stop stops it in every window. Now: ${keepWarmNote(ctx.model)}.`,
			},
			{
				name: "minContextTokens",
				label: "Before expiry, only from",
				describe: () => "The smallest context compacted before the cache expires; smaller sessions are cheap to write again, so they are left to cool. Keeping the cache warm doesn't use it: its budget grows and shrinks with the context.",
			},
		];
		// The fallback compaction model's row: Enter opens a list of the models instead of stepping through values.
		const FALLBACK = "fallbackCompactionModel";
		const fallbackText =
			"When the cached path can't write a compaction's summary (the cache is cold, this session's model refuses the summary, or the conversation no longer fits it), this model writes it with Pi's own summarizer, and the session goes on with its own model; where it can't either, Pi's own compaction runs as before. What goes to that model's provider is the part of the conversation being summarized, as Pi's summarizer writes it out: your messages in full, with the full output of shell commands you ran with !; the assistant's answers and its tool calls with their arguments; the first 2,000 characters of each tool result; the previous summary; any /compact instructions.";
		const fallbackValue = (ref: string) => `${valueLabel(FALLBACK, ref)}${ref && fallbackUnavailable(ctx, ref) ? " · not available now" : ""}`;
		const fallbackList = (_current: string, done: (value?: string) => void): Component => {
			// "This session now" is measured once, when the list opens.
			const need = fallbackSessionNeed(ctx);
			const subscribed = subscriptionReader(ctx);
			let models: Model<Api>[] = [];
			try {
				models = ctx.modelRegistry.getAvailable();
			} catch {
				// No models to offer: default and off stay.
			}
			// The session's own model is refused by the compaction (fallbackCandidate), so the list says so too.
			const ownModel = (model: Model<Api>) => ctx.model?.provider === model.provider && ctx.model.id === model.id;
			const choices = orderFallbackChoices(
				models
					.filter((model) => !fallbackUnusable(model))
					.map((model): FallbackChoice => {
						const choice = fallbackChoiceOf(model, need, subscribed);
						if (!ownModel(model)) return choice;
						const { fit: _fit, ...rest } = choice;
						return { ...rest, unusable: "it is the session's own model" };
					}),
			);
			const ownRow = (label: string, value: string): FallbackEntry => ({ value, row: { label }, search: label });
			const entries: FallbackEntry[] = [
				...(scope === "session" ? [ownRow(`default (${valueLabel(FALLBACK, defaultOf(FALLBACK))})`, FALLBACK_DEFAULT_PICK)] : []),
				ownRow("off", ""),
				...choices.map((choice): FallbackEntry => {
					const parsed = parseModelRef(choice.ref) ?? { provider: "", id: choice.ref };
					// Searched as Pi's picker searches: the provider, the id and the name.
					return { value: choice.ref, row: { ref: choice.ref, name: choice.name, rest: fallbackChoiceParts(choice) }, search: modelSearchText({ ...parsed, name: choice.name }) };
				}),
			];
			// The value in effect at this level, marked as Pi marks the current model, and selected when the list opens.
			const current = scope === "session" ? (own[FALLBACK] ?? FALLBACK_DEFAULT_PICK) : (defaultOf(FALLBACK) as string);
			const input = new Input();
			input.focused = true;
			let list: Component & { handleInput: (data: string) => void };
			const filter = () => {
				const query = input.getValue().trim();
				list = fallbackModelList(query ? fuzzyFilter(entries, query, (entry) => entry.search) : entries, current, query !== "", 12, done);
			};
			filter();
			const size = need === undefined ? "its size is unknown" : `about ${formatTokens(need)} tokens as text`;
			const header =
				scope === "session"
					? `When the cache can't be used, compact with, in this session · "holds this session" speaks of this session now (${size})`
					: `When the cache can't be used, compact with, by default · "holds this session" speaks of the session this menu was opened in (${size})`;
			const keys = ["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown", "tui.select.confirm", "tui.select.cancel"] as const;
			return {
				render: (width: number) => [...new Text(header, 0, 0).render(width), ...input.render(width), ...list.render(width), ...new Text("Type to search · Enter picks · Esc goes back", 0, 0).render(width)],
				invalidate: () => {
					input.invalidate();
					list.invalidate();
				},
				handleInput: (data: string) => {
					const bindings = getKeybindings();
					if (keys.some((key) => bindings.matches(data, key))) list.handleInput(data);
					else {
						input.handleInput(data);
						filter();
					}
				},
			};
		};
		const fallbackRow = (): SettingItem => {
			const fallback = defaultOf(FALLBACK) as string;
			const mine = own[FALLBACK];
			if (scope === "defaults") {
				return {
					id: FALLBACK,
					label: FALLBACK_ROW_LABEL,
					currentValue: fallbackValue(fallback),
					description: `${fallbackText}${mine === undefined ? "" : ` This session has its own value (${valueLabel(FALLBACK, mine)}), which wins in it.`}`,
					submenu: fallbackList,
				};
			}
			return {
				id: FALLBACK,
				label: FALLBACK_ROW_LABEL,
				currentValue: mine === undefined ? `${fallbackValue(fallback)}${DEFAULT_SUFFIX}` : `${fallbackValue(mine)}${OWN_SUFFIX}`,
				description: `${fallbackText} ${mine === undefined ? `This session follows the default (${valueLabel(FALLBACK, fallback)}).` : `This session's own value; the default is ${valueLabel(FALLBACK, fallback)}.`}`,
				submenu: fallbackList,
			};
		};
		// After "Or once it holds".
		const withFallbackRow = (rows: SettingItem[]) => {
			const at = rows.findIndex((row) => row.id === "compactAtTokens") + 1;
			return [...rows.slice(0, at), fallbackRow(), ...rows.slice(at)];
		};
		const retentionText = "long asks for the longer cache in interactive sessions (writing it can cost more: providers.dev publishes the price of each lifetime); short keeps Pi's default. Applies from the next request.";
		const dataText = `Once a day, read each model's input window, output limit, cache lifetimes and prices from ${DATA_SOURCE} (a public API: no key, and nothing about your sessions is sent). The footer, keep-warm and compaction use these values and no other, and what is published is put into ~/.pi/agent/models.json in place of Pi's own; a value providers.dev does not publish is unknown. Values you set in models.json yourself are never touched. off: model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi. Nothing is fetched; the values this extension wrote into models.json are taken out again, and nothing more is written.`;
		const ALL_SESSIONS = "The same for every session (a session can't set its own): a change here changes the default.";
		const globalItems = (marked: boolean): SettingItem[] => [
			{
				id: "cacheRetention",
				label: marked ? "Cache retention · all sessions" : "Cache retention",
				currentValue: config.cacheRetention,
				values: ["short", "long"],
				description: `${retentionText} ${ALL_SESSIONS} It works through the process-wide PI_CACHE_RETENTION.`,
			},
			{
				id: "modelData",
				label: marked ? "Model data · all sessions" : "Model data from providers.dev",
				currentValue: config.modelData ? "on" : "off",
				values: ["on", "off"],
				description: `${dataText} ${ALL_SESSIONS} It writes Pi's models.json, which every session reads.`,
			},
		];
		const scopeItem = (): SettingItem => ({
			id: "scope",
			label: "Editing",
			currentValue: scope === "session" ? SESSION_SCOPE : DEFAULTS_SCOPE,
			values: [SESSION_SCOPE, DEFAULTS_SCOPE],
			description:
				scope === "session"
					? "The warming and compaction values you pick below hold for this session only, saved in it: after a resume, and in a fork made after them. Every value marked default follows the defaults, also when they change later. Enter edits the defaults for all sessions instead."
					: "The defaults every session uses, except where a session set its own value. Saved to cacheKeeper in ~/.pi/agent/settings.json. Enter goes back to editing this session.",
		});
		const sessionItems = (): SettingItem[] => {
			const rows = ROWS.map(({ name, label, describe }): SettingItem => {
				const fallback = defaultOf(name);
				const mine = own[name];
				// Enter steps from the default as it would from that value in the defaults: to the next one up (the other one, for
				// on and off), so raising a value never passes through off on its way.
				const all = choicesOf(name, mine ?? fallback);
				const choices = typeof fallback === "boolean" ? [!fallback, fallback] : [...all.filter((value) => (value as number) > (fallback as number)), ...all.filter((value) => (value as number) <= (fallback as number))];
				const defaultValue = `${valueLabel(name, fallback)}${DEFAULT_SUFFIX}`;
				return {
					id: name,
					label,
					currentValue: mine === undefined ? defaultValue : `${valueLabel(name, mine)}${OWN_SUFFIX}`,
					values: [defaultValue, ...choices.map((value) => `${valueLabel(name, value)}${OWN_SUFFIX}`)],
					description: `${describe()} ${mine === undefined ? `This session follows the default (${valueLabel(name, fallback)}).` : `This session's own value; the default is ${valueLabel(name, fallback)}.`}`,
				};
			});
			const count = ownKeys().length;
			const drop = count > 0 ? `drop ${count} own value${count === 1 ? "" : "s"}` : "nothing to drop";
			return [
				scopeItem(),
				...withFallbackRow(rows),
				{ id: "reset", label: "Back to the defaults", currentValue: drop, values: [drop], description: "Drops this session's own values: every setting follows the defaults again, here and in what you resume or fork from here on." },
				...globalItems(true),
			];
		};
		const defaultItems = (): SettingItem[] => {
			const rows = ROWS.map(({ name, label, describe }): SettingItem => {
				const value = defaultOf(name);
				const mine = own[name];
				return {
					id: name,
					label,
					currentValue: valueLabel(name, value),
					values: choicesOf(name, value).map((choice) => valueLabel(name, choice)),
					description: `${describe()}${mine === undefined ? "" : ` This session has its own value (${valueLabel(name, mine)}), which wins in it.`}`,
				};
			});
			return [scopeItem(), ...withFallbackRow(rows), ...globalItems(false)];
		};
		// The value a row's label stands for.
		const parse = (name: CycledKey, label: string, current: SessionValue) => choicesOf(name, current).find((value) => valueLabel(name, value) === label);

		await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
			const container = new Container();
			let list: SettingsList;
			const header = () =>
				scope === "session"
					? `${theme.fg("accent", theme.bold("pi-cache-keeper"))} ${theme.bold("· editing this session")} ${theme.fg("dim", "· its own values are saved in the session; every other follows the defaults")}`
					: `${theme.fg("accent", theme.bold("pi-cache-keeper"))} ${theme.bold("· editing the defaults for all sessions")} ${theme.fg("dim", `· saved to ${SETTINGS_KEY} in ~/.pi/agent/settings.json`)}`;
			// The session's own values are saved once, when the menu closes, if they changed.
			const close = () => {
				if (!sameSessionSettings(own, ownSaved)) {
					try {
						pi.appendEntry<{ settings: SessionSettings }>(SESSION_SETTINGS_TYPE, { settings: { ...own } });
						ownSaved = { ...own };
					} catch (error) {
						ctx.ui.notify(`pi-cache-keeper could not save this session's settings: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
				}
				done();
			};
			const onChange = (id: string, value: string) => {
				if (id === "scope") {
					scope = value === SESSION_SCOPE ? "session" : "defaults";
					return build(id);
				}
				if (id === "reset") {
					const dropped = ownKeys();
					setOwn({});
					afterChange(ctx, dropped);
					return build(id);
				}
				if (id === FALLBACK) {
					// The list's pick: a model, off (""), or the default (this session drops its own value).
					const picked = value === FALLBACK_DEFAULT_PICK ? undefined : value;
					try {
						if (scope === "session") setOwn(withSessionValue(own, FALLBACK, picked));
						else if (picked !== undefined) {
							config = saveConfig({ fallbackCompactionModel: picked });
							latest = config;
						}
					} catch (error) {
						ctx.ui.notify(`pi-cache-keeper could not set it: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
					return build(id);
				}
				const name = ROWS.find((row) => row.name === id)?.name;
				if (scope === "session" && name) {
					const mine = own[name];
					const picked = value.endsWith(OWN_SUFFIX) ? parse(name, value.slice(0, -OWN_SUFFIX.length), mine ?? defaultOf(name)) : undefined;
					try {
						setOwn(withSessionValue(own, name, picked));
					} catch (error) {
						ctx.ui.notify(`pi-cache-keeper could not set it for this session: ${error instanceof Error ? error.message : String(error)}`, "error");
						return build(id);
					}
					afterChange(ctx, [name]);
					return build(id);
				}
				let patch: Partial<CacheKeeperConfig>;
				if (name === "compactBeforeExpiry") patch = { compactBeforeExpiry: value === "on" };
				else if (name) patch = { [name]: parse(name, value, defaultOf(name)) ?? defaultOf(name) };
				else if (id === "modelData") patch = { modelData: value === "on" };
				else patch = { cacheRetention: value === "long" ? "long" : "short" };
				try {
					config = saveConfig(patch);
					latest = config;
				} catch (error) {
					ctx.ui.notify(`pi-cache-keeper could not save the setting: ${error instanceof Error ? error.message : String(error)}`, "error");
					return build(id);
				}
				if (id === "cacheRetention") {
					applyRetention(config.cacheRetention === "long", ctx.hasUI);
					showData(ctx);
				}
				if (id === "modelData") {
					// On: fetch and apply. Off: this extension's own earlier values are taken out of models.json (no network, no
					// new value); every value is unknown from now on.
					// On, the proxy extensions are asked for their routes too (UPSTREAMS_EVENT), so a gateway's model has its values
					// in this session. Off, a refresh in flight is aborted, and no request starts after it.
					if (config.modelData) {
						void refreshAndReport(ctx, false, true);
						pi.events.emit(REQUEST_EVENT, {});
					} else {
						// Aborted and let go at once: turning it on again starts a new refresh, never this one.
						dataAbort?.abort();
						dataAbort = undefined;
						const aborted = dataRefresh;
						dataRefresh = undefined;
						void (aborted ?? Promise.resolve())
							.catch(() => {})
							.then(() => applyData(ctx))
							.then(() => ifSessionAlive(() => showData(ctx)))
							.catch((error: unknown) => ifSessionAlive(() => ctx.ui.notify(`pi-cache-keeper could not update models.json: ${error instanceof Error ? error.message : String(error)}`, "error")));
					}
				}
				// A default this session has its own value for changes nothing in effect here.
				if (name && own[name] === undefined) afterChange(ctx, [name]);
				build(id);
			};
			const build = (select?: string) => {
				const items = scope === "session" ? sessionItems() : defaultItems();
				list = new SettingsList(items, items.length + 2, getSettingsListTheme(), onChange, close);
				if (select) list.selectItem(select);
				container.clear();
				container.addChild(new Text(header(), 0, 0));
				container.addChild(new Text("", 0, 0));
				container.addChild(list);
				container.invalidate();
			};
			build();
			return {
				get capturesViewportInput() {
					return list.capturesViewportInput;
				},
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					list.handleInput(data);
					tui.requestRender();
				},
			};
		});
	};

	// The commands take no arguments: one given is said to be ignored, and the command runs as without it.
	const ignoredArgs = (name: string, args: string, ctx: ExtensionContext) => {
		if (args.trim()) ctx.ui.notify(`/${name} takes no arguments, so "${args.trim()}" was ignored.`, "warning");
	};

	pi.registerCommand("cache-keeper-settings", {
		description: "Change when sessions compact, which model summarizes when the cache can't be used, and how long the cache is kept warm, for this session or all",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-settings", args, ctx);
			await openSettings(ctx);
		},
	});

	pi.registerCommand("cache-keeper-refresh", {
		description: "Fetch the prices, input windows and cache lifetimes of your models from providers.dev again, now",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-refresh", args, ctx);
			if (!config.modelData) return ctx.ui.notify("Nothing was fetched: model data from providers.dev is off. Turn it on in /cache-keeper-settings, on the row Model data.", "info");
			await refreshAndReport(ctx, true, true);
		},
	});

	pi.registerCommand("cache-keeper-stop", {
		description: "Stop idle cache warming in every open Pi window that shares this agent folder and runs this version, before a long break; each window warms again after your next message there",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-stop", args, ctx);
			// The window as it was before the command.
			const p = period;
			const busy = running;
			const already = p?.stopped;
			const keeping = p !== undefined && warmerOf(p) === "the extension";
			let record: ReturnType<typeof writeStop>;
			try {
				record = writeStop(Date.now());
			} catch (error) {
				say(ctx, { level: "error", text: `pi-cache-keeper could not write ${stopPathLabel()}: ${error instanceof Error ? error.message : String(error)}. Nothing was stopped.` });
				return;
			}
			// This window says the command's text, not the notice of a stop.
			firstSaid(ctx.sessionManager.getSessionId(), record.id);
			obeyStop(ctx, true);
			const here = busy
				? "This window: a run is going on; the idle period it ends in is stopped too, unless you send it a message first."
				: already
					? `This window: already stopped, since ${hhmm(already.at)}.`
					: keeping && p?.budget
						? `This window: the extension was keeping this idle period warm, and that has ended (${spendingText(p.budget, p.spending)}).`
						: "This window: the extension was not keeping anything warm; Pi's own warming is told to stop the next time it asks.";
			say(ctx, {
				level: "info",
				text: [
					`Warming is stopped in every Pi window that uses ${agentDirLabel()}, until each window's next message.`,
					here,
					'Other windows: each reads the stop before it sends a cache refresh, and its footer says "warming stopped" within about a second where it shows a countdown. How many there are can\'t be known from here, and a window that has not loaded this version (no /reload since the update) doesn\'t read it.',
					"A refresh already on its way is not called back. A stop can't be taken back: a window warms again as usual after the answer to the next message you send it.",
					...(inEffect().compactBeforeExpiry ? ["Compacting before the cache expires still runs where it is on (compactBeforeExpiry); it starts no warming again."] : []),
				].join("\n"),
			});
		},
	});

	pi.registerCommand("cache-keeper-warm", {
		description: "Let pi-cache-keeper warm a model's cache again after it left the model to Pi, when two refreshes in a row did not hit the cache",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-warm", args, ctx);
			obeyStop(ctx, true);
			const fellBack = [...misses.fallback.keys()].sort();
			const counted = [...misses.counts.entries()].filter(([model, count]) => count > 0 && !misses.fallback.has(model)).map(([model]) => model).sort();
			misses.fallback.clear();
			misses.fallbackKinds.clear();
			misses.counts.clear();
			misses.kinds.clear();
			const off = warmMinutes(true) > 0 ? "" : " Keep-warm itself is off (keepWarmMinutes: 0), so this extension keeps nothing warm until you turn it on in /cache-keeper-settings (Keep the cache warm when idle); Pi's own warming is not affected.";
			let text: string;
			if (fellBack.length > 0) {
				const also = counted.length > 0 ? ` The count of refreshes in a row without a hit is set back to zero for ${counted.join(", ")} too.` : "";
				text = `pi-cache-keeper no longer leaves ${fellBack.join(", ")} to Pi's own warming: it can keep it warm again after your next answer, or in this break if its warming had not ended, where the usual conditions allow.${also}${off}`;
			} else if (counted.length > 0) {
				text = `No model had been left to Pi's own warming. The count of refreshes in a row without a hit is set back to zero for ${counted.join(", ")}.${off}`;
			} else text = `Nothing to do: no model had been left to Pi's own warming, and no refresh without a hit was counted.${off}`;
			if (period?.stopped && !running) text += " A /cache-keeper-stop holds in this window until your next message; this command does not lift it.";
			ctx.ui.notify(text, "info");
			renderFooter(ctx);
		},
	});

	pi.registerCommand("cache-keeper", {
		description: "See how long the prompt cache has left where that is known, whether the next compaction can read it, the settings and model data in use, and this session's latest log entries",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper", args, ctx);
			obeyStop(ctx, true);
			const entries = ctx.sessionManager.getBranch();
			const model = ctx.model;
			const state = model && look(ctx, { model, entries });
			let cache = "lifetime unknown, so no countdown; this extension neither compacts before expiry nor keeps it warm";
			if (state?.lifetime) {
				let left = state.replied ? "the last request did not use the prompt cache" : "no request since the session started or compacted";
				const now = Date.now();
				const who = warmerOf(period);
				// Where Pi warms a taken period whose route has not been seen to change and whose expiry has passed, its cache lasts
				// as long as anything seen (Pi's own refreshes included) says; nothing is sent on that.
				const piKeeps = state.regime === "period" && (who === "Pi" || who === "Pi, handed over" || who === "nobody, stopped") && state.unknown !== "the route changed" && (state.sendBy === undefined || state.sendBy <= now) && state.goneBy !== undefined && state.goneBy > now;
				if (piKeeps && state.goneBy !== undefined) left = `${formatRemaining(state.goneBy - now)} left by Pi's own warming`;
				else if (state.sendBy !== undefined) left = state.sendBy > now ? `${formatRemaining(state.sendBy - now)} left` : "expired";
				// Where the expiry is unknown, the cache counts as expired, and why.
				else if (state.unknown) left = "expiry not known";
				// The reason in plain words: a route is the account or key that answered.
				const unknown = state.unknown === "the route changed" ? "the route changed (the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache)" : state.unknown;
				const why = unknown
					? piKeeps
						? `; this extension sends no refresh or summary on it: ${unknown}`
						: `: ${unknown}; this extension counts it as expired and sends no refresh or summary on it`
					: piKeeps
						? "; this extension sends no refresh or summary on it"
						: "";
				// Only where the expiry is known and has passed.
				const cost = !piKeeps && !state.unknown && state.sendBy !== undefined && state.sendBy <= now ? "; your next message pays full price to write it again" : "";
				cache = `${left} (lifetime ${formatDuration(state.lifetime.ms)}, ${state.lifetime.source})${why}${cost}`;
			}
			const found = checkCachedPath(ctx, entries, model);
			// A request the gate can't quote again at its send is not sent from the cache (unsentApi).
			const check = "reason" in found || (found.prefix && FETCH_APIS.has(found.request.model.api)) ? found : { reason: unsentApi(found.request.model.api) };
			const next = "reason" in check
				? inEffect().fallbackCompactionModel && !check.reason.startsWith(EXPIRY_UNKNOWN)
					? `not from the cache, because ${check.reason}; the fallback compaction model (below) is asked to write the summary, else Pi's own compaction runs`
					: `Pi's own compaction, because ${check.reason}`
				: `from the cache, as far as can be told now; last request ${formatDuration(Date.now() - check.request.at)} ago with ${check.request.transcript.length} messages, ${check.trailing.length} since. When it runs, it checks that its request begins with the same prefix as your last request, so the cache can be read.`;
			const stopped = stopNote();
			let log: string[];
			try {
				const records = readTraces(ctx.sessionManager.getSessionId(), 12);
				const lines = records.flatMap((record) => {
					const versus = record.event === "compact" ? comparison(record) : undefined;
					return versus ? [describeTrace(record), `         ${versus.text}`] : [describeTrace(record)];
				});
				log = records.length > 0 ? ["This session (its latest 12 entries in the log, at most):", ...lines] : ["Nothing logged for this session yet."];
			} catch (error) {
				log = [`Could not read the log: ${error instanceof Error ? error.message : String(error)}`];
			}
			ctx.ui.notify(
				[
					`pi-cache-keeper · ${model ? `${model.provider}/${model.id}` : "no model"}`,
					`cache: ${cache}`,
					`next compaction: ${next}`,
					`compact when full: ${fullNote(model, true, compactionBlocked(ctx))}`,
					`fallback compaction model (asked to write the summary when the cache can't be used): ${fallbackNote(ctx)}`,
					`keep warm while you are away${ownMark("keepWarmMinutes")}: ${keepWarmNote(model)}`,
					...(stopped ? [`stopped: ${stopped}`] : []),
					`compact before expiry: ${expiryNote(true, compactionBlocked(ctx))}`,
					`cache retention: ${retentionNote(model)}`,
					`model data from providers.dev: ${dataNote(ctx)}`,
					`settings: ${ownKeys().length > 0 ? `this session's own: ${describeOwn(own, true)}; every other follows the defaults` : "the defaults (this session has none of its own)"} · change them with /cache-keeper-settings`,
					`log file: ${TRACE_PATH_LABEL}`,
					"",
					...log,
				].join("\n"),
				"info",
			);
		},
	});
}
