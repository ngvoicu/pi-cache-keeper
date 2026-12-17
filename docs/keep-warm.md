# Keeping the cache warm

[README](../README.md) · [Reference](reference.md) · [Coverage matrix](keep-warm-coverage.md) · [Maintainers](maintainers.md)

Keep-warm is off by default (`keepWarmMinutes: 0`). While off, Pi's built-in idle warmer (`cacheWarming: "idle"`, capped at 30 minutes) runs unchanged where it times the cache in use (see *Pi's timing* below), and `pi-cache-keeper` sends no refreshes. Turn it on in `/cache-keeper-settings` to send tiny one-token refreshes shortly before expiry during longer breaks (up to `1440` minutes).

## One warmer per idle period

An **idle period** runs from one assistant answer (any answer that read or wrote the cache, or a successful answer that used none) until the next. Two modules keep timing and ownership separate:

- **`cache-clock.ts`** owns expiry: it starts from the period's answer timestamp (or the send time of the period's latest hit refresh, whichever is later) plus the shortest lifetime read since. It queries `lifetime-evidence.ts` to verify whether new writes or route readings still match. Pi's own refreshes never advance this clock.
- **`warm-period.ts`** owns `cache_warming_decision` alongside Pi's built-in idle warmer:
  - **Taken (`warmer = "the extension"`):** `pi-cache-keeper` proved it can safely replay the request with a capped output limit (`anthropic-messages`: `max_tokens: 1`; `openai-completions`: `max_tokens`/`max_completion_tokens: 1`; `openai-responses`: `max_output_tokens: 16`). When Pi asks `cache_warming_decision` while idle, the extension stops Pi's idle warmer so only one warmer runs. (Pi still warms mid-run, where its timing fits the cache in use.)
  - **Ended (`warmer = "nobody"`):** once warming ends on budget, time limit, a miss, failure, missing usage, `unable` (including a guarded `keeper-pin` HTTP `412`/`400` refusal), or mid-idle lifetime/evidence/`adds`/route invalidation, `cache_warming_decision` **still** stops Pi's idle warmer until the next turn — preventing Pi from sending an unsafe or unpinned fallback request.
  - **Safety-declined from the start (`warmer = "nobody"`):** evaluated independently of non-safety declines whenever `modelData` is on, `keepWarmMinutes > 0`, and the API is supported (plus `adds: null` on any gateway route). If the request's cache lifetime is unconfirmed, contradicted, differs from published model data, is zero (or unpublished on a known entry for a long tier asked), or gateway `adds` is `null`, neither the extension nor Pi warms (`cache_warming_decision` returns `{ action: "stop" }`) and the unproven countdown is cleared.
  - **Handed over to Pi (`warmer = "Pi, handed over"`):** if the extension releases its captured request (model switch, `/tree`, compaction) on a taken period that has not ended for good, ownership returns to Pi. Pi is then stopped whenever no lifetime can be read (`goneBy` undefined) or at or after `goneBy`. Note: if Pi's warmer was already told to stop earlier in the same period, Pi does not ask again until the next request.
  - **Left to Pi from the start (`warmer = "Pi"`):** when lifetime safety holds (or `keepWarmMinutes: 0`, `modelData` is off, or the API is unsupported), non-safety declines — such as no cache used, positive lifetime `< 60 s`, no time left before the last safe moment, uncaptured payload, budget-based `thinking: { type: "enabled" }`, strict-tools re-send, incomplete price, or unpinnable Provimux route (pooled alias or `unattributed_ordinary`) — leave the period to Pi (`cache_warming_decision` returns `undefined`, unless `/cache-keeper-stop` is active).

### Pi's timing

Pi starts its warmer with the session request's options and times each refresh at 90% of the lifetime its model gives the tier those options name: `cacheRetention`, which Pi's session requests never set, else `PI_CACHE_RETENTION` (`long` the long tier, anything else the short one). This extension sets its tier (`cacheRetention`) inside the model runtime's stream, after the warmer read the options. An answer to `cache_warming_decision` can let Pi's refresh go or stop the warming, never move it, so `pi-warm-fit.ts` tells Pi to stop, idle or running, keep-warm on or off, where no period above already does and:

