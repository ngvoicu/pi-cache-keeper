# Reference

[README](../README.md) · [Keep-warm](keep-warm.md) · [Coverage matrix](keep-warm-coverage.md) · [Maintainers](maintainers.md)

## Commands

| Command | Summary | Persists / scope |
|---|---|---|
| `/cache-keeper` | Prints `cache:`, `next compaction:`, `compact when full:`, `keep warm while you are away:`, `stopped:` (if active), `compact before expiry:`, `cache retention:`, `model data from providers.dev:`, `settings:`, `log file:`, and up to 12 recent log lines. | Read-only; refreshes view of shared stop record. |
| `/cache-keeper-settings` | TUI menu opening on **this session** (`Enter` toggles values; row 1 switches to **defaults for all sessions**; `Esc` closes and saves session overrides). In RPC mode, lists both layers. | Session keys save on the current branch; defaults save immediately to `<agentDir>/settings.json`. |
| `/cache-keeper-refresh` | Forces a fresh `providers.dev` v3 fetch (coalescing with an in-flight fetch or paired `pi-provimux`), updates `models.json` `modelOverrides`, and reports changed count. | Stages catalog for the next Pi start; active process keeps its startup snapshot. |
| `/cache-keeper-stop` | Writes `<agentDir>/cache-keeper-stop.json` to halt new idle refreshes in every window sharing `<agentDir>`. | Per window until the first real answer after that window's next user message. |
| `/cache-keeper-warm` | Clears the two-miss pause and resets miss counters across all models in this profile runtime. | Survives `/new`, `/resume`, `/reload`; resets on Pi restart. Does **not** lift `/cache-keeper-stop`. |

Pi's `/compact` runs through the cached path unless you supply custom instructions. Do not confuse `/cache-keeper-refresh` (updates `providers.dev` data) with `pi-provimux`'s `/provimux-refresh` (reloads gateway models/accounts).

## Settings & retention

Settings have two layers under `cacheKeeper`:

1. **Folder defaults** in `<agentDir>/settings.json` (project settings do not apply; unknown keys error; retired `fallbackCompactionModel` and `compactBeforeExpiryMeasured` are silently ignored). Re-read dynamically on each decision so edits in another window take effect on the next check.
2. **Session overrides** (`compactAtPercent`, `compactAtTokens`, `compactBeforeExpiry`, `minContextTokens`, `keepWarmMinutes`) stored in the session file as `cache-keeper-settings` entries (`{ settings }`). Branch-scoped: `/tree` and `/fork` follow the latest entry on that branch. A retired key in a session's entry (`compactBeforeExpiryMeasured`, saved by 0.14) is skipped, and the entry's other keys still apply.

`cacheRetention` (`"long"` | `"short"`, default `"long"`) and `modelData` (`true` | `false`, default `true`) are folder-level defaults:

- **`cacheRetention`** is applied per folder/session via Pi's per-folder `ModelRuntime` stream options (`options.cacheRetention`). `pi-cache-keeper` **never writes or deletes `process.env.PI_CACHE_RETENTION`**. When `cacheKeeper.cacheRetention` is omitted from `settings.json`, an external `PI_CACHE_RETENTION` env var serves as a read-only fallback. Headless runs (`pi -p`, JSON mode, subagents) default to `"short"`.
- **`modelData: false`** immediately aborts any in-flight fetch, disables network requests, removes overrides this extension previously wrote to `models.json` (leaving your own values untouched), and leaves compaction/warming to Pi. Turning it back on re-queries the gateway and fetches data for the next start.

Menu presets: `compactAtPercent` (`0, 50, 60, 70, 75, 80, 85, 90, 95`), `compactAtTokens` (`0, 150k, 200k, 300k, 400k, 500k, 600k, 800k`), `minContextTokens` (`50k, 100k, 140k, 200k, 300k, 500k`), `keepWarmMinutes` (`0, 30m, 1h, 2h, 3h, 4h, 6h, 8h, 12h, 24h`).

## Footer readout

Full width: `cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M`.

