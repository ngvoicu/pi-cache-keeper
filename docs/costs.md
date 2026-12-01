# What it costs

[pi-cache-keeper](../README.md) · [all docs](README.md)

We measured one real session with pi-cache-keeper 0.11.1 on 2026-11-30: 642k tokens on Opus 5.5, priced at Anthropic's list prices. [Measured by us](live-tests.md#measured-by-us) has the setup, the raw usage and the arithmetic.

| The 642k-token session (`claude-opus-5-5`) | Without pi-cache-keeper | With pi-cache-keeper |
|---|---|---|
| Compacting it | $0.796, Pi's own compaction | **$0.224**, 72% less: 99.7% read from the cache, 19 s before the cache expired |
| The next message after an idle hour | $3.21 with plain Pi (its default 5-minute cache), computed from the measured tokens; or $5.14 if you ask for the 1-hour cache | **$0.53**, the compaction and then the same message: 84% less than plain Pi, 90% less than the 1-hour cache |

- **What Pi's summarizer saw.** Pi's compaction showed its summarizer 21% of the tool output. Of one test run, our summary recorded "438 of 488 pass and 50 fail"; Pi's wrote "about 50 failures".
- **A break.** After an idle hour the cache had expired, and the next message wrote the whole session to the cache again. pi-cache-keeper asks for the 1-hour cache, and that rewrite was measured at $5.14 (641,802 tokens at $8 per million). Plain Pi asks for the 5-minute cache, where the same tokens cost $3.21 at $5 per million; that figure is computed from the measured tokens, and leaves out any refreshes Pi's own idle warming sends in its first 30 minutes. Compacting 19 s before the hour ran out, and then the same message, cost $0.53.
- **The longer cache costs too.** While it is asked for, every cache write in a session costs the 1-hour price on Anthropic ($8 instead of $5 per million on Opus 5.5). `"cacheRetention": "short"` keeps Pi's 5-minute cache.
- **The card.** After that compaction the card compared it with its estimate of Pi's side, 165,903 tokens and $0.745: "70% less". Pi's real compaction of the same session, run on a copy, cost $0.796.
- **One session.** These are one session's numbers, at list prices. On small sessions, and on sessions that mostly read big files, Pi's own compaction is often cheaper: Nico Bailon's runs below include two.

## Why, and when Pi's is cheaper

Pi's compaction keeps the last 20k tokens as they are and sends only what's older, as text with each tool result cut to 2,000 characters, at full price. This extension sends the whole session and pays your provider's cache-read price for the part read from the cache (5% of the input price for Opus 5.5). So on small sessions, and on sessions that mostly read big files, Pi's is often cheaper: it has little to send. Once the older part is most of the session, which is usually the case when auto-compaction fires, reading it at the cache-read price costs less. After a cached summary, the card compares its cost with an estimate for Pi's compaction, so you can see which case you're in. A summary written by the fallback model has no comparison: its card shows its own cost.

The part that isn't cached is the instruction (about 400–600 tokens, depending on the model) plus anything added since the last request. That stays about the same size, so the cached share grows with the session: 99.7% in our 642k run, and in Nico Bailon's tests 83% on a 2k-token session, 95% at 10k and 99% at 44k. For auto-compaction on a 200k model it works out to 99.7%. Auto-compaction can also fire in the middle of a run. Then the latest tool results are new too, but at that size they're still a small share.

## Nico Bailon's runs of pi-cached-compaction

**Whose numbers.** Every number in this section was measured by Nico Bailon for pi-cached-compaction, the extension this one is based on (2026-10-21, Pi 1.3.0): [live-tests.md](live-tests.md#nico-bailons-measurements) has the runs, and the GPT rows of the table below are from [Nico's cost table](https://github.com/nicobailon/pi-cached-compaction/blob/e1e20de0a7e433070414602f1105cdcac258ef4f/README.md#what-it-costs) (his [live tests](https://github.com/nicobailon/pi-cached-compaction/blob/e1e20de0a7e433070414602f1105cdcac258ef4f/docs/live-tests.md)). This extension keeps his method for compacting from the cache.

![This card is drawn from Nico Bailon's recorded run. Its dollar amounts use Anthropic API rates; the original bridge card compared tokens. The footer is a drawn example. The card reads: "07:42:48 /compact: cached, 99% of 667k from cache, 3k out, 29.5s, summary 5791 chars. vs Pi's compaction: 86% less, $0.19 instead of ~$1.4 (it sends ~328k tokens, none from cache). 07:42:48 saved, 666k tokens summarized." The footer below it shows the original's countdown, "⏱ 59m", and "claude-opus-5-5 · high".](../media/card-667k.png)

This card is drawn from Nico Bailon's recorded run of a 667k-token Opus 5.5 session for pi-cached-compaction. Its dollar amounts use Anthropic API rates. The original bridge card compared tokens. The footer is a drawn example. The run: a subagent implementing a GitHub issue over 393 responses, replayed through pi-claude-bridge. Claude Code bills by subscription, so the bridge's own card compares tokens; the dollars here are the same token counts at Anthropic's API prices for Opus 5.5. Two things the card doesn't show:

- **The summary saw the tool output the model saw.** Through the bridge, Claude Code keeps a tool result over about 50 KB as a 2 KB preview, and that preview is what both saw. Pi's compaction would have cut 109 of the session's 521 tool results to 2,000 characters, which drops 61% of the tool output before the model reads it. That output was already in the cache, so reading it is part of the $0.19.
- **The footer counts down to the expensive part.** At this size, letting the cache expire means your next message rewrites all 667k tokens, $5.33, calculated at the 1-hour write price. If Pi is idle, the extension compacts 20 seconds before that.

Measured by Nico Bailon for the original extension, at the prices in Pi's model catalog. The Opus row is the session above, priced at Anthropic's API rates, and its Pi column is the card's estimate. The rest are GPT through opencode-go, where Pi's compaction was run too:

| Session at compaction | Pi's compaction | pi-cached-compaction (Nico's run) |
|---|---|---|
| 667k tokens, a real coding session (`claude-opus-5-5`) | ~328k sent, ~$1.40 (estimated) | 667k sent, 99% cached, $0.19 |
| 50k tokens, many small reads of source files (`gpt-6-luna`) | 26k sent, $0.0032 | 50k sent, 99% cached, $0.0013 |
| 44k tokens, ten whole docs read (`gpt-6-luna`) | 5.9k sent, $0.00090 | 44k sent, 99% cached, $0.00097 |
| 10k tokens, mostly long answers (`gpt-5.6-luna`) | 6.0k sent, $0.00224 | 10k sent, 95% cached, $0.00123 |
| 9k tokens, mostly long answers (`gpt-6-luna`) | 4.9k sent, $0.00087 | 8.8k sent, 94% cached, $0.00050 |
| 2k tokens, a few tool calls (`gpt-6-luna`) | 0.3k sent, $0.00009 | 2.2k sent, 83% cached, $0.00035 |

Where the two cost about the same, the difference is in what the summary was written from: the full tool output instead of 2,000-character excerpts.
