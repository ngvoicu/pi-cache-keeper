/**
 * Interactive TUI settings menu for `/cache-keeper-settings` (per-session overrides and per-folder defaults).
 */
import { getSettingsListTheme, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text, type SettingItem } from "@earendil-works/pi-tui";
import { REFRESH_BILLING_CAVEAT } from "./billing-watch.ts";
import type { ProvimuxBridgeClient } from "./bridge-client.ts";
import type { CatalogSync } from "./catalog-sync.ts";
import type { ClockView } from "./clock-view.ts";
import {
	COMPACT_AT_PERCENTS,
	COMPACT_AT_TOKEN_CHOICES,
	KEEP_WARM_CHOICES,
	MIN_CONTEXT_CHOICES,
	sameSessionSettings,
	saveConfig,
	SESSION_SETTINGS_TYPE,
	SETTINGS_KEY,
	withSessionValue,
	type CacheKeeperConfig,
	type SessionKey,
	type SessionSettings,
} from "./config.ts";
import { WARM_LIMIT_RULE } from "./keep-warm.ts";
import { DATA_SOURCE } from "./models-overrides.ts";
import { valueLabel, type SessionValue, type StatusNotes } from "./notes.ts";
import { ifSessionAlive, type KeeperState } from "./profile-state.ts";

const DEFAULT_SUFFIX = " · default";
const OWN_SUFFIX = " · this session";
const SESSION_SCOPE = "this session";
const DEFAULTS_SCOPE = "defaults for all sessions";
/** Ends `text` as a sentence, without a second period. */
const sentence = (text: string) => (text.endsWith(".") ? text : `${text}.`);

export interface SettingsMenuDeps {
	readonly pi: ExtensionAPI;
	readonly state: KeeperState;
	readonly bridge: ProvimuxBridgeClient;
	readonly catalogSync: CatalogSync;
	readonly clock: ClockView;
	readonly notes: StatusNotes;
	readonly startTimer: (ctx: ExtensionCommandContext) => void;
}

