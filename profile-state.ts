/**
 * Per-instance `KeeperState` container bound strictly to one `(canonicalAgentDir, instanceScope)`.
 * Re-exports shared types, constants, and pure helpers from `state-types.ts`.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BridgeMismatch } from "./bridge-guard.ts";
import { describeMismatchNotice } from "./bridge-guard.ts";
import type { CacheView } from "./cache-clock.ts";
import { CodexSseTracker } from "./codex-sse.ts";
import {
	hasExplicitCacheRetention,
	ignoredSettingsText,
	loadConfig,
	readConfig,
	SESSION_KEYS,
	sessionSettingsOn,
	settingsInEffect,
	type CacheKeeperConfig,
	type SessionSettings,
} from "./config.ts";
import type { Countdown, FooterView } from "./footer-view.ts";
import { keepWarmLabel } from "./keep-warm.ts";
import { describeEffectiveRetention, resolveEffectiveRetention, type RetentionTier } from "./retention.ts";
import type { LineWriter, ProfileRuntime, WithoutHit } from "./runtime.ts";
import {
	CARD_TYPE,
	ifSessionAlive,
	MISSES_IN_A_ROW,
	REFRESH_HOLD_MAX_MS,
	REFRESH_LINE_TYPE,
	withoutHit,
	type CapturedRequest,
	type DataSummary,
	type WarmPeriod,
} from "./state-types.ts";
import { readStop, type StopRead } from "./stop-record.ts";
import {
	appendTrace,
	tracePathLabel,
	type TraceEvent,
	type TraceRecord,
	type Trigger,
	type WarmTrace,
} from "./trace.ts";
import { noticeOf } from "./warm-notice.ts";

export * from "./state-types.ts";

/** Per-extension-instance mutable state bound strictly to one `(canonicalAgentDir, instanceScope)`. */
export class KeeperState {
	readonly pi: ExtensionAPI;
	readonly profile: ProfileRuntime;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly ownWriter: LineWriter;

	config: CacheKeeperConfig;
	latest: CacheKeeperConfig;
	explicitRetention: boolean;
	/** Keys in settings.json's `cacheKeeper` this version does not know, left out at load (the file keeps them). */
	readonly unknownKeys: readonly string[];
	private readonly configWarning?: string;
	/** Keys of the session's own settings entry left out (unknown, the same for every session, or a bad value). */
	ownIgnored: readonly string[] = [];
	interactive = false;
	own: SessionSettings = {};
	ownSaved: SessionSettings = {};

	pendingTranscript?: AgentMessage[];
	captured?: CapturedRequest;
	answerRequest?: CapturedRequest;
	ticker?: ReturnType<typeof setInterval>;
	ownTrigger?: "expiry" | "full";
	cancelFull?: () => void;
	lastFullSkip?: string;
	fullStuck?: string;
	compactionTrigger?: Trigger;
	decision?: Extract<TraceRecord, { event: "compact" }>;
	traceError?: string;
	period?: WarmPeriod;
	running = false;
	warming?: AbortController;
	piWarmAt?: number;
	sessionId?: string;
	lastLeft?: string;
	modelDataSeenOff = false;
	paidHalted?: string;
	/** Routes whose timed summary read nothing from the cache in this session (expiry-miss.ts). */
	readonly expiryMisses = new Set<string>();
	/** Direct Codex explicit SSE ordinary-turn proof tracker (cleared on switch/reload/tree/compact/shutdown). */
	readonly codexSse = new CodexSseTracker();
	lastBooked?: number | null;
	dataRefresh?: Promise<DataSummary>;
	dataAbort?: AbortController;
	directDataError?: string;
	gatewayDataError?: string;
	gatewayCheckedAt?: number;
	sessionCtx?: ExtensionContext;
	lastCtx?: ExtensionContext;

	countdown?: Countdown;
	modelView?: Omit<FooterView, "countdown" | "keepWarm">;
	timerRegime?: CacheView["regime"];
	shownLifetimeMs?: number;
	footerText?: string;
	onResize?: () => void;

	restartTimer: (ctx: ExtensionContext, triedFor?: number) => void = () => {};

	private keepWarmRead?: { at: number; value: { minutes: number } | undefined };
	private stopRead?: { at: number; value: StopRead };
	private readonly spent: { answer: number | undefined; expiries: Set<number> } = {
		answer: undefined,
		expiries: new Set(),
	};

