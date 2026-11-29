# Limitations

[pi-cache-keeper](../README.md) · [all docs](README.md)

The extension is built and checked for Pi with this extension and a provider extension. Another extension that changes requests after this one, or sends requests of its own on the same model, can make a refresh or a summary miss the cache: load this extension last.

## Compaction, keep-warm and stopping

- Without a known cache lifetime, the extension can't tell a cold cache from a warm one. A compaction after a long break then pays to rewrite the whole session. providers.dev fills in a lifetime where it has one ([Model data](model-data.md#model-data-from-providersdev)); for other models, declare one with Pi's `modelOverrides.promptCache`.
- Through pi-claude-bridge the extension can't check the request. If the bridge can't copy the whole Claude Code conversation, the summary is still correct but reads less from the cache, and the card shows the low cache share. Keeping the cache warm doesn't work there.
- Fields that extensions loaded before this one add to provider requests are copied into the summary request, such as codex-fast's `service_tier`. Changes from extensions loaded after it aren't seen, so the request can miss the cache. The summary is still correct, it just costs about what Pi's compaction would, and the card shows the low cache share.
- When a later compaction falls back to Pi's own, its read and modified file lists start over. Pi doesn't carry the lists forward from an extension's compaction.
- When the second refresh in a row without a hit settles while a session is being replaced (`/new`, `/reload`), the one-time warning can be lost: the old session can no longer show it. The footer, `/cache-keeper` and the settings still show that the model is left to Pi.
- Another extension's long status ahead of this one in the footer can push the warning out of a narrow terminal's footer line; `/cache-keeper` always shows it.
- A refresh cancelled before it reported anything (your message started a run that sent nothing, say) ends warming for that idle period, and Pi's own warming, already told to stop, doesn't warm it either: that cache can expire before your next message.
- A refresh whose connection stays open after it was cancelled keeps its period out: until it settles the period neither refreshes nor compacts before expiry, so the cache can expire before your next message and that message can pay to write the whole context again.
- A `/tree` summary (or another operation that keeps Pi busy) that runs across a period's last safe moment and is then cancelled leaves that period unwarmed: the extension has told Pi's own warming to stop, and it sends nothing itself after that moment, so your next message can miss the cache (one miss at most).
- Compacting before expiry makes its last check a few milliseconds before the summary request reaches the network: after it, the extension still compares the request's prefix and Pi's adapter serializes the request. A summary whose preparation ends within those milliseconds of expiry can still leave and be read uncached. That is rare, and it costs at most one uncached summary.
- After `/tree` to another branch, the countdown and `/cache-keeper` are that branch's own, but the footer's tier label (`long 1h (in use)`) can keep the tier of the branch you left until the next answer or `/reload`.
- If the second refresh in a row without a hit settles after Pi's own warming was already told to stop for that idle period, Pi doesn't ask again, and that one cache is not kept warm by anyone until your next message.
- A keep-warm change (switched off, a shorter time limit) saved at the very instant a refresh leaves applies from the next refresh: the last check is made right before the request is handed to the network, and one that has passed it goes out.
- Keep-warm switched off and on again inside one idle period leaves that period unwarmed until your next message: the extension had already told Pi's own warming to stop for it, and its own warming ended when it was switched off.
- Keep-warm can only follow what it is shown. Three cases stay open: a route that changes silently, with no sign before the next refresh, costs that refresh a full write (warming then ends for the period, and after two in a row for the model; on Anthropic Messages the refresh's own answer reports the other cache and the clock follows). After a refresh that missed, on a format whose answers report no write breakdown (OpenAI, Kimi), the miss wrote the context again for a lifetime nothing reports, and compacting before expiry still counts from the answer with the data's lifetime: on a gateway that fell back silently from an hour to 150 seconds that summary is read uncached. A proxy that alternates silently between routes with caches of their own, never reporting which served, is not seen at all.
- Right after a compaction, the card is the session's last entry, and so can a refresh's saved line be after one (as Pi's own `cache_warm` usage entries are). A second `/compact` then says "Nothing to compact (session too small)" instead of "Already compacted". Both mean there's nothing new to compact.
- When a compaction falls back to Pi's own and its cut falls right after an entry that carries no message (a refresh's saved line, and equally Pi's own `cache_warm` usage entry, a label or a model change), Pi treats the turn before as split and, where there is earlier history to summarise, sends one extra summary request for it: about 7% more input in a three-turn case (none in a two-turn case). The summary is still correct. This is Pi's cut selection.
- A window that has not loaded this version (updated on disk, no `/reload` since) does not read a `/cache-keeper-stop`, and goes on warming.
- A window without a countdown shows a stop in its footer only when it next reads the record (Pi's warming asks, Pi goes idle, `/cache-keeper`); what it sends is checked against the record every time.
- A stop record that can't be read (damaged by hand or by the disk) stops the extension's refreshes in every window until `/cache-keeper-stop` writes it again.
- A run another extension starts with a custom message does not end a stop, so a window that only such runs keep busy stays unwarmed until you send it a message.
- A stop can, rarely, be undone in part. If Pi's own warming comes due while a `/reload` is loading the extensions, it sends a refresh, and one at each due time while a slow extension keeps the loading going. And if a message of yours has not brought an answer yet (another extension handled it, or its run sent nothing), `/reload`, `/new`, `/resume` or `/fork` lifts the stop before the next answer.
- A refresh that settles while a `/reload` is under way, or after `/new`, `/resume` or `/fork` replaced its session, may leave no saved line in the session. The log (`cache-keeper.jsonl`) keeps its record.

## The fallback compaction model

- The fallback compaction model writes compactions only: `/tree` branch summaries still use the session's model.
- Virtual models and Claude through pi-claude-bridge can't be picked as the fallback compaction model.
- A model that declares no context window can't be used as the fallback compaction model; declare one in `models.json`.
- The fallback compaction model gets one attempt: a request that fails is not retried, and Pi's own compaction follows.
- The fallback compaction model's fit is an estimate, not the model's tokenizer: prose is counted about 1.3 times its size and code about 1.6, so a model near the limit can be refused that would have fit; dense text in short ASCII words (hex split into words of up to 20 characters) can be counted low.
- The fallback compaction model sees what Pi's compaction sees, tool results cut to 2,000 characters, not the whole conversation the cached path reads from the cache.
- The footer says nothing about the fallback compaction model; `/cache-keeper` does.
- A summary your session's model refuses is not told from any other failed summary request: the card shows the provider's words, not "quota".
- When Pi's own compaction fails for size and no fallback compaction model is set, nothing suggests picking one.

## Through Provimux

- Before a name's first answer, the footer shows the values looked up by the name, not those of what answered.
- The countdown does not use Provimux's values. It can count with another lifetime than the one shown: after the login
  answers, the footer can say `cache warm · 5m left` next to `short 1h`, when Pi has 5 minutes registered for the name.
- When pi-provimux could not read Provimux's list when Pi started, no values of what answered are shown until
  `/provimux-refresh` or a new session.
- When Provimux's values could not be read yet, an answer that names its account but no entry shows the values
  looked up by the name, not `no data`.
- An account that Provimux reaches over an upstream WebSocket (a Codex or xAI account with `websockets: true`) names no
  entry, so its answers show no values of their own.
- When a keep-warm refresh is answered by another account than the turn before it, a model switch away and back, a
  resume or `/tree` can show the other of the two accounts as the last answer, until the next answer.
- When one account answers a tool call and another the final answer of the same turn, only the final answer's entry is
  kept. After a resume, selecting the earlier message in the session tree shows the values looked up by the name.
- In a narrow terminal (about 100 columns), the footer may shorten `keep-warm: Pi's (no cache lifetime)` to
  `keep-warm: Pi's` to make room for the lifetimes and the price.
