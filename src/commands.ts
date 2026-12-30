/**
 * Pi slash commands (`/cache-keeper`, `/cache-keeper-settings`, `/cache-keeper-refresh`,
 * `/cache-keeper-stop`, `/cache-keeper-warm`) and session entry renderers.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { keyHint, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { ProvimuxBridgeClient } from "./bridge-client.ts";
import type { CatalogSync } from "./catalog-sync.ts";
import type { ClockView } from "./clock-view.ts";
import { DATA_LIFETIME, lifetimeSourceText } from "./cache-state.ts";
import { markerMs } from "./lifetime-evidence.ts";
import { sourceWords } from "./compact-policy.ts";
import { readSessionSettings, SESSION_SETTINGS_TYPE } from "./config.ts";
import { isDirectCodexSseApi, unsentApi } from "./adapters.ts";
import { FETCH_APIS, REFUSED } from "./dispatch.ts";
import { formatDuration, formatRemaining } from "./format.ts";
import { StatusNotes } from "./notes.ts";
import type { PaidGate } from "./paid-gate.ts";
import { CARD_TYPE, hhmm, REFRESH_LINE_TYPE, type KeeperState } from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import { openSettingsMenu } from "./settings-ui.ts";
import { addsUnknown } from "./shown.ts";
import { agentDirLabel, firstSaid, stopPathLabel, writeStop } from "./stop-record.ts";
import { readTraces, tracePathLabel, type TraceRecord } from "./trace.ts";
import { comparison, describeTrace, traceDetails } from "./trace-log.ts";
import { spendingText } from "./warm-notice.ts";

export interface CommandDeps {
	readonly pi: ExtensionAPI;
	readonly state: KeeperState;
	readonly bridge: ProvimuxBridgeClient;
	readonly routes: RouteReader;
	readonly catalogSync: CatalogSync;
	readonly clock: ClockView;
	readonly gate: PaidGate;
	readonly startTimer: (ctx: ExtensionContext, triedFor?: number) => void;
}

/**
 * Where the countdown's lifetime is from, as `/cache-keeper` says it: a lifetime of the model data is the one
 * providers.dev publishes, with where its value is from, and the request's own where the request states it.
 */
function lifetimeSourceOf(
	routes: RouteReader,
	ctx: ExtensionContext,
	model: Model<Api>,
	lifetime: { ms: number; source: string },
) {
	if (lifetime.source !== DATA_LIFETIME) return lifetime.source;
	const request = routes.requestOf(model);
	const source = routes.readFor(model, routes.answers.lastServed(ctx, model), { request }).values.rely_on_source;
	const stated = request?.cache?.markers.some((marker) => !marker.implied && markerMs(marker) === lifetime.ms);
	const published = lifetimeSourceText(lifetime.source, source === null ? undefined : sourceWords(source));
	return `${published}${stated ? ", asked by the request" : ""}`;
}