- **Countdown:** `cache warm · <time> left` (`0:25` warning color in final 30 s), `cache in use`, `cache warm · refreshing`, `cache cold · next message full price` (omitted when the tier in use has no safe lifetime or no cache), or `cache lifetime unknown`.
- **Tier, lifetime & sent marker:**
  - **Two-tier routes:** `<tier> <ttl> (in use)` shows the active tier alongside the other tier — e.g. `short 5m (in use) · long 1h`, `short ~30m (in use) · long 12h` when best-effort (`hit_rate_inside < 95%`), `short 5m (in use, imported) · long 1h (imported)` when imported, or `short no safe lifetime (in use) · long …`. Narrow widths drop `(in use)` and `(imported)` (`short 5m`, `short ~30m`, `short no safe lifetime`) and shorten `unknown` to `–`.
  - **Single-tier routes (no `long` profile):** `cache 30m` (narrow `30m`), or `cache ~30m` (narrow `~30m`) when best-effort (`hit_rate_inside < 95%`), or `cache 5m (imported)` (narrow `cache 5m`, then `5m`) when imported.
  - **Imported (`(imported)`):** the profile's `stamp.source` is `models.dev` or `pi.dev` (Tier 3: imported, nobody checked it), on the lifetime of the tier, or, across several accounts or readings, on the least trusted of them. `measured` (Tier 1), `providers.dev` and `provider-docs` (Tier 2), and a lifetime with no readable source carry no mark; `~` stays the mark of a measured best-effort lifetime, and an imported lifetime never carries it, even where a measured account beside it is best effort (`short 5m (in use, imported)`, narrow `short 5m`). Where the countdown runs on another lifetime than the tier's own (the provider reported its write), that lifetime is shown without the mark. `/cache-keeper` writes it as `cache 5 min (imported from models.dev, not checked)`.
  - **Measured `0s` on a single-tier route:** `no safe cache lifetime · hit X/Y` (`· hit X/Y` when exact counts are available; narrow `no safe cache lifetime`, then `no safe lifetime`), with no false `cache cold · next message full price` warning.
  - **No cache (`cache.support === "no"`):** `no cache`.
  - **Unknown:** `cache lifetime unknown` (narrow `lifetime unknown`, `lifetime –`; or `cache lifetime unknown: the gateway may change it` when a gateway rule can alter cache settings).
  - **Sent marker:** `sent <ttl|short|long|default cache>` reflects the captured request's actual markers (`⚠ sent 30m + 12h` warns on mixed or mismatched lifetimes).
- **Access & price:** `api $in/$out per M`, `sub, counted at $in/$out per M` (reference price from `price_from`, billed by subscription), `sub, no per-token price`, `billing not established`, or `price unknown`.
- **Warnings (`⚠`):** `⚠ answered by <provider> (login|API key)` when a non-top-priority account answered; `⚠ keep-warm ended (…)` on miss/failure/missing usage/unreplayable; `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)`; `⚠ countdown on another model's long tier`; `⚠ providers.dev: no data, fetch failed`; `⚠ providers.dev refresh failed: data <age> old`.
- **Width fitting:** shortens labels first (`api $3/$15`, `warm 59m`), then drops lower-priority segments (providers.dev notes → matching `sent` → alternate tier → keep-warm goal → price → active tier → keep-warm notes), keeping countdown and `⚠` last.

## Compaction

Cached compaction (`/compact`, Pi auto-compaction, `compactAtPercent` / `compactAtTokens`, and `compactBeforeExpiry`) keeps system prompt, tools, and prior messages identical and appends one summary instruction quoting the exact start of Pi's first kept message (plus repeat index if non-unique).

