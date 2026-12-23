# Changelog

## v0.4.0 (2026-12-23) — 模型目录来源/陈旧徽标、WorkBuddy 模型刷新与「更新即授权」

### 新增功能
- **四家模型目录来源与新鲜度徽标**：`GET /plugins/subagent-board/state` 的 `options.providers[<id>]` 统一返回 `catalogSource`（`live` / `cache` / `last-good` / `static` / `fallback`）、`catalogUpdatedAt`（ISO 采样时间或 `null`）、`catalogStale`（陈旧布尔标记，15 分钟阈值或回退/静态时为 `true`）与可选脱敏 `catalogError`；`opencode` 保留原 `source` / `updatedAt` / `error` 字段向后兼容。前端在四家 provider 标题旁显示对应徽标（如「实时 · HH:MM」「缓存 · HH:MM」「! 上次结果 · HH:MM」「! 静态目录」「! 降级合并 · HH:MM」），回退/过期使用 warn 色与 `!` 前缀，hover `title` 展示来源说明、采样时间与脱敏错误，与页头/额度卡的额度时间严格分离。
- **WorkBuddy 模型目录刷新**：新增 `POST /plugins/subagent-board/models/refresh`（`{ provider: "wb" }`，Host 端尽力刷新上游并返回与 `options.providers.wb` 同构的最新目录视图；上游刷新路由需浏览器会话认证时通过 `upstream.browserRoute` 告知前端同源调用，不伪造 cookie）。wb 行新增「更新模型」/`Update models` 按钮；页面可见且 wb `catalogStale === true` 时，90 秒轮询最多每 15 分钟（`WB_MODELS_AUTO_REFRESH_MS`）静默触发一次自动刷新。
- **手动「更新即授权」**：新增 `POST /plugins/subagent-board/models/authorize`（仅接受 `{ provider: "wb" }`）。手动点击「更新模型」依次执行：`POST /models/refresh` → 可选同源 `upstream.browserRoute`（`browserMethod`/`browserBody`）→ `POST /models/authorize` → `GET /state`。Host 通过 DSH 官方 `configEditor`（`configuration()`/`entries()` + `editRow`）向 `@deepseek-ai/dsh-tool-subagent/model-selection-settings` 的 `allowedModels` 追加当前 `llm.listModels('workbuddy')` 上游真实存在且尚未授权的路由（不先与白名单取交集、只写 `provider: 'workbuddy'`），保留 `enabled`/`defaultModel`/其它字段与其它 provider 路由；无新增不调用 `editRow`。成功显示「已更新 · 授权 N 个新模型 · HH:MM」（N=0 显示「已更新 · 无新模型」）。

### 安全与边界
- **自动路径绝不授权**：90 秒轮询、`GET /state`（含 `?refresh=1`）、15 分钟静默自动刷新与 `POST /models/refresh` 均不调用 authorize、绝不修改白名单；只有手动点击会授权上游新增模型（可能包含高价模型，UI title 与文档已明示风险）。
- 两个新路由沿用 `auth: 'anonymous'` + loopback socket/`Host` 校验（`rejectNonLocal`）+ `Origin` 同源校验 + POST 方法闸（405 `Allow: POST`）+ 4KB JSON body 限制；仅接受 `provider: 'wb'`（其它值 400 `INVALID_PROVIDER`）。
- 授权永不关闭白名单、永不清空 `allowedModels`、永不写入其它 provider；错误路径返回固定脱敏短文案（`501 AUTHORIZE_UNAVAILABLE`、`500 AUTHORIZE_FAILED`、更高层覆盖 `409 AUTHORIZE_OVERRIDDEN`），不回显原始上游错误、token 或响应体；`catalogError` 经 `safeMessage` 脱敏。
- 手动流程共享 in-flight 守卫与 `AbortController`（多步整体预算 60 秒 `WB_MODELS_REFRESH_TIMEOUT_MS`），纳入面板请求追踪集合，页面隐藏或卸载时中止 refresh、browserRoute、authorize 请求并清理定时器与状态。

### 复核修复与加固（wb Kimi-K3.2-Flash 复核）
- Host `authorize` 增加 board 内串行队列，避免并发点击/多标签同时通过前置检查后重复调用 `editRow`；`added`/`changed`/`allowedTotal` 改为回报加锁的 `editRow` 回调内实际追加的结果；`extractAllowedModelRoutes` 按 `(provider, model)` 去重，避免既有重复项写回后触发 `allowedRoutes()` 的重复路由拒绝；`configuration()`/`entries()` 同步读取异常映射为脱敏 500。
- 前端静默自动刷新进行中点击「更新模型」不再被静默吞掉，而是排队一次手动授权刷新并立即显示「更新中…」；旧 run 延迟结束不会清除新 run 的 in-flight 锁；手动/自动共享整体超时预算由 20s 调整为 60s（避免多段同源调用与 Loader reconcile 被 20s 截断后误报失败），超时 abort 使用标准 `AbortError` 并显示本地化「请求超时」。
- 清理 `buildWorkbuddyProviderFromDiscovered` 重复构建、`agyCliCatalogMeta` 冗余分支；`refreshWorkbuddyModels` 的 `discoverCatalog` 分支兼容 `{ wb }` 扁平结构与 `{ providers: { wb } }`，并尊重 `replaceModels: false`（标为 `fallback`）。`lib/quotas.js` Codex `clientInfo.version` 同步至 `0.4.0`。README/DESIGN 与代码同步。

### 验证
- `node --check index.js client.js lib/*.js` 与 `git diff --check` 通过。
- `node --test --test-timeout=15000 test/*.test.mjs`：**197/197 全绿**（v0.3.0 的 166 项增至 197 项：含目录来源徽标、`models/refresh`、`models/authorize` 幂等/并发/去重/守卫/脱敏、前端四段顺序、自动路径不授权、静默中手动点击排队、超时与隐藏/卸载中止等），复核后连跑两次确认稳定。测试全部使用临时 homeDir 与注入 fake，不读写真实用户 profile、不访问外网。尚未做运行中 GUI 的 CUA 截图或对活体 7691 的真实写白名单调用。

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