	constructor(pi: ExtensionAPI, profile: ProfileRuntime) {
		this.pi = pi;
		this.profile = profile;
		this.agentDir = profile.agentDir;
		this.instanceScope = profile.instanceScope;
		const { config, unknown, warning } = readConfig(this.agentDir);
		this.configWarning = warning;
		this.config = config;
		this.unknownKeys = unknown;
		this.latest = this.config;
		this.explicitRetention = hasExplicitCacheRetention(this.agentDir);
		this.ownWriter = {
			hasUI: false,
			append: (line) => this.pi.appendEntry<{ level: "info" | "warning"; text: string }>(REFRESH_LINE_TYPE, line),
		};
	}

	get misses() {
		return this.profile.warmMisses;
	}

	get lineWriters() {
		return this.profile.lineWriters;
	}

	defaultsNow = (): CacheKeeperConfig => {
		try {
			this.latest = loadConfig(this.agentDir);
		} catch {}
		return this.latest;
	};

	inEffect = (): CacheKeeperConfig => {
		const now = this.defaultsNow();
		const defaults = { ...this.config };
		for (const name of SESSION_KEYS) (defaults as Record<string, unknown>)[name] = now[name];
		return settingsInEffect(defaults, this.own);
	};

	effectiveRetention = (interactive = this.interactive): RetentionTier =>
		resolveEffectiveRetention(this.config, this.explicitRetention, interactive);

	rawRetention = (interactive = this.interactive): string =>
		describeEffectiveRetention(this.config, this.explicitRetention, interactive);

	keepWarmSetting = (fresh = false): { minutes: number } | undefined => {
		const now = Date.now();
		if (!fresh && this.keepWarmRead?.at === now) return this.keepWarmRead.value;
		let value: { minutes: number } | undefined;
		if (this.own.keepWarmMinutes !== undefined) value = { minutes: this.own.keepWarmMinutes };
		else {
			try {
				value = { minutes: loadConfig(this.agentDir).keepWarmMinutes };
			} catch {
				value = undefined;
			}
		}
		this.keepWarmRead = { at: now, value };
		return value;
	};

	warmMinutes = (fresh = false): number => this.keepWarmSetting(fresh)?.minutes ?? 0;

	setOwn = (next: SessionSettings): void => {
		this.own = next;
		this.keepWarmRead = undefined;
	};

	readOwn = (ctx: ExtensionContext): void => {
		const { settings, ignored } = sessionSettingsOn(ctx.sessionManager.getBranch());
		this.ownSaved = settings;
		this.ownIgnored = ignored;
		this.setOwn(this.ownSaved);
		this.warnIgnoredSettings(ctx);
	};

	/** What the settings left out (config.ts's `ignoredSettingsText`), said once per session where there is a UI. */
	ignoredSettings = (): string | undefined =>
		ignoredSettingsText(this.agentDir, this.unknownKeys, this.ownIgnored, this.configWarning);

	private readonly ignoredSaid = new Set<string>();
	private readonly mismatchSaid = new Set<string>();

	private warnIgnoredSettings = (ctx: ExtensionContext): void => {
		const text = this.ignoredSettings();
		const key = `${this.sessionId} ${text}`;
		if (!text || !ctx.hasUI || this.ignoredSaid.has(key)) return;
		this.ignoredSaid.add(key);
		ifSessionAlive(() => ctx.ui.notify(`pi-cache-keeper · settings: ${text}`, "warning"));
	};

	/** Notify once per session when `pi-provimux` is on an incompatible bridge version or malformed payload. */
	warnBridgeMismatch = (ctx: ExtensionContext, mismatch: BridgeMismatch | undefined): void => {
		if (!mismatch || !ctx.hasUI) return;
		const key = `${this.sessionId} ${mismatch.channel} ${mismatch.kind} ${mismatch.detectedVersion ?? ""}`;
		if (this.mismatchSaid.has(key)) return;
		this.mismatchSaid.add(key);
		ifSessionAlive(() => ctx.ui.notify(describeMismatchNotice(mismatch), "warning"));
	};

	stopRecord = (fresh = false): StopRead => {
		const now = Date.now();
		if (!fresh && this.stopRead?.at === now) return this.stopRead.value;
		const value = readStop(this.agentDir);
		this.stopRead = { at: now, value };
		return value;
	};

	spentFor = (answer: number | undefined): Set<number> => {
		if (this.spent.answer !== answer) {
			this.spent.answer = answer;
			this.spent.expiries = new Set();
		}
		return this.spent.expiries;
	};

