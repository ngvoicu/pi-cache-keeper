# Compacting with another model when the cache can't be used

[pi-cache-keeper](../README.md) · [all docs](README.md)

**Words used here.** *The cached path*: this extension's compaction, read from the prompt cache ([Compaction](compaction.md)). *Cold cache*: one that has expired or was never written, so nothing can be read from it.

**What it does.** The cached path writes the summary when it can. When it can't, a model you pick writes it, with Pi's own summarizer. When the picked model can't either, Pi's own compaction runs exactly as before. That one rule covers three cases, with one picked model for all of them: the cache is cold, your session's model refuses the summary, and the conversation no longer fits your session's model.

The summary is Pi's own summary, written by the picked model: Pi's prompt and checkpoint format, its window of recent messages kept word for word, the previous summary updated, the file lists carried forward. The picked model gets no thinking, or its lowest level where it can't turn thinking off. The request goes to that model directly, beside the session: your session's model and thinking level are not touched, and the session goes on with its own model. One difference from the cached path: the picked model sees what Pi's compaction sees, tool results cut to their first 2,000 characters, not the whole conversation the cached path reads from the cache.

It needs no other setting of the extension switched on. With compacting when full, compacting before expiry, keep-warm and the model data all off, Pi's own compactions still pass through the extension: a threshold compaction, an overflow recovery and a `/compact` that can't be read from the cache are written by the picked model. That is where it matters most, because compacting before expiry is what normally keeps a compaction from meeting a cold cache: with it off, or under `minContextTokens`, a session you left alone is compacted cold. Two things follow when those settings are off:

- **With compacting when full off, Pi's threshold compaction rarely fits the cached path, warm or cold.** With Pi's default settings it starts when under `reserveTokens` (16,384) of the window are left, and a cached summary needs 16k of room beside the whole conversation. So it falls back with "only … tokens of the context window are left for the summary", and the picked model writes those summaries too, in the middle of a run with a warm cache.
- **With the model data off, fewer models have a known cache lifetime,** so more of them are a cache of unknown lifetime (below), where the cached path is tried.

Pick the model in `/cache-keeper-settings`, on the row "When the cache can't be used, compact with" (the `fallbackCompactionModel` setting, `"provider/modelId"`). Enter opens a list of the models Pi has credentials for, each shown as Pi's own `/model` picker shows it: the model id, its name in brackets where the name says more than the id, and the Pi provider as a muted badge, then the model's window, its price at this session's size (or `subscription` for a subscription login, `no price` without prices), and whether it can hold this session now (`holds this session`, `too small now (needs about 150k)`, `can't be used: it declares no context window`, `can't be used: output limit too small`, `can't be used: it is the session's own model`), by the same fit rule the compaction uses:

```
→ ✓ default (devin/claude-opus-5-5 [provimux])
    off
    claude-opus-5-5 (Claude Opus 5.5 · Anthropic sub, fallback api) [provimux] · 1M window · holds this session
    claude-opus-4-5 (Claude Opus 4.5 (latest)) [anthropic] · 200k window · $5.00 in, $25.00 out per M · holds this session
    devin/claude-opus-5-5 (Claude Opus 5.5 (Devin) · Devin sub) [provimux] · 1M window · holds this session
```

As in Pi's picker, `→` marks the selected line, its id in the accent colour, and `✓` the value in effect, which the list opens on; typing searches the provider, the id and the name, so `provimux` or `devin` filters it. A proxy such as [pi-provimux](https://www.npmjs.com/package/pi-provimux) puts in the name the service that serves the model and on what (`Devin sub`, `OpenRouter api`, `Anthropic sub, fallback api`). Where the price or `subscription` would contradict that (`subscription` beside a name that says it falls back to an API key, a price beside a name that says `sub`), it is left out of that line: the name says it. The ones that hold this session come first, then subscriptions, then by price. In a narrow terminal the id, the name and the badge are never cut: one that doesn't fit goes whole onto the next line (a name wider than the whole line breaks between its words); the window and the price give way first, the fit last, cut at its end. The size of this session is measured when the list opens, on the context as it stands: an upper bound, since a compaction sends only the part before the messages it keeps. The line is advice: a model you picked stays picked, and the fit is checked again at each compaction. Like the other compaction settings it has a default and a value per session, so a session can turn it off for itself (`off · this session`).

## When it applies

- **The cache is cold.** It has expired, was never written, or belongs to the model you switched away from. The picked model writes the summary, at its own price instead of your session model's full input price.
- **Your session's model refuses the summary.** Its quota is used up, it is rate-limited, or the request for the summary fails for another reason. The picked model writes it instead, so the session is compacted all the same.
- **The conversation no longer fits your session's model.** You switched to a model with a smaller window, or the context outgrew the window. If the picked model's window holds the text, it writes the summary.

