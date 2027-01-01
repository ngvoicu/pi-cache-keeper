# pi-cache-keeper

**A [Pi](https://pi.dev) extension that writes compaction summaries from your provider's prompt cache, compacts large idle chats just before expiry, and optionally keeps caches warm during breaks — only on published [providers.dev](https://providers.dev) values.**

| One real session (642k tokens, `claude-opus-5-5`, Anthropic list prices) | Without pi-cache-keeper | With pi-cache-keeper |
|---|---|---|
| Compacting the session | $0.796 (Pi's compaction) | **$0.224** (72% less, 99.7% cache read) |
| Next message after an idle hour | $3.21 (plain Pi, 5m cache, computed) / $5.14 (1h cache) | **$0.53** (compacted 19 s before expiry + message; 84% / 90% less) |

In a 9-hour scripted working day on GPT-6.2 Astra (`keepWarmMinutes: 240`, `compactAtTokens: 136000`), total cost was **$7.39 vs $12.74** for plain Pi (42% less). Nico Bailon's upstream `pi-cached-compaction` benchmark (`claude-opus-5-5`, 667k tokens, API rates) likewise measured **$0.19 vs ~$1.40** estimated for Pi (99% cache read; small or read-heavy chats can still be cheaper with Pi's own compaction). Compacting trades some earlier phrasing for lower cost, as the recall checks record. See [the working-day benchmark on providers.dev](https://providers.dev/benchmarks/working-day/) for full-day scripted runs across models and setups, [Reference: measured costs](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/reference.md#measured-costs), and the raw records in [docs/working-day-2026-12-01](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/working-day-2026-12-01/README.md).

Based on Nico Bailon's [pi-cached-compaction](https://github.com/nicobailon/pi-cached-compaction) (MIT, from 0.2.0): cached compaction, the compaction card, the countdown, pre-expiry compaction, and longer cache retention are his work.

## Requirements

- **Pi** `>= 1.8.0` (`@earendil-works/pi-*` peer dependencies; tested on `1.11.0`)
- **Node.js** `>= 22.19.0` (zero runtime dependencies)
- **Optional — Provimux gateway:** paired [pi-provimux](https://github.com/ngvoicu/pi-provimux) `>= 105.1.8` speaking `provimux:bridge:v5` and **Provimux `>= 8.1.25-pmx.3`** for gateway V3 readings and guarded Claude Messages warming and compaction (`keeper-pin`); guarded OpenAI Responses wherever pi-provimux reports that the gateway pins Responses (`keeperPinFormats` includes `"responses"`); pi-provimux's own Codex stream (`provimux-codex-responses`) only where pi-provimux vouches for it (`keeperFetchSupportedApis`) and the gateway pins Responses on the answering account (`keeperPin`)

## Install & quick start

```bash
pi install npm:pi-cache-keeper
```

Then run `/reload` in Pi (extensions load at startup or on `/reload`).

**On by default:**
- **Cached compaction** (`/compact`, threshold compaction, and pre-expiry compaction): re-sends the exact conversation prefix plus one summary instruction so the provider reads it from cache, preserving full tool outputs instead of Pi's 2,000-character truncation. Verifies the prefix byte-for-byte before sending.
- **After-turn threshold compaction** (`compactAtPercent: 90`): compacts while the cache is still warm instead of waiting until only 16k tokens remain.
- **Compact before expiry** (`compactBeforeExpiry: true`, `minContextTokens: 140000`): summarizes idle chats 20 s before the cache expires, on any lifetime above zero `providers.dev` publishes for the request, whatever its source (measured, documented or imported: the source is shown, never a reason), where the last answer confirms the cache. On OpenRouter it runs [only for some models](#openrouter). On Claude Messages it wrote all its cache tokens in that lifetime (Anthropic's 5m/1h split; an answer that only read inherits this model's earlier write on the branch). On the other formats (OpenAI Responses, Azure OpenAI Responses, Chat Completions, Mistral, Google's), whose answers show only that the cache was used, it read or wrote the cache: there the lifetime is no guarantee, so a timed summary that reads nothing from the cache is billed as uncached input, and none is timed on that route again in the session (`the last timed summary read nothing from the cache: the published lifetime did not hold here`). The status states the lifetime, its source and any reuse rate. Billed on a plan as of the last answer, a summary spends plan quota rather than money; that is not guaranteed, since the provider can move the account to usage credits while Pi is idle. The summary asks for at most `low` effort where the request carries its effort after the cached prefix, except on OpenRouter through Provimux, where it keeps the session's effort and `tool_choice: "auto"`: the gateway sends both as request fields, and changing either can miss the cached prefix. Through Provimux it runs on Claude Messages, and on OpenAI Responses only where the gateway pins Responses at send ([guarded OpenAI Responses](#guarded-openai-responses-keeper-pin)); pi-provimux reads the gateway's accounts when Pi starts, so on Provimux's Chat Completions routes, and on Responses through a gateway that does not pin it, a later change of account or rewrite could reach a summary unseen, and compacting before expiry stays off there (the status says why).
- **Longer interactive cache** (`cacheRetention: "long"`): asks the long lifetime providers.dev publishes for the model in use (1h on Anthropic, where writes are 2× input instead of 1.25×; 12h on GPT-6, at the write price providers.dev publishes for it; headless runs stay `"short"`). The default is `"short"`: pick `long` in `/cache-keeper-settings`.
- **Model data from providers.dev** (`modelData: true`): fetches lifetimes, windows, output limits, and conditional prices and writes `modelOverrides` into Pi's `models.json`.
- **Footer countdown:** shows time left (`cache warm · 59m left` → `cache cold · next message full price`), tier/price, and warnings.

**Off by default:**
- **Idle keep-warm** (`keepWarmMinutes: 0`): sends one-token refreshes shortly before expiry up to `floor(miss / refresh)` times (and at most 10% of context in cumulative cache writes). On OpenRouter it covers [only some models](#openrouter). Turn it on in `/cache-keeper-settings`.

**Paid requests require published values.** Every refresh or cached summary passes a single gate (`mayDispatch`) before preparation and again synchronously at `fetch` send (and enforces that the entry explicitly advertises the request's API). Without every required price and limit from `providers.dev`, compaction and warming fall back to Pi's own (and compactions started by this extension are cancelled). A lifetime's source decides nothing: one imported from `models.dev`, `pi.dev` or `litellm`, catalogs nobody checked, is marked `(imported)` and timed, kept warm and quoted as a `measured`, `providers.dev` or `provider-docs` one is. It only stays out of `models.json`, where it would start Pi's own warmer. No lifetime, or one of `0`, times nothing. A refresh and a summary are sent on the formats of one capability table (`src/adapters.ts`), each checked against Pi's own adapter: Claude Messages, OpenAI Responses, Azure OpenAI Responses, Chat Completions, Mistral, and Google's Gemini API, Vertex AI and Interactions. Direct Codex (`openai-codex-responses`) works on Pi's default WebSocket: your turns stay on the transport Pi uses, and each refresh or summary is one SSE `POST` to `https://chatgpt.com/backend-api/codex/responses` that repeats a verified turn (same account, same cached prefix, `redirect: "error"`, matching final usage event). Nothing is sent with another address, an overridden provider, a `previous_response_id`, or a changed account. `provimux-codex-responses` runs only on the gateway's pinned path over `provimux:bridge:v5`. `pi-claude-bridge`, `pi-messages` (hands a gateway Pi's own messages), and Bedrock (`bedrock-converse-stream`, AWS SDK rejects custom fetch before `onPayload`) stay left to Pi.

### Compared with `pi-cached-compaction` 0.2.0

| Capability | `pi-cached-compaction` 0.2.0 | `pi-cache-keeper` |
|---|---|---|
| Compaction triggers | Pi's auto-compaction near window end | Adds after-turn threshold (`compactAtPercent: 90`) and fixed cap (`compactAtTokens`) |
| Summary length | Up to 80% of `reserveTokens` (~13k) | Up to published output limit, fitted to context window |
| Idle keep-warm | No | Optional (`keepWarmMinutes`), budget-capped at `floor(miss / refresh)` and 10% writes |
| Global stop / two-miss resume | No | `/cache-keeper-stop` (all windows) and `/cache-keeper-warm` |
| Settings & UI | 3 JSON keys | 7 keys, TUI menu (`/cache-keeper-settings`), per-session branch overrides |
| Model data | Pi catalog / heuristics | `providers.dev` readings, conditional pricing/regimes, `/cache-keeper-refresh` |
| Provimux integration | No | `provimux:bridge:v5` + guarded Claude Messages and OpenAI Responses `keeper-pin` |
| Same-process SDK isolation | Process globals | `createCacheKeeperExtension({ agentDir, instanceScope })` |

When switching from `pi-cached-compaction`, move settings from `cachedCompaction` to `cacheKeeper` in `settings.json` (the old key is ignored). Earlier cards stay in session files but are not rendered.

## Provider support

| Provider / adapter | Cached compaction | Countdown | Pre-expiry compact | Longer cache (interactive) |
|---|---|---|---|---|
| Anthropic API, Claude on `opencode-go` | Yes | 5m (`1h` on `"long"`) | Yes (matching write split) | 1h (2× write vs 1.25×) |
| Provimux Claude Messages (`keeper-pin`) | Yes (guarded) | Answering entry | Yes (guarded, matching split) | Gateway `adds` (e.g. 1h cloaked); when the gateway reports `adds: null`, there is no countdown and no paid action |
| Provimux HTTP Responses, gateway pins Responses (`keeper-pin`) | Yes (guarded) | Answering entry | Yes, published lifetime (guarded) | Gateway / provider default |
| Provimux HTTP Responses, gateway does not pin Responses | Yes (`unpinned_responses`) | Answering entry | No (no send-time pin) | Gateway / provider default |
| GPT-5.6+, GPT-6, Daybreak (`openai`) | Yes | Published lifetime of the tier | Yes, published lifetime | `long`: `12h`, `short`: `30m`, as providers.dev publishes them; the evidence behind each is in `/cache-keeper` |
| GPT-5.6 / GPT-6 Luna (`opencode-go`) | Yes | After `compat` flag | Yes, published lifetime | After `compat` flag |
| Kimi K3 (`moonshotai`, `moonshotai-cn`) | Yes | 5m or 1h | Yes, published lifetime | 1h via `prompt_cache_options` |
| `pi-claude-bridge` | No (no send gate) | 1h | No | Claude Code decides |
| `provimux-codex-responses`, the account pins Responses (`keeper-pin`) | Yes (guarded only) | Answering entry | Yes, published lifetime (guarded) | No |
| `openai-codex`, any `transport` (your turns keep it) | Yes (one checked SSE request, strict prefix) | Published lifetime | Yes, published lifetime | No |
| `openai-codex` through a proxy or an overridden provider; `provimux-codex-responses` on any other account or bridge | No (unverified, or no send-time pin) | Published lifetime | No | No |
| Google (Gemini API, Vertex AI, Interactions), Mistral, Azure OpenAI Responses | Yes | Published + cache used | Yes, published lifetime | No |
| Bedrock, `pi-messages`, others | No | Published + cache used | No | No |

Details (including the `opencode-go` `models.json` `compat` snippet and the retention option each GPT request states) are in [docs/reference.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/reference.md#providers).

### OpenRouter

Direct or through Provimux, Keeper refreshes a cache or compacts before it expires only for models with a published cache-write price, and never for Google's models. In our tests with prompts of about 100,000 tokens, three of the six models without that price missed the cache before its published lifetime ended. A Gemini model billed each prompt twice when the request carried cache markers, and without them one of two sessions never read its cache. Keeper writes cache lifetimes to `models.json` for the same models only, so Pi's own warmer does not refresh the others. `/compact` and compacting a full context work on every OpenRouter model.

## Slash commands

| Command | What it does |
|---|---|
| `/cache-keeper` | Shows cache time left, next-compaction readiness, active settings, `providers.dev` entry details, and the latest 12 log entries for this session. |
| `/cache-keeper-settings` | Opens the TUI menu to edit settings for **this session** or **defaults for all sessions** (lists both layers in RPC mode). |
| `/cache-keeper-refresh` | Fetches fresh `providers.dev` readings now, reports changes, and stages `models.json` updates for the next Pi start. |
| `/cache-keeper-stop` | Stops new idle refreshes in every Pi window sharing the same agent directory until each window receives your next user message. Does not stop in-flight refreshes, or pre-expiry compaction where it is on and the last answer confirms the cache. |
| `/cache-keeper-warm` | Resumes extension warming for models paused after two consecutive refreshes without a cache hit (`< 90%` read or missing usage). Does not lift `/cache-keeper-stop`. |

Pi's built-in `/compact` also runs through the cached path unless you pass custom instructions. Note that `/cache-keeper-refresh` updates `providers.dev` data, while `pi-provimux`'s `/provimux-refresh` reloads gateway models and accounts.

## Footer

```text
cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · api $3/$15 per M
```

- **Countdown:** `cache warm · 59m left` (warning color under 30 s), `cache in use` during a turn, `cache warm · refreshing` during a refresh, `cache cold · next message full price` once expired (omitted when the tier in use has no safe lifetime or no cache), or `cache lifetime unknown`.
- **Cache lifetimes:**
  - **Two-tier routes:** `long 1h (in use) · short 5m` or `short 5m (in use) · long 1h` (best-effort tiers add `~`, e.g. `short ~30m (in use) · long 12h`; imported tiers say so, e.g. `short 5m (in use, imported) · long 1h (imported)`; unsafe tiers show `no safe lifetime`, e.g. `short no safe lifetime (in use) · long …`).
  - **Single-tier routes (no `long` profile):** `cache 30m` (narrow `30m`), or `cache ~30m` (narrow `~30m`) when best-effort (`hit_rate_inside < 95%`), or `cache 5m (imported)` (narrow `cache 5m`, `5m`) when imported.
  - **Imported (`(imported)`):** the lifetime comes from `models.dev`, `pi.dev` or `litellm`, which nobody checked, not from a measurement or the provider's documentation. Shown at full width only, and never with `~` (a measurement's rate is no rate of an imported lifetime); `/cache-keeper` names the source.
  - **Measured `0s` on a single-tier route:** `no safe cache lifetime · hit X/Y` (`· hit X/Y` when exact counts are available; narrow `no safe lifetime`), with no false `cache cold · next message full price` warning.
  - **No cache (`cache.support === "no"`):** `no cache`.
  - **Unknown:** `cache lifetime unknown`.
- **Warnings (`⚠`):** shown immediately after the countdown — e.g. `⚠ answered by openrouter (API key)` when a proxy fallback answered, `⚠ keep-warm ended (a refresh missed the cache)`, `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)`, or `⚠ providers.dev refresh failed: data 26h old`.
- **Keep-warm / stop notes (muted):** `keep-warm 2h until 16:40, 2 of 11 refreshes`, `keep-warm ended (budget reached): …`, `keep-warm: Pi's (<reason>)`, or `warming stopped until your next message`. The amounts are dollars only where the period is billed per use (`2 of 11 refreshes, $0.36 spent (estimated at providers.dev's published prices), a miss costs $2.07`); on a plan they count refreshes (`2 of 23 refreshes, on a plan, quota rather than money`), and where the billing is not known, or changed, they say so (`2 of 23 refreshes, billing not known`). A change of billing ends warming with a warning: `⚠ keep-warm ended (the billing changed): …`.
- **Narrow terminals:** shrinks phrasing first, then drops lower-priority segments; countdown and `⚠` stay visible last.

## Settings

Edit with `/cache-keeper-settings` or under `cacheKeeper` in `<agentDir>/settings.json` (by default `~/.pi/agent/settings.json`). A key this version does not know (an earlier or a later version's) is ignored: named once per session in a warning and on `/cache-keeper`'s `settings ignored:` line, and kept in the file, a save in `/cache-keeper-settings` included. Keeper ignores invalid Azure bindings with a warning. A bad value for another known key stops the extension from loading, and Pi says why.

| Setting | Default | Per session | Purpose |
|---|---|---|---|
| `compactAtPercent` | `90` | yes | Compact after a turn once context fills this % of the window (`0` = off). |
| `compactAtTokens` | `0` | yes | Also compact after a turn at this fixed token count (`0` = off). |
| `compactBeforeExpiry` | `true` | yes | Compact 20 s before expiry while idle, on a published lifetime above zero, when the last answer confirms the cache. |
| `minContextTokens` | `140000` | yes | Minimum context tokens for pre-expiry compaction (does not apply to keep-warm). |
| `keepWarmMinutes` | `0` | yes | Max idle minutes to keep the cache warm (`0` = off, up to `1440`). |
| `cacheRetention` | `"short"` | no (per folder) | `"long"` asks the long lifetime providers.dev publishes for the model in use, in interactive/RPC sessions; `"short"` the short one. Each request states that option, in place of the lifetime fields Pi's adapter set. |
| `modelData` | `true` | no (per folder) | Fetch `providers.dev` readings and sync `modelOverrides` into `models.json`. |
| `azureRegions` | `{}` | no (per folder) | Set each direct Azure OpenAI Responses deployment’s billing region in `settings.json`. |

**Azure OpenAI Responses.** Check the billing region of each deployment in Azure. A single resource can host deployments with different rates. For example, if Pi maps `gpt-6-astra` to `prod-eu` on `my-resource.openai.azure.com` and that deployment bills at EU rates, add this under `cacheKeeper` in `settings.json`.

```json
{
  "azureRegions": {
    "https://my-resource.openai.azure.com/prod-eu": "eu"
  }
}
```

Use `global`, `us`, `eu` or `apac` only where the model has a published rate. Without a matching binding and price, Keeper skips its refreshes and cached summaries. It checks the destination, deployment and billing region again immediately before sending. See [Azure deployment settings](docs/reference.md#azure-deployments).

**`cacheRetention` is `short` unless you choose `long`.** Where `settings.json` saves no `cacheRetention`, an external `PI_CACHE_RETENTION` decides, else `short`; a saved value is used as it is. Upgrading from 0.14:

- **Claude**, with nothing saved: requests ask `5m`, where they asked `1h`. Pick `long` in `/cache-keeper-settings` (or save `"cacheRetention": "long"`) to ask `1h`.
- **OpenAI GPT-6** asks for the published `12h` option with `long` saved or with `PI_CACHE_RETENTION=long` and no saved choice. Save `short` to ask for `30m`. A 12-hour write can cost twice as much. See both rates in `/cache-keeper`.

**Direct OpenAI cost estimates.** With model data on, Keeper can correct the write cost of new API-key replies before Pi saves them. When OpenAI reports the write total, its 30-minute and 12-hour breakdown and the served tier, Keeper prices each bucket at the published rate for the full prompt size and request time. The corrected estimate appears in the footer and `/session` and survives a reload. It cannot account for credits or guarantee the invoice amount.

Pi keeps its estimate when the stream lacks that evidence, the route or price is unclear, the tier is unsupported, or Pi's write rate differs from the published default. With just an aggregate, Pi may price 12-hour writes at the 30-minute rate. Unreported writes stay in ordinary input. Keeper preserves provider totals and leaves sign-ins, custom endpoints, old messages, the default price in `models.json`, pre-request estimates and earlier stream events alone. A later extension can replace the final message.

Pi accounts separately for background warming, summaries and compactions. Keeper's refresh and summary quotes still use the requested lifetime. Claude's 1-hour writes use Pi's own pricing. On Provimux, pi-provimux settles confirmed answers separately using one requested write profile. Mixed OpenAI lifetimes on the gateway remain outside this correction.

Through a Provimux gateway that is rebinding or has not confirmed protocol 3, a conversation keeps the option it asked (`long` stays `12h`, `short` `30m`, and a model whose `long` gains nothing stays at the `30m` it was sent at), and no refresh or summary goes through the gateway until it is confirmed again: a refresh that falls due meanwhile ends that idle period's warming, and the next turn warms again. With keep-warm on, Pi's own warming is told to stop for the idle period too, whether the gateway was unconfirmed as Pi went idle or became so before a refresh of this extension's. Pi's own warmer still runs through it with keep-warm off or model data off, while Pi is busy (a refresh of its own mid-run), after a switch to another model, and in an idle period already left to Pi for a reason of its own (thinking on, no published price, a pool) when the gateway goes unconfirmed during it. A session whose gateway was unconfirmed from its first turn sends as Pi's adapter builds the request until it is confirmed (under `long` on GPT-6, Pi's `30m`, then `12h`).

**Three features, each on its own switch.** Keep-warm (`keepWarmMinutes`) sends timed refreshes while Pi is idle. Cached compaction (`/compact`, `compactAtPercent` / `compactAtTokens`, Pi's own threshold) summarizes from the cache whenever a compaction runs: it is on whatever the two timed switches say, and needs no lifetime. Compact before expiry (`compactBeforeExpiry`) times a summary 20 s before the published lifetime ends. The two timed sends share one clock: while keep-warm's period lasts the refresh comes first, and the summary only once warming has ended; no summary leaves within 30 s of Pi's own warmer refreshing. The log tells what a summary showed of the cache: `cached` (read from it), `sent on the cached request, but it read nothing from the cache`, `sent on the cached request, but its answer reported no usage`, or Pi's compaction with the reason (and what it cost). On a format whose answers show only the cache's use, a timed summary that read nothing from the cache (a read of exactly `0`) stops timed summaries on that route until `/reload` or a new session; one that read only a small shared prefix (a system prompt, the tools) does not.

`compactBeforeExpiry` alone decides, on every format this extension sends a summary on: Mistral's and Google's formats, left to Pi in 0.14, are compacted before expiry where it is on. To leave them to Pi, set `compactBeforeExpiry: false` (for all formats, Claude included) or turn it off for the session in `/cache-keeper-settings`.

Example `<agentDir>/settings.json` snippet:

```json
{
  "cacheKeeper": {
    "cacheRetention": "long",
    "compactAtPercent": 85,
    "compactBeforeExpiry": true,
    "minContextTokens": 140000,
    "keepWarmMinutes": 120
  }
}
```

**No `process.env.PI_CACHE_RETENTION` mutation.** `cacheRetention` is applied per folder/session by injecting `options.cacheRetention` through Pi's per-folder `ModelRuntime` stream options without writing or deleting `process.env.PI_CACHE_RETENTION`. When `cacheKeeper.cacheRetention` is not explicitly set in that folder's `settings.json`, an external `PI_CACHE_RETENTION` environment variable is honored strictly read-only.

**Pi's own warmer is told to stop where its timing does not fit the cache.** Pi's built-in warmer times its refreshes by the tier `PI_CACHE_RETENTION` names (`long`, else `short`): it reads the tier before this extension's tier reaches the request. Wherever the cache in use is the other tier and Pi's model gives the two different lifetimes, `cache_warming_decision` answers `{ action: "stop" }`, idle or running and with keep-warm on or off. With `cacheRetention: long` and `PI_CACHE_RETENTION` unset, Pi would otherwise refresh direct Claude's 1-hour cache every 4.5 minutes. Where neither the answers nor the request say which tier is in use, nothing is claimed. `/cache-keeper` and the trace log say why. With `PI_CACHE_RETENTION=long` (or `cacheRetention: short`) Pi times the tier this extension asks for; on the hour that means no idle refresh from Pi at all, since Pi's idle warming ends at 30 minutes: keep-warm is what keeps an hour cache warm.

**`models.json` `modelOverrides` sync.** For Pi's direct providers, `pi-cache-keeper` writes published `contextWindow`, `maxTokens`, `cost`, and positive `promptCache` values into `<agentDir>/models.json` under `modelOverrides`, coordinated under Pi's settings lock. Only a lifetime from a checked source for a single entry is written, and on OpenRouter only for [the models Keeper times](#openrouter). A refresh removes managed lifetimes that no longer qualify. Keeper tells Pi to stop warming on such stale values until Pi restarts. It records only fields it owns in `<agentDir>/cache-keeper-overrides.json` (`0600`), never overwrites your own entries or comments, leaves both files untouched if `cache-keeper-overrides.json` cannot be read, and removes its managed overrides when `modelData` is turned off or a value is unpublished. Upgrading from `<= 0.12.4` — including users already on `0.13–0.16` who previously upgraded from `<= 0.12.4` and still have `<agentDir>/cache-keeper-models.json` — adopts matching entries still present verbatim in `models.json` once at startup (or before the next refresh if startup could not finish it) and then removes the legacy file; adopted overrides are updated or removed on the next refresh and take effect after restarting Pi. Values in `models.json` with no ownership record (for example, a field you edited yourself or an override whose record was lost while an older `<= 0.11.5` window ran alongside `0.12.x`) stay untouched; to hand a frozen field back to `pi-cache-keeper`, delete that field from `<agentDir>/models.json`, run `/cache-keeper-refresh`, and restart Pi.

Session-scoped values are stored in the session file as `cache-keeper-settings` entries (branch-aware across `/tree`, `/fork`, and `/resume`). When a session is resumed or forked, the latest `cache-keeper-settings` entry on that branch applies while unset keys continue tracking folder defaults in `settings.json`.

Common adjustments:
- Ask the longer cache (1h on Anthropic, with 2× writes instead of 1.25×; 12h on GPT-6, at its published write price): set `"cacheRetention": "long"`.
- Cap session prompt size across all models regardless of window size: set `compactAtTokens` (e.g. `200000`).
- Disable pre-expiry compaction while keeping manual `/compact` cached: set `"compactBeforeExpiry": false`.
- Keep one long session warm during breaks without affecting others: set `keepWarmMinutes` under **this session** in `/cache-keeper-settings`.

## Guarded Claude Messages warming (`keeper-pin`)

When paired with `pi-provimux` (`provimux:bridge:v5`) and **Provimux `>= 8.1.15-pmx.2`**, Claude Messages refreshes and cached compaction summaries use the guarded endpoint **`POST /v1/provimux/keeper/messages`**:

- **Strict eligibility:** activates only on single-model Provimux Claude Messages routes when the gateway lists `messages` in `keeperPinFormats`, `keeperMessagesUrl` is present, no rebind is pending, and the latest ordinary turn produced a confirmed `provenAnswerOf(model)` (`account` marker + `entry`). Pooled or multi-model aliases are always refused.
- **Exact pin header:** sends one structured-field header:
  ```http
  X-Provimux-Keeper-Pin: <marker>; entry="<entry>"; cache="<ttl>"
  ```
  `cache="<ttl>"` matches the effective wire TTL (`block_ttls` from the answered attempt, including cloaking-injected `1h` breakpoints and explicit `cache="5m"` when the receipt reports `5m`; omitted only for plain `cache_control` when the receipt reports no TTL — the gateway admits both). Matching auth and session identity headers (`X-Session-Id` / affinity) are preserved.
- **Equal-priority pools supported safely:** pinning by answering `account` marker lets a model served by equal-priority Claude logins (`A`, `B`) with a fallback API key (`K`) warm and compact strictly on whichever login holds the cache — never silently failing over to `K`.
- **Fail-closed one-shot permit & no redirects:** every guarded send registers its wrapped `fetch` via `bridge.registerKeeperFetch(fn, "guarded_messages")` with a single-use permit, unregistered in `finally` and on `session_shutdown`. Reused or unregistered guarded sends are blocked locally (`0` upstream hits). Redirects are forbidden (`redirect: "error"` plus explicit 3xx blocking) so pin headers never leak.
- **Clean `412` / `400` refusal:** HTTP `412` (`provimux_keeper_pin_refused` — marker/entry/cache/route mismatch, a change of the account's billing since the pinned answer, or gateway restart) and HTTP `400` (malformed pin) are handled as clean non-fatal refusals; `pi-cache-keeper` never downgrades to unpinned `POST /v1/messages`. On `412` during keep-warm, Pi's own idle warmer is kept stopped for that period so Pi does not fall back to `K` either.
- **Native receipt verification:** consumes the terminal `message_stop` `provimux_account` receipt through Pi 1.8's native `onProviderStreamEvent` (no duplicate SSE parser). A missing, malformed, or mismatched receipt stops paid actions for the period without recording a hit.
- **Cross-hook summary veto deduplication:** records each guarded summary attempt by `(session, branch, sourceMessages, instructions)` digest so downstream extension compaction vetoes do not fire duplicate guarded summaries.
- **HTTP Responses warming preserved:** through a gateway that does not pin Responses, eligible Provimux HTTP Responses models continue warming via `bridge.registerKeeperFetch(fn, "unpinned_responses")`, so `pi-provimux` strips sideband receipts without publishing ordinary turn outcomes.

## Guarded OpenAI Responses (`keeper-pin`)

Where `pi-provimux` reports that the gateway pins OpenAI Responses (`getCapabilities().keeperPinFormats` includes `"responses"`, with a `keeperResponsesUrl`), Provimux `openai-responses` refreshes, `/compact` and full summaries, and summaries before expiry use the guarded endpoint **`POST /v1/provimux/keeper/responses`**, with the eligibility, pools, one-shot permit and redirect rules of Claude Messages above:

- **Pin header:** `X-Provimux-Keeper-Pin: <marker>; entry="<entry>"; cache="<ttl>"`, where `cache` is the request's own `prompt_cache_options.ttl` as it leaves (`30m`, `12h`, …), held to the approved quote, and omitted when the request carries none. On pi-provimux's own Codex stream it is always omitted: a Codex login sends no `prompt_cache_options` upstream, so a request that carries one is refused before it leaves. A request the gateway cannot pin (`prompt_cache_retention`, a `previous_response_id`, or `prompt_cache_options` other than a `ttl` alone) is refused before it leaves. `pi-provimux`'s `X-Provimux-Protocol: 3` and Pi's `X-Client-Request-Id` go out unchanged.
- **Registered as `guarded_responses`:** only while the gateway lists Responses (checked again when the permit is registered). `pi-provimux` sends it once (`maxRetries: 0`), strips the `provimux_answered_attempt` receipt and reports it as a `keeper_paid` outcome; the send settles only when that receipt names the pinned account, entry and billing mode. Any other answer stops paid actions for the period, and a summary falls back to Pi.
- **Clean `412` refusal:** sent once, at no cost, never retried or downgraded to `POST /v1/responses`: compacting before expiry is cancelled, `/compact` falls back to Pi, a refresh is taken back and warming ends for the period.
- **A gateway that does not pin Responses** (it lists only Claude Messages, or no format) keeps the unpinned behaviour: refreshes and `/compact` go through `unpinned_responses`, and compacting before expiry stays off.
- **Per-account pins:** each account the route lists carries the gateway's own `keeper_pin` for it (`accounts[].keeperPin`; `[]` where the row names none); a guarded request of either format leaves only when the answering account's list names its format, and an account whose list does not is refused before any send, by name (`not pinned`).

## pi-provimux's own Codex stream (`provimux-codex-responses`)

pi-provimux serves Codex and Gemini accounts through a stream handler of its own, a copy of Pi's `openai-codex-responses` adapter. A refresh, `/compact` or summary before expiry on it leaves **pinned or not at all**:

- **Only where pi-provimux vouches for its stream:** the bridge serving the model, connected and settled, lists the API in `getCapabilities().keeperFetchSupportedApis`, so its handler sends the request through the `fetch` this extension passes. Without that (a gateway rebinding or without protocol 3, a Codex stream that could not send uncompressed, another extension's handler) it is refused as any custom stream handler (`REFUSED.registeredHandler`).
- **Only on an account the gateway pins Responses on:** the gateway must pin Responses (`keeperPinFormats`, `keeperResponsesUrl`) and list the answering account's `keeperPin` with `"responses"` (for example, a Codex login over HTTP). An account it lists with `[]` (Devin, a Gemini relay, a Codex login over WebSockets) is refused before any send; it is never sent unpinned.
- **Over HTTP:** pi-provimux sends a request whose pinned permit it took over HTTP SSE through the `fetch` passed, once, whatever `PROVIMUX_TRANSPORT` says; Codex's own path, `POST /backend-api/codex/responses`, is rewritten to `POST /v1/provimux/keeper/responses` on the same origin with the pin header (no `cache`: Codex's body states no lifetime). The body must leave as plain JSON: a `Content-Encoding` header or a compressed body is refused locally. If pi-provimux does not take the permit, the stream is not called.
- The refresh cap (16 output tokens, Codex's floor), the reuse checks (a refresh or a summary before expiry that reads nothing from the cache) and the receipt checks are those of OpenAI Responses. On an included plan, refreshes are counted against the plan, not in money.

For a native Gemini API key, Keeper previews GenerateContent prices and controls on a single eligible listed account. A paid send requires an ordinary answer confirming that operation on the same account and entry. Provimux must pin Responses to Google’s Gemini API, either at its default endpoint or at `generativelanguage.googleapis.com`. The summary still uses the original Responses prefix and pin. Keeper checks the account and entry again before sending and verifies the GenerateContent receipt. A missing cache lifetime leaves warming and compaction before expiry off. You can still use `/compact` when the price and output limit are known.

For an OpenRouter API key, Provimux `>= 8.1.36-pmx.2` translates the pinned Responses request to Chat Completions. Keeper refreshes and summarizes on a single listed account at `openrouter.ai`, after an ordinary answer confirms Chat Completions on the same account and entry. Refreshes and summaries before expiry are limited to [some models](#openrouter); `/compact` is not. Requests use the model's default cache lifetime, so `long` is sent as `short`. Keeper refuses a request with cache, service tier or routing fields of its own (`prompt_cache_options`, `service_tier`, `provider`, `models` and similar). Summaries keep the session's `tool_choice: "auto"` and effort, because changing either can miss the cached prefix. If the thinking level changed after the last answer, Keeper sends no summary until another answer uses the new level: `/compact` is left to Pi, and compacting before expiry is cancelled.

## Model data (`/api/v3/readings/{provider}`) by where a model is served

`pi-cache-keeper` reads **providers.dev API v3** (`/api/v3/meta` directory + per-provider `/api/v3/readings/{provider}` shards with ETag revalidation). Only provider names are sent — no keys, prompts, model IDs, or session text.

- **Conditional pricing & cache regimes:** resolves size-tiered rates (e.g. OpenAI `<= 272K` vs `> 272K`), scheduled price changes, service tiers, billing regimes (e.g. Claude quota `1h` vs usage credits `5m`), and inherited subscription reference prices (`sub, counted at $…/M`).
- **Conservative multi-entry merge (R8):** when more than one entry can serve a model before an answer resolves it, takes the smallest window, output limit, and lifetime and the dearest whole price.
- **The Provimux gateway's models read the gateway's readings:** paired over `provimux:bridge:v5`, a model of the gateway's reads them through `pi-provimux`, which loads them from its gateway's copy of the dataset (`/v1/provimux/readings/v3/`, saved in `provimux-readings.json`); both extensions read one generation. providers.dev is never asked for them, whether the gateway serves its readings, is down, holds no shard of an entry, holds an older copy, or the bridge is absent or version-mismatched.
- **Pi's own providers' models read providers.dev's:** every other model (an Anthropic key, Z.ai, Vercel…) reads them from providers.dev through this extension's own client, persisted to `<agentDir>/tmp/cache-keeper-readings.json` (mode `0600`) and written into `models.json`, paired or not, whatever the gateway does. The client starts at the first such model: a session of the gateway's models alone asks providers.dev nothing and writes no `cache-keeper-readings.json`.
- **Process-fixed snapshot:** a running Pi process keeps its startup catalog snapshot across `/new`, `/resume`, `/fork`, and `/reload`. An empty catalog is filled once on the first successful fetch; later updates stage to disk for the next Pi start. Automatic refreshes require a UI and stop when `PI_OFFLINE` is set.

## Multi-folder SDK usage

When embedding multiple Pi SDK sessions for different agent folders in the same Node process, use the named factory `createCacheKeeperExtension({ agentDir, instanceScope })` instead of relying on process-wide globals:

```ts
import { createCacheKeeperExtension } from "pi-cache-keeper";

const extA = createCacheKeeperExtension({
  agentDir: "/srv/agents/team-a",
  instanceScope: "team-a",
});
const extB = createCacheKeeperExtension({
  agentDir: "/srv/agents/team-b",
  instanceScope: "team-b",
});
```

Each factory resolves a canonical `(agentDir, instanceScope)` profile under a single scoped global registry (`Symbol.for("pi-cache-keeper.runtime.v3")`), keeping settings, readings snapshots, `cacheRetention` stream options, `provimux:bridge:v5` subscriptions, route provenance, warm-miss counters, and summary veto reservations isolated across folders even on a shared `EventBus`. Because this package ships `.ts` source files directly, Node SDK hosts need a TypeScript-capable loader such as `jiti`, `tsx`, or Bun.

## Troubleshooting

- **Warning `⚠` in the footer or missing countdown:** run `/cache-keeper` for the exact reason, active `providers.dev` entry, and last 12 log entries.
- **Inspect decision logs:**
  ```sh
  jq -c 'select(.event == "compact") | {at, trigger, outcome, reason, cacheRead: .response.usage.cacheRead, piEstimate}' ~/.pi/agent/cache-keeper.jsonl
  ```
  (Rotates to `.jsonl.1` at 5 MB.)
- **Guarded refresh skipped (`412` / `400` / no proven answer, Claude Messages or Responses):** send one normal turn to establish a fresh account binding (for example after a Provimux restart, account switch, a change of the account's billing, or `/tree`). Pooled/multi-model aliases and `unattributed_ordinary` turns are intentionally not pinned.
- **Keep-warm paused after two misses:** footer shows `⚠ keep-warm: Pi's after 2 refreshes without a hit (/cache-keeper-warm)`. Run `/cache-keeper-warm` to re-enable warming.
- **Warming stuck stopped:** `/cache-keeper-stop` stays active per window until that window receives a user message (not a slash command). If `<agentDir>/cache-keeper-stop.json` is unreadable, run `/cache-keeper-stop` again to overwrite it cleanly.
- **Offline or unreachable `providers.dev`:** cached data stays in use; unset `PI_OFFLINE` and run `/cache-keeper-refresh` when back online.
- **Missing footer line in `powerline-footer`:** `powerline-footer` hides `extension_statuses` as a whole on narrow terminals; run `/cache-keeper` for full output.
- **Stale or frozen value in `models.json`:** `pi-cache-keeper` only updates fields recorded in `<agentDir>/cache-keeper-overrides.json` (and adopts leftover `<= 0.12.4` records from `cache-keeper-models.json` once at startup, including for users already on `0.13–0.16` who upgraded from `<= 0.12.4`; adopted overrides update on the next refresh and take effect after restarting Pi). If a field has no ownership record (a manual edit, or a record lost when a `<= 0.11.5` window overwrote state alongside `0.12.x`), delete that field from `<agentDir>/models.json`, run `/cache-keeper-refresh`, and restart Pi so `pi-cache-keeper` writes and tracks the published value again.
- **Unreadable `cache-keeper-overrides.json` (or legacy `cache-keeper-models.json`):** if `<agentDir>/cache-keeper-overrides.json` or a leftover `<agentDir>/cache-keeper-models.json` is corrupt or unreadable, refreshes leave `<agentDir>/models.json` and both override records untouched rather than risking user edits. If only `<agentDir>/cache-keeper-models.json` is unreadable, move just that file away. Otherwise, move `<agentDir>/cache-keeper-overrides.json` away — and move `<agentDir>/cache-keeper-models.json` away too, if it is still present, so a leftover old file cannot re-adopt and overwrite manual values on the next refresh — then delete any frozen fields you want `pi-cache-keeper` to manage again from `<agentDir>/models.json`, run `/cache-keeper-refresh`, and restart Pi.
- **Load order:** load `pi-cache-keeper` last so payload mutations from earlier extensions are preserved in the cached prefix check.

## Documentation

- [docs/keep-warm.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/keep-warm.md) — idle period ownership, refresh budget, guarded `keeper-pin`, `/cache-keeper-stop`, notices, and who warms what
- [docs/keep-warm-coverage.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/keep-warm-coverage.md) — generated coverage sweep for every model in Pi's catalog
- [docs/reference.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/reference.md) — commands, settings, footer, compaction, providers, Provimux bridge v5, v3 readings, measured costs, and limitations
- [docs/maintainers.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/maintainers.md) — module map, architecture invariants, checks, and npm trusted publishing
- [Working-day benchmark](https://providers.dev/benchmarks/working-day/) — full-day scripted runs across models and setups on providers.dev
- [docs/working-day-2026-12-01](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/working-day-2026-12-01/README.md) — raw records from the 9-hour GPT-6.2 Astra benchmark
- [CHANGELOG.md](https://github.com/ngvoicu/pi-cache-keeper/blob/main/CHANGELOG.md) — version history

## Origins & credit

Forked from [pi-cached-compaction](https://github.com/nicobailon/pi-cached-compaction) `0.2.0` by Nico Bailon (MIT), whose commits, release notes, and copyright line remain in this repository and [LICENSE](https://github.com/ngvoicu/pi-cache-keeper/blob/main/LICENSE). This is an independent project not maintained by Nico Bailon.

Website: https://pi-cache-keeper.providers.dev · Consulting: [ngvoicu.dev/consulting](https://ngvoicu.dev/consulting/)
