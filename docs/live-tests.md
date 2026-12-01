# Live tests and measurements

The first two sections, [Measured by us](#measured-by-us) and [A measured working day](#a-measured-working-day), are our own runs of pi-cache-keeper. Everything after them is Nico Bailon's.

## Measured by us

One real session, measured on 2026-11-30.

**Setup:**
- `anthropic/claude-opus-5-5` through Pi's own Anthropic provider, signed in with a Claude subscription, thinking high.
- Pi 1.7.0 and pi-cache-keeper 0.11.1, installed from npm (the files are identical to the release commit `a073f98`).
- A separate agent directory, with default settings.
- Pi ran in RPC mode. RPC counts as having a UI, so the extension asked for the 1-hour cache, as it does in an interactive window.
- Prices are Anthropic's list prices for Opus 5.5, per million tokens: $4 input, $8 cache write (1 hour), $5 cache write (5 minutes), $0.20 cache read, $20 output. The subscription itself bills nothing per token.

**The session.** In a scratch clone of this repository, Opus did real work in four prompts:
- audited the docs against the code;
- ran the tests and the typechecker;
- read Pi's compaction code;
- fixed three of its findings, with tests.

That took 48 minutes, 157 responses and 193 tool calls, and ended with 641,775 tokens of context. Pi was then left idle.

**Compaction before expiry.** After 59 min 41 s idle, with 19 s of the cache's hour left, pi-cache-keeper compacted by itself. The summary request took 35.8 s:

| | Tokens | Price | Cost |
|---|---|---|---|
| read from the cache | 640,664 | $0.20/M | $0.12813 |
| written to the cache (1 hour) | 1,781 | $8/M | $0.01425 |
| sent uncached | 4 | $4/M | $0.00002 |
| output | 4,091 | $20/M | $0.08182 |
| **total** | | | **$0.22422** |

640,664 of the 642,449 prompt tokens came from the cache: **99.7%**.

**Pi's own compaction, run for real (the control).** The session file was copied right after the last turn. The copy was opened in a second Pi process with no extensions, where `/compact` ran Pi's own compaction:
- It cut at the same message: the first kept entry was the same.
- The cut fell inside the last turn, so Pi made two requests, the history summary and its split-turn summary. Pi reports their usage summed.
- Pi sends its compaction with no cache, so nothing was read from it or written to it.

| | Tokens | Price | Cost |
|---|---|---|---|
| sent uncached | 158,610 | $4/M | $0.63444 |
| output | 8,089 | $20/M | $0.16178 |
| **total** | | | **$0.79622** |

**Result: $0.224 against $0.796, 72% less** (1 − 0.22422 / 0.79622 = 0.718).

The compaction card estimated Pi's side at 165,903 tokens and $0.745. The input estimate was 4.6% high. Pi's real cost came out higher because the split turn's second summary added output.

**What compacting before expiry saved.** Two ways the next message could go:

| | Requests | Cost |
|---|---|---|
| compact 20 s before expiry (pi-cache-keeper) | the summary request above, $0.22422; the next message on the summary-sized context: 2,332 read at $0.20/M, 36,471 written at $8/M, 4 uncached, 460 out = $0.30145 | **$0.52567** |
| let the cache expire | the next message rewrites the whole session: 641,802 written at $8/M, 0 read, 4 uncached, 172 out | **$5.13787** |

Both were run for real. For the cold case, a second copy of the same session file was opened with pi-cache-keeper and sent the same next message at 14:14. That was more than an hour after the last request that read the old prefix: the compaction at 13:05.

The cold rewrite was written to the 1-hour cache, because pi-cache-keeper asks for it. Plain Pi asks for the 5-minute cache by default, so its rewrite of the same tokens is priced at the 5-minute write price. That one was not run; it is computed from the measured usage:

| The next message after an idle hour | Arithmetic | Cost |
|---|---|---|
| plain Pi, its default 5-minute cache | 641,802 written at $5/M + 4 uncached at $4/M + 172 out at $20/M | **$3.21247** |
| the 1-hour cache (measured above) | 641,802 written at $8/M + 4 uncached at $4/M + 172 out at $20/M | **$5.13787** |
| pi-cache-keeper: compact before expiry, then the message (measured above) | $0.22422 + $0.30145 | **$0.52567** |

**Result: $0.53 instead of $3.21 with plain Pi, 84% less** (1 − 0.52567 / 3.21247 = 0.836), **or instead of $5.14 if you ask for the 1-hour cache, 90% less** (1 − 0.52567 / 5.13787 = 0.898). Plain Pi's figure leaves out any refreshes its own idle warming (`cacheWarming: "idle"`, Pi's default) sends in the first 30 minutes, so with them it would be no lower. The 1-hour cache also costs more for every write during the session ($8 instead of $5 per million), which this comparison of one message doesn't count.

