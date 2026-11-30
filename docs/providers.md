# Providers

[pi-cache-keeper](../README.md) · [all docs](README.md)

| Provider | Cached compaction | Countdown in the footer | Compact before expiry | Longer cache (interactive) |
|---|---|---|---|---|
| Claude via pi-claude-bridge | yes, on a copy of the Claude Code conversation | 1 hour | yes | Claude Code decides |
| Anthropic API | yes | 1 hour (5 minutes with `"cacheRetention": "short"`) | yes | 1 hour instead of 5 minutes |
| Claude on opencode-go | yes | 1 hour (5 minutes with `"cacheRetention": "short"`) | yes | 1 hour instead of 5 minutes |
| GPT-5.6, GPT-6 and Daybreak on `openai` | yes, not tested live yet | The conversation cache is 30 minutes. The footer can show 12 hours when the model data describes the longer system-prompt cache (providers.dev has no GPT-5.6 entries). | yes, on that countdown | 12-hour shared system prompt |
| GPT-5.6 Luna and GPT-6 Luna on opencode-go | yes | after you set the flag in `models.json` (below) | after the flag | after the flag |
| Kimi K3 on `moonshotai` and `moonshotai-cn` | yes, not tested live yet | 5 minutes or 1 hour | yes | 1 hour instead of 5 minutes |
| Other Responses and Chat Completions APIs | yes | with a lifetime from providers.dev, or one you declare (`modelOverrides.promptCache`), or the write an Anthropic Messages answer reports | yes, with a countdown | the provider's own |
| `openai-codex` (ChatGPT sign-in) | yes, not tested live yet | with the lifetime providers.dev has for the model; there's no documented one | yes, with that lifetime | no |
| Google and others | no, Pi's compaction runs | when a lifetime is declared and the answer reports cache use | no cached pre-expiry summary on this API | no |

**Claude through pi-claude-bridge.** These models run in Claude Code, so there's no HTTP payload for the extension to compare. Instead it sends the summary request with the bridge's `x-claude-bridge-fork: 1` header. The bridge runs it on a temporary copy of the live Claude Code conversation, which reads its cache, and then deletes the copy. The live conversation is only read. A bridge without fork support runs the request as a one-shot: the summary still works without the cache hit, and the card shows that. Claude Code keeps any tool result over about 50 KB as a file with a 2 KB preview, so for those the summary sees the preview, the same as the live model did.

Claude Code bills by subscription, so the bridge prices these models at $0. Here, compacting before expiry saves subscription quota and the slow first reply after a cold cache, not money. It also replaces the older part of the conversation with a summary well before Pi would compact a 1M-token model. If you'd rather keep the full context through long breaks, raise `minContextTokens` or turn it off. Claude Code also picks its own cache lifetime (1 hour on a subscription), so `cacheRetention` doesn't apply.

**GPT-5.6 and later.** With the longer cache, the system prompt and tools get a 12-hour cache under one key per project, so later sessions in the same project read them instead of writing them again. The conversation keeps OpenAI's 30-minute cache. The countdown follows the model's lifetime for the longer cache where the model data has one: with providers.dev's data that is 12 hours, the prefix's lifetime, so the countdown can show a conversation cache as warm after its 30 minutes have passed. Without model data it follows OpenAI's 30-minute minimum, and a session this extension keeps warm counts the 30 minutes its request asks for.

| | Pi alone | With the extension |
|---|---|---|
| System prompt and tools | each session writes them at 1.25×, and they last 30 minutes | written once at 2.5× and kept 12 hours; later sessions in the project read them at the cache-read price |
| Conversation | 30 minutes | 30 minutes (for the countdown, see above) |

The 12-hour write costs an extra 1.25× of that prefix once, and the second session in the project that day earns it back. With a full set of extensions the prefix is around 19k tokens. Pi prices every cache write at the 30-minute rate, so its cost display understates the 12-hour part.

**Kimi K3 on Moonshot's API.** Kimi picks a cache lifetime of 5 minutes or 1 hour per request, and keeps a cache at the lifetime it was first written with. Pi doesn't send that option, so with the longer cache the extension adds it, and the countdown follows the lifetime it asked for. Pi's model catalog prices Kimi's cache writes at $0, so its cost display and the card leave them out. Kimi through opencode-go, OpenRouter, or Kimi For Coding keeps the host's own caching.

**opencode-go.** Pi doesn't send OpenAI's cache options to opencode-go's GPT models, so they get no 12-hour prefix and no countdown until you turn the options on. Add the flag to `~/.pi/agent/models.json` for each opencode-go GPT model that has it on `openai`, then pick the model again with `/model`:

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

Pi's own cache warmer only runs for models with a declared lifetime. If you want it to keep caches warm during long runs, add `"promptCache": { "short": 1800, "long": 1800 }` next to `compat`.
