# Providers

[pi-cache-keeper](../README.md) · [all docs](README.md)

Every lifetime, window and price here is the one [providers.dev](model-data.md#model-data-from-providersdev) publishes for the model's entry; the table says what it publishes today. A model providers.dev has no lifetime for gets no countdown.

| Provider | Cached compaction | Countdown in the footer | Compact before expiry | Longer cache (interactive) |
|---|---|---|---|---|
| Claude via pi-claude-bridge | no (below) | 1 hour | no | Claude Code decides |
| Anthropic API | yes | 1 hour (5 minutes with `"cacheRetention": "short"`) | where the last answer wrote all of it in the lifetime declared for the tier asked | 1 hour instead of 5 minutes |
| Claude on opencode-go | yes | 1 hour (5 minutes with `"cacheRetention": "short"`) | where the last answer wrote all of it in the lifetime declared for the tier asked | 1 hour instead of 5 minutes |
| GPT-5.6, GPT-6 and Daybreak on `openai` | yes, not tested live yet | 30 minutes, the conversation cache the request asks for | no: its answers report no 5-minute/1-hour split, so Pi's compaction runs | a 12-hour shared system prompt on the models whose request starts with it (below); 30 minutes on the others |
| GPT-5.6 Luna and GPT-6 Luna on opencode-go | yes | after you set the flag in `models.json` (below) | no, as for GPT above | after the flag |
| Kimi K3 on `moonshotai` and `moonshotai-cn` | yes, not tested live yet | 5 minutes or 1 hour | no: its answers report no 5-minute/1-hour split, so Pi's compaction runs | 1 hour instead of 5 minutes |
| Other Responses and Chat Completions APIs | yes | with a lifetime from providers.dev, or the write an Anthropic Messages answer reports | only an Anthropic Messages answer that reports the split, as for Anthropic | the provider's own |
| `openai-codex` (ChatGPT sign-in) | yes, not tested live yet | with the lifetime providers.dev has for the model; there's no documented one | no: its answers report no 5-minute/1-hour split, so Pi's compaction runs | no |
| Google and others | no, Pi's compaction runs | when providers.dev publishes a lifetime and the answer reports cache use | no cached pre-expiry summary on this API | no |

**Claude through pi-claude-bridge.** These models run in Claude Code, so there's no HTTP request the extension can see, and none it can check at the moment it is sent. Every paid request of this extension is quoted again by its gate at its real send, so this extension sends no summary through the bridge (up to 0.11.5 it sent one with the bridge's `x-claude-bridge-fork: 1` header, on a copy of the Claude Code conversation). A compaction it started (before expiry, when full) is cancelled, and says why; `/compact` and Pi's own threshold compaction are written by Pi's own compaction. Claude Code keeps any tool result over about 50 KB as a file with a 2 KB preview, so Pi's summary sees the preview, the same as the live model did.

Claude Code bills by subscription, so the bridge prices these models at $0. Here, compacting before expiry saves subscription quota and the slow first reply after a cold cache, not money. It also replaces the older part of the conversation with a summary well before Pi would compact a 1M-token model. If you'd rather keep the full context through long breaks, raise `minContextTokens` or turn it off. Claude Code also picks its own cache lifetime (1 hour on a subscription), so `cacheRetention` doesn't apply.

**GPT-5.6 and later.** On some of these models, with the longer cache, the system prompt and tools get a 12-hour cache under one key per project, so later sessions in the same project read them instead of writing them again. The conversation keeps OpenAI's 30-minute cache.