**What each summary read:**
- The summarized part held 174 tool results, 1.13M characters in all. 89 of them ran past 2,000 characters, so Pi's compaction showed its summarizer 235k characters of that output (21%).
- The summaries came out at 10,783 characters (pi-cache-keeper) and 17,210 (Pi, both of its summaries together).

An example of what the cut drops: a 13,137-character test run listed the failing tests first and the totals at character 6,579 (`tests 488`, `pass 438`, `fail 50`).
- Our summary records "438 of 488 pass and 50 fail".
- Pi's summarizer saw only the list's first 2,000 characters. It wrote "about 50 failures", taken from the agent's own remark after the run.

**Raw usage lines** (the provider's answers for the session's own requests, the extension's log line, and Pi's results for the two compactions. The compaction requests don't go through Pi's provider hooks, so for them only Pi's usage, and the extension's, exist):

```text
last turn before the idle hour (Anthropic message usage):
{"input_tokens":2,"cache_creation_input_tokens":16594,"cache_read_input_tokens":624070,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":16594},"output_tokens":1109,"service_tier":"standard"}

pi-cache-keeper's compaction (cache-keeper.jsonl):
{"event":"compact","trigger":"expiry","model":"anthropic/claude-opus-5-5","outcome":"cached","tokensBefore":641775,"lastRequest":{"secondsAgo":3581,"messages":354,"promptTokens":640666,"newMessages":1},"cache":{"lifetimeSeconds":3600,"source":"declared by the model","expiresInSeconds":19},"request":{"thinking":"high","bridgeFork":false,"toolChoiceNone":false,"sharedPrefix":false},"response":{"stopReason":"stop","seconds":35.832,"usage":{"input":4,"cacheRead":640664,"cacheWrite":1781,"output":4091,"cost":0.2242168},"summaryChars":9569},"piEstimate":{"input":165903,"cost":0.745432}}

the same compaction (Pi's compaction_end):
{"tokensBefore":641775,"usage":{"input":4,"output":4091,"cacheRead":640664,"cacheWrite":1781,"cacheWrite1h":1781,"totalTokens":646540,"cost":{"total":0.2242168}}}

Pi's own compaction on the copy (RPC compact):
{"tokensBefore":641775,"usage":{"input":158610,"output":8089,"cacheRead":0,"cacheWrite":0,"cacheWrite1h":0,"reasoning":1316,"totalTokens":166699,"cost":{"input":0.63444,"output":0.16178,"total":0.79622}}}

next message after pi-cache-keeper's compaction (Anthropic message usage):
{"input_tokens":4,"cache_creation_input_tokens":36471,"cache_read_input_tokens":2332,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":36471},"output_tokens":460,"service_tier":"standard"}

the same message on the copy, after the cache expired (Anthropic message usage):
{"input_tokens":4,"cache_creation_input_tokens":641802,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":641802},"output_tokens":172,"service_tier":"standard"}
```

The `summaryChars` in the log (9,569) is the model's text. The 10,783 above is the summary as saved, with the read and modified file lists added.

## A measured working day

**On a 9-hour working day on GPT-6.2 Astra, Pi with pi-cache-keeper (keep-warm set to 4 hours, compaction at 136k tokens) cost $7.39 against $12.74 for plain Pi, 42% less.** The two long breaks make $2.98 of the $5.34 gap: plain Pi paid $3.21 to write its cold context into the cache again after lunch and after a client call, and pi-cache-keeper $0.23, its refreshes included. The rest built up after pi-cache-keeper compacted at 136k (13:36): from then on its main session held 31k–60k tokens, while plain Pi, which never reached its own compaction point, held 139k–164k.

Run on 2026-12-01, 11:00–20:10 EET. The costs are the recorded tokens at OpenAI's list prices, not a bill.