While the cache is warm and your session's model can write the summary from it, nothing changes. And whenever the picked model can't write it, Pi's own compaction runs as before.

| What started the compaction | Picked model |
|---|---|
| `/compact` | yes |
| Pi's automatic compaction at its threshold | yes |
| Pi's overflow recovery | yes; the turn is retried after it, as before |
| Compacting when full | yes |
| Compacting before expiry | never: it runs only while the cache is warm, and is cancelled when the cached path can't write the summary |

**The rest of the fallbacks go the same way.** On a warm cache the cached path can also fall back where your session's model could still write the summary through Pi's compaction at full price: the request's API isn't supported, the conversation changed since the last request, the request no longer repeats the last one, no kept message has text to quote, or the cached summary hit the output limit, was a tool call or came back empty. The picked model writes those summaries too: nothing is read from the cache either way.

**A cache of unknown lifetime or expiry** is never a reason to use the picked model. A model with no cache lifetime at all (no countdown in the footer): the cached path is tried as before, and the picked model writes the summary only if that path falls back for another of the reasons above. When such a cache was in fact gone, the summary request pays your session model's full price, as before. A cache kept warm whose expiry became unknown (its lifetime can't be read any more, or its route changed): Pi's own compaction runs on your session's model, as before, never the picked model. A model whose answers report no cache use at all is different: that cache is cold.

## When it falls back

In each of these cases Pi's own compaction runs as before, on your session's model, and the card and the log say which case it was:

- The picked model is a virtual model, or Claude through pi-claude-bridge (a request there is a Claude Code query, with tools). Neither is offered in the list.
- It is the session's own model, Pi no longer lists it, or Pi has no credentials for its provider. A pick Pi can't use now is kept, and shown as `not available now`: it works again when the model does.
- providers.dev publishes no context window for it. It is not tried: a local server that silently cuts the request would return a summary of the last part only. Its window, output limit and price are providers.dev's.
- providers.dev publishes no output limit for it, or no complete price (input, output, cache read and cache write; a subscription providers.dev says has no per-token price counts as published). A summary is paid, and an unknown limit is never taken for infinity. The list says the same (`can't be used: …`).
- The conversation and the summary don't fit it. The need is the text Pi's summarizer sends (the messages as text with tool results cut to 2,000 characters, the previous summary, your `/compact` instructions and Pi's prompt; the larger of the two requests for a turn that was split), counted high for dense text: the text is split on whitespace, a word that is ASCII and at most 20 characters long counts a third of its length in tokens (at least one), and any other word (non-ASCII, or longer: base64, hashes, minified code, CJK) one token per UTF-8 byte, since no request has been sent to that model to measure its tokenizer. Prose is counted about 1.3 times its size, code about 1.6, base64 and CJK at or above theirs. The model fits when that leaves room for a summary of at least 16k tokens, or of its whole output limit where that is smaller, after what thinking adds on a model that can't turn it off. That room is the output limit passed to Pi with the request; Pi's adapter sends it to the provider. A request the provider then rejects falls back as any failed reply does. A model whose output limit, less what thinking adds, can never reach that minimum shows in the list as `can't be used: output limit too small`: the list and the compaction use one fit rule. Tool results are cut down, so a session larger than a model's window can still fit it; counting high can refuse a model that would have fit.
- A reply doesn't end in a normal stop (a provider error, a rejected login, an overflow after all, a dropped stream or one the provider cancelled, the output limit), also after some text came; the model calls a tool; or the reply holds no summary once the file lists are taken out. Each reply is checked as it ends, and nothing more is sent after a failure: a split turn's second request isn't. There is one attempt, no retry.

**An abort** (Escape during the compaction), before or during the picked model's request, cancels the compaction as an aborted one is cancelled today: nothing more is sent, and Pi's own compaction is not started behind your back.

**Nothing is lost.** The extension hands Pi either a complete compaction with Pi's own cut point and token count, or nothing, and then Pi's compaction runs; it cancels only for your abort. Pi writes the entry itself, and a compaction removes nothing from the session file. An overflow recovery gets either summary, and retries the turn after either.

**Where your conversation goes.** With a fallback compaction model set, the part of the conversation being summarized is sent to that model's provider, as Pi's own summarizer writes it out: your messages in full, with the full output of shell commands you ran with `!` (they are your messages, not tool results); the assistant's answers and its tool calls with their arguments; the first 2,000 characters of each tool result; the previous summary; any `/compact` instructions. That is the same text Pi's own compaction sends, but to another provider than the one your session talks to, under that provider's terms and with the credentials Pi holds for it. It is off by default, nothing is sent this way until you pick a model, and you can turn it off for one session only. The summary is then as good as the model you picked.
