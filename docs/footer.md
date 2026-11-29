# The footer

[pi-cache-keeper](../README.md) · [all docs](README.md)

**Words used here.** *Tier*: the short or the long cache a request asks for (on Anthropic 5 minutes or 1 hour). *Idle period*: the time from one answer to the next. *Route*: through a proxy, the account or API key that really serves a request.

The extension adds one line to Pi's footer (in powerline-footer, the `extension_statuses` segment): the cache countdown, then what went wrong, then the values in use for the current model. powerline-footer drops that segment as a whole when it doesn't fit, also with no other status beside it (in its 0.22.0, at 40, 60 and 80 columns it was hidden, at 148 shown in full); `/cache-keeper` shows everything.

```
cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M
```

![The last line of Pi's footer in fourteen states at 140 columns, and four of them at 60 and 40 columns. Warm: "cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M". The last 30 seconds, the countdown in the warning color: "cache warm · 0:25 left · …". Expired, dimmed: "cache cold · next message full price · …". While a request runs: "cache in use · …". A subscription login: "… sent 1h · sub, counted at $3/$15 per M". The request asked for the short tier while the retention says long: "cache warm · 4m left · short 5m (in use) · long 1h · sent short (retention long) · api $3/$15 per M". Keep-warm on and keeping the cache warm, muted: "cache warm · 41m left · keep-warm 2h until 16:40, $0.36 spent of $2.07 · long 1h (in use) · …". Keep-warm ended, muted: "cache warm · 0:24 left · keep-warm ended (budget reached): $1.98 spent, a miss costs $2.07 · long 1h · short 5m · sent 1h · api $3/$15". Two refreshes in a row without a hit, after the cache went cold, in the warning color: "cold: full price · ⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm) · long 1h · …". GPT on OpenAI with the longer cache: "cache warm · 11h 40m left · keep-warm: Pi's (several cache lifetimes) · long 12h (in use) · short 30m · ⚠ sent 30m + 12h · api $2/$10 per M". Through a proxy, an Anthropic API key answered: "cache warm · 59m left · ⚠ answered by anthropic (API key) · long 1h (in use) · …". Through a proxy that may use either: "cache warm · 55m left · long 1h (in use) · short 5m ⚠ · sent 1h · sub or api $3/$15 per M · ⚠ login or API key unknown: shorter values". providers.dev unreachable: "cache warm · 58m left · ⚠ providers.dev: no data, fetch failed · long 1h (in use) · …". No lifetime known: "cache lifetime unknown · sent default cache (retention long) · api $1.25/$10 per M above 200k · providers.dev: no data for this model". At 60 columns: "warm 59m · long 1h · short 5m · sent 1h · api $3/$15", "warm 0:25 · ⚠ keep-warm failed · long 1h · api $3/$15", "cold · ⚠ keep-warm: Pi's · long 1h · short 5m · api $3/$15", "warm 11h 40m · keep-warm: Pi's · long 12h · ⚠ sent 30m+12h". At 40 columns: "warm 59m · long 1h · api $3/$15", "warm 0:25 · ⚠ keep-warm failed · long 1h", "cold · ⚠ keep-warm: Pi's · long 1h", "warm 11h 40m · long 12h · ⚠ sent 30m+12h".](../media/footer-states.png)

**The countdown** shows how long the cache has left. Sending a message restarts it. It reads `cache warm · 59m left` down to `cache warm · 0:25 left` (minutes, then minutes and seconds for the last two, hours and minutes past two hours; in the warning color for the last 30 seconds), then `cache cold · next message full price`. A message sent while the cache is warm reads the conversation from the cache at a fraction of the price and restarts the countdown; after it goes cold, the next message pays full price to write the conversation again. While a request runs it reads `cache in use`, so the line keeps its place in the footer, and while [keeping the cache warm](keep-warm.md#keeping-the-cache-warm) refreshes it, `cache warm · refreshing`.

The lifetime is the model's declared one (which [providers.dev](model-data.md#model-data-from-providersdev) fills in for many models), else the cache tier the provider reports writing (Anthropic and pi-claude-bridge report it), else OpenAI's 30-minute minimum for GPT-5.6 and later, else Kimi K3's 5-minute or 1-hour option. Models with none of those show no countdown, and the footer says `cache lifetime unknown`. `/cache-keeper` says which one it is.

**The values** follow. Each is one the extension has: Pi's model as it is now (its catalog, your `models.json`, the values [providers.dev](model-data.md#model-data-from-providersdev) wrote there), the lifetime the countdown runs on, and the last request as this extension saw it. What isn't known reads `unknown`.

| Part | Meaning |
|---|---|
| `long 1h (in use)` | the model's own cache tier in use and its lifetime, once the model has made a request in this session. It is the tier the last request asked for, where this route's lifetime for that tier is the one the countdown runs on: a route can write its short tier as a one-hour cache, so the write the answer reports (5 minutes or 1 hour, which is the tier's name only on Anthropic's own API) does not name the tier. Where the lifetime in use is not the asked tier's (a stated hour the provider wrote as 5 minutes), it is the tier of the lifetime in use, and `⚠ sent` says the difference. Without a request the extension read (after `/reload`, `/resume`, `/fork`, a compaction or `/tree`): the tier whose lifetime on this route is the one in use, and where both tiers have that lifetime, the retention in force (`cacheRetention`). For an idle period the extension [keeps warm](keep-warm.md#keeping-the-cache-warm), the period's request and lifetime. The lifetime is the model's own for that tier, else the one the countdown falls back on (above). Before the model's first request (after `/model`, say) both tiers show, short then long, with nothing in use; so does Claude through pi-claude-bridge, where Claude Code picks |
| `short 5m` | the other tier's lifetime, as the model declares it, or `unknown` |
| `cache lifetime unknown` | neither is known: no countdown, no compacting before expiry, no keeping warm |
| `5m ⚠` (warning color) | a guess: the smaller of values that differ, because it isn't known whether a login or an API key serves the model ([through a proxy](proxies.md#through-a-proxy)) |
| `?` (warning color) | found for some of the possible credentials but not all, so not used |
| `sent 1h` (dim) | what the last request's cache markers asked for ([read as for keeping warm](keep-warm.md#keeping-the-cache-warm)): the lifetime a marker states (`ttl`), else the tier it asks for (`short`, `long`), several joined with `+`, and `default cache` when the request carries no marker. A marker that states no lifetime, such as Anthropic's `cache_control` without `ttl`, reads `sent short`: what that tier lasts on this route is the lifetime shown for it. Only for a request whose markers the extension reads (Anthropic Messages, OpenAI Chat Completions and Responses); Bedrock's, Gemini's and other forms show nothing about what was sent |
| `sent short (retention long)` (muted) | the request asked for another tier than the retention in force (`cacheRetention`, or a `PI_CACHE_RETENTION` you set): the provider, or Pi's adapter for it, doesn't take the longer cache there |
| `⚠ sent 30m + 12h` (warning color) | the lifetime the request asked for is not the one in use: the lifetime it states, or, for a request that states none, this route's lifetime for the tier it asks. Or it asked for more than one. Either way the countdown may not follow the cache the request wrote. The same lifetime under another tier's name is no warning: through a proxy on a subscription login, where the short tier lasts an hour and the answer reports the one-hour write, the line reads `short 1h (in use) · long 1h · sent short`. `⚠ sent a cache marker it can't read`: a marker the extension doesn't read |
| `api $3/$15 per M` | how the model is reached (`api`, `sub`, or `sub or api` through a proxy that may use either; [through a proxy](proxies.md#through-a-proxy), what answered last) and the price in use: input and output per million tokens, at the current context size where the price has tiers (`above 200k`) |
| `sub, counted at $4/$20 per M` (muted) | a subscription login: billed by the subscription, not per token. The prices are the model's (Pi's catalog, providers.dev or your own) and are the ones the extension counts with: the keep-warm budget and the compaction card's comparison, as Pi counts a cost at them, marked `(sub)`. Narrower: `sub, counted $4/$20`, then `sub` |
| `sub, no per-token price` (muted) | a subscription login on a model without any price (every rate zero); Claude through pi-claude-bridge, which Pi prices at $0, shows `no per-token price` |
| `api, price unknown`, `api, price ?` | no price known; `?`: prices that differ between the possible credentials, or that only some have |
| `providers.dev: no data for this model` (dim) | providers.dev has no entry for the model: the values are Pi's own |
| `providers.dev: no data (PI_OFFLINE)` (muted) | nothing was ever fetched, and `PI_OFFLINE` stops it |

**What went wrong** comes right after the countdown, in the warning color and marked `⚠`:

| The footer | When |
|---|---|
| `⚠ keep-warm ended (a refresh missed the cache): $1.22 spent, a miss costs $2.07` | a refresh read less than 90% from the cache, so keeping warm ended for this idle period; likewise `(a refresh failed)`, `(a refresh reported no usage)` (what it cost is unknown) and `(the request can't be re-sent)`. Until your next message |
| `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)` | two refreshes in a row missed the cache or did not report what they cost, so the model is left to Pi's own warming. For as long as that lasts, with a countdown or without |
| `⚠ countdown on another model's long tier` | the countdown runs on another tier than the model's own (marked `(in use)`): with keep-warm off, or in a period left to Pi, the countdown takes the tier the latest answer of any model reported, and after a model switch that can be another model's. Also said where the answer the countdown counts from (the latest one not cancelled or failed) is another model's. It may then not follow this model's cache |
| `⚠ answered by devin (login)` (`openrouter (API key)`; narrower `⚠ devin login`) | through a proxy, the last answer came from another route than the values are for, named by the provider id the proxy reported and the kind of credential; where the report names several upstreams, the kind alone (`a login`, `an API key`, `another account`). The values and the countdown follow what answered |
| `⚠ providers.dev: no data, fetch failed` | nothing was ever fetched: providers.dev could not be reached (blocked, or down), so the values are Pi's own. `/cache-keeper` has the reason; the next session start or `/cache-keeper-refresh` tries again |
| `⚠ providers.dev refresh failed: data 26h old` | the last refresh failed, so the data fetched before is in use, as old as it says |
| `⚠ login or API key unknown: shorter values` | at the end of the line: why a value is marked `⚠`. `⚠ no entry for this login: shorter values` for Pi's ChatGPT login on `openai`, which providers.dev has no entry of its own for |

**Keep-warm's goal** comes there too, muted, while keep-warm is on:

| The footer | When |
|---|---|
| `keep-warm 2h until 16:40, $0.36 spent of $2.07` | the extension keeps this idle period's cache warm: the limit you set (`keepWarmMinutes`), the clock time it runs out (counted from Pi going idle; `tomorrow 00:10` past midnight), and what the period's refreshes have spent of the one cache miss they may cost (`3 of 10 refreshes` for a model without prices). A clock time, so it is not taken for the cache's time left. Narrower: `keep-warm until 16:40, $0.36/$2.07`, then `keep-warm until 16:40` |
| `keep-warm 2h` | keep-warm is on, and nothing is being kept warm right now: a request runs, the cache is cold, no answer yet, or another model since a switch. The setting, not a goal being met |

**Where the extension stepped back** comes there too, muted, while keep-warm is on, in place of the goal:

| The footer | When |
|---|---|
| `keep-warm ended (budget reached): $1.98 spent, a miss costs $2.07` | refreshing has cost as much as one cache miss (without prices, `10 of 10 refreshes`); `(2 h limit)` at the time limit. Until your next message |
| `keep-warm: Pi's (several cache lifetimes)` | this idle period is left to Pi's own warming, the reason in a few words: `no cache lifetime`, `thinking on`, `openai-codex-responses not re-sent`, `a refresh costs a miss`, `no time to refresh` …; `/cache-keeper` gives it in full |
| `keep-warm: from your next message` | keep-warm was switched on during this idle period |

**A stop** comes in the same place, muted:

| The footer | When |
|---|---|
| `warming stopped until your next message` | `/cache-keeper-stop` was given, in this window or another, since your last message here: nothing is sent to keep this window's cache warm, with keep-warm on or off, until the answer to your next message. In the place of keep-warm's own note; keep-warm's warnings stay beside it. Not while a request runs. Narrower: `warming stopped` |

With keep-warm off none of these show but the stop, and with [model data](model-data.md#model-data-from-providersdev) off the values are Pi's own and nothing is said about providers.dev. `/cache-keeper` has the full detail of everything on the line.

**In a narrow terminal** the line is fitted to the width, and fitted again when the terminal is resized, so Pi doesn't cut it in the middle of a word:

1. The wording goes first, the least important part's first: `api $3/$15 per M` becomes `api $3/$15`, `long 1h (in use)` becomes `long 1h` (the first lifetime is the one in use, once there is one), `cache warm · 59m left` becomes `warm 59m`, and errors shorten (`⚠ keep-warm failed`, `⚠ keep-warm: Pi's`, `⚠ data 26h old`).
2. Then whole parts, the least important first: the providers.dev notes, what was sent when it agrees with the countdown, the explanation of a `⚠` guess, the other lifetime, the keep-warm goal, the price, the lifetime in use, and the keep-warm notes.
3. Errors go last, down to a bare `⚠` that stands for all of them (`/cache-keeper` says what it is). The countdown always stays.

A part that fits again once a larger one has gone comes back, and room left over goes back to the wording of the most important parts first. So what changes what you do comes first (something went wrong, the time left), then what you pay (the lifetime in use, the price), then what explains it. At 60 columns the line reads `warm 59m · long 1h · short 5m · sent 1h · api $3/$15`; at 40, `warm 59m · long 1h · api $3/$15`, or with a failed refresh `warm 0:25 · ⚠ keep-warm failed · long 1h`. Pi puts every extension's status on this one line, ordered by key, and cuts it at the right edge; errors right after the countdown are the last to be cut when another extension's status takes some of the room.
