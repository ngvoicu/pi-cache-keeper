# pi-cache-keeper

**Cheaper, better compaction for [Pi](https://pi.dev).** When a session gets long, Pi compacts it: it replaces the older messages with a summary. Pi's own compaction sends those old messages again at full price, and cuts every tool result to its first 2,000 characters. pi-cache-keeper writes the summary from the prompt cache your session already built. About 99% of it is read at a tenth of the input price, and the summary sees all the tool output.

![A sample session, drawn for this README. The compaction card reads "cached compaction (ctrl+o for details). 15:05:52 compact when full: cached, 99% of 904k from cache, 5k out, 41.6s, summary 9840 chars. vs Pi's compaction: 75% less, $0.59 instead of ~$2.4 (it sends ~451k tokens, none from cache). 15:06:34 saved, 903k tokens summarized." Below the editor, Pi's footer ends with "cache warm · 59m left · long 1h (in use) · short 5m · sent 1h · sub, counted at $4/$20 per M".](https://raw.githubusercontent.com/ngvoicu/pi-cache-keeper/main/media/overview.png)

*A sample session, drawn for this README ([`media/figures.html`](https://github.com/ngvoicu/pi-cache-keeper/blob/main/media/figures.html)); its figures are not a measurement. The measured numbers are in [What it costs](#what-it-costs).*

## Install

```bash
pi install npm:pi-cache-keeper
```

Then run `/reload` in Pi (Pi loads extensions only at startup or on `/reload`). It needs Pi 1.6.0 or newer. It works as soon as it loads. The two extras marked *off* below wait until you turn them on.

## What you get

- **Cheaper compaction on big sessions.** A 667k-token session compacted for $0.19 instead of about $1.40 ([measured by Nico Bailon](#what-it-costs)). *See it:* the card under each summary compares the cost with Pi's compaction.
- **Better summaries.** The model reads every tool result in full. So it sees the end of the file, and the failing tests at the bottom of the log. *See it:* expand the card with ctrl+o.
- **Compaction in time.** It compacts at 90% of the model's window, or at a token cap you set, while a summary still fits. *See it:* `/cache-keeper`.
- **No full-price restart after a break.** The provider keeps your conversation in its cache for a while (5 minutes to an hour). When you step away from a big session, it compacts just before the cache expires. Your next message then pays for a short summary, not the whole session. *See it:* the footer, `cache warm · 59m left`.
- **A cheaper model when the cache can't be used** *(off)*. You pick one model: a cheaper one, or one on a login with spare quota. It writes the summary when the cache has expired, when your session's model is out of quota, or when the conversation no longer fits that model. Your session keeps its own model. *See it:* the card names the model.
- **The cache kept warm through a break** *(off)*. It stops by itself once that has cost as much as one cache miss. `/cache-keeper-stop` ends it in every Pi window. *See it:* the footer, e.g. `keep-warm 2h until 16:40, $0.36 spent of $2.07`.
- **It knows your model.** It fills in what Pi lacks: cache lifetimes, the real input window and prices, from [providers.dev](https://providers.dev). That is public data. No key is needed, and nothing about your sessions is sent. *See it:* the footer, e.g. `long 1h (in use) · api $3/$15 per M`.
- **Settings per session.** One session can compact earlier, or stay warm longer, than the others.

On small sessions Pi's own compaction is often cheaper. The card shows both prices every time. When the cache can't be used, Pi's own compaction runs as before, so nothing is lost.

## What it costs

| Session at compaction | Pi's compaction | pi-cache-keeper |
|---|---|---|
| 667k tokens, a real coding session (`claude-opus-5-5`) | ~328k tokens sent, ~$1.40 | 667k sent, 99% from the cache, $0.19 |
| 44k tokens, ten whole docs read (`gpt-6-luna`) | 5.9k sent, $0.00090 | 44k sent, 99% from the cache, $0.00097 |
| 2k tokens, a few tool calls (`gpt-6-luna`) | 0.3k sent, $0.00009 | 2.2k sent, 83% from the cache, $0.00035 |

- **Whose numbers.** Nico Bailon measured all of these for pi-cached-compaction, on 2026-10-21 with Pi 1.3.0 ([live tests](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/live-tests.md)). This extension keeps his method. In the 667k row, Pi's side is the card's estimate. In his tests that estimate was 2–12% high, so the card slightly overstates the saving.
- **What the summary sees.** In that 667k session, Pi's compaction would have cut 109 of 521 tool results, and dropped 61% of the tool output. In 11 sessions over 700k tokens, it would have shown the summarizer only 35–57% of the tool output (Nico Bailon's count).
- **A break.** Letting that 667k cache expire means the next message writes it all again: $5.33 at the 1-hour rate (his arithmetic).
- **Small sessions.** On small sessions, and on sessions that mostly read big files, Pi's compaction is often cheaper: it has little to send.

More rows and the reasons: [What it costs](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/costs.md).

## Added to pi-cached-compaction

pi-cache-keeper is based on [pi-cached-compaction](https://github.com/nicobailon/pi-cached-compaction) by Nico Bailon (MIT), from its 0.2.0 release. These parts are his work, kept here: compaction from the warm cache (with its byte-for-byte check), the summary that stops at the first kept message, the compaction card, the cache countdown, compacting before the cache expires, the longer cache, pi-claude-bridge support and the log. What this fork adds or changes:

| | pi-cached-compaction 0.2.0 | pi-cache-keeper |
|---|---|---|
| Compacting when the context is full, or at a token cap | no | yes (`compactAtPercent`, `compactAtTokens`) |
| Summary length | at most 80% of Pi's `reserveTokens` (about 13k tokens) | up to the model's output limit, fitted to the window |
| A cheaper model when the cache can't be used | no | yes (`fallbackCompactionModel`), also when your model is out of quota or too small |
| Keeping the cache warm while you are away, within one cache miss | no | yes (`keepWarmMinutes`) |
| Stopping all warming in every window | no | `/cache-keeper-stop` |
| Warming a model again after two misses | no | `/cache-keeper-warm` |
| Settings | 3 keys, in JSON | 8 keys, a menu (`/cache-keeper-settings`), and per-session values |
| Model data (cache lifetimes, windows, prices) | no | from providers.dev, `/cache-keeper-refresh` |
| A countdown where Pi declares no cache lifetime (`openai-codex` and others) | no | yes, with providers.dev's lifetime |
| Compacting before expiry while Pi is busy | one try | tried again every second, with a last check just before sending |
| The footer | `⏱ 59m` | `cache warm · 59m left`, `cache cold · next message full price`, the lifetimes, the price and warnings, fitted to the width |
| Status command | `/cached-compaction` | `/cache-keeper`, with the settings, keep-warm and model data |
| Proxies (Provimux, CLIProxyAPI) | no | what answered, with its price and cache lifetimes ([Through a proxy](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/proxies.md)) |
| `cache-flag` for GPT on opencode-go | `/cached-compaction cache-flag` | removed: set the flag by hand in `models.json` ([Providers](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/providers.md)) |

The [CHANGELOG](https://github.com/ngvoicu/pi-cache-keeper/blob/main/CHANGELOG.md) has each version.

## Commands

| Command | What it does |
|---|---|
| `/cache-keeper` | Shows the cache's time left, whether the next compaction can read the cache, the settings, the model data and this session's latest log entries. |
| `/cache-keeper-settings` | Opens a menu of the settings, for this session or for all sessions. |
| `/cache-keeper-refresh` | Fetches the model data from providers.dev again, now. |
| `/cache-keeper-stop` | Stops cache warming in every open Pi window until your next message there. Use it before a long break. |
| `/cache-keeper-warm` | Lets the extension warm a model again after two refreshes in a row missed the cache. |

Pi's own `/compact` goes through the extension too. Each command, with its output: [Commands](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/commands.md).

## Settings

Change them with `/cache-keeper-settings`, or under `cacheKeeper` in `~/.pi/agent/settings.json`. A setting marked "per session" can also be set for one session only.

| Setting | Default | Per session | What it does |
|---|---|---|---|
| `compactAtPercent` | `90` | yes | Compact once the context fills this share of the window. `0` is off. |
| `compactAtTokens` | `0` (off) | yes | Also compact once the context holds this many tokens, on any model. |
| `fallbackCompactionModel` | `""` (off) | yes | The model (`"provider/modelId"`) that writes the summary when the cache can't be used. |
| `compactBeforeExpiry` | `true` | yes | Compact 20 s before the cache expires, when Pi is idle. |
| `minContextTokens` | `140000` | yes | Compact before expiry only from this many tokens. |
| `keepWarmMinutes` | `0` (off) | yes | Keep the cache warm up to this many minutes after Pi goes idle. |
| `cacheRetention` | `"long"` | no | Ask for the longer cache (1 hour on Anthropic, where a write costs 2× the input price, not 1.25×). `"short"` keeps Pi's. |
| `modelData` | `true` | no | Read model data from providers.dev into Pi's `models.json`. |

Both layers, and a list of common tasks: [Settings](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/settings.md).

## Providers

| Provider | Compaction from the cache | Countdown, compact before expiry | Longer cache |
|---|---|---|---|
| Anthropic API, Claude on opencode-go | yes | yes, 1 hour | 1 hour instead of 5 minutes |
| Claude through pi-claude-bridge | yes, on a copy of the Claude Code conversation | yes, 1 hour | Claude Code decides |
| GPT-5.6+ on `openai` | yes, not tested live yet | yes, 30 minutes | a 12-hour shared system prompt |
| GPT-5.6+ on opencode-go | yes | after a flag in `models.json` | after the flag |
| Kimi K3 on `moonshotai`, `moonshotai-cn` | yes, not tested live yet | yes, 5 minutes or 1 hour | 1 hour instead of 5 minutes |
| `openai-codex` (ChatGPT sign-in) | yes, not tested live yet | with providers.dev's lifetime | no |
| Other Responses and Chat Completions APIs | yes | with a lifetime from providers.dev, or your own | the provider's own |
| Google and others | no: Pi's compaction runs | no | no |

Details, and the opencode-go flag: [Providers](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/providers.md).

**Using a proxy** such as Provimux or CLIProxyAPI? The footer can say which account really answered, with its price and cache lifetimes: [Through a proxy](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/proxies.md).

## Documentation

- [Commands](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/commands.md): each command, its output, and what it changes.
- [The footer](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/footer.md): every part of the footer line.
- [Settings](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/settings.md): both layers, and common tasks.
- [Compaction](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/compaction.md): from the cache, the card and the log, when full, before expiry, and how it works.
- [Compacting with another model](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/fallback-model.md): the fallback model, and where your conversation goes.
- [Keeping the cache warm](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/keep-warm.md): the budget, who warms what, and stopping it.
- [Model data from providers.dev](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/model-data.md): what is fetched and written, and privacy.
- [Through a proxy](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/proxies.md): the `model-upstreams` events, and Provimux.
- [Providers](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/providers.md) · [What it costs](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/costs.md) · [Limitations](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/limitations.md)
- [Live tests](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/live-tests.md): Nico Bailon's runs behind the numbers.
- [Keep-warm coverage](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/keep-warm-coverage.md), [stopping warming](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/stop-warming.md) (design), [publishing](https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/publishing.md).

## Origins and credit

pi-cache-keeper is based on [pi-cached-compaction](https://github.com/nicobailon/pi-cached-compaction) by Nico Bailon, released under the MIT licence, starting from its 0.2.0 release. Compaction from the warm cache, the compaction card, the cache countdown, compacting before the cache expires and the longer cache are his work, and his commits are kept in this repository's history. His releases are kept in the [CHANGELOG](https://github.com/ngvoicu/pi-cache-keeper/blob/main/CHANGELOG.md) as he wrote them, and the [LICENSE](https://github.com/ngvoicu/pi-cache-keeper/blob/main/LICENSE) carries his copyright line beside this project's. This is a separate project; it is not maintained by Nico Bailon.

Nico Bailon's 78-second explainer of the original extension (it uses the old name): https://github.com/user-attachments/assets/04cec926-4eaa-411b-ad1c-33aba6109323

Website: https://pi-cache-keeper.providers.dev