export function registerCommands(deps: CommandDeps): void {
	const { pi, state, bridge, routes, catalogSync, clock, gate, startTimer } = deps;
	const notes = new StatusNotes(state, routes, clock, gate);

	pi.registerEntryRenderer<{ level?: string; text?: string }>(REFRESH_LINE_TYPE, (entry, _options, theme) => {
		const text = entry.data?.text;
		if (typeof text !== "string" || !text) return undefined;
		return new Text(theme.fg(entry.data?.level === "warning" ? "warning" : "dim", text), 1, 0);
	});

	pi.registerEntryRenderer<{ records: TraceRecord[] }>(CARD_TYPE, (entry, { expanded }, theme) => {
		const records = entry.data?.records;
		if (!records?.length) return undefined;
		const byFallbackModel = records.some((record) => record.event === "compact" && record.outcome === "cold");
		const lines = [
			`${theme.fg("accent", byFallbackModel ? "fallback model compaction" : "cached compaction")}${expanded ? "" : `  ${theme.fg("muted", "(")}${keyHint("app.tools.expand", "for details")}${theme.fg("muted", ")")}`}`,
		];
		for (const record of records) {
			const line = describeTrace(record);
			const missed =
				record.event === "failed" ||
				(record.event === "compact" &&
					record.outcome !== "cold" &&
					(record.outcome !== "cached" || record.response?.usage.cacheRead === 0));
			lines.push(missed ? theme.fg("warning", line) : line);
			const versus = record.event === "compact" ? comparison(record) : undefined;
			if (versus) {
				const text = `         ${versus.text}`;
				lines.push(
					versus.ratio <= 0.95
						? theme.fg("success", text)
						: versus.ratio >= 1.05
							? theme.fg("warning", text)
							: text,
				);
			}
			if (expanded && record.event === "compact") {
				lines.push(...traceDetails(record).map((detail) => theme.fg("dim", `         ${detail}`)));
			}
		}
		if (expanded) lines.push(theme.fg("dim", `log: ${tracePathLabel(state.agentDir)}`));
		return new Text(lines.join("\n"), 1, 0);
	});

	pi.registerEntryRenderer<{ settings?: unknown }>(SESSION_SETTINGS_TYPE, (entry, _options, theme) => {
		const values = readSessionSettings(entry.data).settings;
		const text =
			notes.ownKeys(values).length > 0
				? `pi-cache-keeper · this session's own settings: ${notes.describeOwn(values, false)}; every other setting follows the defaults`
				: "pi-cache-keeper · this session follows the defaults again";
		return new Text(theme.fg("dim", text), 1, 0);
	});

	const ignoredArgs = (name: string, args: string, ctx: ExtensionContext) => {
		if (args.trim()) ctx.ui.notify(`/${name} takes no arguments, so "${args.trim()}" was ignored.`, "warning");
	};

	pi.registerCommand("cache-keeper-settings", {
		description: "Change when sessions compact and how long the cache is kept warm, for this session or all",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-settings", args, ctx);
			await openSettingsMenu(ctx, { pi, state, bridge, catalogSync, clock, notes, startTimer });
		},
	});

	pi.registerCommand("cache-keeper-refresh", {
		description: "Fetch model data from providers.dev for the next Pi start and say what changed",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-refresh", args, ctx);
			if (!state.config.modelData) {
				return ctx.ui.notify(
					"Nothing was fetched: model data from providers.dev is off. Turn it on in /cache-keeper-settings, on the row Model data.",
					"info",
				);
			}
			await catalogSync.refreshAndReport(ctx, true, true);
		},
	});

	pi.registerCommand("cache-keeper-stop", {
		description:
			"Stop idle cache warming in every open Pi window that shares this agent folder and runs this version, before a long break; each window warms again after your next message there",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-stop", args, ctx);
			const p = state.period;
			const busy = state.running;
			const already = p?.stopped;
			const keeping = p !== undefined && clock.warmerOf(p) === "the extension";
			let record: ReturnType<typeof writeStop>;
			try {
				record = writeStop(Date.now(), state.agentDir);
			} catch (error) {
				state.say(ctx, {
					level: "error",
					text: `pi-cache-keeper could not write ${stopPathLabel(state.agentDir)}: ${error instanceof Error ? error.message : String(error)}. Nothing was stopped.`,
				});
				return;
			}
			firstSaid(ctx.sessionManager.getSessionId(), record.id, state.agentDir, state.instanceScope);
			clock.obeyStop(ctx, true);
			const here = busy
				? "This window: a run is going on; the idle period it ends in is stopped too, unless you send it a message first."
				: already
					? `This window: already stopped, since ${hhmm(already.at)}.`
					: keeping && p?.budget
						? `This window: the extension was keeping this idle period warm, and that has ended (${spendingText(p.budget, p.spending)}).`
						: "This window: the extension was not keeping anything warm; Pi's own warming is told to stop the next time it asks.";
			const expiryLine = notes.stopExpiryLine(ctx);
			state.say(ctx, {
				level: "info",
				text: [
					`Warming is stopped in every Pi window that uses ${agentDirLabel(state.agentDir)}, until each window's next message.`,
					here,
					"Other windows: each reads the stop before it sends a cache refresh, and its footer says \"warming stopped\" within about a second where it shows a countdown. How many there are can't be known from here, and a window that has not loaded this version (no /reload since the update) doesn't read it.",
					"A refresh already on its way is not called back. A stop can't be taken back: a window warms again as usual after the answer to the next message you send it.",
					...(expiryLine ? [expiryLine] : []),
				].join("\n"),
			});
		},
	});

	pi.registerCommand("cache-keeper-warm", {
		description:
			"Let pi-cache-keeper warm a model's cache again after it left the model to Pi, when two refreshes in a row did not hit the cache",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper-warm", args, ctx);
			clock.obeyStop(ctx, true);
			const misses = state.misses;
			const fellBack = [...misses.fallback.keys()].sort();
			const counted = [...misses.counts.entries()]
				.filter(([model, count]) => count > 0 && !misses.fallback.has(model))
				.map(([model]) => model)
				.sort();
			misses.fallback.clear();
			misses.fallbackKinds.clear();
			misses.counts.clear();
			misses.kinds.clear();
			const off =
				state.warmMinutes(true) > 0
					? ""
					: " Keep-warm itself is off (keepWarmMinutes: 0), so this extension keeps nothing warm until you turn it on in /cache-keeper-settings (Keep the cache warm when idle); Pi's own warming is not affected.";
			let text: string;
			if (fellBack.length > 0) {
				const also =
					counted.length > 0
						? ` The count of refreshes in a row without a hit is set back to zero for ${counted.join(", ")} too.`
						: "";
				text = `pi-cache-keeper no longer leaves ${fellBack.join(", ")} to Pi's own warming: it can keep it warm again after your next answer, or in this break if its warming had not ended, where the usual conditions allow.${also}${off}`;
			} else if (counted.length > 0) {
				text = `No model had been left to Pi's own warming. The count of refreshes in a row without a hit is set back to zero for ${counted.join(", ")}.${off}`;
			} else {
				text = `Nothing to do: no model had been left to Pi's own warming, and no refresh without a hit was counted.${off}`;
			}
			if (state.period?.stopped && !state.running) {
				text +=
					" A /cache-keeper-stop holds in this window until your next message; this command does not lift it.";
			}
			ctx.ui.notify(text, "info");
			clock.renderFooter(ctx);
		},
	});

	pi.registerCommand("cache-keeper", {
		description:
			"See how long the prompt cache has left where that is known, whether the next compaction can read it, the settings and model data in use, and this session's latest log entries",
		handler: async (args, ctx) => {
			ignoredArgs("cache-keeper", args, ctx);
			clock.obeyStop(ctx, true);
			const entries = ctx.sessionManager.getBranch();
			const model = ctx.model;
			const view = model && clock.look(ctx, { model, entries });
			const ruled = model !== undefined && addsUnknown(routes.routeOf(model, routes.answers.lastServed(ctx, model)));
			const safetyWhy =
				!ruled &&
				state.warmMinutes() > 0 &&
				state.period?.safetyDeclined === true &&
				model !== undefined &&
				state.period.model === `${model.provider}/${model.id}` &&
				state.period.notOwned
					? state.period.notOwned
					: undefined;
			let cache = `lifetime unknown${ruled ? ` (${REFUSED.addsUnknown})` : safetyWhy ? ` (${safetyWhy})` : ""}, so no countdown; this extension neither compacts before expiry nor keeps it warm`;
			if (model && view?.lifetime) {
				let left = view.replied
					? "the last request did not use the prompt cache"
					: "no request since the session started or compacted";
				const now = Date.now();
				const who = clock.warmerOf(state.period);
				const piKeeps =
					view.regime === "period" &&
					(who === "Pi" || who === "Pi, handed over" || who === "nobody, stopped") &&
					view.unknown !== "the route changed" &&
					(view.sendBy === undefined || view.sendBy <= now) &&
					view.goneBy !== undefined &&
					view.goneBy > now;
				if (piKeeps && view.goneBy !== undefined)
					left = `${formatRemaining(view.goneBy - now)} left by Pi's own warming`;
				else if (view.sendBy !== undefined)
					left = view.sendBy > now ? `${formatRemaining(view.sendBy - now)} left` : "expired";
				else if (view.unknown) left = "expiry not known";
				const unknown =
					view.unknown === "the route changed"
						? "the route changed (the proxy's report of what answered differs from its report for the answer that wrote this cache, so the next request may not read this cache)"
						: view.unknown;
				const why = unknown
					? piKeeps
						? `; this extension sends no refresh or summary on it: ${unknown}`
						: `: ${unknown}; this extension counts it as expired and sends no refresh or summary on it`
					: piKeeps
						? "; this extension sends no refresh or summary on it"
						: "";
				const cost =
					!piKeeps && !view.unknown && view.sendBy !== undefined && view.sendBy <= now
						? "; your next message pays full price to write it again"
						: "";
				cache = `${left} (lifetime ${formatDuration(view.lifetime.ms)}, ${lifetimeSourceOf(routes, ctx, model, view.lifetime)})${why}${cost}`;
			}
			const found = clock.checkCachedPath(ctx, entries, model);
			const check =
				"reason" in found ||
				(found.prefix && (FETCH_APIS.has(found.request.model.api) || isDirectCodexSseApi(found.request.model.api)))
					? found
					: { reason: unsentApi(found.request.model.api) };
			// The price gate /compact asks first, read only: nothing is quoted or latched.
			const priced =
				model && !("reason" in check)
					? gate.preview("summary", ctx, {
							model,
							request: routes.requestOf(model),
							size: ctx.getContextUsage?.()?.tokens ?? 0,
						})
					: undefined;
			const next =
				"reason" in check
					? `Pi's own compaction, because ${check.reason}`
					: priced && !priced.ok
						? `Pi's own compaction, because ${priced.reason}`
						: `from the cache, as far as can be told now; last request ${formatDuration(Date.now() - check.request.at)} ago with ${check.request.transcript.length} messages, ${check.trailing.length} since. When it runs, it checks that its request begins with the same prefix as your last request, so the cache can be read.`;
			const piBlocked = notes.compactionBlocked(ctx);
			const stopped = notes.stopNote(ctx, view, piBlocked);
			let log: string[];
			try {
				const records = readTraces(state.agentDir, ctx.sessionManager.getSessionId(), 12);
				const lines = records.flatMap((record) => {
					const versus = record.event === "compact" ? comparison(record) : undefined;
					return versus ? [describeTrace(record), `         ${versus.text}`] : [describeTrace(record)];
				});
				log =
					records.length > 0
						? ["This session (its latest 12 entries in the log, at most):", ...lines]
						: ["Nothing logged for this session yet."];
			} catch (error) {
				log = [`Could not read the log: ${error instanceof Error ? error.message : String(error)}`];
			}
			ctx.ui.notify(
				[
					`pi-cache-keeper · ${model ? `${model.provider}/${model.id}` : "no model"}`,
					`cache: ${cache}`,
					`next compaction: ${next}`,
					`compact when full: ${notes.fullNote(model, true, piBlocked)}`,
					`keep warm while you are away${notes.ownMark("keepWarmMinutes")}: ${notes.keepWarmNote(model)}`,
					...(stopped ? [`stopped: ${stopped}`] : []),
					`compact before expiry: ${notes.expiryNote(ctx, view, true, piBlocked)}`,
					`cache retention: ${notes.retentionNote(model)}`,
					`model data from providers.dev: ${notes.dataNote(ctx)}`,
					`settings: ${notes.ownKeys().length > 0 ? `this session's own: ${notes.describeOwn(state.own, true)}; every other follows the defaults` : "the defaults (this session has none of its own)"} · change them with /cache-keeper-settings`,
					...(state.ignoredSettings() ? [`settings ignored: ${state.ignoredSettings()}`] : []),
					`log file: ${tracePathLabel(state.agentDir)}`,
					"",
					...log,
				].join("\n"),
				"info",
			);
		},
	});
}