- **the tier differs:** the cache in use (the tier the latest answer's write reported, else the tier the request sent; where neither says, as after a model switch, `/tree` or compaction forgot the request, nothing is claimed) is the other tier than Pi times by, and Pi's model gives the two different lifetimes. Direct Claude on the hour with `PI_CACHE_RETENTION` unset: Pi asks at 270 s and is stopped (before: six refreshes, 270 s to 1,620 s, of a cache that lives an hour). The reverse (a 5-minute cache, Pi timing by the hour) stops the ask that would come 54 minutes in;
- **the lifetime is a stale write:** Pi times by a lifetime this extension had written into `models.json` when this Pi process loaded it, and the model data now has from `models.dev` only (no longer written; one from `pi.dev` is Pi's own catalog's value and is left to Pi). A model data refresh takes it out of `models.json`, but Pi keeps the value it loaded until its next start, so the stop holds until then.

Nothing is kept between asks: each reads the current model, its own answers and its own last request, so a model switched to never inherits another model's stop. Where Pi's timing fits (the 5-minute control, or `PI_CACHE_RETENTION=long` on the hour), Pi warms as without this extension. `/cache-keeper` says `Pi's own warming is told to stop when it asks: <why>`, and the trace log `told Pi's own [idle] warming to stop: <why>` (`running: true` on an ask during a run).

When a turn is cancelled before sending a request, the current idle period continues unchanged. Reloading or restarting Pi starts fresh (captured payloads live in memory only).

## Budget, timing, and limits

At the start of a taken period, `mayDispatch` (`dispatch.ts`) quotes the request at `providers.dev` v3 prices for its size, date, service tier, billing regime, and effective lifetime:

- **Refresh count:** `floor(missCost / refreshCost)`, fixed for the whole period. `refreshCost` is the prompt at cache-read price plus one output token; `missCost` is the prompt at cache-write price (or input price if no write price exists) minus cache-read price. Examples: ~11 refreshes at 10% read / 1.25× write; ~8 at 10% read / 1× write; 23 for Opus 5.5 at 200k on 5m cache; 38 on 1h cache.
- **10% token rule:** warming also ends once cumulative cache-write tokens reported by the period's refreshes reach 10% of the period's context size. (A hit reads `>= 90%` from cache.)
- **Price-tier boundary guard:** no refresh is taken within **1% below** a published `input_tokens_above` boundary (e.g. `269,281`–`272,000` on a `272K` tier), because slight replay drift could cross the boundary. If a settled refresh lands in a different price tier, warming ends.
- **Published zeros:** a published cache-write price of `0` means a miss costs nothing (period left to Pi). A published cache-read price of `0` bounds the count to what fits in `keepWarmMinutes` (time limit + 10% token rule apply).
- **Display-only cost estimates:** shown dollar totals come from each refresh's reported usage at `providers.dev` rates (`unknown` if a part with tokens has no published price). Estimates never alter the refresh count.
- **Without complete prices, no refresh:** missing input, output, cache-read, or effective cache-write price — or `modelData: false` — declines the period (`keep-warm: Pi's (price unknown)` / `(model data off)`). An included subscription plan needs a published rate table of its own: one that publishes only an API reference price (the list price the footer counts savings at) is declined the same way, and its summaries are left to Pi's own compaction.
- **No paid refresh on an imported lifetime:** a refresh billed per use (or whose billing is not established) on a lifetime whose `stamp.source` is `models.dev` or `pi.dev` (imported, nobody checked it) declines the period (`keep-warm: Pi's (imported lifetime)`). `measured`, `providers.dev`, and `provider-docs` lifetimes are kept warm as before, and so is an imported one included in a subscription. For compatibility, a lifetime with no readable source (data without `stamp.source`) is not called imported. The refusal does not halt the period's other paid actions, so its countdown and cached compaction (including before expiry) stay.
- **Timing:** refreshes fire at **5% of lifetime before expiry** (at least **25 s** before expiry; e.g. 3 min before a 1h cache expires). If Pi is busy, has queued messages, or another session already has an in-flight refresh for the same model, it retries every second until **half that lead** (the last safe moment). An expired cache is never refreshed.
- **The tier a request asks for:** a `prompt_cache_options.ttl` equal to the route's long option as `providers.dev` publishes it (OpenAI's `12h` on the Responses API) is the long tier, so its lifetime is the long one; without a published long option, `1h` is. Before, only `1h` was read as long, and a `12h` request was counted at the short lifetime.
- **One in flight:** a period stays `out` until its refresh settles (never cancelled for slowness, only by a new turn, session switch, or transport failure). Across sessions in one Pi process, one in-flight refresh per model pauses others for up to 10 minutes before releasing other sessions.
- **Two refreshes without a hit → Pi:** two consecutive refreshes of the same model that either read `< 90%` from cache or succeed without prompt usage pause extension warming for that model until `/cache-keeper-warm` or Pi restart (survives `/new`, `/resume`, `/fork`, `/reload`). Failures/cancellations before reporting usage end only the current period and do not increment the streak.

