# Through a proxy

[pi-cache-keeper](../README.md) · [all docs](README.md)

**Words used here.** *Proxy*: one Pi provider that forwards your requests to several accounts or API keys, such as Provimux or CLIProxyAPI. *Upstream* or *route*: the account or API key that really serves a request. *Login* or *subscription*: a Claude, ChatGPT or Devin plan; *API key*: billed per token.

Through a proxy (one Pi provider that serves models of many labs), a model can come from a subscription login or an API key, and the two can differ: a Claude login keeps a cache for an hour, a Claude API key for 5 minutes by default. This extension knows no proxy. At the start of a session it asks over Pi's event bus (`pi.events`), and a proxy's own extension answers where each of its models comes from:

- **`model-upstreams:request`** is sent by this extension.
- **`model-upstreams`**: `{ provider, models: { [modelId]: { upstreams, fallbacks? } } }`. `upstreams` are what may serve the model (several: not known which), `fallbacks` what may answer when those fail. An upstream is `{ provider, model?, subscription? }`: the Pi provider the model would come from if used directly (`anthropic`, `openai-codex`, `openrouter` …) or a providers.dev provider Pi has none for (`devin`, `antigravity`); the model's id there when it differs; `true` for a subscription login, `false` for an API key, absent when not known. The last answer is saved, for the next start; one that adds something to look up is fetched at once.
- **`model-upstreams:answered`**: `{ provider, model, upstreams }`, what answered a request. With keep-warm on, send it for each request while that request is out, before its answer ends: a report after an answer's end is not taken as that answer's, and a differing one, or any where none came for the answer, reads as a change of route (above). The countdown learns of a report at its next read, within 15 seconds. When that is not what the values are for (the login failed or is cooling down, or a login and a key take turns), the footer warns, naming the upstream as reported (`⚠ answered by openrouter (API key)`; with several upstreams, the kind alone), and the countdown and the values in the footer follow what answered; `/cache-keeper` adds the providers.dev entries looked up for it where one is missing (`the last answer came from devin (login), looked up as devin/claude-fable-5-2: none for this model`). When it is what the values are for, `/cache-keeper` still says what answered (`answered by: anthropic (login)`). Pi's own warming keeps the values in `models.json`. Send `upstreams: []` for an answer whose route you can't name: it says this answer's route is unknown. For keeping warm that is a change of route, as a differing report is (a period that sees one is not refreshed again on that cache, and one whose own answer was unnamed is left to Pi's warming, `keep-warm: Pi's (the route is unknown)`), so nothing is warmed on a guessed route; for the values in the footer it is as if nothing had been reported, and the values are again those of what may serve the model. Two unnamed answers are never taken for one route.
- **The ids in both reports** (an upstream's `provider` and `model`) are cleaned once, when the report is read, and so are the routes saved in `cache-keeper-models.json` when it is loaded (0.10.7 saved them as reported): both go through the same parser, and a saved route it refuses is not loaded. Control and format characters become a space, and an id keeps at most 64 grapheme clusters (a few code points each) and 256 code units, cut with `…`. An id that is not a string, or empty once cleaned (a `model` given as `""` included; one not given is the upstream's own model), makes that upstream unreadable, and so the report's route unknown, as any other malformed upstream does. The cleaned id is what is looked up in providers.dev's data and what the footer and `/cache-keeper` print.

A model is then looked up like the same model used directly. When several upstreams may serve it and their values differ, the smaller one is used (marked `⚠`); a value only some have is not used (`?`). A proxy model nobody spoke for gets no data. A shorter lifetime than the real one costs an early refresh or compaction; a longer one would let the cache expire unnoticed.

[pi-provimux](https://github.com/ngvoicu/pi-provimux) answers for [Provimux](https://github.com/ngvoicu/provimux) and [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).

## Through Provimux: the price and cache lifetime of what answered

After a fallback, the footer names the cache lifetime and the price of what really answered, instead of "unknown".
It needs Provimux 8.1.7-pmx.5 and pi-provimux 105.0.9, or newer (and pi-cache-keeper 0.10.9 or newer).

Say your Claude login is overloaded and your Provimux sends the request on to an OpenRouter key. Without Provimux's
values, the footer says:

```text
⚠ answered by openrouter (API key) · keep-warm: Pi's (no cache lifetime) · cache lifetime unknown · api $8/$40 · providers.dev: no data for this model
```

With them, it says:

```text
⚠ answered by openrouter (API key) · keep-warm: Pi's (no cache lifetime) · short 5m · long 1h · api $10/$50 per M
```

A name you set yourself gets them too, once it has answered. For `opus`, without them:
`cache lifetime unknown · sub, no per-token price · providers.dev: no data for this model`. With them:
`short 1h · long 1h · sub, counted at $4/$20 per M`. (The prices here are those of a test setup.)

`/cache-keeper` shows the same values in its "last answer" part, with where they come from. Its price is the one the
footer states: with a long context, the price of the tier above its threshold (`price $4/$15 per million above 272k`).
[/cache-keeper](commands.md#cache-keeper) shows the whole line.

**What it does not do.**

- It shows no countdown for what answered yet. The countdown (`cache warm · … left`, `cache cold`) does not use these values.
- It does not change when the cache is kept warm. The keep-warm line, what a refresh costs and what this extension
  writes into `models.json` do not use these values (in a narrow terminal the keep-warm words may be shortened; see
  [Limitations](limitations.md#through-provimux)).
- Pi's own total for a turn still uses the model's listed price.

**How it works.** From Provimux 8.1.7-pmx.5 on, each answer from Provimux names its providers.dev entry (except
through an account it reaches over an upstream WebSocket; see [Limitations](limitations.md#through-provimux)). That is the model it really sent, at the
provider it really sent it to: behind your name `claude-fable-5-2` it can be `openrouter/anthropic/claude-fable-5.2`. Provimux also gives the price and cache lifetimes of each entry.
[pi-provimux](https://github.com/ngvoicu/pi-provimux) hands both on. The footer then shows that entry's values, as
Provimux gives them. Nothing is looked up by the model's name, and nothing is guessed.

- **The values follow the answer.** They are those of the model's own last answer on the branch you are on, also after
  a switch to another model and back, after `/tree` and after a resume, with two exceptions listed under [Limitations](limitations.md#through-provimux)
  (a keep-warm refresh that another account answered; a turn whose accounts changed between a tool call and the final
  answer). The extension keeps each answer's entry in the session, next to the answer. Pi does not show that entry and
  does not send it to the model.
- **An entry Provimux has no values for** shows `providers.dev: no data for <entry>`, with no lifetime and no price.
- **An answer that names its account but no entry** shows `no data: no providers.dev entry named`.
- **An entry without a cache read price** shows no price. It is never shown as a free cache read.

**When none of this shows.** With pi-provimux 105.0.8, the footer and `/cache-keeper` show what they showed in 0.10.8.
With an older Provimux or CLIProxyAPI, so do they, except after a Codex WebSocket replay: the footer then names the
account that answered, not the attempt that failed. An entry kept in a session is not shown when pi-provimux gives no
values. With "Model data from providers.dev" off, Provimux's values are not shown either. `/provimux-refresh` reads
Provimux's values again; `/cache-keeper-refresh` fetches providers.dev's own data.
