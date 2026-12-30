# Maintainers

[README](../README.md) · [Keep-warm](keep-warm.md) · [Reference](reference.md) · [Coverage matrix](keep-warm-coverage.md)

## Module layout

`index.ts` (`<= 250 LOC`) is pure dependency wiring with zero business logic or module-level mutable state. It exports `createCacheKeeperExtension({ agentDir, instanceScope })` plus the default CLI export. It is the only TypeScript file at the repository root. Extension modules live directly under `src/`. The standalone readings client stays in `readings/`. Every module in both directories stays `<= 450 LOC` once Biome-formatted, with no exemptions. Imports are acyclic, and `erasableSyntaxOnly: true` holds (no constructor parameter properties).

| Area | Modules (relative to `src/` except for `index.ts` and `readings/`) |
|---|---|
| Entry & isolation | `index.ts`, `runtime.ts` (`Symbol.for("pi-cache-keeper.runtime.v3")`), `profile-state.ts`, `state-types.ts`, `config.ts`, `retention.ts` |
| `providers.dev` v3 client | `readings/index.ts` (the public surface), `readings/types.ts` (wire and catalog types), `readings/guards.ts` (primitive guards and schema combinators), `readings/reading-schema.ts` (one reading's schema), `readings/validate.ts` (envelope `parse*` entry points), `readings/select.ts` (facts, regime selection and `price`), `readings/evaluate.ts` (a reading as Pi registration values), `readings/profile-evidence.ts`, `readings/observe.ts` (what a request and its answer say about the cache), `readings/combine-route.ts` (`combineRoute`), `readings/cache.ts` (the held cache file and catalog view), `readings/source.ts` (`ReadingsSource`), `readings/client.ts` (`ReadingsClient`), `readings/identity.ts` (this package's cache file name and temp prefix), `catalog-sync.ts` (a refresh by source: the gateway's models through the bridge, every other one from providers.dev), `catalog-report.ts`, `models-overrides.ts`, `legacy-record.ts` (temporary one-time startup adoption of `<= 0.12.4` `cache-keeper-models.json`; planned removal after 2027-06-30), `published-override.ts` (what `models.json` gets: checked lifetimes only, on OpenRouter those `mayTime` allows) |
| Provimux & `keeper-pin` | `bridge-contract.ts` (`provimux:bridge:v5` types and constants), `bridge-guard.ts` (structural validation, mismatch descriptors, and read-only retired-channel list), `bridge-client.ts` (the bridge consumer), `route-reader.ts` (route resolution, and each model's catalog: the gateway's or the direct one), `tier-states.ts` (what each tier of a route offers), `answer-ledger.ts` (what answered each model: confirmed and `keeper_paid` outcomes, answer routes on the branch), `keeper-pin-request.ts` (pin header format/parse, guarded target, headers and body check), `keeper-pin-wire.ts` (guarded outcome types and pure eligibility/refusal/receipt/digest helpers), `keeper-pin-receipt.ts`, `keeper-pin-eligibility.ts` (whether a Keeper send goes pinned: the formats and accounts the gateway pins, pi-provimux's own stream), `chat-pin.ts` (the accounts Provimux translates to Chat Completions, Moonshot and OpenRouter: host, entries, the request fields each pin refuses and the effort a summary keeps), `keeper-pin.ts` (`KeeperPinController`) |
| Request and session retention | `request-retention.ts`, `session-retention.ts`, `stated-lifetime.ts` |
| Direct Codex requests | `codex-turn.ts`, `codex-wire.ts`, `codex-sse.ts` |
| Billing and costs | `azure-billing.ts`, `billing-watch.ts`, `direct-write-cost.ts`, `direct-write-tracker.ts` |
| Display & inspection | `shown.ts`, `shown-text.ts` (lower bounds and the `/cache-keeper` values line), `shown-controls.ts`, `shown-routes.ts`, `route-region.ts` (the billing region a route is read at), `shown-price.ts` (savings card, full price, price-tier sizes, and `mayTime`: which OpenRouter caches may time a paid request), `footer.ts`, `footer-view.ts`, `footer-fit.ts`, `notes.ts`, `commands.ts`, `settings-ui.ts`, `trace.ts`, `trace-log.ts`, `warm-notice.ts`, `format.ts` |
| Paid gate, clock & warm | `adapters.ts` (the one capability table: per Pi format, where its message array and output limit sit, the refresh cap, the wire, the Provimux pin), `dispatch.ts` (the gate and the `Approved` quote), `ledger.ts` (display-only cost estimate), `dispatch-account.ts`, `paid-gate.ts`, `cache-sites.ts`, `cache-state.ts`, `cached-request.ts`, `lifetime-evidence.ts`, `cache-clock.ts`, `clock-view.ts`, `model-view.ts`, `warm-period.ts`, `pi-warm-fit.ts` (whether Pi's own warmer times the cache in use), `warm-ownership.ts`, `keep-warm.ts`, `warm-runner.ts`, `warm-gate.ts`, `warm-settle.ts`, `stop-record.ts`, `timer.ts` |
| Compaction & lifecycle | `compact.ts`, `summary-permit.ts`, `compact-triggers.ts`, `compact-policy.ts` (the one rule of compacting before expiry), `expiry-facts.ts`, `expiry-miss.ts` (the session's latch after a timed summary that read nothing), `session-lifecycle.ts` |

## Invariants checked by tests

- **`tests/architecture.test.ts`:** a single root entry point and flat `src/`, line budgets (`index.ts <= 250`, every other file `<= 450`, no exemptions), acyclic module graph, sole global symbol `Symbol.for("pi-cache-keeper.runtime.v3")`, zero `PI_CACHE_RETENTION` writes/deletes, zero `getAgentDir` outside `index.ts`, zero legacy `model-upstreams`, v1/v2 API, or retired `provimux:bridge:v[0-4]` references (outside `RETIRED_BRIDGE_CHANNELS` in `src/bridge-guard.ts`), zero constructor parameter properties.
- **`tests/one-gate.test.ts`:** every paid dispatch (`src/warm-runner.ts`, `src/compact.ts`) runs through `sendChecked` (`mayDispatch`) at send time; `handleBeforeCompact` keeps a single exit (`ownStarted ? { cancel: true } : undefined`).
- **`tests/one-clock.test.ts`:** single expiry source (`src/cache-clock.ts`) and single `cache_warming_decision` stop owner (`src/warm-period.ts`).
- **`tests/compaction-exits.test.ts`:** extension-started compactions always cancel cleanly on refusal/error.
- **`tests/keeper-pin.test.ts`:** wire header formatting/parsing, unregistered guarded send blocked locally (`0` upstream calls), one-shot permit reuse rejection, `200` (cloaked `1h` & implicit `5m`), `412`/`400` refusal with `0` fallback calls to API key `K`, pooled/multi-model alias refusal, redirect blocking, `onProviderStreamEvent` receipt verification, cross-hook veto deduplication, HTTP Responses `"unpinned_responses"` warming, and clean unregister on error & `session_shutdown`.
- **`tests/keep-warm-matrix.test.ts`:** verifies `docs/keep-warm-coverage.md` byte-for-byte against Pi's catalog and validates the table header and link in `docs/keep-warm.md`.

## Local verification

```bash
npm run typecheck             # tsc --noEmit
npm test                      # node --experimental-strip-types --test tests/*.test.ts
npm run check                 # Biome (warnings fail) + typecheck + full test suite
npm pack --dry-run            # inspect tarball contents (excludes tests/, docs/, media/)
CACHE_KEEPER_MATRIX=update npm test   # regenerate docs/keep-warm-coverage.md after Pi catalog bumps
```

## Package contents

`package.json` `files` ships only `index.ts`, `src/*.ts`, `readings/*.ts`, `README.md`, `CHANGELOG.md`, and `LICENSE` (zero runtime dependencies; no install scripts). Tests, fixtures, `docs/`, `media/`, and `tsconfig.json` are excluded from npm tarballs. Because npm and pi.dev render `README.md` without `docs/` or `media/`, `README.md` must keep **absolute GitHub URLs** (`https://github.com/ngvoicu/pi-cache-keeper/blob/main/docs/...`).

## Publishing to npm

`.github/workflows/check.yml` runs `npm run check` in a pinned `node:24.22.3-bookworm-slim` container on every push to `main` and every pull request.

`.github/workflows/publish.yml` publishes automatically via **npm trusted publishing (OIDC, provenance, zero stored tokens)** whenever `main` advances to a `package.json` version not yet on npm (github.com `refs/heads/main` only; ignored on the NAS mirror):

1. **`plan`** (`.github/publish/publish.sh plan`): validates package metadata (`repository.url` `git+https://github.com/ngvoicu/pi-cache-keeper.git`, public access, zero runtime deps, no `.npmrc`, no lifecycle scripts, semver `X.Y.Z` > npm `latest`, matching `## [X.Y.Z]` heading in `CHANGELOG.md`, tracked tarball file list).
2. **`test`**: packs the clean commit tree inside the pinned container, records `sha512`, installs exact devDependencies, verifies Pi's loader loads the extracted tarball offline (`load.mjs`), and runs `npm run check`.
3. **`publish`** (`environment: npm`, `id-token: write`): verifies archive `sha512` and runs `npm publish --ignore-scripts --access public` with provenance (or `--dry-run` when invoked manually with `-f dry_run=yes`).
4. **`tag`** (`environment: main-only`): creates annotated tag `v<version>` (never moved) and GitHub release from the `CHANGELOG.md` entry.
5. **`notify`** (`environment: main-only`): opens/closes `publish: <version> — failed` issues on failure/recovery.

**Release steps:** bump `version` in `package.json` (`npm version <patch|minor|major> --no-git-tag-version`), move `## [Unreleased]` notes into `## [X.Y.Z] - YYYY-MM-DD` in `CHANGELOG.md`, verify `npm run check && npm pack --dry-run`, commit, and push `main` (manual rerun: `gh workflow run publish.yml -R ngvoicu/pi-cache-keeper --ref main -f dry_run=no`). Coordinate breaking releases with paired `pi-provimux` and Provimux `>= 8.1.15-pmx.2`.
