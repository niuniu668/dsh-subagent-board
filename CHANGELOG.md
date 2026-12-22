# Changelog

## v0.3.0 (2026-12-22) — OpenCode delegation moved to `dsh-opencode-acp`

### Changes
- **OpenCode subagent backend**: adapted the board to `dsh-opencode-acp@0.3.5` (`subagent_opencode`, one-shot, final assistant text only) after removing `@malipetek/dsh-external-agents` (`external_agents` / `acp-opencode`).
- Added `lib/opencode-settings.js`: safe read/atomic update of `~/.dsh/opencode-acp/settings.json` (`model` only; preserves `command`/`args`/`env`/`permission`/`cwdMode`/`cwdFixed`/`graceMs` and unknown fields; backup, retry, expected-model conflict checks, no silent overwrite on corrupt JSON).
- `GET /state` now returns an `opencode` view aligned with `settings.json`; `POST /prefs` validates drift and writes Codex `config.toml` / OpenCode `settings.json` / `prefs.json` as a compensated transaction with explicit conflict and rollback error codes (`OPENCODE_SETTINGS_CONFLICT`, `OPENCODE_SETTINGS_UNREADABLE`, `OPENCODE_SETTINGS_ROLLBACK_FAILED`, etc.).
- The browser mirrors an OpenCode `model` change to the running `dsh-opencode-acp` via same-origin `POST /.dsh-opencode-acp/settings` (the plugin caches settings in memory), with a non-blocking restart hint on failure; `404` (plugin absent) is ignored.
- `buildPreferencePrompt` now tells the model to call `subagent_opencode` with `description`/`prompt` only — never the removed `external_agents`, `acp-opencode`, or nonexistent model/effort args. Effort remains read-only “Managed by ACP”; UI copy and region/data-policy context titles updated.
- OpenCode model discovery now launches the CLI through `settings.json`'s `command`/`env` and uses `opencode models opencode --verbose` for live `contextWindow`/`defaultMaxTokens` (static `OPENCODE_MODEL_META` context fallback for all 10 curated models); legacy `llm.resolveModelInfo` enrichment only runs while an `acp-opencode`/`opencode` provider is actually registered. Windows `.exe` is spawned directly; `.cmd`/`.bat` keeps the `cmd.exe` path.
- The `command`/`env` are re-read before every probe (a change in the OpenCode delegation settings page applies on the next refresh without reloading the board), and Windows environment merging is case-insensitive so a `http_proxy` override no longer leaves a shadowing `HTTP_PROXY` behind.
- README / docs/DESIGN updated; new `test/opencode-settings.test.mjs`, expanded `test/opencode-cli.test.mjs` and `test/opencode-board.test.mjs`; existing `test/client.test.mjs` expectations updated.

### Verification
- `node --check index.js client.js lib/*.js` passed.
- `node --test test/*.test.mjs`: **166/166 passing** (was 140).
- `git diff --check` passed; an end-to-end smoke test of `dsh-opencode-acp@0.3.5` on DSH 0.3.0-rc.4 with opencode 1.19.6 completed (`status: completed`, final answer only, tokens 7831 in / 4 out).

## v0.2.0 (2026-12-19)

Incremental public release of `@local/dsh-subagent-board` on top of v0.1.0. Installation remains GitHub/local-directory based; no npm package is published in this release.

### Features
- **Codex 实时额度刷新 / live Codex quota refresh**: the quota adapter now calls `codex app-server --stdio` JSON-RPC `account/rateLimits/read` when the local rollout is missing/stale or the user refreshes. It maps `primary`→5h and `secondary`→7d, exposes `dataUpdatedAt` / `dataSource` / `dataStale`, strips account/credit fields, bounds stdout and child lifetime, and falls back safely to the local snapshot. `index.js` resolves proxy env from the installed `@deepseek-ai/dsh-subagent-codex` configuration without hardcoding ports; the client shows source labels, freshness and past-reset warnings.
- **agy 模型目录动态刷新 / dynamic agy model catalog**: the Host parses and folds `agy models` CLI output in a non-blocking, 5-minute cached probe (20s timeout, 30s retry cooldown, deduplicated, disposable), resolves `agyBin` / `proxyUrl` from `dsh-agy-link` config or pool without hardcoded ports, and treats the CLI result as the authoritative 8-model catalog (including `gemini-helium`, efforts `low/medium/high/xhigh`, default `high`). Latest-good snapshots survive outages/TTL refresh; pre-CLI fallbacks keep `llm` and static results from overwriting saved Helium preferences.
- Static fallback catalog and docs updated for the 8-model agy roster and Helium; live per-model effort validation continues to reject unsupported selections such as `gemini-helium/max`.

### Tests and fixes
- Added `test/codex-live-quota.test.mjs` (6 cases) and `test/agy-model-list.test.mjs` (10 cases), plus new client/quotas/live-efforts coverage. Fixed stale Codex rollout percentages being shown indefinitely and stale `dsh-agy-link` catalogs hiding newly available agy models.
- Verification: `node --test test/*.test.mjs` **111/111 passing**; `node --check index.js client.js lib/*.js` and `git diff --check` passed. Live read-only probes from v0.1.0 follow-up work confirmed Codex `dataSource=live`, fresh 5h/7d values and an 8-model agy catalog; GUI rendering was not screenshot-verified.

## v0.1.0 (2026-12-18)

Initial public release of `@local/dsh-subagent-board` for DeepSeek Harness (`^0.3.0-rc.4`).

### Features
- Dedicated `conversation.view` page tab (`子代理` / `Subagents`, `id: subagent-board`, `order: 30`) alongside Chat, Trajectory, and Memory.
- Subagent model and reasoning effort selectors for **agy**, **Codex**, and **WorkBuddy (`wb`)**:
  - Live `llm` capability discovery (`listModels` + `resolveModelInfo`) with 2s timeout, in-process last-good snapshot fallback, and static catalog fallback (`lib/catalog.js`).
  - Dynamic `wb` allowlist intersection via `subagentModelSelection.allowedRoutes()` (fallback to static `wb` catalog IDs when unavailable/malformed) and automatic migration of disallowed/unsupported stored preferences.
  - Safe atomic top-level TOML updates (`model` / `model_reasoning_effort`) for `~/.codex/config.toml` with timestamped backups and rollback/conflict guards.
  - Dynamic `systemPrompt.section` injection (`order: 850`) for `agy` and `wb` preferences plus actual on-disk Codex state.
- Independent 4-provider quota cards with 60s in-memory caching and stale-data fallback:
  - **OpenCode Go** (`OPENCODE_GO_API_KEY` usage API)
  - **agy** (`~/.dsh/agy-accounts/pool.json`, multi-account rows, source freshness indicator `dataUpdatedAt`/`dataStale`, and manual per-account/all-account sync via `/plugins/agy-link/pool/refresh-quota`)
  - **Codex** (latest `~/.codex/sessions/**/*.jsonl` `rate_limits` snapshot)
  - **WorkBuddy** (`dsh-connect-workbuddy` CLI status with `ELECTRON_RUN_AS_NODE=1`)
- Loopback-only HTTP routes (`GET /state`, `POST /prefs`, `POST /refresh`) with `Origin`/`Host` validation and serialized saves with baseline conflict detection (`409`).
- Theme-token-only styling (`--dsw-alias-*`) and Chinese/English localization (`zh` / `en`).

### Verification
- Verified offline with `node --check index.js client.js lib/*.js` and `node --test test/*.test.mjs` (93/93 tests passing on Node.js with zero external dependencies).
