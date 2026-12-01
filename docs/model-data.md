# Model data from providers.dev

[pi-cache-keeper](../README.md) · [all docs](README.md)

Every value this extension shows, counts or decides with comes from [providers.dev](https://providers.dev), as published:
the cache lifetimes, the context window, the output limit, the price, whether a model is reached with a subscription or
an API key, and which long cache option a request may carry. Where providers.dev publishes no value, the extension says
the value is unknown. It does not fall back to Pi's own catalog, to a value you set in `models.json`, to a lifetime
assumed for a model family, or to a value worked out from another entry or from a model's name.

## Where each value comes from

The extension reads providers.dev's answers by providers.dev's own reading rules, R1 to R8 of
[Reading the data as a client](https://providers.dev/docs/api/#reading). `reading.ts` is a copy of providers.dev's
reference reader, and providers.dev's [worked examples](https://providers.dev/reading-examples.json) are among its tests.
`shown.ts` (`shownValues`) gives what the footer, keep-warm and compaction read; providers.dev's consistency check
(`npm run check:clients`) calls the same function.

| Value | providers.dev field | Unknown |
|---|---|---|
| Which entry, for a model on one of Pi's providers | [/api/v1/pi-providers](https://providers.dev/api/v1/pi-providers): the providers.dev provider of Pi's provider, for the way you signed in (an API key, or a subscription login), then the summary whose `pi.ref` is Pi's ref, else the one whose `model` is the model's id (R1) | no entry: every value below is unknown |
| Which entry, for a model behind a proxy | the entry the proxy's gateway named (R2; see [Through a proxy](proxies.md#through-a-proxy)) | no entry named: every value is unknown |
| Several entries, not known which answers | the smallest window, output limit and lifetime, the whole price of the dearest entry (R8) | a value one of them lacks |
| Subscription or API key | the entry's `access` | "sub or api" |
| Price (input, output, cache read, cache write) | `price_at_publication`: the rates in effect, the price by size of request (R3), at a dated change (R4), the cache write for the lifetime the request carries (R5), and a service tier's own price | "price unknown"; keep-warm counts refreshes, not dollars |
| What the price is | `pricing.billing`: billed per use; a reference price a subscription is counted at, the API list price of `price_from`; no per-token price | "billing not established" beside the rates |
| Context window | `safe.input_window`, else the provider's listing (R7) | no compaction by window; a fallback compaction model without one can't be used |
| Output limit | `safe.max_output`, else the provider's listing (R7) | none assumed |
| Cache lifetime | `safe.cache_short` or `safe.cache_long`, by the profile of the lifetime the request carries (R5); through Provimux the one measured for Pi with pi-provimux through it, where providers.dev publishes one (R6) | no countdown, no keep-warm, no compacting before expiry |
| A request's default lifetime | the default of the entry's `cache.retention` control | none |
| The long cache option | the option of the `cache.retention` control whose profile is long, for the request's endpoint, with the fields it sets | nothing added to a request |

A lifetime of 0 is a value: providers.dev measured no cache to rely on. It is shown (`short 0s`). That keep-warm takes
no period whose lifetime is under a minute is this extension's own limit, said as such.

Not data, and read where it happens: what a request carries (its cache markers, the lifetime it states, its service
tier), what an answer reports (its cache reads and writes, and which cache it wrote), which entry and account answered,
and whether Pi signed in with a login.

## What goes into models.json

For each model on one of Pi's own providers, the extension writes into the `modelOverrides` of
`~/.pi/agent/models.json` what providers.dev publishes, whenever it publishes it: the window (`contextWindow`), the
output limit (`maxTokens`), the price of a request that carries no lifetime with a price tier per size providers.dev
publishes one at (`cost`; a part not published is 0, since Pi's cost needs a number), and the lifetime of each tier
(`promptCache`). Pi's own warming and compaction then use the same numbers. A value providers.dev no longer publishes is
taken out again, which brings Pi's own back for Pi; the extension itself never reads Pi's.

Nothing is written for a proxy's models: the proxy's extension registers them with providers.dev's values itself
([pi-provimux](https://github.com/ngvoicu/pi-provimux) does). Values you set in `models.json` yourself are never
touched, and the extension does not read them either. It keeps a note of what it wrote (in
`~/.pi/agent/cache-keeper-models.json`) and only updates or removes those values. If `models.json` has comments, it is
left alone.

**What you should know before it changes how Pi behaves:**

- A model that gets a cache lifetime also gets what comes with one: Pi's own warming (`cacheWarming` in Pi's settings)
  and this extension's countdown and compacting before expiry.
- providers.dev's window replaces Pi's, also where it is smaller. A larger window means larger, more expensive requests
  before anything compacts; `compactAtTokens` caps that on every model.
- On a subscription login, a cache lifetime is the one providers.dev gives for that entry: where it was measured, the
  vendor's own client's.

## Fetching, privacy, turning it off

**When it fetches.** At the start of an interactive session, when the saved data is a day old, was saved by an earlier
version of the extension, or Pi can use a provider there is no data for; and when a proxy names an entry of a provider
not fetched yet. One small request asks whether the dataset changed, and one more reads providers.dev's match of Pi's
providers; then the summaries of the providers' entries and the providers' listings are downloaded, and saved as
received, cut to the fields the rules read. A failed fetch keeps the saved data, and [the footer](footer.md#the-footer)
says so; another window's newer saved data is read here too. Until a first fetch works, nothing is known: no countdown,
no keep-warm, no compaction by window. Nothing is fetched on its own in print or JSON mode or with `PI_OFFLINE` set.
`/cache-keeper-refresh` fetches now.

**What is sent.** The names of the providers.dev providers asked for, as parts of a public read-only API's addresses.
No key, no account, nothing about your sessions or prompts.

**Turning it off.** Set "Model data from providers.dev" to off in `/cache-keeper-settings` (`"modelData": false`). Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi: no countdown, no keep-warm, no compaction of its own. Nothing is sent to the network. The values this extension wrote into `models.json` are taken out (a cleanup, with no new data); the ones you set stay, and nothing more is written while it is off.
