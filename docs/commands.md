# Commands

[pi-cache-keeper](../README.md) · [all docs](README.md)

| Command | What it does | When you would use it |
|---|---|---|
| `/cache-keeper` | Shows how long the prompt cache has left where that is known, whether the next compaction can read the cache, the settings and model data in use, and this session's latest log entries. | You want to know whether the cache is still warm, what a `⚠` in the footer means, or what the extension did. |
| `/cache-keeper-settings` | Opens a menu (in Pi's terminal interface) to change when sessions compact, which model is asked to write the summary when the cache can't be used, and how long the cache is kept warm, for this session or for all sessions. | You want to keep the cache warm through breaks, compact earlier, or pick a cheaper model for summaries. |
| `/cache-keeper-refresh` | Fetches the prices, input windows and cache lifetimes of your models from providers.dev again, now. | The footer says a fetch failed, you added a provider, or you know providers.dev changed today. |
| `/cache-keeper-stop` | Stops idle cache warming in every open Pi window that shares your `~/.pi/agent` and has loaded this version, until you next send that window a message. | Before a long break, so those windows send no new refreshes while you are away (one already on its way can still cost). |
| `/cache-keeper-warm` | Lets the extension warm a model's cache again after it left the model to Pi, when two refreshes in a row did not hit the cache. | The footer says `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)`. |

Pi's own `/compact` goes through the extension too: it reads the warm cache where it can.

Easily confused:

- `/cache-keeper-refresh` fetches providers.dev's prices and cache lifetimes again; [pi-provimux](https://github.com/ngvoicu/pi-provimux)'s `/provimux-refresh` reloads your gateway's model list and the accounts behind each model. Neither changes which account answers.
- `/cache-keeper-warm` undoes the extension leaving a model to Pi; it does not undo a `/cache-keeper-stop`. Only your next message in a window does that.

The examples below are the commands' own output, from a run of the current code with the tests' sample sessions and providers.dev values; so are the figures on this page.

## /cache-keeper

**What it does.** It shows, in one block, what the extension knows right now about the model in use. Each line starts with what it is about:

| Line | What it tells you |
|---|---|
| `cache:` | how long the prompt cache has left before it expires, how long it lasts and where that figure comes from. `expired`: the expiry is known and has passed, so your next message pays full price to write the conversation again. `expiry not known`: the extension can't tell (for example, the proxy's report of what answered changed), counts the cache as expired and sends nothing on it. `lifetime unknown`: no countdown, and this extension neither compacts before expiry nor keeps it warm (Pi's own warming may still run). |
| `next compaction:` | whether a compaction now could read the warm cache, or why not. It is checked again when the compaction runs. |
| `compact when full:` | when the extension compacts on its own as the context fills: a share of the model's window, or a token cap from your settings. |
| `keep warm while you are away:` | whether the extension refreshes the cache while you are away, for how long, and what that has cost so far against what one cache miss would cost. |
| `stopped:` | after a `/cache-keeper-stop` (or when its record can't be read): what the stop holds back in this window, and until when. |
| `compact before expiry:` | whether a large idle session is compacted just before its cache expires, and from what size; with Pi's automatic compaction off, that this extension does not compact then either. |
| `cache retention:` | which cache Pi asks for: `long` (on Anthropic's API an hour) or `short` (Pi's default, 5 minutes there). Pi's adapter for each provider decides what is sent; the footer's `sent` part shows what the last request asked for. |
| `model data from providers.dev:` | the providers.dev entry found for this model (as `provider/model`) and what it gave. More below. |
| `settings:` | which values this session set for itself; every other value is the default. |
| `log file:` | where the extension logs its decisions and events, then this session's latest entries (12 at most). |

A value this session set for itself is marked `(this session)`: `compact when full: at 80% (this session) of the window: …`, `keep warm while you are away (this session): …`.

**Example.** You type `/cache-keeper` on Claude Sonnet 4.6 with an API key, a few seconds after an answer, with keep-warm on for 2 hours and compacting when full turned off. You see:

```text
pi-cache-keeper · anthropic/claude-sonnet-4-6
cache: 4m left (lifetime 5 min, providers.dev)
next compaction: from the cache, as far as can be told now; last request 4 s ago with 4 messages, 1 since. When it runs, it checks that its request begins with the same prefix as your last request, so the cache can be read.
compact when full: off: this extension doesn't compact as the context fills; Pi's own automatic compaction, where it is on in Pi's settings, starts at its threshold (by default when the window is nearly full), often with too little room left to summarize from the cache
keep warm while you are away: re-sends your last request with a one-token answer shortly before the cache expires, for up to 2 h after Pi goes idle; at the idle period's start it counts how many refreshes one cache miss pays for (the miss's cost divided by a refresh's expected cost, at providers.dev's prices for the request) and sends at most that many; warming also ends once the period's refreshes have together written a tenth of the context, at a refresh that misses the cache, at an answer from a gateway's fallback account, and when the request's size moves to another price tier; so far 0 of 11 refreshes, $0 spent (estimated at providers.dev's published prices), a miss costs $0.41
compact before expiry: on, from 140k tokens of context: in the last 20 s before the cache expires, while Pi is idle with no message queued and the cache can be read, it starts a compaction from the still-warm cache; when that succeeds, your next message writes a summary and the recent messages again, not the whole session
cache retention: short: Pi asks for its default cache (for anthropic/claude-sonnet-4-6 providers.dev publishes a default of 5 min)
model data from providers.dev: anthropic/claude-sonnet-4-6: API, window 1,000,000, output 128,000, cache 5 min, long option 1h, $3/$15 per million in/out, cache read $0.3, cache write $3.75; Pi's anthropic with an API key is anthropic on providers.dev (dataset e6ea64df, checked 2 h ago; /cache-keeper-refresh fetches it again)
settings: the defaults (this session has none of its own) · change them with /cache-keeper-settings
log file: ~/.pi/agent/cache-keeper.jsonl

This session (its latest 12 entries in the log, at most):
05:51:15 kept the cache warm, idle 4 min: 99% of 120k from cache, 1 out, $0.036; $0.036 of $0.41 (one cache miss) spent
```

**Reading the model data line.** It names the providers.dev entry the model is read from and what providers.dev publishes for it: the access, the window and output limit (marked where the provider's listing gave them), the cache lifetime of a request that carries none, the long option, and the price and what it is (`counted at …, the API list price of anthropic/claude-opus-5-5 (this account is not billed per token)` for a subscription counted at a reference price; `no per-token price`; `billing not established`). Several entries, not known which answers: `one of them, not known which`, with the smallest window, output limit and lifetime and the dearest whole price. Every value providers.dev does not publish says `unknown`. For a model Pi uses directly the line then names the providers.dev provider it is, by providers.dev's match of Pi's providers (`Pi's zai with an API key is zai-coding-plan on providers.dev`); where the match was never read or has no provider for it, it says so, and the model has no entry. Then the dataset and when it was checked.

`no providers.dev entry for this model: its cache lifetimes and price are unknown, and so are its window and output limit` means providers.dev has no entry for it: there is no countdown, no keep-warm and no compaction by window. Pi's own values, yours in `models.json` included, are not read.

Through a proxy such as pi-provimux, after an answer from another route than the accounts tried first (exactly where the footer shows `⚠ answered by …`):

```text
model data from providers.dev: claude-subscription/claude-fable-5-2 or openrouter/anthropic/claude-fable-5.2 (one of them, not known which): …; the last answer came from openrouter (API key): openrouter/anthropic/claude-fable-5.2: API, window 1,000,000, output 128,000, cache 5 min, long option 1h, $10/$50 per million in/out, cache read $0.5, cache write $12.5. The footer shows the last answer's values (dataset d1, checked 0 s ago; /cache-keeper-refresh fetches it again)
```

That reads: before an answer, the model may be served by the Claude login or the OpenRouter key; the last answer named OpenRouter's entry, and the footer, the countdown and keep-warm follow it. Where an account tried first answered with other values than the route's (an answer that names no entry, say), the line says them without `came from`: `…; the last answer: no providers.dev entry for this model: … The footer shows the last answer's values`. [Through a proxy](proxies.md#through-a-proxy) has the details.

**What it changes, and for how long.** It sends nothing, fetches nothing and compacts nothing. Like every window, it reads the shared stop record first, so a `/cache-keeper-stop` given in another window takes effect here.

**What it does not do.** It does not refresh the cache, fetch model data or compact. The footer shows a short form of the cache's state and values, without the settings or the log, and drops parts in a narrow terminal ([The footer](footer.md#the-footer)).

## /cache-keeper-settings

**What it does.** In Pi's terminal interface it opens a menu of the extension's settings. It opens on **this session**: each warming and compaction row shows its value and whether it is this session's own (`4 h · this session`) or the default (`2 h · default`). Enter steps through the values. The first row, "Editing", switches to the **defaults for all sessions** and back. The menu describes the selected row in plain words, and for "Compact when the context is" it works out where that falls on the current model.

**Example.** You type `/cache-keeper-settings`. You see:

![The settings menu: "pi-cache-keeper · editing this session · its own values are saved in the session; every other follows the defaults". Rows: Editing: this session; Compact when the context is 90% · default; Or once it holds off · default; When the cache can't be used, compact with off · default; Compact before the cache expires on · default; Keep the cache warm when idle 4 h · this session; Before expiry, only from 140k · default; Back to the defaults: drop 1 own value; Cache retention · all sessions long; Model data · all sessions on. Under them, the description of the selected row: "The warming and compaction values you pick below hold for this session only, saved in it: after a resume, and in a fork made after them. Every value marked default follows the defaults, also when they change later. Enter edits the defaults for all sessions instead." Then "Enter/Space to change · Esc to cancel". As drawn by 0.11.5: 0.12 has no "When the cache can't be used, compact with" row.](../media/settings-menu.png)

Esc closes the menu: this session's values are saved then, and a default is saved as soon as you change it, so nothing is cancelled.

Outside the TUI (RPC mode) it lists both layers instead, each value with `[default]` or `[this session; default …]`.

**What it changes, and for how long.** A value marked `this session` holds for this session only. It is saved in the session when the menu closes, so it holds after a resume and in a fork made after it. A default is saved in `~/.pi/agent/settings.json`: every session without a value of its own follows it from its next decision on, also in other Pi windows. "Cache retention" and "Model data" are the same for all sessions; a Pi window already open takes them up when it loads the extension again (`/reload`, a new or resumed session). A `PI_CACHE_RETENTION` you set yourself wins over "Cache retention", and Claude through pi-claude-bridge has its retention set by Claude Code.

**What it does not do.** It does not change Pi's own settings: Pi's compaction and its own cache warming keep theirs. Each setting is explained in [Settings](settings.md#settings).

## /cache-keeper-refresh

**What it does.** It fetches the model data from providers.dev now: the summaries of the entries your models reach and their providers' listings. It writes what providers.dev publishes for each model on Pi's own providers into Pi's `~/.pi/agent/models.json` and says how many models changed and what providers.dev publishes for the current model. The extension already asks providers.dev by itself at the start of an interactive session when its data is a day old, was read by an earlier version, or has none for a provider you use (unless model data is off or `PI_OFFLINE` is set); there it downloads the data again when providers.dev's dataset changed, a provider is missing, or the saved data was read by an earlier version. This command asks for the data again in any case, unless a check is already under way, which it then joins. So you rarely need it.

**Example.** You type `/cache-keeper-refresh`. You see:

```text
Model data from https://providers.dev: 1 model updated in ~/.pi/agent/models.json
This model: openai-codex/gpt-6.1-sol: subscription, window 922,000, output limit unknown, cache 5 min, counted at $2/$10 per million in/out, cache read $0.1, cache write $2.5, the API list price of openai/gpt-6.1-sol (this account is not billed per token)
```

When no model's values changed: `Model data from https://providers.dev: no model's values changed in ~/.pi/agent/models.json`. For a model with no entry: `This model: no providers.dev entry for this model: its cache lifetimes and price are unknown, and so are its window and output limit`. When providers.dev can't be reached: `pi-cache-keeper could not fetch the model data from providers.dev: <the reason>. The data fetched before stays in use; /cache-keeper-refresh tries again.` When the download worked but `models.json` could not be written (it has comments, say): `pi-cache-keeper fetched and saved the model data from providers.dev but could not put it into ~/.pi/agent/models.json: <the reason>. ~/.pi/agent/models.json keeps the values it had; the footer and /cache-keeper use the new data. /cache-keeper-refresh tries again.` When `models.json` was written but Pi could not reload its models: `pi-cache-keeper wrote the new model data into ~/.pi/agent/models.json, but Pi has not loaded it: <the reason>. Pi uses the new values when it next reloads its models (at the latest at its next start); the footer and /cache-keeper use the new data now.` (A second `/cache-keeper-refresh` would find nothing left to change, so it is not offered.) When Pi loaded them but selecting the model in use again failed, the notice says that the model takes the new values when you select it again, or at Pi's next start. With model data turned off: `Nothing was fetched: model data from providers.dev is off. Turn it on in /cache-keeper-settings, on the row Model data.`

**What it changes, and for how long.** The extension's values in `~/.pi/agent/models.json`, until they change again: at a later fetch, or when you turn model data off. This window's Pi loads them at once; if Pi is idle the model in use is selected again so it takes them, otherwise it takes them when you next select it. Another Pi window uses them when it reads `models.json` again. Values you set there yourself are never touched.

**What it does not do.** It does not change which account answers, and it does not reload a gateway's model list (pi-provimux's `/provimux-refresh` does that). It sends no session text, model ids or credentials: providers.dev gets, in an ordinary web request, the ids of the providers your available models' entries are at (a proxy's fallbacks included). More: [Model data from providers.dev](model-data.md#model-data-from-providersdev).

## /cache-keeper-stop

**What it does.** It stops idle cache warming in every open Pi window that uses the same `~/.pi/agent` and has loaded this version: the extension's refreshes from their next check, and Pi's own idle warming the next time it asks. A Pi started after the stop is not stopped. Each window warms again as usual after the answer to the next message you send it.

**Example.** You type `/cache-keeper-stop` while the extension keeps this window's cache warm. You see:

```text
Warming is stopped in every Pi window that uses ~/.pi/agent, until each window's next message.
This window: the extension was keeping this idle period warm, and that has ended (0 of 11 refreshes, $0 spent (estimated at providers.dev's published prices), a miss costs $0.41).
Other windows: each reads the stop before it sends a cache refresh, and its footer says "warming stopped" within about a second where it shows a countdown. How many there are can't be known from here, and a window that has not loaded this version (no /reload since the update) doesn't read it.
A refresh already on its way is not called back. A stop can't be taken back: a window warms again as usual after the answer to the next message you send it.
Compacting before the cache expires still runs where it is on (compactBeforeExpiry); it starts no warming again.
```

`/cache-keeper` then has a `stopped:` line, and the footer says `warming stopped until your next message`.

**What it changes, and for how long.** Every Pi window that uses the same `~/.pi/agent` and has loaded this version, until your next message in each window. It changes no setting.

**What it does not do.** It can't be taken back, and `/cache-keeper-warm` does not lift it. It does not stop compacting before expiry, Pi's warming during a run, or a refresh already on its way. More: [Stopping it in every window](keep-warm.md#stopping-it-in-every-window).

## /cache-keeper-warm

**What it does.** When two refreshes in a row of a model did not hit the cache (each read less than 90% of its prompt from the cache, or ended without an error and without reporting its prompt usage; one that failed or was cancelled before reporting is not counted), the extension stops keeping that model warm and leaves it to Pi's own warming; the footer says `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)`. This command takes that back for every such model, and sets every model's count of refreshes without a hit back to zero.

**Example.** You type `/cache-keeper-warm` after that warning. You see:

```text
pi-cache-keeper no longer leaves anthropic/claude-sonnet-4-6 to Pi's own warming: it can keep it warm again after your next answer, or in this break if its warming had not ended, where the usual conditions allow.
```

With nothing to take back: `Nothing to do: no model had been left to Pi's own warming, and no refresh without a hit was counted.` With keep-warm off, it adds: `Keep-warm itself is off (keepWarmMinutes: 0), so this extension keeps nothing warm until you turn it on in /cache-keeper-settings (Keep the cache warm when idle); Pi's own warming is not affected.`

**What it changes, and for how long.** Every session in this Pi process (`/new`, `/resume` and `/reload` keep it), for each model until Pi is restarted or two refreshes of that model in a row again fail to hit the cache.

**What it does not do.** It sends nothing itself, does not turn keep-warm on, does not promise the model can be kept warm, and does not lift a `/cache-keeper-stop`. More: [Keeping the cache warm](keep-warm.md#keeping-the-cache-warm).