**The day.** The same scripted day in four arms, each in its own clone of the providers.dev site (commit `675db1b`): 51 messages to a main session on GPT-6.2 Astra (real work: a new API filter, tests, docs, a commit message) and 5 to a side session on GPT-6.2 Sol, sent at the same times in every arm, with the breaks between them left idle. The arms that compacted got 4 more questions after their compaction. Pi 1.7.0, thinking medium, the OpenAI API with an API key. A recorder extension inside Pi logged every request's usage; compactions come from Pi's `compaction_end`, refreshes from each extension's log.

**Prices**, per million tokens, up to 272k input:

| Model | Input | Cache read | Cache write (30 min) | Output |
|---|---|---|---|---|
| GPT-6.2 Astra (main) | $8 | $0.40 | $10 | $40 |
| GPT-6.2 Sol (side) | $2 | $0.10 | $2.50 | $10 |

**The arms.**

| Arm | What ran | Settings changed from the defaults |
|---|---|---|
| A | Pi 1.7.0 alone | none |
| N | Pi with pi-cached-compaction 0.2.0 | none |
| K | Pi with pi-cache-keeper 0.11.3 | `keepWarmMinutes: 240` (default `0`, off); `compactAtPercent: 50` (default `90`); `compactAtTokens: 136000` from 13:35 (default `0`, off); `fallbackCompactionModel: "openai/gpt-6-luna"` (default none; never used) |
| KP | Pi with pi-cache-keeper 0.11.3 and pi-provimux 105.0.10, through Provimux 8.1.8-pmx.2 | as K, with `provimux/gpt-6-luna` as the fallback (never used) |

