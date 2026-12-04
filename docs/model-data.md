# Model data from providers.dev

[pi-cache-keeper](../README.md) · [all docs](README.md)

Every value this extension shows, counts or decides with comes from [providers.dev](https://providers.dev), as published:
the cache lifetimes, the context window, the output limit, the price, whether a model is reached with a subscription or
an API key, and which long cache option a request may carry. Where providers.dev publishes no value, the extension says
the value is unknown. It does not fall back to Pi's own catalog, to a value you set in `models.json`, to a lifetime
assumed for a model family, or to a value worked out from another entry or from a model's name.

**A paid action only on published values: one gate.** Every request this extension pays for (a keep-warm refresh, a
summary before expiry, when full, through the cached path on Pi's `/compact`) passes one
gate, `mayDispatch` in `dispatch.ts`, before its request is built and again at its real send: the transport (`fetch`) this
extension passes to Pi's adapter reads the gate once more, with nothing awaited between it and the request leaving, and
a refusal there stops the request. A send path that can't be checked there (Claude through pi-claude-bridge, an API whose
adapter takes no transport, such as Bedrock's) is not used for a paid action. Every compaction it starts passes the gate
before it starts. The gate reads, at that moment:

- **the model-data setting**, in this window and on disk (another window's switch counts at once). Seen off once, it stays
  off for paid actions until the session starts again;
- **the route that will serve**: one providers.dev entry and, through a gateway, one account, which the gate decides from
  every account the gateway lists (with their priorities) and the latest answer's marker: the answering account must be
  the sole one at the top priority. A gateway's route without its account listing (answers that came before it, or a
  resumed session before it came), a pool (several at the top), a row without a priority, an answer without a marker,
  one with a marker but no entry, or one from a fallback: no paid action, since the request's price is not known before it
  leaves. A change of entry or marker
  since the answer a refresh rests on is a refusal. Through a gateway with a fallback account, at most one refresh or summary can be served by the fallback (for example a paid API key while your subscription is exhausted). It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message. The request's tier and lifetime are read on the
  answering account's row, what the gateway adds there included; where the gateway states that is unknown (`adds: null`),
  the lifetime and its write price are unknown, and nothing is sent;
- **the whole price of exactly this request**: its own size (R3), the date the process first knew the catalog (R4), and the lifetime it reaches the provider
  with (R5: the answer's whole write in one cache, else the request's value with what the gateway adds, else the default).
  The input, output, cache-read and cache-write price for that lifetime, the window and the output limit must all be
  published, and, for a refresh, a cache lifetime longer than 0 seconds. Every option of the entry's cache-retention
  control must have a published write price (an entry with one lifetime passes), and an answer that wrote all of it to
  the 1-hour cache needs a published 1-hour option. The published price-tier boundaries (`input_tokens_above`, in the
  base schedule, its dated change and the selected service tier's) decide by size: a refresh within 1% under one (from
  269,281 tokens under 272,000) is refused, the tokens a re-sent request adds could take it over; a summary, whose size is
  Pi's estimate, is refused where one lies between 0.8 and 1.25 times that size;
- **who sends it**: only Pi's built-in adapter, which hands the request to the transport checked at its send. A model whose
  provider an extension registered with a stream of its own for the model's API (Pi 1.6.0 then sends through that
  stream) gets no paid action. pi-provimux registers one only for its Codex format, so its Claude models are Pi's
  adapter's. A paid request that left without that check (an adapter that ignored the transport) stops paid actions
  until your next message;
- **what the body carries**, at the send: the lifetime the request as built reaches the provider with must be the one of
  the request it was quoted on (a retention changed in between is refused);
- **the evidence**: only the model's latest answer, and only where it reported a write; never carried across an answer
  that only read;
- **a refresh's limit** in its idle period: as many refreshes as one cache miss pays for at the period's start quote (the
  miss's cost divided by a refresh's expected cost), and a tenth of the context in the cache writes they reported.

It returns a quote (the entry, the account, the price tier, the lifetime, the four prices, the size), which every text
says the request rests on. What a call cost is the ledger's, display only, "estimated at providers.dev's published
prices": each call from its own reported usage, in its own size's tier, its writes by the cache they were reported in (5
minutes, 1 hour), at the prices of the entry that answered it, and "unknown" where a part with tokens has no published
price. For a summary of the extension's, Pi's record of the compaction carries that estimate as its cost (Pi's own figure
where it is unknown). Pi's own cost of a request is never used. Refused, the action is Pi's: Pi's
own warming, Pi's own compaction. A compaction the extension started that is refused is cancelled, never handed to Pi's
summarizer. A refusal (all but the limit's) ends paid actions until your next message. An unknown value is never taken
for 0 or for infinity.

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
| Price (input, output, cache read, cache write) | `price_at_publication`: the rates in effect, the price by size of request (R3: the request's input tokens, cached ones included, as its answer reported them; never Pi's context total, which counts the answer's output too), at a dated change (R4), before an introductory price's `list_from` that price (`pricing.introductory`, R4), the cache write for the lifetime the request reached the provider with (R5: what the gateway adds, else the request's own; unknown where the gateway states what it adds is unknown, `adds: null`; an answer that wrote its whole prompt to the 1-hour cache was on the hour), and a service tier's own price | "price unknown"; no refresh and no summary of the extension's |
| What the price is | `pricing.billing`: billed per use; a reference price a subscription is counted at, the API list price of `price_from`; no per-token price | "billing not established" beside the rates |
| Context window | `safe.input_window`, else the provider's listing (R7); `/cache-keeper` says "at least" where providers.dev publishes it as a lower bound (`at_least`) | no compaction of the extension's |
| Output limit | `safe.max_output`, else the provider's listing (R7) | none assumed: no summary request of the extension's |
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
taken out again, which brings Pi's own back for Pi; the extension itself never reads Pi's. A value Pi's `models.json`
schema rejects is never written, since Pi would then refuse the whole file: a lifetime of 0 (providers.dev measured no
cache to rely on), a window or output limit that is not above 0. The extension keeps such a value for itself (the footer
shows `short 0s`, and nothing is kept warm).

Nothing is written for a proxy's models: the proxy's extension registers them with providers.dev's values itself
([pi-provimux](https://github.com/ngvoicu/pi-provimux) does). Values you set in `models.json` yourself are never
touched, and the extension does not read them either: in `modelOverrides`, and in a model you define yourself under
`providers.<provider>.models`, where an override of the extension's would hide your value, so none is written for a
field you set there. It keeps a note of what it wrote (in `~/.pi/agent/cache-keeper-models.json`) and only updates or
removes those values. That note is shared by every Pi window: it is read, merged and written under Pi's settings lock,
so a window that refreshes later never takes another window's values for yours. If `models.json` has comments, it is
left alone.

**What you should know before it changes how Pi behaves:**

- A model that gets a cache lifetime also gets what comes with one: Pi's own warming (`cacheWarming` in Pi's settings)
  and this extension's countdown and compacting before expiry.
- providers.dev's window replaces Pi's, also where it is smaller. A larger window means larger, more expensive requests
  before anything compacts; `compactAtTokens` caps that on every model.
- On a subscription login, a cache lifetime is the one providers.dev gives for that entry: where it was measured, the
  vendor's own client's.

## Fetching, privacy, turning it off

**What a running Pi process reads.** The extension loads the saved catalog at startup. The footer and paid decisions
use that catalog until Pi exits, including across `/new`, `/resume`, `/fork` and `/reload`. The extension uses
Pi's agent directory (`getAgentDir()`) at load. When embedding multiple Pi SDK sessions in one process, set
`PI_CODING_AGENT_DIR` to each session's agent directory while loading its extensions so each has its own catalog
and routes. If there is no usable catalog at startup, the first successful fetch fills it once. Scheduled price
changes take effect when Pi next starts.
The first route report from a proxy can fill routes missing at startup. Each answer still identifies the entry
and account that served it.

**When it fetches.** At the start of an interactive session, the extension checks whether the saved catalog is a day old,
was saved by an earlier version, or lacks data for a provider Pi can use. It also checks for missing data when a proxy
names an entry. It asks for the dataset version and the match of Pi's providers, then downloads the summaries and
listings it needs. It saves the answers and writes model overrides for the next start. Another window's saved catalog
takes effect when Pi next starts. A failed fetch leaves the catalog in use and [the footer](footer.md#the-footer) says so.
Automatic fetches require a UI and are disabled with `PI_OFFLINE`. `/cache-keeper-refresh` fetches again, reports changes,
and asks you to restart Pi. A listing that could not be read is tried again at the next refresh.

**What is sent.** The names of the providers.dev providers asked for, as parts of a public read-only API's addresses.
No key, no account, nothing about your sessions or prompts.

**Turning it off.** Set "Model data from providers.dev" to off in `/cache-keeper-settings` (`"modelData": false`). Model data is off, so pi-cache-keeper knows no lifetimes or prices; compaction and warming are left to Pi: no countdown, no keep-warm, no compaction of its own. Nothing is sent to the network: a fetch already on its way is aborted, and none starts after it. The values this extension wrote into `models.json` are taken out (a cleanup, with no new data); the ones you set stay, and nothing more is written while it is off. Turning it on again asks the proxies for their routes, fetches data for the next start, and lets the extension read its starting catalog again.