The extension sends the 12-hour prefix only when all of these hold (its lifetime is the value of the long option providers.dev publishes for the model's entry on the Responses API):

- **The longer cache is in force.** That's `cacheRetention: "long"`, the default, in a session with Pi's interface (interactive or RPC mode), or a `PI_CACHE_RETENTION=long` you set yourself. Print and JSON mode keep the short cache, and so get no prefix. `cacheRetention: "short"` turns it off.
- **providers.dev publishes the long option for the model's entry on that endpoint.** On `openai`'s entries, the `cache.retention` control's `12h` option, set at `prompt_cache_options.ttl`, holds on the Responses API (`/v1/responses`) only. An entry without it gets no prefix.
- **Pi sends OpenAI's cache options.** That's provider `openai` (`api: "openai-responses"`) with `supportsExplicitPromptCacheMode` in the model's compat: every GPT-5.6 and later model in Pi's catalog but `gpt-6-astra-healthcare` and `gpt-6.1-sol-healthcare` (Pi asks those for its longer cache with `prompt_cache_retention: "24h"`, which keep-warm leaves to Pi), and opencode-go's GPT models once you set the flag (below). Pi then sends `prompt_cache_options: { ttl: "30m" }`, and the extension needs that option to be there. Pi's ChatGPT sign-in (`openai-codex`) and proxies with their own API, such as Provimux through pi-provimux, send no cache options, so they get no prefix.
- **Pi's request starts with the system prompt.** The 12-hour breakpoint goes on the first item of the request, and only when that item is the system prompt. Models that take tool changes mid-conversation (`supportsAdditionalTools` and `supportsMidConvoSystemMessages` in their compat) get their tools first, as an `additional_tools` item, so they get no prefix. With Pi 1.8.0's catalog (as with 1.7.0's), the prefix is sent for `gpt-5.6-cyber`, `gpt-6-cyber`, `gpt-6.2-astra-healthcare`, `gpt-6.2-sol-healthcare`, `gpt-daybreak-blue-latest` and `gpt-daybreak-red-latest`. It isn't sent for the Luna, Terra, Sol and Astra models (`gpt-6.2-astra` included): their requests keep Pi's per-session key and the 30-minute cache only. No setting turns it on for them in this version.

You can see the prefix in the footer as `⚠ sent 30m + 12h`, and on a cached compaction's card as `shared 12h prefix`. A request that carries it has two cache lifetimes, so [keep-warm](keep-warm.md#which-sessions-it-keeps-warm) leaves it to Pi's own warming.

The countdown follows the conversation's cache, the lifetime the request asks for: 30 minutes, whether the request states `ttl: "30m"` or asks for no lifetime at all (OpenAI's default). The 12 hours apply to the prefix only, so the countdown doesn't show them.

| | Pi alone | With the extension |
|---|---|---|
| System prompt and tools | each session writes them at 1.25×, and they last 30 minutes | on the models above: written once at 2.5× and kept 12 hours; later sessions in the project read them at the cache-read price. On the others, as with Pi alone |
| Conversation | 30 minutes | 30 minutes, and the countdown shows 30 minutes |

The 12-hour write costs an extra 1.25× of that prefix once, and the second session in the project that day earns it back. With a full set of extensions the prefix is around 19k tokens. Pi prices every cache write at the 30-minute rate, so its cost display understates the 12-hour part.

**Kimi K3 on Moonshot's API.** Kimi picks a cache lifetime of 5 minutes or 1 hour per request, and keeps a cache at the lifetime it was first written with. Pi doesn't send that option on Chat Completions, so with the longer cache the extension adds it, exactly as providers.dev's entry states it for that endpoint (`prompt_cache_options: { mode: "implicit", ttl: "1h" }`), and the countdown follows the lifetime it asked for. The same holds for any entry whose long option is set by fields of the whole request on that endpoint. Pi's model catalog prices Kimi's cache writes at $0, so its cost display and the card leave them out. Kimi through opencode-go, OpenRouter, or Kimi For Coding keeps the host's own caching.

**opencode-go.** Pi doesn't send OpenAI's cache options to opencode-go's GPT models, so they get no 12-hour prefix until you turn the options on; the countdown needs a lifetime providers.dev publishes for the entry. Add the flag to `~/.pi/agent/models.json` for each opencode-go GPT model that has it on `openai`, then pick the model again with `/model`:

```json
{
  "providers": {
    "opencode-go": {
      "modelOverrides": {
        "gpt-6-luna": { "compat": { "supportsExplicitPromptCacheMode": true } },
        "gpt-5.6-luna": { "compat": { "supportsExplicitPromptCacheMode": true } }
      }
    }
  }
}
```

Pi's own cache warmer only runs for models with a declared lifetime. If you want it to keep caches warm during long runs, add `"promptCache": { "short": 1800, "long": 1800 }` next to `compat`: Pi uses it, this extension does not (it reads providers.dev's).
