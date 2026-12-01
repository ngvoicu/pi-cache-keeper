# Compaction

[pi-cache-keeper](../README.md) · [all docs](README.md)

**Words used here.** *Compaction*: Pi replaces the older part of a session with a summary, so the session fits the model's window again. *The cached path*: this extension's way of writing that summary: it re-sends the conversation exactly as it was, plus one instruction, so the provider reads nearly all of it from the prompt cache. *Pi's compaction*: Pi's own way, which runs whenever the cached path can't be used. *Expiry*: the moment the provider drops the cached conversation; after it, the next message pays full price to write it again.

## Compacting from the cache

Pi's compaction swaps the system prompt, drops the tools, and flattens the messages into text. None of that matches what the provider has cached, so every token of the summary request is billed at full price.

It also cuts every tool result down to its first 2,000 characters, and the bigger the session, the more that throws away. Long sessions do their work in long outputs: whole files, test runs, build logs. The summarizer sees only the start of each one, so it misses the bottom of the file and the failures listed at the end of the test run. In eleven sessions that passed 700k tokens, measured by Nico Bailon for pi-cached-compaction ([live-tests.md](live-tests.md)), Pi's compaction would have shown it 35–57% of the tool output, leaving out 300k to 1M characters per session.

![One 40 KB test run, as the summarizer sees it. Pi's compaction shows it the first 2,000 characters, and the failures are down at the end. pi-cache-keeper shows all of it, read from the cache.](../media/test-run.png)

This extension keeps the system prompt, the tools, and the messages as they are, and appends one instruction instead, as the next turn of the same conversation:

![What each compaction sends. Pi's compaction: a summarizer prompt, then the older messages as text with tool output cut; nothing from cache. pi-cache-keeper: the tools, the system prompt and messages 1 to N, the same bytes as your last turn, plus a new "summarize this" instruction; the image labels it "about 99% from cache", the share in Nico Bailon's large runs.](../media/what-it-sends.png)

The provider reads what it still has cached at its cache-read price, and the model writing the summary sees the text present in the conversation, tool output included. How much is read from the cache varies: Nico Bailon's large runs read 99%, and a compaction in the middle of a run through pi-claude-bridge read 76% ([live tests](live-tests.md#mid-run-compaction-and-large-tool-results)). And the conversation holds what the model saw: through the bridge, Claude Code kept a 108 KB file read as a 2 KB preview, so the summary saw the preview. The result looks like Pi's: its checkpoint format, its window of recent messages kept as they are, and the read and modified file lists carried forward.

| | Pi's compaction | pi-cache-keeper |
|---|---|---|
| What it sends | the older messages as text, under its own system prompt | your conversation as it is, plus one instruction |
| Prompt cache | not used | most of the request read from it (76% to 99% in Nico Bailon's runs) |
| Tool output the summary sees | the first 2,000 characters of each result | the text present in the conversation, read from the cache |
| Cost | full price, for the older messages only | the cache-read price for nearly the whole session: less once there's a lot to summarize, more on small sessions ([numbers](costs.md#what-it-costs)) |
| After a long break | your next message rewrites the whole expired cache | it compacts just before the cache expires, so there's much less to rewrite |
| Cache lifetime | Pi's default (5 minutes on Anthropic) | 1 hour in interactive sessions, which Anthropic bills at 2× per write instead of 1.25× ([why](#compacting-before-the-cache-expires)) |
| What you see | the summary | the summary, a card comparing the cost with Pi's compaction, and a cache countdown in the footer |

Before sending, the extension checks that the request repeats your last one byte for byte up to the new part. When it can't prove that, Pi's own compaction runs as usual, or the [fallback compaction model](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used) where you picked one. (Claude through pi-claude-bridge can't be checked at its send, so this extension sends no summary there; see [Providers](providers.md#providers).) [How it works](#how-it-works) has the details.

## The compaction card and the log

**The card** appears under the summary after each compaction (see the figure at the top). It's shown to you only, never sent to the model, and stays in the session after a resume. For a compaction read from the cache, its second line compares it with what Pi's would have cost for the same messages: green when this one cost at least 5% less, amber when it cost at least 5% more, and "about the same" in between. Models with no price, like Claude Code's subscription models through pi-claude-bridge, get the comparison in tokens not read from the cache instead of dollars. The comparison is for cached compactions only: a summary by the [fallback compaction model](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used) shows that model's own recorded cost, with no comparison.

**Pi's side is an estimate,** since Pi's compaction never runs. The extension serializes the messages exactly as Pi's compaction would, then counts tokens at the rate the provider counted for this summary request, so it follows each model's tokenizer. In Nico Bailon's tests for pi-cached-compaction ([live-tests.md](live-tests.md)) it came within 2–12% of what Pi's compaction actually sent, always a little high, so the card slightly overstates the saving.

**When the cache can't be used,** the card says why and what Pi's compaction did instead. Expand it with ctrl+o to see what the decision rested on:

![The expanded card: "13:48:54 /compact: Pi's compaction, request field "reasoning" differs. cache: lifetime 30 min (OpenAI's minimum), 30 min left. last request: 4 s ago, 20 messages, 2k prompt tokens, 1 new since. request: thinking low, shared 12h prefix. last request had: {"effort":"high","summary":"auto"}. summary request had: {"effort":"low","summary":"auto"}. 13:48:59 Pi's compaction saved: 0% of 923 from cache, 384 out, $0.0003, summary 1243 chars. log: ~/.pi/agent/cache-keeper.jsonl"](../media/card-fallback.png)

**When the picked model wrote the summary** ([Compacting with another model when the cache can't be used](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used)), the card's header reads `fallback model compaction`, and the line is not in the warning colour: nothing went wrong.

```text
13:48:54 /compact: summary by google/gemini-2.5-flash, the prompt cache has expired: 148k in, 3k out, $0.052, 12.3s, summary 5120 chars
13:48:54   saved, 412k tokens summarized
```

The line names the model, why the cached path couldn't write the summary, and what the requests cost as they recorded it: the dollars where a cost was recorded, `on a subscription` where none was and the model is reached through a subscription login, `no price` otherwise. There is no comparison with your session's model. Expanded, the card adds `fallback model: google/gemini-2.5-flash (API key), thinking off, about 148k tokens of a 1M window, 1 request`, counting the requests really sent. When the picked model couldn't write it, the line says why, in the warning colour as any fallback:

```text
13:48:54 /compact: Pi's compaction, the prompt cache has expired; google/gemini-2.5-flash did not write the summary: it needs about 260k tokens and its window is 200k
13:48:59   Pi's compaction saved: 0% of 231k from cache, 2k out, $1.2, summary 4870 chars
```

**The log.** Every decision is also appended to `~/.pi/agent/cache-keeper.jsonl`, which moves to `.1` past 5 MB: compactions, compacting when full or before expiry (or why not), cache refreshes, and model data fetches. Each compaction line records what triggered it, the path it took and why, the request settings, the provider's cache usage, the estimate for Pi's compaction, and the timing. When the request didn't match, it includes up to 200 characters of each version around the first difference. The log stays on your machine.

```sh
jq -c 'select(.event == "compact") | {at, trigger, outcome, reason, cacheRead: .response.usage.cacheRead, piEstimate}' ~/.pi/agent/cache-keeper.jsonl
```

## Compacting when the context is full

A summary needs room in the context window next to the conversation it summarizes. Pi's own automatic compaction starts when only `compaction.reserveTokens` (16k by default) is left, which on a 1M-token model leaves too little room for the summary of a 980k-token conversation, so the cached request runs out of room and Pi's compaction runs instead, at full price.

So after a turn, once the context fills `compactAtPercent` of the model's window (90% by default: 900k of 1M, leaving about 96k for the summary), the extension compacts right away, while the cache that turn just wrote is warm. It only does this when Pi is idle with nothing queued and Pi's auto-compaction is on. If the cached path isn't available, Pi's compaction runs, which is still cheaper now than at the very end. A run of tool calls that fills the window within one turn still ends in Pi's own compaction.

**A token cap.** A percentage means a different size on every model: 70% is 700k tokens on a 1M-token model and 190k on a 272k one. `compactAtTokens` sets one size for all of them, and the session compacts at the cap or the percentage, whichever comes first. The reason to set it is cost rather than room: every request reads the whole context from the cache, so a 690k-token context costs about $0.14 per request at $0.20 per million cached tokens, before the model writes anything. A lower cap makes each request cheaper, and older detail is summarized sooner.

The summary request may use the model's output limit, reduced so the conversation and the summary fit the window, as Pi's own compaction does. When less than 16k tokens would be left, the extension doesn't try the cached path and Pi's compaction runs.

**Through a gateway**, a summary of the extension's goes out only where the latest answer came from the one account at the top priority the gateway lists (not a pool, not a fallback). Through a gateway with a fallback account, at most one refresh or summary can be served by the fallback (for example a paid API key while your subscription is exhausted). It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message. That summary is booked at the fallback's own price.

**The window, the output limit and the price are providers.dev's.** A summary request is paid, so where [providers.dev](model-data.md#model-data-from-providersdev) publishes no context window, no output limit or no complete price for the model as it is served now (its last answer's entry), or model data is off, this extension starts no compaction of its own (not by the percentage, not by the token cap, not before expiry) and sends no summary request, through the cache or the fallback compaction model, whatever starts a compaction: Pi's own compaction runs, or the model's extension cancels it. (A model registered with an unknown window, 0, makes Pi run its threshold compaction after every answer; pi-provimux cancels it for its models.)

## Compacting before the cache expires

If you step away, the cache expires and your next message pays to write the whole session again. So 20 seconds before expiry, the extension compacts from the still-warm cache, and your next message rewrites a summary-sized context instead. It only does this when:

- Pi is idle with nothing queued,
- Pi's auto-compaction is on,
- the context holds at least 140k tokens (`minContextTokens`; it applies only here, not to keeping the cache warm),
- and the cached path is available.

**Only where the evidence agrees.** It reads only the current model's latest answer on this branch since the last compaction (a switch of model, or another model's answer after it, resets it). That answer must have written to the cache, all of it in one cache (Anthropic's split: all in the 5-minute cache, or all in the 1-hour one), and that lifetime must be the one the model declares for the tier the request asked for. Pi's adapter reports a write whose split the provider left out exactly as an all-5-minute write, so a 5-minute write counts only where the declared tier is 5 minutes. In every other case it sends nothing and leaves compaction to Pi, with the reason in the log (`… : compacting is left to Pi`): a write in a lifetime the model doesn't declare for that tier (a 1-hour write on a model declaring 2 hours), a write split between both caches, an answer that wrote nothing or reported no split (OpenAI's and Kimi's formats never report one), or another model's answer. The summary's last check, just before its request leaves, reads the same evidence again.

While Pi is busy or a message is queued, it tries again each second until the cache expires; otherwise it does nothing and the cache cools. When the expiry moves (Pi's own cache warming refreshed it), the new expiry gets its own try. Models without a [countdown](footer.md#the-footer), and answers whose write doesn't agree with the declared lifetime (above), never compact before expiry. A [`/cache-keeper-stop`](keep-warm.md#stopping-it-in-every-window) does not hold it back, and the summary starts no warming again.

The summary is only worth sending while the cache is warm, so it has a last check, as a refresh does: when its request is about to leave, after Pi has looked up the credentials and built it, the expiry is read again, and if the cache has expired by then (a slow credential lookup, say, or a proxy that just showed a shorter lifetime) nothing leaves and the compaction is cancelled, with that reason in the log (`the prompt cache expired before the summary request left`). At that same send, the [gate](model-data.md#model-data-from-providersdev) quotes the request again: model data switched off, the route or its price changed since, and nothing leaves. Compacting when the context is full and `/compact` don't have this check: there a summary is wanted either way.

The threshold is in tokens rather than percent because rewriting an expired cache costs in proportion to its size, and on 1M-token models a percentage would almost never trigger.

**The longer cache.** A 5-minute cache expires during most breaks, so in interactive sessions the extension asks for the longer one (`PI_CACHE_RETENTION=long`) unless you've set that variable yourself. That's 1 hour instead of 5 minutes on Anthropic and Kimi K3, and a 12-hour shared system prompt on the GPT-5.6 and later models whose request starts with the system prompt (see [Providers](providers.md#providers)). It isn't free: writing a 1-hour cache costs 2× the input price, instead of 1.25× on Anthropic and 1× on Kimi, though reads cost the same. Headless runs (`pi -p`, JSON mode, subagent processes) keep the short cache, since nobody pauses there. The choice is made once per session, because moving a cache up a tier means writing all of it again.

## How it works

`/compact`, Pi's automatic compaction, compacting when full and compacting before expiry all go through the same checks. The cached path is taken only when all four hold:

1. Same model as the last request, and the conversation only grew since then. New messages and extension notices are fine. Edits, `/tree`, a model switch, or a context overflow are not.
2. The last request used the cache, and the cache hasn't expired.
3. The instruction can quote where the kept messages start (below).
4. The rebuilt request is identical to the last one up to the new part. This runs on the exact request Pi would send, using Pi's own serializer, so a different thinking level (on most models), an edited message, or a field another extension changed all count. Nothing is sent when it fails.

If any check fails, the [fallback compaction model](fallback-model.md#compacting-with-another-model-when-the-cache-cant-be-used) writes the summary where one is set and can, and otherwise Pi's own compaction runs. When compacting before expiry, nothing runs and the cache cools.

**Where the summary stops.** Pi keeps about the last 20k tokens of messages (its `keepRecentTokens` setting) word for word after the summary. The extension uses Pi's own cut point, so the summary has to stop where those messages begin. But the model reads the kept messages too, since they're part of the cached conversation:

![Where the summary stops. Messages 1 to K-1 are summarized, Pi keeps messages K to N word for word, and the new instruction says: Summarize what comes before the message starting with the text of message K.](../media/summary-boundary.png)

So the instruction quotes the first kept message as the model sees it (and says which repeat it is, if that text appears more than once), says how many messages are kept, and tells the model to write the summary as if the conversation ended before the quoted one. In repeated tests where Pi's cut fell in the middle of a turn, no summary reported kept work as done. If the first kept message has nothing to quote (only an image, or only thinking), it doesn't guess: Pi's own compaction runs.

**Tools during the summary.** On the `openai` provider, the summary request sets `tool_choice: "none"`, which OpenAI keeps out of the cached prefix. Elsewhere changing it costs cache (on Anthropic it drops the message cache), so the model sees your tools and is told not to call them. If it calls one anyway, Pi's own compaction runs. In the tests no model tried.
