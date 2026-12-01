# Settings

[pi-cache-keeper](../README.md) · [all docs](README.md)

Settings come in two layers:

- **The defaults**, for every session: the `cacheKeeper` key in `~/.pi/agent/settings.json`. A session that sets nothing of its own uses them. You can also edit that key by hand. Project settings files don't apply to it, and an unknown key is an error.
- **A session's own values**, for that session only: `compactAtPercent`, `compactAtTokens`, `fallbackCompactionModel`, `compactBeforeExpiry`, `minContextTokens` and `keepWarmMinutes`. Each value a session sets wins there; every other setting follows the defaults, also a default changed later. They are saved in the session itself, as a `cache-keeper-settings` entry (never sent to the model, and never written to `settings.json`), so they hold when you resume the session, and in a fork or clone made after them. The latest such entry on the branch you are on decides: `/tree` to a point before the change, or `/fork` from a message before it, gives the values in force there. In a new session they are saved with its first answer, when Pi writes the session's file.

`cacheRetention` and `modelData` are the same for every session, and a session can't set them: the retention works through `PI_CACHE_RETENTION`, which holds for the whole Pi process, and the model data is written into Pi's `models.json`, which every session reads. The menu marks them `all sessions`.

Run `/cache-keeper-settings` to change them in a menu. It opens on **this session**: each warming and compaction row shows its value and whether it is the session's own (`4 h · this session`) or the default (`2 h · default`); Enter steps through the values, the `default` one dropping the session's own value for that row; on "When the cache can't be used, compact with" it opens the list of models instead, whose first line, `default (…)`, drops it. "Back to the defaults" drops all of them at once. The session's own values apply right away and are saved in the session when the menu closes. Enter on the first row, "Editing", switches to the **defaults for all sessions**: there, changes are saved to `cacheKeeper` in `~/.pi/agent/settings.json` and apply right away, in this session wherever it has no value of its own. Outside the TUI the command lists both layers: each value with `[default]` or `[this session; default …]`.

| Setting | Menu | Default | Per session | What it does |
|---|---|---|---|---|
| `compactAtPercent` | Compact when the context is | `90` | yes | after a turn, compact once the context fills this share of the model's window; `0` turns it off |
| `compactAtTokens` | Or once it holds | `0` | yes | also compact once the context holds this many tokens, on any model, whichever comes first; `0` turns it off |
| `fallbackCompactionModel` | When the cache can't be used, compact with | `""` | yes | this model (`"provider/modelId"`) writes the summary when the cache is cold, when the session's model refuses it, or when the conversation doesn't fit the session's model, also with every other setting here off; `""` turns it off ([more](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used)) |
| `compactBeforeExpiry` | Compact before the cache expires | `true` | yes | compact 20 s before the cache expires, when idle |
| `minContextTokens` | Before expiry, only from | `140000` | yes | the smallest context compacted before the cache expires; keeping the cache warm doesn't use it |
| `keepWarmMinutes` | Keep the cache warm when idle | `0` | yes | keep the cache warm up to this many minutes after Pi goes idle (up to 1440; the menu offers 30 min, 1, 2, 3, 4, 6, 8, 12 and 24 h); it stops once refreshing has cost as much as one cache miss, and while it is on the extension is the only warmer of an idle cache it can refresh; `0` turns it off |
| `cacheRetention` | Cache retention | `"long"` | no | ask for the longer cache in interactive sessions (2× writes on Anthropic and Kimi); `"short"` keeps Pi's default |
| `modelData` | Model data from providers.dev | `true` | no | read every value (cache lifetimes, window, output limit, price) from providers.dev and put what it publishes into Pi's `models.json`. `false`: model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi. Nothing is fetched; the values this extension wrote into `models.json` are taken out, yours stay, and nothing more is written |

```json
{
  "cacheKeeper": {
    "compactBeforeExpiry": false
  }
}
```

A session's own `keepWarmMinutes` works as the default does: each idle period of that session is kept warm for up to its value, under the same rules (who warms a period, the budget, stopping), and `/cache-keeper-stop` still stops every window. Changed during an idle period, it takes effect as a change of the default would: switched off, warming ends for the period; switched on, from your next message; shortened, no refresh goes out past the new limit, also one already being prepared.

The defaults are read as they are saved now: `settings.json` is read at every decision that uses a default, so when it changes (from the menu in another window, or by hand), every session that has no value of its own for a setting follows the new default at its next decision, and its menu and `/cache-keeper` show it. If the file can't be read or parsed, the last defaults that parsed stay in use.

## Common tasks

| Want | Do |
|---|---|
| See the cache now and this session's compactions | `/cache-keeper` |
| See why a compaction didn't use the cache | expand its card with ctrl+o |
| Change the settings from Pi | `/cache-keeper-settings` |
| Keep this session warm for 4 h, and no other | `/cache-keeper-settings`, then "Keep the cache warm when idle" to `4 h · this session` |
| Compact one big session earlier than the others | `/cache-keeper-settings`, then "Compact when the context is" (or "Or once it holds") to a value marked `this session` |
| Change a setting for every session | `/cache-keeper-settings`, Enter on "Editing" (defaults for all sessions), then the row |
| Put this session back on the defaults | `/cache-keeper-settings`, then "Back to the defaults" |
| See which settings this session set itself | `/cache-keeper`: the values marked `(this session)` and the `settings` line |
| Have a cheaper model write the summary when the cache is cold | `/cache-keeper-settings`, then "When the cache can't be used, compact with" (see [Compacting with another model when the cache can't be used](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used)) |
| Compact earlier or later on big models | change "Compact when the context is" (`compactAtPercent`) |
| Keep the context under a fixed size on every model | set "Or once it holds" (`compactAtTokens`) |
| Stop compacting before the cache expires | `"compactBeforeExpiry": false` in [Settings](#settings) |
| Compact before expiry only on bigger sessions | raise `minContextTokens` |
| Keep the cache warm through a long break | "Keep the cache warm when idle" (`keepWarmMinutes`), see [Keeping the cache warm](keep-warm.md#keeping-the-cache-warm) |
| Stop new idle refreshes in every window before a long break | `/cache-keeper-stop`. It stops refreshes only: a summary before the cache expires still runs where `compactBeforeExpiry` is on. To stop those too, set `"compactBeforeExpiry": false` in the defaults, and to `off · this session` in every session that set its own value (a session's own value wins over the default) |
| Keep Pi's 5-minute cache and its 1.25× writes on Anthropic | `"cacheRetention": "short"` |
| See the cache lifetimes, what was sent and the price for the current model | the footer (see [The footer](footer.md#the-footer)), or the `model data` line of `/cache-keeper` |
| See what a `⚠` in the footer is about | `/cache-keeper` |
| Fetch the model data again now | `/cache-keeper-refresh` |
| Get the countdown on a model providers.dev has no lifetime for | not possible: the extension reads providers.dev's values only. Pi's own warming reads Pi's `modelOverrides.promptCache` |
| Look through past decisions | the `jq` line under [The compaction card and the log](compaction.md#the-compaction-card-and-the-log) |