- **Four required checks:** (1) same model and append-only conversation since last request; (2) last turn used cache and cache is not expired; (3) first kept message has quotable text (not image/thinking-only); (4) rebuilt request bytes match the last captured request prefix exactly.
- **No lifetime needed:** a summary that Pi's compaction asks for (`/compact`, `compactAtPercent` / `compactAtTokens`, Pi's threshold) relies on no lifetime to come, so cached compaction runs with keep-warm and `compactBeforeExpiry` both off, and where no lifetime is published (a published `0`, no cache, leaves it to Pi). A lifetime's source (measured, `providers.dev`, `provider-docs`, or imported from `models.dev` or `pi.dev`) is shown, never a reason, for any of the three features.
- **What a summary showed of the cache:** the log line of a summary sent on the cached request says which: `cached, 98% of 600k from cache` (it read from the cache), `sent on the cached request, but it read nothing from the cache (600k in, 900 out, $1.81)`, or `sent on the cached request, but its answer reported no usage, so whether it read from the cache is not known`. Never `cached, 0%`. A record of 0.14 and earlier says `cached` for all three and is read by its usage; a `cold` record of an older version still reads.
- **Window & price guards:** requires published context window, output limit, and complete price; reserves at least `16,000` output tokens (`MIN_SUMMARY_TOKENS`) plus `4,000` prompt-margin tokens; refuses any summary where a published `input_tokens_above` price-tier boundary sits between **0.8× and 1.25×** the estimated prompt size; refuses if the built request's cache lifetime disagrees with its quote.
- **Single exit:** compactions **started by this extension** (before expiry or when full) always return `{ cancel: true }` on refusal or failure — never handed to Pi's uncached summarizer. User `/compact` or Pi's own threshold compaction returns `undefined` so Pi can run its own summarizer.
- **Pre-expiry (`compactBeforeExpiry`):** fires 20 s before expiry while idle with nothing queued and Pi auto-compaction enabled, for contexts `>= minContextTokens` (`140k`). It runs where `providers.dev` publishes a lifetime above zero for the request, from any source, and the last answer confirms the cache. On Anthropic Messages (the `tier` rule) the current model's latest answer on this branch wrote all cache tokens in one bucket matching the tier's lifetime (Anthropic's 5m/1h split), and an answer that only read the cache inherits this model's latest write on the branch since the last compaction (a pure read with no such write, as on Turn 1, confirms nothing). One rule (`compact-policy.ts`) decides for the status lines, the trigger, and the send: it is read again at the payload hook and at `fetch`, and `mayDispatch` is re-checked there too. The status previews the gate's own facts without quoting or latching; the trigger and the send leave them to the gate's quote.
- **Formats whose answers show only the cache's use (the `use` rule):** on `openai-responses`, `azure-openai-responses` and `openai-completions` the latest answer read or wrote the cache. No reuse rate is a floor; the status states the published lifetime, its source and any measured rate (`In providers.dev checks up to that age the cache was reused 83% of the time …`) and that neither guarantees a hit, and on a plan, as of the last answer, it adds that each summary spends plan quota rather than money, and that this is not guaranteed: the provider can move the account to usage credits while Pi is idle. Billing is never read to allow or refuse. A timed summary there whose answer read nothing from the cache (it wrote or sent input, and read `0`) shows that the lifetime did not hold on that route: no summary is timed on it again in the session (`the last timed summary read nothing from the cache: the published lifetime did not hold here`), until a new session; `/compact` there still takes the cached path, and an answer that reported no usage latches nothing. Claude Messages' tier rule has no such latch. Through Provimux these formats are compacted before expiry only where the gateway pins a request to the answer's account at send (`keeper-pin`): OpenAI Responses where pi-provimux lists `"responses"` in `keeperPinFormats` (the summary then leaves as `guarded_responses`, below), never Azure or Chat Completions. pi-provimux reads the gateway's accounts when Pi starts, so elsewhere a change of account or rewrite afterwards would reach the summary unseen, and compacting before expiry stays off there. `/compact` on those routes, direct routes, and Provimux Claude Messages are unaffected. Where the request carried its effort in a trailing `configuration_update` (OpenAI Responses with mid-conversation effort), the summary asks for at most `low` effort; the cached prefix is unchanged. A cache is held to the lifetime in force when its answer settled, whatever later request failed before using the cache: with no such answer since the model or branch changed, compacting waits for the next one; if the lifetime published, or asked by a later request, differs afterwards, compacting is left to Pi until the next answer. Where the entry's table publishes no write price anywhere on these formats, a summary's write is priced as plain input (implicit caches bill no surcharge), and a refresh refused for that price does not halt the summary; a write price published anywhere in the table (another lifetime, a by-lifetime card on a format without lifetime control, explicit-caching rows), and Claude's unpublished write rates, stay refused. The line comparing a cached compaction with Pi's states dollars only where the route bills per use; on a plan it compares the tokens not read from the cache, and says `billing not known` where it is not known. A cancelled or fallen-back summary's line and Pi's own compaction's line state dollars only per use as well, plan quota on an included plan. `/cache-keeper`'s `next compaction:` reads the summary price gate `/compact` asks first, without quoting or latching, and names Pi's own compaction where that gate would refuse.
- **Formats:** cached summaries are sent only on `anthropic-messages`, `openai-responses`, `azure-openai-responses`, and `openai-completions`, whose cached prefix can be repeated and checked at `fetch`. Google's formats, Mistral's, `pi-messages`, Bedrock, both Codex adapters, and `pi-claude-bridge` are left to Pi.
- **Tools:** sets `tool_choice: "none"` on the Responses formats (`openai-responses`, `azure-openai-responses`, any provider; kept outside the cached prefix); elsewhere retains tools and instructs the model not to call them (a tool call falls back to Pi / cancels).
- **Cross-hook veto deduplication:** guarded summary attempts are keyed by a SHA-256 digest of `(session, branch, sourceMessages, instructions)` (excluding trace entries, triggers, attempt IDs, transport values, account, and model) stored per `(agentDir, instanceScope)` in `summaryAttempts`. Pre-fetch rejections release the key; sent or uncertain attempts retain it so downstream extension compaction vetoes never trigger duplicate guarded summaries.
- **Card & log:** each compaction appends a visual card comparing actual cost against an estimated uncached Pi compaction (`ctrl+o` expands mismatch diffs) and logs JSON lines to `<agentDir>/cache-keeper.jsonl` (rotates to `.1` at 5 MB).

## Providers

| Provider | Cached compaction | Footer countdown | Pre-expiry compact | Longer cache (interactive) |
|---|---|---|---|---|
| Anthropic API, Claude on `opencode-go` | yes | 1h (`5m` on `"short"`) | yes (when write split matches tier) | 1h (2× write vs 1.25×) |
| Provimux Claude Messages (`keeper-pin`) | yes (guarded) | answering entry lifetime | yes (guarded, matching split) | gateway `adds` (e.g. 1h cloaked) |
| Provimux HTTP Responses, gateway pins Responses (`keeper-pin`) | yes (guarded) | answering entry lifetime | yes, on the published lifetime (guarded) | gateway / provider default |
| Provimux HTTP Responses (gateway does not pin it) / Chat Completions | yes (`unpinned_responses` on Responses) | answering entry lifetime | no (no send-time pin) | gateway / provider default |
| GPT-5.6+, GPT-6, Daybreak on `openai` | yes | 30m conversation cache | yes, on the published lifetime | 12h shared system prefix where request starts with system prompt |
| GPT-5.6 / GPT-6 Luna on `opencode-go` | yes | after `compat` flag below | yes, on the published lifetime | after `compat` flag below |
| Kimi K3 (`moonshotai`, `moonshotai-cn`) | yes | 5m or 1h | yes, on the published lifetime | 1h (`prompt_cache_options` on Chat Completions) |
| `pi-claude-bridge` | no (no HTTP send gate) | 1h | no | Claude Code decides |
| `openai-codex` / `provimux-codex-responses` | no (WebSocket-first adapter) | published lifetime (`0s` measured via Provimux for some models, shown as `no safe cache lifetime`) | no | no |
| Google, Bedrock, Mistral, others | no | when lifetime published + cache used | no | no |

- **GPT 12h shared system prompt:** sent on `openai-responses` only when `"long"` is active, `providers.dev` publishes a `12h` option on `/v1/responses`, `compat.supportsExplicitPromptCacheMode` is true, and the first item is the system prompt (in Pi 1.8.0: `gpt-5.6-cyber`, `gpt-6-cyber`, `gpt-6.2-astra-healthcare`, `gpt-6.2-sol-healthcare`, `gpt-daybreak-blue-latest`, `gpt-daybreak-red-latest`; Luna/Terra/Sol/Astra send `additional_tools` first). Shown as `⚠ sent 30m + 12h`; keep-warm leaves two-lifetime requests to Pi.
- **`opencode-go` GPT flag:** add to `<agentDir>/models.json` and re-select with `/model`:
  ```json
  {
    "providers": {
      "opencode-go": {
        "modelOverrides": {
          "gpt-6-luna": { "compat": { "supportsExplicitPromptCacheMode": true } },
          "gpt-5.6-luna": { "compat": { "supportsExplicitPromptCacheMode": true } }
        }
      }
    }
  }
  ```

## Provimux bridge (`provimux:bridge:v4`) & `keeper-pin`

`pi-cache-keeper` integrates with paired `pi-provimux` exclusively over the typed **`provimux:bridge:v4`** contract on `pi.events` (scoped to canonical `(agentDir, instanceScope)`):

- **Capabilities & routes:** queries `getCapabilities()` (`keeperPinSupported`, `keeperMessagesUrl`, and, from a `pi-provimux` that reports them, `keeperPinFormats` and `keeperResponsesUrl`: the formats the gateway pins and its Responses keeper route; absent, Claude Messages alone is pinned, by `keeperPinSupported`), `getModelRoute(modelId)` (ordered `accounts` with `account` marker, `priority`, `subscription`, `answered`, `expected`, `adds`), `getAuthHeaders()`, and `isRebindPending()`. An account with `adds: null` means a gateway payload rule can modify cache markers → lifetime and write price are unknown (no countdown, refresh, or summary).
- **Confirmed turn outcomes:** listens for `confirmed_turn_outcome` events to maintain `provenAnswerOf(model)` (`modelKey`, `account`, `entry`, `billingMode`, `receipt` with `block_ttls`, `completedAt`, `upstreams`). Automatically clears on `unattributed_ordinary`, session switch, or `/tree`, and stays isolated from `builtin_warm`.
- **Keeper fetch registration:** calls `bridge.registerKeeperFetch(fetchFn, mode)` keyed by the exact outermost `fetch` function reference passed to `streamSimple`:
  - `"guarded_messages"` — Provimux Claude Messages routed to `POST /v1/provimux/keeper/messages` with `X-Provimux-Keeper-Pin: <marker>; entry="<entry>"[; cache="<ttl>"]`, matching auth & session identity headers, `redirect: "error"` + explicit 3xx block, single-use local permit (`0` upstream calls on unregistered or replayed fetch), `maxRetries: 0` / `disableContinuation: true` on compaction, and terminal `message_stop` `provimux_account` verification via `onProviderStreamEvent`. HTTP `412` (`provimux_keeper_pin_refused`, certified zero-cost) and `400` abort cleanly without downgrading to `POST /v1/messages`.
  - `"guarded_responses"` — Provimux OpenAI Responses where the gateway pins Responses (`keeperPinFormats` includes `"responses"`, with a `keeperResponsesUrl`; checked again when the permit is registered), routed to `POST /v1/provimux/keeper/responses` with the same pin header, where `cache` is the request's literal `prompt_cache_options.ttl` (`30m`, `12h`; omitted when it carries none) held to the quote. `pi-provimux` adds `X-Provimux-Protocol: 3`, sends it once (`maxRetries: 0`) and reports its `provimux_answered_attempt` receipt to this fetch as a `keeper_paid` outcome; the send settles only on an attributed receipt naming the pinned account, entry and billing mode. A request the gateway cannot pin (`prompt_cache_retention`, `previous_response_id`, `prompt_cache_options` other than a `ttl` alone) never leaves; HTTP `412` and `400` refuse as on Claude Messages, without downgrading to `POST /v1/responses`.
  - `"unpinned_responses"` — eligible Provimux HTTP Responses models through a gateway that does not pin Responses; strips sideband receipts without publishing ordinary turn outcomes.
- **Unpinned fallback bound:** on unpinned gateway routes (older gateways without `keeperPinSupported`, or HTTP Responses through a gateway that does not pin it), paid actions run only on the sole top-priority account; if the gateway silently routes one call to a fallback key, at most that one write hits the fallback before warming stops until your next message. Plain gateways that never name `providers.dev` entries (e.g. unextended CLIProxyAPI) show unknown values.

## `providers.dev` readings & privacy

- **Endpoints:** `https://providers.dev/api/v3/meta` (dataset snapshot + provider directory + Pi provider/sign-in route mapping) and `https://providers.dev/api/v3/readings/{provider}` (per-provider model readings, service tiers, conditional prices, and cache regimes), validated with ETags and a 24-hour TTL (`16 MiB` response cap, `30 s` timeout).
- **Reading rules:** implemented in `readings/select.ts` (`readEntry`, conditional billing/size/date/service-tier/lifetime selection, Provimux-measured lifetimes, conservative multi-entry R8 merge). `shown.ts` feeds footer, compaction, and keep-warm from the same reader.
- **Storage & coalescing:** paired with `pi-provimux`, readings coalesce onto `pi-provimux`'s `providers-dev-readings.json` with zero duplicate cache file. Standalone, persists to `<agentDir>/tmp/cache-keeper-readings.json` (`0600`). Managed `models.json` overrides are tracked in `<agentDir>/cache-keeper-overrides.json` (`0600`) under Pi's settings lock; zero lifetimes and non-positive limits are kept in memory only so Pi's `models.json` schema always accepts the file.
- **Privacy:** requests contain only public `providers.dev` provider slugs in the URL path — zero credentials, prompts, model IDs, or session metadata.
- **Startup snapshot:** the active Pi process keeps its initial snapshot across `/new`, `/resume`, `/fork`, and `/reload`; refreshes write to disk for the next Pi start.

## Measured costs

- **642k-token Opus 5.5 session** (`2026-11-30`, `pi-cache-keeper 0.11.1`, Pi `1.7.0`, Anthropic list prices $4/$20, 1h write $8, 5m write $5, read $0.20/M): cached compaction 19 s before expiry read 640,664 of 642,449 prompt tokens (**99.7%**) for **$0.224** vs **$0.796** for Pi's real compaction (**72% less**; Pi truncated to 21% of tool output). Resuming after an idle hour cost **$0.53** (summary + next message) vs **$5.14** cold 1h rewrite (**90% less**) or **$3.21** computed 5m rewrite (**84% less**).
- **9-hour working day on GPT-6.2 Astra** (`2026-12-01`, Pi `1.7.0`, 51 main + 5 side scripted turns, raw logs in [working-day-2026-12-01/README.md](working-day-2026-12-01/README.md)): plain Pi **$12.74**, `pi-cached-compaction` **$8.59** (−33%), `pi-cache-keeper` **$7.39** (−42%, 11/11 keep-warm hits costing $0.148, 1 compaction at 136k), `pi-cache-keeper` via Provimux **$8.91** (−30%).
- **Nico Bailon's `pi-cached-compaction` runs** (`2026-10-21`, Pi `1.3.0`):

| Session at compaction | Pi's compaction | Cached compaction |
|---|---|---|
| 667k tokens, coding (`claude-opus-5-5`, API rates) | ~328k sent, ~$1.40 (est.) | 667k sent, 99% cached, **$0.19** |
| 50k tokens, many small file reads (`gpt-6-luna`) | 26k sent, $0.0032 | 50k sent, 99% cached, **$0.0013** |
| 44k tokens, ten whole docs (`gpt-6-luna`) | 5.9k sent, **$0.00090** | 44k sent, 99% cached, $0.00097 |
| 10k tokens, long answers (`gpt-5.6-luna`) | 6.0k sent, $0.00224 | 10k sent, 95% cached, **$0.00123** |
| 2k tokens, few tool calls (`gpt-6-luna`) | 0.3k sent, **$0.00009** | 2.2k sent, 83% cached, $0.00035 |

Small chats and chats dominated by big un-summarized file reads can be cheaper with Pi's own compaction.

## Limitations

- **Unknown lifetimes / unmapped providers:** no countdown, keep-warm, or pre-expiry compaction; user-supplied `modelOverrides.promptCache` feeds Pi's own warmer, not this extension.
- **Imported lifetimes are not written to `models.json`:** a tier lifetime whose source is `models.dev` or `pi.dev` stays out of `modelOverrides.promptCache` (Pi keeps its own value for that tier, if any), so it never starts Pi's own warmer; the footer, clock and `/cache-keeper` still read it, marked `(imported)`. One written by an earlier version is taken out at the next model data refresh (your own edits stay); Pi keeps the value it loaded until its next start, and until then its warming on one from `models.dev` is told to stop (one from `pi.dev` is Pi's own catalog's value: Pi warms on it as without this extension). Where Pi's own catalog happens to have the same value as `models.dev`, its warming is stopped too until that start.
- **No lifetime is written for a route more than one entry may serve:** where a direct route reaches more than one `providers.dev` entry (Pi's `openai` with Sign in with ChatGPT reaches `openai-codex/<id>` and `openai/<id>`, and which one serves is not known), `modelOverrides.promptCache` gets no lifetime, for the reason the gate refuses such a route (`REFUSED.severalEntries`): which entry's lifetime applies is not known. Under that sign-in Pi's Responses adapter sends no output limit, so a refresh by Pi's own warmer would be a whole answer on plan quota. Window, output limit and prices are written as before. One written by an earlier version is taken out at the next model data refresh (your own edits stay), and until Pi next starts its warming on it is told to stop. A lifetime you write there yourself feeds Pi's own warmer, as above.
- **Pi's warmer timing:** Pi times its refreshes by the tier `PI_CACHE_RETENTION` names, read before this extension's `cacheRetention` reaches the request; where the cache in use is the other tier with another lifetime, Pi's warming is told to stop (see [Pi's timing](keep-warm.md#pis-timing)).
- **Billing is as of the last answer:** an account's billing (plan allowance or usage credits) is what its last answer showed; the provider can move the account while Pi is idle, so no refresh or summary is guaranteed to be billed the same way. What can be seen is checked (see [Billing as of the last answer](keep-warm.md#billing-as-of-the-last-answer)). A Claude Messages request pinned through Provimux (`keeper-pin`) reads its billing from `provimux_billing_mode` beside `provimux_account` on `message_stop` (`usage_credits` per use, `included` the plan's); `null` or none stamped is not known where the quote stated a billing mode, and billed as quoted where it stated none (an API key, per use). A gateway that stamps none leaves a plan login's refreshes not known, and a change there shows only in the next ordinary answer. Direct routes report no billing; Keeper does not read Anthropic's response headers.
- **Imported lifetimes are not checked:** one from `models.dev` or `pi.dev` is kept warm, timed and quoted like any other, per use or on a plan, and marked `(imported)`; nobody checked it, so a refresh or a timed summary on it may find the cache gone. The `use` rule's latch (above) stops timing summaries on a route where one read nothing.
- **No send-time HTTP gate:** `pi-claude-bridge`, `openai-codex-responses`, `provimux-codex-responses`, and providers with custom extension stream handlers receive no paid refresh or summary.
- **Load order:** changes injected into provider requests by extensions loaded *after* `pi-cache-keeper` are invisible to prefix checks.
- **Pi file lists on fallback:** when Pi's compaction runs after an extension compaction, Pi restarts its read/modified file lists.
- **Custom entries & Pi's cut point:** a saved refresh line right before a Pi fallback compaction cut can trigger Pi's split-turn summary (same behavior as Pi's built-in `cache_warm` entry); right after compaction, a second `/compact` reports "session too small" instead of "already compacted".
- **Pi warmer stop latch:** once `cache_warming_decision` stops Pi's idle warmer during a period (or during a cancelled refresh / long `/tree` summary), Pi does not ask again until the next user turn.
- **Reload window:** if Pi's own warmer fires mid-`/reload` while extensions are still initializing, or if a session is replaced before a user message gets an answer, `/cache-keeper-stop` may not catch that single tick.
- **Gateway upstream WebSockets:** Provimux upstream WebSocket accounts name no entry, so answers carry unknown values.
- **Multi-account single turn:** if different accounts serve a tool call and the final answer of one turn, only the final answer's entry is kept.
