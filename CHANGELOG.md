# Changelog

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
