# Through a proxy

[pi-cache-keeper](../README.md) · [all docs](README.md)

**Words used here.** *Proxy*: one Pi provider that forwards your requests to several accounts or API keys, such as Provimux or CLIProxyAPI. *Upstream* or *route*: the account or API key that really serves a request. *Entry*: a model at a provider and access method on [providers.dev](https://providers.dev), as `provider/model`. *Login* or *subscription*: a Claude, ChatGPT or Devin plan; *API key*: billed per token.

Through a proxy, a model can come from a subscription login or an API key, and the two can differ: a Claude login keeps a cache for an hour, a Claude API key for 5 minutes by default. This extension knows no proxy, and never works out which entry a proxy's model is from its name, its owner, a credential or a host. The proxy's gateway names the entry; every value is then providers.dev's for that entry ([Model data](model-data.md#model-data-from-providersdev)). At the start of a session the extension asks over Pi's event bus (`pi.events`), and a proxy's own extension answers:

- **`model-upstreams:request`** is sent by this extension.
- **`model-upstreams`**: `{ provider, models: { [modelId]: { upstreams, fallbacks? } } }`. `upstreams` are the accounts the gateway tries first, `fallbacks` those that may answer when they fail. An upstream is `{ provider, model?, subscription?, entry }`: `entry` is the providers.dev entry the gateway named for that account (its `provider` and `model` are the entry split at its first slash); `subscription` is `true` for a login, `false` for an API key, absent when not known. An upstream without an entry names none. Until an answer names its entry, a model's values are those of every entry its accounts name together (providers.dev's rule R8: the smallest window, output limit and lifetime, the dearest whole price); with none named, every value is unknown (`no data: no providers.dev entry named`). Anything else the payload carries (Provimux's figures, from pi-provimux 105.0.12 and older) is not read. The last routes are saved, for the next start; an entry of a provider not fetched yet is fetched at once.
- **`model-upstreams:answered`**: `{ provider, model, upstreams }`, what answered a request, with the entry the answer named. From then on the model's values are that entry's: the countdown, keep-warm and the footer follow it. When it is not one of the accounts tried first (a fallback, the login cooling down), the footer warns, naming the upstream as reported (`⚠ answered by openrouter (API key)`; with several upstreams, the kind alone). With keep-warm on, send it for each request while that request is out, before its answer ends: a report after an answer's end is not taken as that answer's, and a differing one, or any where none came for the answer, reads as a change of route. Send `upstreams: []` for an answer whose route you can't name: for keeping warm that is a change of route (nothing is warmed on a guessed route); for the values it is as if nothing had been reported. Two unnamed answers are never taken for one route.
- **`model-upstreams:answered-entry`**: `{ provider, model, entry, account? }`, told just before an answer's `model-upstreams:answered` (pi-provimux 105.0.9 to 105.0.12). Where that report names one upstream and no entry, this entry is the upstream's.
- **The ids in both reports** (an upstream's `provider` and `model`) are cleaned once, when the report is read, and so are the routes saved in `cache-keeper-models.json` when it is loaded: both go through the same parser, and a saved route it refuses is not loaded. Control and format characters become a space, and an id keeps at most 64 grapheme clusters (a few code points each) and 256 code units, cut with `…`. An id that is not a string, or empty once cleaned, makes that upstream unreadable, and so the report's route unknown. An entry is kept whole, as a key; one longer than any entry, or not a string, is none. Only the entry is looked up.

[pi-provimux](https://github.com/ngvoicu/pi-provimux) answers for [Provimux](https://github.com/ngvoicu/provimux), which names each answer's entry. A gateway that names no entry (plain [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)) gives no values.

## Through Provimux

Say your Claude login is overloaded and your Provimux sends the request on to an OpenRouter key. The answer names `openrouter/anthropic/claude-fable-5.2`, and the footer says:

```text
cache warm · 4m left · ⚠ answered by openrouter (API key) · short 5m (in use) · long 1h · api $10/$50 per M
```

The countdown runs on that entry's lifetime, and keep-warm counts its price. A name you set yourself is read the same way: `opus` on the Claude login reads `short 1h · long 1h · sub, counted at $4/$20 per M`, the price providers.dev publishes as the one that login is counted at. (The prices here are those of a test setup.)

**The lifetime through Provimux.** Where providers.dev measured a lifetime for Pi with pi-provimux through Provimux, that one counts, as providers.dev's rule R6 says; elsewhere the entry's safe value. On the ChatGPT login, `openai-codex/gpt-6.2-sol` was measured at 0 seconds through Provimux (150 seconds with Codex's own client): the footer reads `short 0s`, and nothing is kept warm.

**The values follow the answer.** They are those of the model's own last answer on the branch you are on, also after a switch to another model and back, after `/tree` and after a resume: the extension keeps each answer's entry in the session, next to the answer. Pi does not show that entry and does not send it to the model.

**When none of this shows.** With "Model data from providers.dev" off, nothing is read. `/cache-keeper-refresh` fetches providers.dev's data again.
