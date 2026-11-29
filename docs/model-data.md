# Model data from providers.dev

[pi-cache-keeper](../README.md) · [all docs](README.md)

Pi's model catalog doesn't say how long most providers keep a prompt cache, and for some models its input window is smaller than what the provider accepts. Without a lifetime there is no countdown, no compacting before expiry and no warming; with a window that is too small, Pi compacts long before it has to.

[providers.dev](https://providers.dev) publishes both, with prices, for each model at each provider and access method (API key or subscription login), from the providers' documentation and from evaluations. The extension reads that and puts it into the `modelOverrides` of `~/.pi/agent/models.json`, the place Pi has for it. Pi's own warming and compaction then use the same numbers as the countdown here. [The footer](footer.md#the-footer) shows what was found for the current model, and `/cache-keeper` names the entry and the values.

| Value | What is written |
|---|---|
| Input window (`contextWindow`) | providers.dev's window replaces Pi's. A window that is only "the largest input an evaluation saw accepted" can raise Pi's and never lowers it |
| Cache lifetimes (`promptCache.short`, `promptCache.long`) | only for a tier Pi has no lifetime for. "No safe lifetime" is never declared |
| Prices (`cost`, with a tier per context size) and output limit (`maxTokens`) | only where Pi has none |

**Which value.** providers.dev gives one safe value per quantity, with the source it comes from and what every source states beside it. The sources come in a fixed order, and the first that states a value gives it: a measurement (on an API key, requests sent straight to the provider; on a subscription login, the vendor's own client, else a proxy), providers.dev's own reading of the provider's documentation, [models.dev](https://models.dev), and last Pi's own catalog. The extension takes the safe value as it is, except one whose source is Pi's catalog: that is Pi's own value as providers.dev last copied it, and written into `models.json` it would pin that copy over the value Pi ships, and keep it after Pi corrects it. Pi's own value stays in use there instead. An answer from an older API without safe values is read from its earlier fields instead.

**What you should know before it changes how Pi behaves:**

- A model that gets a cache lifetime also gets what comes with one: Pi's own warming (`cacheWarming` in Pi's settings) and this extension's countdown and compacting before expiry. A model with a 5-minute lifetime and a context over `minContextTokens` is compacted after about 5 idle minutes, unless Pi's warming or `keepWarmMinutes` keeps it warm; then it is compacted when that warming ends. A smaller context is left to expire.
- A larger window means larger, more expensive requests before anything compacts. `compactAtTokens` caps that on every model.
- On a subscription login, a cache lifetime is the one the vendor's own client held (Codex CLI on the ChatGPT login, Devin's CLI on Devin) where one was measured. Requests from Pi through the same login can be kept for less; providers.dev lists what each client held on the entry's page.
- Values you set in `models.json` yourself are never touched. The extension keeps a note of what it wrote (in `~/.pi/agent/cache-keeper-models.json`) and only updates or removes those values. If `models.json` has comments, it is left alone.

**How a model is looked up.** providers.dev publishes which of its providers each of Pi's providers is, with an API key and with a subscription login ([/api/v1/pi-providers](https://providers.dev/api/v1/pi-providers)); the extension reads that match with the data and looks a model up there: Pi's `zai` with an API key at `zai-coding-plan`, `kimi-coding` at `kimi-code-plan-cn`, the Qwen Token Plans at the Alibaba Token Plans. A provider you signed in to with a subscription is looked up as that subscription (the Claude and Meta logins have entries of their own); with an API key, as the API. Where the match names two providers for one way in (MiniMax's API and its Token Plan, reached with the same key), it is one of them: the values they share, or the smaller, are used. Where the match was never read, and for a provider it doesn't list, the extension's own table stands in. `/cache-keeper` says which providers.dev provider the current model was looked up at, and where that comes from. The [Works with](../README.md#works-with) list has every provider and login. Pi's ChatGPT sign-in on the `openai` provider has no entry of its own, so the login's and the API's values are both possible: the smaller is used and marked `⚠` (`⚠ no entry for this login: shorter values`).

## Fetching, privacy, turning it off

**When it fetches.** At the start of an interactive session, when the saved data is a day old, was read by an earlier version of the extension, or Pi can use a provider there is no data for. One small request asks whether the dataset changed, and one more reads providers.dev's match of Pi's providers (a match that can't be read leaves the saved one in use); if the dataset changed, the providers you can use are downloaded (a few dozen kilobytes). They are also downloaded if a provider is missing or the saved data was read by an earlier version, even when the dataset is unchanged. A failed fetch keeps the saved data, and [the footer](footer.md#the-footer) says so. Until a first fetch works, Pi has no cache lifetime from here, so a model whose lifetime only providers.dev gives (through a proxy, most of them) gets no countdown and is not compacted before expiry; compacting when full still works. Nothing is fetched on its own in print or JSON mode or with `PI_OFFLINE` set. `/cache-keeper-refresh` fetches now.

**What is sent.** The names of the providers.dev providers Pi's providers with credentials are matched to, as query parameters to a public read-only API. No key, no account, nothing about your sessions or prompts.

**Turning it off.** Set "Model data from providers.dev" to off in `/cache-keeper-settings` (`"modelData": false`). The values the extension wrote are taken out of `models.json`, which brings Pi's own back, and the footer shows Pi's own values with nothing from providers.dev.