export async function openSettingsMenu(ctx: ExtensionCommandContext, deps: SettingsMenuDeps): Promise<void> {
	const { pi, state, bridge, catalogSync, clock, notes, startTimer } = deps;
	if (ctx.mode !== "tui") {
		ctx.ui.notify(notes.settingsListing(ctx), "info");
		return;
	}
	const afterChange = (names: string[]) => {
		if (!names.includes("keepWarmMinutes")) return;
		state.keepWarmSetting(true);
		clock.showData(ctx);
		if (
			!state.running &&
			ctx.isIdle() &&
			ctx.model &&
			state.timerRegime !== undefined &&
			clock.look(ctx).regime !== state.timerRegime
		) {
			startTimer(ctx);
		}
	};
	let scope: "session" | "defaults" = "session";
	const offeredNumbers: Partial<Record<SessionKey, readonly number[]>> = {
		compactAtPercent: COMPACT_AT_PERCENTS,
		compactAtTokens: COMPACT_AT_TOKEN_CHOICES,
		minContextTokens: MIN_CONTEXT_CHOICES,
		keepWarmMinutes: KEEP_WARM_CHOICES,
	};
	// A setting with no numbers offered is a switch.
	const choicesOf = (name: SessionKey, current: SessionValue): (number | boolean)[] => {
		const offered = offeredNumbers[name];
		if (!offered) return [true, false];
		return [...new Set([...offered, current as number])].sort((a, b) => a - b);
	};
	const ROWS: { name: SessionKey; label: string; describe: () => string }[] = [
		{
			name: "compactAtPercent",
			label: "Compact when the context is",
			describe: () =>
				`After a turn, once the context fills this share of the model's window, compact from the warm cache so the summary still fits beside it. Now ${notes.fullNote(ctx.model)}.`,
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
			describe: () =>
				`In the last 20 s before the prompt cache expires, when Pi is idle and its automatic compaction is on, compact from the still-warm cache instead of paying to write the whole session again with your next message. It runs only where the last answer wrote its whole cache in the lifetime providers.dev publishes for the request (today Anthropic's 5-minute and 1-hour caches), and with "Also on a measured lifetime" on, where answers show only that the cache was used and providers.dev measured its lifetime; elsewhere compaction is left to Pi. ${sentence(notes.expiryNow(ctx))}`,
		},
		{
			name: "keepWarmMinutes",
			label: "Keep the cache warm when idle",
			describe: () =>
				`Up to this long after Pi goes idle, re-send the last request with a one-token answer shortly before the cache expires, so your next message still reads it cheaply. A refresh that hits reads at least 90% of its prompt from the cache (at about a tenth of the input price on Anthropic). The limit: ${WARM_LIMIT_RULE}; a model without every price published (input, output, cache read and write) gets no refresh from this extension. What the refreshes cost is shown as an estimate at providers.dev's published prices, and decides nothing. Billing: ${REFRESH_BILLING_CAVEAT}; where a change of billing shows, warming stops. While keep-warm is on, this extension is the only thing that keeps an idle cache warm, and Pi's own idle warming is told to stop; Pi still warms during a run, where it times its refreshes by the cache in use. Wherever Pi would time them by another tier's lifetime than the cache in use (PI_CACHE_RETENTION names the tier Pi times by), its warming is told to stop, keep-warm on or off. Sessions this extension cannot refresh itself are left to Pi's own warming: no cache lifetime or one under a minute, or a request that cannot be re-sent (Claude through pi-claude-bridge, Claude's budget-based thinking, or an API other than Anthropic Messages, OpenAI Completions and OpenAI Responses, whose answer the extension cannot cap). When warming ends, compact before expiry, where it is on, can compact before the cache expires. /cache-keeper-stop stops it in every window. Now: ${notes.keepWarmNote(ctx.model)}.`,
		},
		{
			name: "minContextTokens",
			label: "Before expiry, only from",
			describe: () =>
				"The smallest context compacted before the cache expires; smaller sessions are cheap to write again, so they are left to cool. Keeping the cache warm doesn't use it: its budget grows and shrinks with the context.",
		},
		{
			name: "compactBeforeExpiryMeasured",
			label: "Also on a measured lifetime",
			describe: () =>
				`Compact before the cache expires also where answers show only that the cache was used, not the lifetime it was written with, relying on the lifetime providers.dev measured for the connection; a lifetime imported from elsewhere or only declared is never relied on. A measured lifetime is no guarantee: if the cache is gone when the summary is sent, the summary is billed as uncached input. Billed on a plan as of the last answer, a summary spends plan quota rather than money; that is not guaranteed, since the provider can move the account to usage credits while Pi is idle. Effective only while compacting before expiry is on. Now ${notes.measuredNote()}.`,
		},
	];
	const retentionText =
		"long asks for the longer cache in interactive sessions (writing it can cost more: providers.dev publishes the price of each lifetime); short keeps Pi's default. Applies from the next request.";
	const dataText = `Read each model's input window, output limit, cache lifetimes and prices from the copy this Pi process started with. Once a day, fetch a new copy for the next start from ${DATA_SOURCE} (a public API: no key, and nothing about your sessions is sent). The footer, keep-warm and compaction use these values and no other, and what is published is put into ~/.pi/agent/models.json in place of Pi's own; a value providers.dev does not publish is unknown. Values you set in models.json yourself are never touched. off: model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi. Nothing is fetched; the values this extension wrote into models.json are taken out again, and nothing more is written.`;
	const ALL_SESSIONS =
		"The same for every session in this agent folder (a session can't set its own): a change here changes the folder default.";
	const globalItems = (marked: boolean): SettingItem[] => [
		{
			id: "cacheRetention",
			label: marked ? "Cache retention · all sessions" : "Cache retention",
			currentValue: state.config.cacheRetention,
			values: ["short", "long"],
			description: `${retentionText} ${ALL_SESSIONS} Applied per folder/session via request cache-retention options without mutating process-wide PI_CACHE_RETENTION (an external PI_CACHE_RETENTION is used only as a read-only fallback when unset here).`,
		},
		{
			id: "modelData",
			label: marked ? "Model data · all sessions" : "Model data from providers.dev",
			currentValue: state.config.modelData ? "on" : "off",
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
			const fallback = notes.defaultOf(name);
			const mine = state.own[name];
			const all = choicesOf(name, mine ?? fallback);
			const choices =
				typeof fallback === "boolean"
					? [!fallback, fallback]
					: [
							...all.filter((v) => (v as number) > (fallback as number)),
							...all.filter((v) => (v as number) <= (fallback as number)),
						];
			const defaultValue = `${valueLabel(name, fallback)}${DEFAULT_SUFFIX}`;
			return {
				id: name,
				label,
				currentValue: mine === undefined ? defaultValue : `${valueLabel(name, mine)}${OWN_SUFFIX}`,
				values: [defaultValue, ...choices.map((v) => `${valueLabel(name, v)}${OWN_SUFFIX}`)],
				description: `${describe()} ${mine === undefined ? `This session follows the default (${valueLabel(name, fallback)}).` : `This session's own value; the default is ${valueLabel(name, fallback)}.`}`,
			};
		});
		const count = notes.ownKeys().length;
		const drop = count > 0 ? `drop ${count} own value${count === 1 ? "" : "s"}` : "nothing to drop";
		return [
			scopeItem(),
			...rows,
			{
				id: "reset",
				label: "Back to the defaults",
				currentValue: drop,
				values: [drop],
				description:
					"Drops this session's own values: every setting follows the defaults again, here and in what you resume or fork from here on.",
			},
			...globalItems(true),
		];
	};
	const defaultItems = (): SettingItem[] => [
		scopeItem(),
		...ROWS.map(({ name, label, describe }): SettingItem => {
			const value = notes.defaultOf(name);
			const mine = state.own[name];
			return {
				id: name,
				label,
				currentValue: valueLabel(name, value),
				values: choicesOf(name, value).map((choice) => valueLabel(name, choice)),
				description: `${describe()}${mine === undefined ? "" : ` This session has its own value (${valueLabel(name, mine)}), which wins in it.`}`,
			};
		}),
		...globalItems(false),
	];
	const parse = (name: SessionKey, label: string, current: SessionValue) =>
		choicesOf(name, current).find((value) => valueLabel(name, value) === label);

	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const container = new Container();
		let list: SettingsList;
		const header = () =>
			scope === "session"
				? `${theme.fg("accent", theme.bold("pi-cache-keeper"))} ${theme.bold("· editing this session")} ${theme.fg("dim", "· its own values are saved in the session; every other follows the defaults")}`
				: `${theme.fg("accent", theme.bold("pi-cache-keeper"))} ${theme.bold("· editing the defaults for all sessions")} ${theme.fg("dim", `· saved to ${SETTINGS_KEY} in ~/.pi/agent/settings.json`)}`;
		const close = () => {
			if (!sameSessionSettings(state.own, state.ownSaved)) {
				try {
					pi.appendEntry<{ settings: SessionSettings }>(SESSION_SETTINGS_TYPE, { settings: { ...state.own } });
					state.ownSaved = { ...state.own };
				} catch (error) {
					ctx.ui.notify(
						`pi-cache-keeper could not save this session's settings: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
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
				const dropped = notes.ownKeys();
				state.setOwn({});
				afterChange(dropped);
				return build(id);
			}
			const name = ROWS.find((row) => row.name === id)?.name;
			if (scope === "session" && name) {
				const mine = state.own[name];
				const picked = value.endsWith(OWN_SUFFIX)
					? parse(name, value.slice(0, -OWN_SUFFIX.length), mine ?? notes.defaultOf(name))
					: undefined;
				try {
					state.setOwn(withSessionValue(state.own, name, picked));
				} catch (error) {
					ctx.ui.notify(
						`pi-cache-keeper could not set it for this session: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
					return build(id);
				}
				afterChange([name]);
				return build(id);
			}
			let patch: Partial<CacheKeeperConfig>;
			if (name && typeof notes.defaultOf(name) === "boolean") patch = { [name]: value === "on" };
			else if (name) patch = { [name]: parse(name, value, notes.defaultOf(name)) ?? notes.defaultOf(name) };
			else if (id === "modelData") patch = { modelData: value === "on" };
			else patch = { cacheRetention: value === "long" ? "long" : "short" };
			try {
				state.config = saveConfig(patch, state.agentDir);
				state.latest = state.config;
			} catch (error) {
				ctx.ui.notify(
					`pi-cache-keeper could not save the setting: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
				return build(id);
			}
			if (id === "cacheRetention") {
				state.explicitRetention = true;
				clock.showData(ctx);
			}
			if (id === "modelData") {
				if (state.config.modelData) {
					bridge.rediscover();
					void catalogSync.refreshAndReport(ctx, false, true);
				} else {
					state.dataAbort?.abort();
					state.dataAbort = undefined;
					const aborted = state.dataRefresh;
					state.dataRefresh = undefined;
					void (aborted ?? Promise.resolve())
						.catch(() => {})
						.then(catalogSync.removeOverrides)
						.then(() => ifSessionAlive(() => clock.showData(ctx)))
						.catch((error: unknown) =>
							ifSessionAlive(() =>
								ctx.ui.notify(
									`pi-cache-keeper could not update models.json: ${error instanceof Error ? error.message : String(error)}`,
									"error",
								),
							),
						);
				}
			}
			if (name && state.own[name] === undefined) afterChange([name]);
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
}