	modelDataOn = (): boolean => {
		if (this.modelDataSeenOff) return false;
		let onDisk: boolean;
		try {
			onDisk = loadConfig(this.agentDir).modelData;
		} catch {
			return false;
		}
		if (!this.config.modelData || !onDisk) this.modelDataSeenOff = true;
		return !this.modelDataSeenOff;
	};

	dataStatus = (gateway: boolean, generatedAt?: string) => {
		const checkedAt = gateway ? this.gatewayCheckedAt : this.profile.start.checkedAt;
		return {
			error: gateway ? this.gatewayDataError : this.directDataError,
			checkedAt: checkedAt ?? (generatedAt ? Date.parse(generatedAt) : undefined),
		};
	};

	dataOnNow = (): boolean => {
		try {
			return this.config.modelData && loadConfig(this.agentDir).modelData;
		} catch {
			return false;
		}
	};

	abortWarm = (): void => {
		this.warming?.abort();
		this.warming = undefined;
	};

	fallbackLine = (model: string, at: number): string =>
		`two refreshes in a row without a hit for ${model} (the last at ${new Date(at).toTimeString().slice(0, 5)}): ${withoutHit(this.misses.fallbackKinds.get(model))}, so it is left to Pi's own warming; /cache-keeper-warm starts keeping it warm again`;

	fallbackFor = (model: Model<Api> | undefined): { key: string; at: number } | undefined => {
		const key = model && `${model.provider}/${model.id}`;
		const at = key === undefined ? undefined : this.misses.fallback.get(key);
		return key !== undefined && at !== undefined ? { key, at } : undefined;
	};

	recordRefresh = (model: string, verdict: "hit" | WithoutHit, at: number): boolean => {
		if (verdict === "hit") {
			this.misses.counts.delete(model);
			this.misses.kinds.delete(model);
			return false;
		}
		const count = (this.misses.counts.get(model) ?? 0) + 1;
		this.misses.counts.set(model, count);
		const kinds = [...(this.misses.kinds.get(model) ?? []), verdict].slice(-MISSES_IN_A_ROW);
		this.misses.kinds.set(model, kinds);
		if (count < MISSES_IN_A_ROW || this.misses.fallback.has(model)) return false;
		this.misses.fallback.set(model, at);
		this.misses.fallbackKinds.set(model, kinds);
		return true;
	};

	unsettled = (model: string): boolean => {
		const open = this.misses.inFlight.get(model);
		if (!open) return false;
		const now = Date.now();
		for (const [id, sentAt] of open) if (now - sentAt >= REFRESH_HOLD_MAX_MS) open.delete(id);
		if (open.size === 0) this.misses.inFlight.delete(model);
		return open.size > 0;
	};

	keepLine = (session: string, notice: { level: "info" | "warning"; text: string }): void => {
		const writer = this.lineWriters.get(session);
		if (!writer?.hasUI) return;
		try {
			writer.append({ level: notice.level, text: notice.text });
		} catch {}
	};

	say = (ctx: ExtensionContext, notice: { level: "info" | "warning" | "error"; text: string }): void => {
		if (!ctx.hasUI) return;
		ifSessionAlive(() => ctx.ui.notify(notice.text, notice.level));
	};

	showCard = (records: TraceRecord[]): void => {
		this.pi.appendEntry<{ records: TraceRecord[] }>(CARD_TYPE, { records });
	};

	trace = <E extends TraceEvent>(ctx: ExtensionContext, event: E): E & { at: string; session: string } => {
		let session: string;
		let live = true;
		try {
			session = ctx.sessionManager.getSessionId();
		} catch {
			live = false;
			session = this.sessionId ?? "";
		}
		const record = { ...event, at: new Date().toISOString(), session };
		try {
			appendTrace(this.agentDir, record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ifSessionAlive(() => {
				if (ctx.hasUI && message !== this.traceError) {
					ctx.ui.notify(`pi-cache-keeper could not write ${tracePathLabel(this.agentDir)}: ${message}`, "warning");
				}
			});
			this.traceError = message;
		}
		if (record.event === "warm") {
			const warm = record as WarmTrace;
			const notice = noticeOf(warm, keepWarmLabel(this.warmMinutes()));
			if (notice && warm.refresh !== undefined) {
				if (live) {
					this.ownWriter.hasUI = ctx.hasUI;
					this.lineWriters.set(session, this.ownWriter);
				}
				this.keepLine(session, notice);
			} else if (notice) this.say(ctx, notice);
		}
		return record;
	};
}