**Why `compactAtTokens: 136000` was set at 13:35.** pi-cache-keeper writes providers.dev's model data into Pi's `models.json` ([K's copy](working-day-2026-12-01/K/models.json)). It gives GPT-6.2 Astra a 922,000-token window, where Pi's own catalog says 272,000. So K's and KP's 50% meant 461k, not the planned 136k (50% of 272k), and both passed 137k without compacting. The cap restored the planned point, and both compacted at their next turn, 13:36. A and N kept Pi's 272k window.

**Totals per arm.**

| | A (Pi alone) | N (pi-cached-compaction) | K (pi-cache-keeper) | KP (pi-cache-keeper through Provimux) |
|---|---|---|---|---|
| the day's total | **$12.74** | **$8.59** (33% less than A) | **$7.39** (42% less) | **$8.91** (30% less) |
| model requests | 152 | 156 | 160 | 161 |
| compactions | none: it never reached Pi's own compaction point (about 256k of 272k) | 1, at 15:14, before the cache expired during lunch: 158,154 read from the cache, 1,397 out, $0.125 | 1, at 13:36, at the 136k cap: 147,117 read from the cache, 1,152 out, $0.112 | 1, at 13:36, at the 136k cap: 147,193 read from the cache, 1,242 out, $0.115 |
| keep-warm refreshes | none | none | 11, $0.148 (main session 6, side session 5), every one a cache hit | none: left to Pi (below) |
| recall, 9 fixed questions | **9/9** | 8/9 | 8/9 | 8/9 |
| recall right after its compaction, 4 questions | – | 3/4 | 3/4 | 3/4 |

**Lunch and the client call.** The first message after each break, and what the arm spent during it:

| | A | N | K | KP |
|---|---|---|---|---|
| lunch (14:44 to 17:00) | cold: wrote 148,576 tokens again, **$1.49** | compacted before expiry ($0.125), then wrote the 30k summary-sized context, $0.31 | 4 refreshes ($0.069), then warm: **$0.026** | cold: wrote 43,732 again, $0.44 |
| client call (18:06 to 19:00) | cold: **$1.72** | cold: $0.46 (its 38k context was under its 140k minimum for compacting before expiry) | 1 refresh of the main session ($0.020) and 2 of the side session ($0.001 each), then warm: **$0.11** | cold: $0.62 |

**Running total** at each point of the day, with the main session's context (the side-session rows show the side session's):

| point (time) | A | N | K | KP |
|---|---|---|---|---|
| end of work 1 (12:09) | $2.78 (120k) | $2.76 (127k) | $2.94 (127k) | $2.79 (125k) |
| coffee 15 min, then a message (12:30) | $2.88 (120k) | $2.87 (127k) | $3.10 (127k) | $2.90 (125k) |
| stand-up ~30 min, then work 2 starts (13:00) | $3.23 (122k) | $3.19 (129k) | $3.47 (129k) | $3.21 (127k) |
| end of work 2 (14:10) | $5.29 (144k) | $5.47 (155k) | $5.39 (35k) | $5.34 (38k) |
| bathroom 7 min, then work 3 (14:22) | $5.64 (146k) | $5.76 (156k) | $5.52 (38k) | $5.48 (40k) |
| end of work 3 (14:44) | $6.16 (148k) | $6.43 (158k) | $5.80 (41k) | $5.70 (43k) |
| lunch 2 h, back (17:00) | $7.66 (148k) | $6.74 (30k) | $5.82 (41k) | $6.15 (43k) |
| lunch recall, 4 questions (17:01) | $7.90 (148k) | $6.87 (31k) | $5.90 (42k) | $6.23 (44k) |
| teammate ~27 min, then work 5 (17:35) | $8.36 (150k) | $7.01 (33k) | $6.08 (44k) | $6.45 (47k) |
| side session (Sol), 3 turns (17:45) | $8.40 (11k) | $7.05 (11k) | $6.12 (11k) | $6.49 (11k) |
| end of work 5 (18:06) | $9.28 (154k) | $7.36 (38k) | $6.47 (48k) | $6.87 (52k) |
| client call ~54 min, back (19:00) | $11.00 (157k) | $7.82 (41k) | $6.58 (52k) | $7.49 (56k) |
| side session: `/compact` (refused), one question (19:11) | $11.03 (12k) | $7.86 (12k) | $6.59 (12k) | $7.53 (12k) |
| end of work 6 (19:28) | $11.96 (162k) | $8.30 (50k) | $7.07 (58k) | $8.04 (64k) |
| end recall, 5 questions, after ~18 min idle (19:50) | $12.30 (162k) | $8.41 (51k) | $7.20 (59k) | $8.71 (64k) |
| wrap-up, end (20:10) | $12.74 (164k) | $8.59 (52k) | $7.39 (60k) | $8.91 (66k) |

The stand-up (about 30 minutes) stayed warm in every arm: OpenAI kept the cache past its 30 minutes. K paid one refresh for it ($0.052, at 12:58) that the others didn't need. Up to its compaction K had spent more than A: $4.75 against $4.44 by 13:36.

**Recall.** The one question an arm got wrong was "what do the OpenAPI texts say this API is not?" (answer: "a quote calculator"). A, which never compacted, quoted it. N, K and KP answered it wrongly after compacting, both times they were asked: N and K said "not an inference API", KP "a record, not a guarantee". Every other answer was right in every arm. The answers are in each arm's `steps.jsonl` (rows with `"recall": true`).

**The KP arm.** Through Provimux, pi-cache-keeper counted down the real 30 minutes, but keep-warm was left to Pi: the extension can't re-send `provimux-codex-responses` requests, and Pi's own warming sent nothing. Its context stayed under 140k, so it didn't compact before expiry either. So KP's cache went cold at lunch ($0.44) and during the client call ($0.62). At 19:50, after about 18 minutes idle, it missed once more: 8,431 of 64,203 tokens read, 55,769 written, $0.56. A, N and K stayed warm over the same 18 minutes. Pi sends no cache option through Provimux.

**What didn't run, and why.**
- **Arm C, the Codex CLI on the same OpenAI key.** OpenAI refused Codex on both keys tried: "This organization cannot be used for Codex usage because it is enrolled in the monthly API Credits benefit with ChatGPT subscriptions." (`codex_byok_restricted_by_api_credit_promo`).
- **The side session's `/compact`** at 19:10, in every arm: "Nothing to compact (session too small)". The 11k-token session lies entirely within the 20k of recent messages Pi keeps. So the fallback model never ran.
- **The 12-hour cache.** Every cache write of the day was on the 30-minute tier (`ttl_12h_tokens` 0 in every answer). pi-cache-keeper sends no 12-hour prefix on the Astra and Sol models (see [Providers](providers.md#providers)); N and K asked for `{"ttl": "30m"}`, A and KP sent no cache option.

**The cards.** K's compaction at 13:36, expanded:

![K's compaction card at 13:36: "compact when full: cached, 99% of 148k from cache, 1k out, 20.6s, summary 4759 chars. vs Pi's compaction: 46% less, $0.11 instead of ~$0.21 (it sends ~20k tokens, none from cache). cache: lifetime 30 min (declared by the model), 30 min left. last request: 5 s ago, 151 messages, 147k prompt tokens, 1 new since. request: thinking medium, tool_choice none. saved, 147k tokens summarized"](working-day-2026-12-01/k-compaction-1336-card.png)

K back from lunch: four refreshes, then the first message on a warm cache:

![Four lines "Cache warmed (pi-cache-keeper, refresh 1 to 4): 99% of 42k from the cache, $0.017", reaching "$0.069 spent, a miss costs $0.40", then the message "Back from lunch. Where were we?" and its five-line answer](working-day-2026-12-01/k-back-from-lunch-card.png)

Both are crops of the transcript, shot later in a Pi that replayed K's saved session and sent nothing.

**Raw records:** [`working-day-2026-12-01/`](working-day-2026-12-01/). Each arm's `steps.jsonl` (every message, its usage, cost and answer), `main-recorder.jsonl` and `side-recorder.jsonl` (each request's cache fields and OpenAI's usage), `settings.json` (K's and KP's as they stood after 13:35), and the extension's log (`cache-keeper.jsonl`, `cached-compaction.jsonl`). Beside them: `timeline.md` (running totals, first-message costs and times, every idle-time event), `report.md`, `report.json` and `versions.json`.

## Nico Bailon's measurements

Nico Bailon ran the measurements below for pi-cached-compaction. The final two items under “Not yet tested live” describe checks for pi-cache-keeper. Run on 2026-10-21 with Pi 1.3.0 in RPC mode, with a logger recording each request's cache fields and the cache usage the provider reported.

## Compaction across models

Unless noted, a run makes three tool-using turns (read, edit, bash), runs `/compact`, makes one more edit, and runs `/compact` again. The percentage is the share of the summary request's prompt read from the cache. In these small sessions the summary instruction keeps it in the 80s: the summary request read everything the previous turn had sent except its last 3 tokens. The instruction was about 350 tokens in these runs. Since its wording changed (see [Where the summary stops](#where-the-summary-stops)) it measures about 415 tokens on `gpt-6-luna` and 610 on `claude-haiku-5-5`.

| Model | API | Two compactions |
|---|---|---|
| `pi-claude/claude-opus-5-5` | Claude Code (bridge) | 96%, 96%; 99%, 99% with a full set of other extensions |
| `pi-claude/claude-sonnet-5-5` | Claude Code (bridge) | 96%, 96% |
| `opencode-go/claude-haiku-5-5` | Anthropic Messages | 86%, 87% |
| `opencode-go/gpt-6-luna` | OpenAI Responses | 83–84%, 85–86% |
| `opencode-go/gpt-5.6-luna` | OpenAI Responses | 83–84%, 84–86% |
| `opencode-go/grok-4.7` | OpenAI Responses | 90%, 90% |
| `opencode-go/kimi-k2.7-code` | OpenAI Chat Completions | 79%, 86% |

`deepseek-v4.1-flash` and `muse-spark-1.3-contributor` didn't run: opencode-go rejects them until the workspace allows Global regions and endpoints that train on request data. With every turn failing, the extension handed compaction to Pi's, which failed the same way.

Every run that used tools left the edited file correct.

## Pi's side of the card

The card's comparison needs what Pi's compaction would have sent, without running it. The extension serializes the summarized messages with Pi's own `serializeConversation` (tool output cut to 2,000 characters, thinking left out), adds the previous summary, Pi's prompts, and the second request Pi makes for a split turn, and converts characters to tokens.

Pi's usual rule of 4 characters per token was off by a third either way: +28% on GPT prose, −34% on Claude reading code. So the extension scales it by how the provider counted the summary request itself, which holds the same conversation: the provider's prompt tokens against Pi's estimate for those messages.

To check it, each run built a session with the extension, saved a copy, and ran `/compact` on the cached path. Then the copy was resumed without the extension, so Pi's own compaction ran on the same messages, and its reported input was compared with the estimate.

| Session | Model | Kept window | Estimate | Pi's compaction sent | Error | Pi's 4-chars rule alone |
|---|---|---|---|---|---|---|
| three whole files read | `gpt-6-luna` | 1.5k | 1,908 | 1,852 | +3.0% | +6.8% |
| three 400-word answers | `gpt-6-luna` | 1.5k | 1,084 | 1,058 | +2.5% | +28% |
| three whole files read | `claude-haiku-5-5` | 1.5k | 3,247 | 3,127 | +3.8% | −34% |
| three 400-word answers | `claude-haiku-5-5` | 1.5k | 1,812 | 1,633 | +11% | −21% |
| 31k: whole docs and long answers | `gpt-6-luna` | 20k | 1,851 | 1,651 | +12% | |
| 50k: whole docs and long answers | `claude-haiku-5-5` | 20k | 2,973 | 2,698 | +10% | |
| 50k: many small reads of source files | `gpt-6-luna` | 20k | 27,463 | 26,358 | +4.2% | |

The estimate always came out a little high, so the card's saving reads a few points better than the real one: 62% on the last run, where the real costs ($0.0013 against $0.0032) give 58%. On the two sessions that read whole docs, Pi's compaction was the cheaper one ($0.00042 against $0.00075 on GPT, $0.00097 against $0.0011 on Haiku), because cutting each result to 2,000 characters left it little to send. The cards said so.

Sessions with a lot of thinking read higher. Claude keeps earlier thinking in its context at full length, while Pi stores only the shorter summary of it and leaves thinking out of its compaction. On one 500k-token Opus session at xhigh thinking, taking the reported reasoning tokens out would have lowered the scaling from 1.81 to 1.63, so the estimate there reads about 10% higher on top of the usual error.

## Where the summary stops

Pi keeps the newest messages as they are, and the summary has to stop where they begin. To test that, `keepRecentTokens` was set to 100 so Pi's cut falls inside a two-turn session: usually on the `cat notes.txt` call in the middle of the first turn. A run counts as a leak when the summary's Done list reports a tool call from the kept messages.

| Model | Earlier wording | Current wording |
|---|---|---|
| `opencode-go/claude-haiku-5-5` | 6 of 6 leaked | 0 of 6 |
| `opencode-go/gpt-6-luna` | 2 of 3 leaked | 0 of 6 |

The earlier wording quoted the first kept message and said to summarize only what came before it. The models often summarized the whole conversation anyway. The current wording also says how many messages are kept, tells the model to treat the conversation as ending before the quoted message, and repeats the stop point at the end. With it, the kept work shows up under Next Steps, as not yet done, or not at all.

## Claude through opencode-go

`claude-haiku-5-5` is the only Claude model on opencode-go. It uses Anthropic's Messages API, and opencode-go requires an `x-opencode-session` header, which Pi fills with the session id. The summary request uses the same session id, so it's routed like the agent's own requests.

- opencode-go honors the 1-hour cache and reports it: every write came back as `ephemeral_1h_input_tokens`. The countdown showed `⏱ 60m`, "reported by the provider".
- The 1-hour lifetime holds. Two 24k-token prefixes were written side by side, one with a 1-hour TTL and one with 5 minutes. After 6.7 idle minutes the 1-hour one was read in full from the cache, and the 5-minute one had expired and was written again. These were direct API requests.
- Two compactions of a 3k-token session took the cached path: 3,088 of 3,634 prompt tokens from the cache (85%), then 3,461 of 4,034 (86%).
- This run also found the second summary listing `<modified-files>` twice. The model had copied the block from the first summary. File lists in the model's text are now replaced by the merged ones.

## GPT through opencode-go

`gpt-6-luna` / `gpt-5.6-luna`:

| Scenario | Result |
|---|---|
| Thinking off, high, or xhigh; long or short retention | all cached, 83–86% |
| 44k-token session (ten docs read) | 99% / 99% |
| Same with a full set of other extensions loaded (62k tokens) | 99% / 99% |
| Automatic compaction, triggered three times mid-run | 77, 82, 80% / 80, 81, 85% |
| Idle 12, 17, or 24 minutes, then `/compact` | 83–84% every time |
| Idle 32 or 62 minutes, long or short retention | 0%: the cache had expired |
| Declared 75 s lifetime, `compactBeforeExpiry` on | compacted 20 s before expiry, 83% / 84% |
| Declared 75 s lifetime, `/compact` after 2 idle minutes | skipped (cache expired), Pi's compaction ran |
| Thinking level changed before `/compact` | skipped (`request field "reasoning" differs`), Pi's compaction ran |
| Model switched before `/compact` | skipped (nothing sent to this model yet), Pi's compaction ran |
| An extension message arrived while idle, then `/compact` | cached, 1,510 of 1,513 from the cache |
| `tool_choice: "none"` on the summary request | 72 fewer tokens read from the cache, every time |
| Second session in the same project, first request (flag on) | 1,261 of 1,264 cached; none with Pi's per-session key |
| 12-hour entry, idle 40 minutes (direct API requests) | still cached, both as a breakpoint on the system prompt and as the request's lifetime; a 30-minute entry beside it had expired |
| Tools, then `/compact` twice, with the flag (12h prefix, shared key: these Luna requests start with the system prompt) | 83, 85% / 84, 86%; countdown `⏱ 29m` |
| Pi's own compaction with the flag | 0 tokens written to the cache, where it used to write its whole prompt at 1.25× |

The flag is `supportsExplicitPromptCacheMode` (see [Providers](providers.md#providers), opencode-go).

## `tool_choice`

OpenAI's guide recommends `tool_choice: "none"` to stop tool calls without changing the cached prefix. Measured on GPT through opencode-go, it isn't quite free: the summary request read exactly 72 fewer tokens from the cache every time, at any session size. On Grok through opencode-go it cut the cache off after the tool definitions (62–69% instead of 90%). That's why the extension only sets it on the `openai` provider. No model called a tool in any test.

## Cache tiers through Claude Code

A cache can't move up a tier cheaply, which is why the retention is chosen once per session:

```
 5m entry, then a 1h request   → full rewrite at 2×       (42,132 tokens written)
 1h entry, then a 5m request   → read as normal           (53,459 read, 67 written)
 idle 8 min on 5m              → expired, rewrite         (39,707 written)
 idle 8 min on 1h              → still warm
```

So "5 minutes while working, 1 hour when idle" costs more than choosing 1 hour from the start. With the 1-hour cache, Pi's own cache warmer rarely fires, which is fine: it stops after 30 idle minutes, before a 1-hour cache needs a refresh.

## pi-claude-bridge

On `pi-claude/claude-haiku-4-5` after three turns: 10,793 of 11,437 prompt tokens came from the cache, the main Claude Code transcript was unchanged, and the copy was deleted. Claude Code reports a 1-hour cache on a subscription, so the countdown showed `⏱ 59m`.

## Opus 5.5 at 667k (the README's card)

I copied a real session, an Opus 5.5 subagent implementing a GitHub issue (393 responses, 521 tool results), and opened it with pi-claude-bridge and this extension in a separate agent directory. One short turn put the conversation in Claude Code's cache (666,303 tokens written; the session had reported 767k when it ran), then `/compact` ran:

- 665,973 of 667,091 prompt tokens came from the cache, 2,598 tokens out, 29.5 s.
- Pi's compaction would have sent about 328k tokens (the card's estimate).
- At Anthropic's API prices for `claude-opus-5-5` ($4/M input, $20/M output, $0.20/M cache reads, cache writes at the 1-hour rate of 2× input), that's $0.19 against about $1.40, 86% less. The bridge prices the model at $0, so these dollars come from running the logged token counts through Pi's `calculateCost`.
- 109 of the 521 tool results were over 2,000 characters. Pi's serializer would have dropped 557,845 of their 918,846 characters (61%).
- Had the cache expired instead, the next message would have written all 666k tokens again: $5.33 at the 1-hour rate.

For comparison I also built an 895k-token session out of nothing but whole-file reads. There Pi's compaction would send only about 53k tokens, since it cuts every read to 2,000 characters, so the cached path was just 12% cheaper ($0.22 against about $0.25). That's the worst case the README describes.

That run also showed Claude Code's own limit: it keeps a tool result over about 50 KB as a file and puts a 2 KB preview in the conversation. Through the bridge, the summary sees what the live model saw, previews included.

## How much tool output Pi's compaction shows

Pi's serializer keeps the first 2,000 characters of each tool result (`truncateForSummary` in Pi's compaction utils). I counted what that leaves in every session of mine that passed 700k tokens, all Opus 5.5 subagent runs doing real issue work:

| Peak context | Tool results | Over 2,000 chars | Tool output | Pi's compaction shows |
|---|---|---|---|---|
| 814k | 1,879 | 272 | 2.09M chars | 52% |
| 799k | 1,120 | 128 | 1.09M chars | 44% |
| 799k | 1,353 | 193 | 1.62M chars | 57% |
| 798k | 561 | 164 | 1.40M chars | 37% |
| 791k | 865 | 148 | 1.46M chars | 38% |
| 768k | 479 | 74 | 0.61M chars | 50% |
| 767k | 521 | 109 | 0.92M chars | 39% |
| 756k | 555 | 101 | 0.90M chars | 41% |
| 748k | 501 | 95 | 0.97M chars | 35% |
| 747k | 491 | 94 | 0.72M chars | 46% |
| 719k | 439 | 86 | 0.66M chars | 46% |

Only 11–29% of the results run past 2,000 characters, but they hold most of the output, so 300k to 1M characters per session never reach the summarizer. This counts the whole session; Pi keeps its most recent 20k tokens out of the summary, so the summarized part loses slightly less.

## Mid-run compaction and large tool results

`pi-claude/claude-opus-5-5` at thinking high with Claude Code 2.1.308, in a separate agent directory. The mid-run test sets the threshold about 40k tokens in and has the model read files one per response:

| Test | Bridge `c459fde` | Bridge `c015275` |
|---|---|---|
| One read of a 108 KB file, two short turns, then `/compact` | copied 9/9 messages, 4,236 of 4,971 from the cache (85%) | copied 9/9, 4,157 of 4,804 (87%) |
| Auto-compaction mid-run, first | nothing to copy yet, 1,960 of 45,695 (4%) | copied 8/10 from the running query, 39,329 of 51,491 (76%) |
| The same run's second auto-compaction | copied 4 of 10, 1,960 of 50,155 (4%) | copied 8/10, 38,840 of 51,231 (76%) |

- Claude Code still keeps the 108 KB read as a file with a 2 KB preview, so that's what the summary sees.
- On `c459fde` a mid-run fork read only the tool definitions (1,960 tokens), even for the messages the bridge copied. My two real auto-compactions that day (507k and 529k) were both mid-run and read 3,117. The fork sent a different system prompt from the live query's, a restart after a mid-run compaction ended the copied prefix early, and a fork during the session's first query had nothing to copy. pi-claude-bridge `c015275` fixed all three: each fork now reads everything the previous request had cached (39,331 and 38,842).
- The same mid-run test on direct providers, through opencode-go, also read everything the previous request had cached. Claude Haiku 5.5 read 39,647 of 51,776 (77%) and 38,663 of 51,021 (76%) against previous requests of 39,649 and 38,665. GPT-6 Luna read 36,140 of 43,663 (83%) against 36,143. The rest is the tool result that had just come back plus the instruction, about 12k tokens, a small share at real session sizes.

## Not yet tested live

- The `openai` provider (no API credits). GPT-6 models there carry the reasoning effort as a trailing `configuration_update` item after the cache breakpoint, which the prefix check treats like Anthropic's trailing effort message. That path is checked against Pi's own OpenAI serializer for `gpt-6.1-sol` and `gpt-5.5`.
- `openai-codex` (ChatGPT sign-in).
- Kimi K3 on `moonshotai` and `moonshotai-cn`. Its 1-hour cache option and countdown are covered by unit tests only.
- `/cache-keeper-stop` across two real windows. Steps: two Pi windows on a cheap model with keep-warm on, a message in each; `/cache-keeper-stop` in one; both footers say `warming stopped until your next message` (the other within a second); `/session` in the other shows Pi's warming stopped by an extension once it has asked; a message in either brings its keep-warm line back there only. Covered by the flow and session tests with Pi's own `CacheWarmer` and extension runner.
- A refresh's saved line drawn in the interactive transcript, and again after `/reload`. Covered against Pi 1.6.0's code: `pi.appendEntry` with a registered entry renderer, the path Pi's own `cache_warm` usage entries take from idle.