| Cache lifetime | Refresh interval | 1.25× write (11 refreshes) | 1× write (8 refreshes) | With `keepWarmMinutes: 120` |
|---|---|---|---|---|
| 150 s | 2m 05s | warm 25 min | warm 19 min | budget ends first |
| 5 min | 4m 35s | warm 55 min | warm 42 min | budget ends first |
| 30 min | 28m 30s | warm 5.7 h | warm 4.3 h | 4 refreshes, warm 2h 24m |
| 1 h | 57 min | warm 11.5 h | warm 8.6 h | 2 refreshes, warm 2h 54m |

## Request-driven tiers & evidence

Keep-warm reads cache markers from the **actual captured request**, never from the setting (ignoring tool schemas and tool-call arguments): Anthropic `cache_control`, OpenAI `prompt_cache_retention` / `prompt_cache_options` / `prompt_cache_breakpoint`, and Kimi's 1h option.

- **Positive raw-wire 1h evidence:** Pi reports an omitted Anthropic write split as `0`, so only raw wire `usage.cacheWrite1h >= usage.cacheWrite > 0` confirms an hour (`receipt.write_tokens` is used only for conservative 5m/split detection so synthesized gateway receipts cannot confirm 1h writes).
- **Confirmation:** an unstated route lifetime longer than the format default (e.g. plain `cache_control` served as 1h by Provimux on a Claude login) is taken only when the period's own answer wrote all cache tokens into that 1h cache. Split-capable Anthropic Messages relying on a lifetime above baseline also rejects `"no breakdown"` writes and requires at least one confirmed 1-hour write on the branch since compaction (pure-read Turn 1 without a prior confirmed 1h write is safety-declined).
- **Contradictions & drift:** any write into another cache, a split write, a `"no breakdown"` write on a 1h period, gateway `adds` drift, or a live route reading a shorter, different, zero, or null lifetime ends warming permanently for the period (`warmer = "nobody"`, keeping Pi's idle warmer stopped — never handing over to Pi). Shortest lifetime read never rises again.
- **Send-time gate:** immediately before bytes leave `fetch`, `sendCheck` re-reads `clock.look(ctx)` synchronously (catching live catalog shrinks or `adds` drift between payload build and `fetch`) and `mayDispatch` re-checks cancellation, `keepWarmMinutes`, period identity, evidence, idle state, last safe moment, route/prices, and exact output-cap key/value (`1` token, `16` on `openai-responses`).

## Provimux guarded warming & Responses warming

- **Claude Messages (`guarded_messages`):** when paired with `pi-provimux` (`provimux:bridge:v4`) and Provimux `>= 8.1.15-pmx.2`, refreshes rewrite to `POST /v1/provimux/keeper/messages` with a single `X-Provimux-Keeper-Pin: <marker>; entry="<entry>"[; cache="<ttl>"]` header, a fail-closed one-shot `fetch` permit registered via `bridge.registerKeeperFetch(fn, "guarded_messages")`, redirects disabled, and terminal `message_stop` `provimux_account` verification via `onProviderStreamEvent`. HTTP `412` (`provimux_keeper_pin_refused`) and `400` release the refresh count (zero-cost local/gateway refusal), end the period without falling back to unpinned `POST /v1/messages`, and keep Pi's idle warmer stopped. Equal-priority multi-account pools (`A`, `B` over fallback `K`) warm safely on whichever login answered; pooled/multi-model aliases and `unattributed_ordinary` turns are refused.
- **HTTP Responses (`unpinned_responses`):** eligible Provimux HTTP Responses models register their refresh `fetch` via `bridge.registerKeeperFetch(fn, "unpinned_responses")` (unregistered in `finally` and `session_shutdown`) so `pi-provimux` strips sideband receipts without publishing ordinary turn outcomes. On unpinned routes, only the sole top-priority account warms (at most one fallback write if the gateway reroutes unexpectedly).
- **Unknown route or `adds: null`:** if the answering route changes, is unnamed, or reports `adds: null` (gateway payload rule may alter cache markers), expiry is unknown and no refresh or summary leaves.

## Stopping warming in every window (`/cache-keeper-stop`)

`/cache-keeper-stop` stops idle warming across every open Pi process sharing `<agentDir>` without changing settings.

- **Mechanism:** atomically writes `<agentDir>/cache-keeper-stop.json` (`{ id, at }`) via temporary file + rename. Each window records per session which `id` was active on its latest real **user input** (`input` event: typed message, skill/template, RPC prompt/steer/follow-up, or `pi.sendUserMessage`). No wall-clock comparison is used, so clock skew or stale files cannot mis-trigger.
- **Scope:** stops both extension refreshes and Pi's idle warmer (even when `keepWarmMinutes: 0`). Slash commands, `!` shell commands, retries, refreshes, summaries, and other extensions' custom messages do **not** lift the stop. `/reload`, `/new`, `/resume`, `/fork`, `/tree`, and model switches preserve it. A Pi started after the stop is unaffected.
- **No undo:** once Pi's idle warmer is told to stop it never asks again until the next turn, so a global take-back cannot behave consistently across windows. Each window resumes automatically after the first real answer following your next user message. `/cache-keeper-warm` does not lift a stop.
- **In-flight & pre-expiry:** an already-sent refresh finishes normally (avoiding lost usage accounting). Pre-expiry compaction (`compactBeforeExpiry`) still runs on large idle contexts where it is on and the model's answers confirm the cache's lifetime (today Anthropic's 5-minute and 1-hour caches), or, with `compactBeforeExpiryMeasured`, where `providers.dev` measured the lifetime of a cache whose answers show only its use (not through Provimux, which pins only Claude Messages at send), and starts no new warming.
- **Fail-closed:** if `cache-keeper-stop.json` exists but cannot be parsed, extension refreshes pause in every window until `/cache-keeper-stop` writes a valid file.

## Transcript lines & notices

Every sent refresh appends a dim (or warning) custom entry to the session (`Cache warmed (pi-cache-keeper, refresh 2): 99% of 600k from the cache, …`, never sent to the model) and mirrors it to `cache-keeper.jsonl`. Extension refresh spend is outside Pi's built-in session cost total (Pi only totals its own usage entries). Non-refresh events emit transient `info` or persistent `warning` notices for held-back refreshes, late skips, budget/limit endings, hand-overs to Pi, two-miss pauses, and `/cache-keeper-stop`.

## Which sessions it keeps warm

With `keepWarmMinutes > 0` and default settings (`cacheRetention: "long"`), every lifetime and price comes from `providers.dev` readings. Requests with mixed lifetimes, two consecutive misses (until `/cache-keeper-warm`), or prices where a refresh costs at least a miss are always left to Pi.

| Provider and request | Who keeps it warm |
| --- | --- |
| Claude on the Anthropic API (`anthropic`) | the extension, at providers.dev's lifetime for the tier asked (1h, or 5m with `"cacheRetention": "short"`); Pi when budget-based thinking is enabled |
| Kimi K3 on Moonshot's API (`moonshotai`, `moonshotai-cn`) | the extension, at providers.dev's lifetime (1h with the long option added for Chat Completions, 5m with `"short"`) |
| GPT on `openai` (Responses API, API key) | the extension at 30m with `"short"`, and where a single lifetime matches providers.dev; **Pi** when `"long"` adds the 12h shared system prompt (`gpt-5.6-cyber`, `gpt-6-cyber`, `gpt-6.2-astra-healthcare`, `gpt-6.2-sol-healthcare`, `gpt-daybreak-*`); **stopped (Pi stopped too)** when Pi sends `prompt_cache_retention: "24h"` (`gpt-6-astra-healthcare`, `gpt-6.1-sol-healthcare`) whose lifetime differs from model data |
| GPT on `openai` through Pi's ChatGPT sign-in | Pi (request carries no output limit) |
| Provimux Claude Messages (`pi-provimux` + Provimux `>= 8.1.15-pmx.2`) | the extension via guarded `POST /v1/provimux/keeper/messages` on single-model routes with a confirmed ordinary turn (`account` + `entry`), including equal-priority login pools; **stopped (Pi stopped too)** on `adds: null` or unconfirmed/contradicted lifetimes; Pi for pooled/multi-model aliases or unattributed turns when lifetime safety holds |
| Other Anthropic Messages, OpenAI Chat Completions, or HTTP Responses APIs (incl. Provimux HTTP Responses) | the extension when providers.dev publishes lifetime + complete price and checks pass (with sole top-priority account on unpinned gateways); **stopped (Pi stopped too)** on mismatched `prompt_cache_retention: "24h"` or unconfirmed/contradicted lifetimes; Pi on budget thinking (`thinking: { type: "enabled" }`) when lifetime safety holds |
| Claude through `pi-claude-bridge`, `openai-codex`, `provimux-codex-responses`, Google, Amazon Bedrock, Mistral, and other APIs | Pi |

[docs/keep-warm-coverage.md](keep-warm-coverage.md) contains the full model-by-model sweep generated by `tests/keep-warm-matrix.test.ts` (checked byte-for-byte in `npm test`; regenerate with `CACHE_KEEPER_MATRIX=update npm test`).
