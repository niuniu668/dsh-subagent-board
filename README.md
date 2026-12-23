# Subagent board · 子代理面板

> **English summary:** `@local/dsh-subagent-board` is a zero-dependency [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) (`^0.3.0-rc.4`) plugin that adds a **Subagents** (`子代理`) tab to `conversation.view` alongside Chat, Trajectory, and Memory. It lets you inspect **OpenCode Go / agy / Codex / WorkBuddy** quotas at a glance, trigger manual `agy` quota sync with source-freshness indicators, refresh the WorkBuddy model catalog on demand (or automatically when stale), and configure live-discovered models and reasoning effort levels for **agy**, **Codex**, **WorkBuddy (`wb`)**, and **OpenCode (`opencode`)** subagents.

`@local/dsh-subagent-board` 是 DeepSeek Harness（DSH `0.3.0-rc.4+`）的 Web / Desktop 插件：在对话页顶部「对话 / 轨迹 / 记忆」标签旁增加「**子代理**」页面（`conversation.view`，`id="subagent-board"`，`order=30`），一屏查看 **OpenCode Go / agy / Codex / WorkBuddy** 四家额度（含 agy 源采样新鲜度提示与手动同步），并支持基于实时模型能力与路由白名单的 **agy / codex / wb / opencode** 子代理模型与推理档位切换。

- **适用版本**：DSH `^0.3.0-rc.4`（兼容 DSH `0.3.0-rc.4+` Desktop / Web profile）
- **当前版本**：`v0.4.0`（2026-12-23；新增四家模型目录来源/新鲜度徽标、WorkBuddy 模型手动/自动刷新与手动「更新即授权」，详见 [CHANGELOG.md](./CHANGELOG.md)）
- **依赖与构建**：仅使用 Node.js 22+ 内置模块与 DSH 运行时内置 React，无需额外 npm 依赖或构建步骤
- **挂载位置**：`conversation.view` 会话视图标签页（对话 / 轨迹 / 记忆 / **子代理**）

## 功能特性

1. **独立视图页面**：页头包含标题、副标题、面板读取时间与刷新按钮；下方依次为子代理默认配置区与四家额度卡片。宽屏自适应网格，窄屏自动换行/单列，不占用输入框下方空间。
2. **实时模型目录、推理档位与路由白名单**：
   - 静态基础目录定义在 `lib/catalog.js`（不对特定模型硬编码档位上限）；Host 在 `GET /state`、`POST /prefs` 及激活预热时通过 `ctx.get('llm')` 实时查询各模型支持的推理档位与默认档位（`listModels` + `resolveModelInfo`，兼容 `reasoning.efforts` / `reasoning.supportedEfforts` / `defaultEffort`）。
   - **agy**：针对 DSH `llm`（`dsh-agy-link`）账号级 catalog 30 分钟轮询可能滞后的情况，面板 Host 内置缓存式 `agy models` CLI 动态发现（5 分钟内存缓存、`20s` 子进程超时、激活后台预热、过期后台刷新，不阻塞 `GET /state` 与 `POST /prefs`），从 `dsh-agy-link` 配置（`SyncedConfig` / `configEditor` / `loader`，回退 `pool.json` 账号 `proxyUrl` 与 `process.env`，不硬编码端口）读取代理与 `agyBin`（兼容 `systemHome: true` 主账号与独立 `dir` 隔离账号）；解析并折叠 effort 后缀为真实基础模型（当前如 8 个基础模型含 `gemini-helium`、`efforts=[low,medium,high,xhigh]`、`defaultEffort=high`）。`agy` CLI 结果作为权威目录（`replaceModels: true`）不会被旧 `llm`（`antigravity`）缓存覆盖；CLI 尚未就绪或失败时先保留最近成功快照，否则依次回退 `llm` (`antigravity`/`agy`) 与包含 `gemini-helium` 的 `lib/catalog.js` 静态目录（临时 fallback 不会覆盖已保存的 `gemini-helium` 偏好）。
   - **codex**：`gpt-6.3-astra`、`gpt-6.2-sol` 等与 `low/medium/high/xhigh/max`（旧偏好中的 `minimal` 在读取时自动迁移为 `low`）。
   - **wb（WorkBuddy）**：将 `llm.listModels('workbuddy')` 与当前允许的 subagent 路由白名单取交集（优先读取 Host `ctx.get('subagentModelSelection')?.allowedRoutes()` 中 `provider === 'workbuddy'` 的路由；若该服务不可用或返回异常形态，则退化为与静态 `CATALOG.providers.wb.models` 的 ID 集合取交集，避免暴露未授权路由），再读取每个允许模型的真实支持档位与默认档位（model 不带 `workbuddy/` 前缀）。
   - **opencode（OpenCode CLI，`dsh-opencode-acp`）**：由 `dsh-opencode-acp` 插件注册 `subagent_opencode` 一次性子代理（只回最终答案，不回过程）。面板通过 `lib/opencode.js` 的 `createOpencodeCatalog`（5 分钟缓存、`opencode models opencode --verbose` 只读探测，支持注入 `opencodeCatalog`/`runOpencode` 离线测试）动态拉取本机模型列表并解析 `limit.context`/`limit.output`；若设置文件存在，用它保存的 `command`/`env` 启动 CLI（Windows 仅 `.cmd/.bat` 走 `cmd.exe`，`.exe` 直启）。CLI 失败或为空时依次回退 `lastGood` 快照与 `lib/catalog.js` 静态兜底（含 10 个模型的 `contextWindow` 兜底）；不读取 `dsh-opencode-acp` 的 `catalog.json`。历史 `acp-opencode` 路由的 `llm.resolveModelInfo` 只在 `llm.listProviders()` 仍报告该路由时才尝试（向后兼容；迁移后不再依赖它）。面板在模型下拉旁只读展示格式化容量（如 `上下文 4M` / `Context 4M`，无值时显示 `上下文未知`），以及 `OPENCODE_MODEL_META` 的「是否海外 / 大陆直连」与「数据收集 / 训练政策」徽标（hover `title` 展示官方说明、核对日期与文档链接）。模型选择直接写入 `~/.dsh/opencode-acp/settings.json`（仅改 `model`，保留其它字段；由浏览器同源 `POST /.dsh-opencode-acp/settings` 热同步），`subagent_opencode` 没有 model/effort 参数；档位由 OpenCode ACP 会话托管（面板只读禁用并显示「由 ACP 托管」/「Managed by ACP」）。不阻塞 `GET /state` 或影响其余三家。
   - 客户端按当前选中模型动态渲染合法档位并自动适配默认值；若磁盘偏好中的模型或档位不再合法（例如受限模型仅支持 `high`），Host 会自动迁移为合法值并落盘。若实时发现超时（2s）或不可用，优先降级到进程内最近一次成功的实时能力快照（仍按最新允许集合过滤），其次回退静态目录。
   - **模型目录来源与新鲜度徽标**：`GET /plugins/subagent-board/state` 的 `options.providers[<id>]` 对四家统一暴露 `catalogSource`（`live` / `cache` / `last-good` / `static` / `fallback`）、`catalogUpdatedAt`（ISO 采样时间或 `null`）、`catalogStale`（布尔）及可选脱敏 `catalogError`（`opencode` 同时保留既有 `source`/`updatedAt`/`error` 字段以向后兼容）。UI 在每行 provider 标题旁渲染对应徽标（如「实时 · HH:MM」「缓存 · HH:MM」「! 上次结果 · HH:MM」「! 静态目录」「! 降级合并 · HH:MM」），过期或回退使用 warn 色并加 `!` 前缀，hover `title` 说明来源与含义；页头与额度卡仍仅显示各自的额度采样时间，不会与模型目录时间混淆。
   - 注意：`opencode` 自动刷新仍执行 `opencode models opencode --verbose`（不带 `--refresh`，仅读本地 CLI 缓存）；`codex` 在 DSH `llm` 未注册时标为 `static`，注册但以 `replaceModels: false` 合并时如实标为 `fallback`（`catalogStale: true`）。
   - **wb 模型目录手动/自动刷新**：WorkBuddy 上游模型目录由 `dsh-connect-workbuddy` 缓存（默认 5 分钟轮询），新增/下线模型可能滞后。wb 行提供「更新模型」/`Update models` 按钮：点击后依次同源 `POST /plugins/subagent-board/models/refresh`（`{ "provider": "wb" }`）、若响应携带 `upstream.browserRoute` 则按其 `browserMethod`（必要时带 `browserBody`）同源调用、再 `POST /plugins/subagent-board/models/authorize`（`{ "provider": "wb" }`）把上游新增模型加入子代理白名单，最后重新 `GET /state` 取得最新列表。成功显示「已更新 · 授权 N 个新模型 · HH:MM」（N 来自 authorize 的 `added.length`；N=0 显示「已更新 · 无新模型」）；任一步失败或超时（多段整体预算 60 秒）保留旧列表、显示可读错误并允许重试，绝不假报成功。页面可见且 wb `catalogStale === true` 时，90 秒轮询最多每 15 分钟静默自动触发一次刷新（失败不打扰；若静默刷新进行中用户点击手动按钮，会排队在静默结束后执行一次手动刷新）。⚠️ **风险提示：只有手动点击会授权上游新增模型（可能包含高价模型）；自动刷新只更新目录，绝不修改白名单。**
3. **四家额度卡片与 agy 同步/新鲜度提示**：
   - 显示各窗口进度条、百分比和重置时间；agy 支持多账号分行显示、源采样时间（「数据截至」）及过期预警（未知时间、采样超过 75 分钟或窗口已到重置点）；WorkBuddy 显示积分余额。
   - **手动同步 agy 额度**：在已授权的 DSH 会话中点击账号旁的「同步 agy 额度」，浏览器同源调用 `POST /plugins/agy-link/pool/refresh-quota` 并轮询刷新账号池（33 秒上限），确认同组采样时间推进后更新卡片。
4. **独立缓存、重启保留与故障降级**：四家适配器独立抓取、各自内存缓存 60 秒；成功读数原子持久化到非敏感磁盘缓存 `~/.dsh/subagent-board/quota-cache.json`（仅白名单字段：窗口百分比/重置时间、积分、套餐、`lastSuccessAt`、`dataUpdatedAt`/`dataSource`，绝不保存 token、错误原文、堆栈或邮箱）。插件升级/重载或首次刷新失败时，若有上次成功缓存则保留旧值并标 `stale: true`（显示「缓存/陈旧」与「上次成功 HH:MM」）；若无旧值则返回 `ok: false, stale: false` 且不显示 `0` 或旧余额，不阻塞其余三家或面板打开。
5. **主题与双语**：严格使用 DSH 的 `--dsw-alias-*` 主题 tokens（自适应明/暗主题），支持中英文（`zh` / `en`）。

## 安装方式

### 方式一：通过 DSH CLI 从 GitHub 安装

将插件添加到目标 profile（例如 `web` 或 `desktop`）：

```bash
dsh plugin --profile web add github:niuniu668/dsh-subagent-board#main
```

若使用 Desktop profile：

```bash
dsh plugin --profile desktop add github:niuniu668/dsh-subagent-board#main
```

### 方式二：从本地克隆目录安装

```bash
git clone https://github.com/niuniu668/dsh-subagent-board.git
dsh plugin --profile web add ./dsh-subagent-board
```

也可在 DSH Desktop/Web 的 **Plugins** 页面选择本地插件目录，或在支持 `plugin_manager` 工具的会话中使用 `plugin_manager` 安装该本地目录。安装并重载 profile 后，打开任意对话，点击顶部标签栏的「**子代理**」即可使用。

## 设置如何生效（重要）

| 子代理 | 面板保存后的效果 | 生效范围 |
|---|---|---|
| **codex** | 原子更新 `~/.codex/config.toml` 的顶层 `model` 与 `model_reasoning_effort` 两个 key；改前先写 `config.toml.bak-before-subagent-board-<时间戳>` 原始字节备份；文件其它内容（注释、表、未知字段、换行）保持不变。下一次 Codex 启动时读取新配置。 | **全局**：也会影响在终端直接运行的 `codex`。 |
| **agy** | 保存到 `~/.dsh/subagent-board/prefs.json`；Host 通过动态 `systemPrompt.section` 告知模型：调用 `agy_ask` 时传 `model=<所选>`、`effort=<所选>`（用户当前请求明确指定其它值时例外）。 | 通过模型遵循系统提示词生效；不直接改写工具入参，也不修改其它插件源码。 |
| **wb** | 同上，告知模型：调用 `subagent(provider="workbuddy", model="<id>", reasoning_effort="<所选>")`（model 不带 `workbuddy/` 前缀）。 | 同上。 |
| **opencode** | 原子更新 `~/.dsh/opencode-acp/settings.json` 的 `model`（保留 command/args/env/permission 等所有其它字段与未知字段；修改前写 `settings.json.bak-before-subagent-board-<ts>` 备份；损坏文件不静默覆写，报 `OPENCODE_SETTINGS_UNREADABLE`）。保存成功后由浏览器同源 `POST /.dsh-opencode-acp/settings` 把新 model 同步到运行中的 `dsh-opencode-acp`（该插件启动时把设置缓存在内存；404 忽略，401/网络失败提示重启或到 OpenCode 委派页保存）。Host 通过 `systemPrompt.section` 指导调用 `subagent_opencode`：只有 `description`、`prompt`（可选 `name`），**不得传 model/effort**；当前模型来自 settings.json，档位由 OpenCode ACP 会话托管。 | 热同步成功时下一次 `subagent_opencode` 调用生效；不修改 `~/.dsh/profiles/**` 或 DSH 本体。 |

> **设计说明**：DSH 的 `tools/pre-execute` 仅支持 allow/deny/cancel/ask，`tools/execute` 仅允许修改 signal；为避免侵入其它插件定义，本插件选择 `systemPrompt.section` 扩展点在每步动态读取当前偏好。

## 数据来源与隐私

| 来源 | 读取位置 | 说明 |
|---|---|---|
| OpenCode Go | DSH 凭据 `OPENCODE_GO_API_KEY`（优先 `ctx.credentials.resolve`，回退 `~/.dsh/.credentials.yaml` 的 refs 与 `~/.local/share/opencode/auth.json`），`GET https://opencode.ai/zen/go/v1/usage` | 只读取并展示 5h / 周 / 月 `percent` 与重置时间；Bearer token 仅在 Host 进程内存中使用，不落盘、不写日志、不返回前端。 |
| agy | `~/.dsh/agy-accounts/pool.json` 的 `accounts[].quotas` | 只展示启用账号，优先使用 `google` 组，否则取首个可用组，展示采样时间、5 小时与周剩余额度及重置时间。 |
| Codex | 本地 `~/.codex/sessions/**/*.jsonl` 最新 `rate_limits` 事件（快速/降级路径）+ `codex app-server --stdio` JSON-RPC `account/rateLimits/read`（实时路径） | 展示 primary (5h) / secondary (7d) 已用百分比、重置时间、`planType`、采样时间（「数据截至」）及过期/已过重置点预警；当本地快照缺失/过期或点击「刷新额度」时实时查询，仅读取数值与套餐字段，忽略账号 ID 与积分明细。 |
| WorkBuddy | `node <profile>/node_modules/dsh-connect-workbuddy/lib/bin.js status --json` | 通过 `ELECTRON_RUN_AS_NODE=1` 读取 `regions.cn.credits` 积分余额，限制 stdout 上限与超时；当已登录但返回 `creditsError`（如上游边缘 401 拒绝）时，按失败处理返回 `WorkBuddy credits unavailable`（若命中边缘/HTTP 401 则附带受控 `errorCode: 'WB_AUTH_401'`，前端展示友好重新登录提示，不透传原文/token）。有缓存（含磁盘缓存）时返回 `ok=false, stale=true` 并保留上次成功余额与 `lastSuccessAt`；无旧值时返回 `ok=false, stale=false, credits=null` 且不显示 `0` 或伪余额。兼容 `dsh-connect-workbuddy` 5.40.2 及 5.41.2+。 |
| OpenCode 模型目录 | `~/.dsh/opencode-acp/settings.json` 的 `command`/`env` + `opencode models opencode --verbose`（`lib/opencode.js`）；失败时回退 `lastGood` / 静态兜底 | 仅用于子代理「OpenCode」行的模型下拉与只读上下文容量（与 OpenCode Go 额度卡相互独立）。动态发现、5 分钟缓存、失败回退 `lastGood` 或静态兜底。 |
| OpenCode 地区与数据政策 | `lib/catalog.js` `OPENCODE_MODEL_META`（手工核对静态表） | 来源于 OpenCode 官方 Console 模型文档（`https://opencode.ai/docs/console/models/`，原 `/docs/zen/` 重定向至此）与本机 CLI/API 可达性实测（2026-12-21）。`models.dev/api.json` 与本地 `~/.cache/opencode/models.json` **不含**地区、托管地、保留期或训练字段。未收录的动态模型一律标为 `unknown`（未知），并附官方文档查询入口。 |
| OpenCode 委派设置 | `~/.dsh/opencode-acp/settings.json` | 面板只读写 `model` 并原样保留 `command`、`args`、`env`、`permission`、`cwdMode`、`cwdFixed`、`graceMs` 等其它字段；`runs.json` 的会话 id/耗时/token 记录由 `dsh-opencode-acp` 自带设置页展示，本面板不读取（避免把运行细节带进主上下文）。 |

### OpenCode「是否海外」与「收集数据」字段说明与更新方法

OpenCode 行在模型下拉与上下文徽标旁额外显示两个简短只读徽标（`region` 与 `dataPolicy` 字段合并在 `options.providers.opencode.models[]`，不影响 `agy` / `codex` / `wb`）：

- **是否海外（`region` + `hosting` + `regionNote`）**：区分服务托管地（官方声明 `All our models are hosted in the US and EU.`，即 `hosting: 'us-eu'`）与中国大陆网络可达性实测：
- `direct`（「大陆直连」/`Direct`）：实测大陆直连 CLI 可用；托管地（`hosting: 'us-eu'`）不再拼进徽标，只放在悬停 `title` 的说明里（与 `regionNote` 去重）；
  - `overseas`（「需海外网络」）：实测直连报地区不可用，走代理可用；
  - `restricted`（「地区受限」）：官方/API 返回 `RegionError`；
  - `unknown`（「地区未知」）：未收录或未实测，hover 提示查阅 `https://opencode.ai/docs/console/models/`。
- **收集数据（`dataPolicy` + `dataNote`）**：基于官方 Console 文档 Free models 与 Privacy 例外清单（逐模型说明）：
  - `no-train-zdr`（「不训练 · 零保留」）：官方明确零保留且不用于训练；
  - `no-train-retained`（「不训练 · 有保留」）：官方明确不用于训练，但有保留期或滥用审查（如 30 天保留）；
  - `feedback`（「收集反馈」）：官方 Free models 栏注明用于收集反馈，Privacy 例外清单未单列，保留/训练细则需进一步核实；
  - `may-train`（「可能用于训练」）：官方明确免费期收集/记录数据用于或可能用于改进/训练模型（含 NVIDIA 免费试用端点条款）；
  - `unknown`（「数据政策未知」）：未核实，hover 提示查阅官方文档。
- **如何更新 / 未知时查询**：免费模型列表与条款可能随时轮换。核对 `https://opencode.ai/docs/console/models/#privacy`（及 OpenCode Console 工作区 `Settings › Privacy`）并按需实测可达性后，更新 `lib/catalog.js` 中的 `OPENCODE_MODEL_META` 与 `metaUpdatedAt`；运行 `node --test test/*.test.mjs` 验证即可。

### Codex 源新鲜度、实时刷新与代理环境说明

- **「数据截至」与来源标签**：Codex 卡片展示采样时间（`dataUpdatedAt`，取自本地 rollout 事件 `timestamp` / 文件 mtime 或实时 RPC 读取时间）及来源标签（`本地缓存` / `实时`）。当源时间缺失、超过 5 小时或窗口已过重置点（`resetsAt <= now`）时，卡片会显示 `数据可能已过期`（含 `已过重置时间`）警告。
- **实时与降级策略**：`getSnapshot` 在本地快照新鲜且未过重置时间时直接返回本地结果（避免无谓启动子进程）；若本地缺失或已过期，或用户触发手动刷新（`POST /plugins/subagent-board/refresh` / `GET /state?refresh=1`），Host 通过 `codex app-server --stdio` 发送 `initialize` → `initialized` → `account/rateLimits/read` 获取实时额度。若实时 RPC 失败或超时，自动保留本地快照（标注陈旧/过期与简短可读错误），不阻塞其它三家。
- **代理与进程环境**：DSH Host 在启动 `codex app-server` 时会从 `@deepseek-ai/dsh-subagent-codex`（entry id `subagent-codex`）的配置读取代理等环境变量（如 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`），不在插件源码中硬编码代理端口。解析顺序为：
  1. `ctx.get('config')?.resolveConfigByPackage('@deepseek-ai/dsh-subagent-codex')`（若存在非空 `env`；由于 DSH `SyncedConfig<C>` 仅映射 `Volatile` 字段，空 `{}` 或缺失时会继续回退）；
  2. `ctx.get('configEditor')?.configuration()` / `entries()` 与 `ctx.get('loader')?.entries()`（依次读取 `entry.fiber?.effectiveConfig`、`entry.fiber?.config` / `rawConfig`、`entry.options?.config`，以及 `inherited` / `override` 层）；
  3. 当该 bundle 未挂载进 `loader` / `configEditor`（例如 profile `package.json` 未包含 `@deepseek-ai/dsh-subagent-codex`、但 `cordis.patch.yml` 仍保留 `id: subagent-codex` 配置）时，通过 `ctx.get('profileContext')`（或显式 `homeDir`）按层读取 `cordis.patch.yml`（profile → home → overlays）中的 `subagent-codex` `config.env`；
  4. 最终与基础 `process.env` 合并（Windows 下按大小写无关覆盖冲突代理键）。

### agy 源新鲜度与同步说明

- **「数据截至」显示 agy-link 源采样时间**；页头时间、`updatedAt` 与 `lastSuccessAt` 反映面板读取时间。
- 采样时间未知、超过 75 分钟（默认 60 分钟轮询 + 15 分钟宽限）或任一显示窗口已到重置点时，卡片会显示陈旧警告。
- 点击 **「同步 agy 额度」** 时，浏览器以 `credentials: 'same-origin'` 请求 `POST /plugins/agy-link/pool/refresh-quota`（需要有效 DSH 会话；匿名本地访问可能返回 401）。面板 Host 本身不读取或代理会话 Cookie。

### Host HTTP 路由与并发保护

五个路由使用 `auth: 'anonymous'` 并强制严格本地回环校验（socket 须为 `127.0.0.1` / `::1`，`Host` 须为 `localhost` / `127.0.0.1` / `[::1]`，POST 还校验 `Origin` 与 `Host` 同源）：

- `GET /plugins/subagent-board/state[?refresh=1]` → `{ ok, prefs, options, quota, codex, opencode, meta }`
- `POST /plugins/subagent-board/prefs`（`{ prefs, base? }`）→ 校验与并发基线检查（冲突返回 `409 PREFS_CONFLICT` / `CODEX_CONFIG_CONFLICT` / `OPENCODE_SETTINGS_CONFLICT`；settings 损坏返回 `500 OPENCODE_SETTINGS_UNREADABLE`），串行保存并在需要时原子更新 `~/.codex/config.toml` 与 `~/.dsh/opencode-acp/settings.json`；任一步失败会回滚已写入的另一个文件，或返回明确错误码与备份路径。
- `POST /plugins/subagent-board/refresh`（`{}` 或 `{ provider }`）→ `{ ok, quota }`
- `POST /plugins/subagent-board/models/refresh`（`{ provider: 'wb' }`）→ `{ ok, provider, upstream? }`：尽力刷新上游 WorkBuddy 模型目录后返回最新 wb 模型视图；需要浏览器认证时在 `upstream.browserRoute`（可含 `browserMethod`/`browserBody`）给出同源刷新路径，其它 provider 返回 `400 INVALID_PROVIDER`。
- `POST /plugins/subagent-board/models/authorize`（`{ provider: 'wb' }`）→ `{ ok, added, upstreamTotal, allowedTotal, changed }`：仅由手动「更新模型」触发，把上游真实存在但白名单缺失的 WorkBuddy 模型经 DSH `configEditor` 追加到子代理白名单（幂等，无新增时不写文件）。`configEditor` 不可用返回 `501 AUTHORIZE_UNAVAILABLE`，读写失败返回 `500 AUTHORIZE_FAILED`。**自动刷新/轮询不会调用此路由。**

数据文件位置：
- 偏好文件：`~/.dsh/subagent-board/prefs.json`
- 非敏感额度缓存：`~/.dsh/subagent-board/quota-cache.json`（仅保存上次成功的窗口/积分/套餐/`lastSuccessAt` 等白名单字段，不保存 token、错误原文、堆栈或邮箱；原子写盘 `0600`，损坏自动忽略）
- Codex 配置：`~/.codex/config.toml`（备份 `config.toml.bak-before-subagent-board-*`）
- OpenCode 配置：`~/.dsh/opencode-acp/settings.json`（备份 `settings.json.bak-before-subagent-board-*`）
- 短期读取缓存：Host 进程内存 TTL 60 秒

## 已知限制

- 面板只负责把 OpenCode 模型偏好写入 `dsh-opencode-acp` 的 settings；OpenCode 的思考档位、工具/权限与运行历史由 `dsh-opencode-acp` 托管（它只回传最终答案）。若 `dsh-opencode-acp` 未安装/未启用，或 command 路径不可用，面板仍可显示模型目录但委派可能失败；需先配置好该插件。
- 若本机 `dsh-agy-link` 的 `agy_ask` 桥本身不可用或模型目录不匹配，面板仅传递用户选定的参数，无法修复外部桥插件自身错误；`codex` 与 `wb` 不受影响。
- 当前版本不含「近 N 次委派历史」。
- **验证边界说明**：已通过 197 项离线单测/集成测试（含模型目录来源/采样时间/陈旧徽标、wb 模型刷新与授权幂等/并发/去重/守卫/脱敏、自动路径不授权、`lib/opencode-settings.js`、`subagent_opencode` 提示词、verbose/静态上下文、热同步/冲突/回滚等）与本地 Host 路由 / 真实 `subagent_opencode` 冒烟验证；尚未使用 CUA 对运行中的 DSH Desktop GUI 窗口进行真实界面截图采集，页面实际视觉渲染需以本地运行结果为准。

## 开发与测试

在仓库根目录执行（Node.js 22+，无第三方测试依赖）：

```bash
node --check index.js client.js lib/*.js
node --test test/*.test.mjs
```

所有测试均为离线运行，使用 mock 与 `os.tmpdir()` 临时目录，不会修改真实 `~/.codex/config.toml`、`~/.dsh`（含 `~/.dsh/opencode-acp/settings.json`）或访问外网。

## 仓库结构

```text
dsh-subagent-board/
  package.json / cordis.patch.yml    bundle 清单与挂载配置
  index.js                           Host apply、HTTP 路由、systemPrompt、偏好协调
  client.js                          无构建单文件 Client 插件（conversation.view 独立页面）
  lib/catalog.js                     静态基础目录与模型/档位查询 helper
  lib/opencode.js                    OpenCode CLI 模型目录/上下文发现与缓存（支持 settings.command 与 --verbose）
  lib/opencode-settings.js           ~/.dsh/opencode-acp/settings.json 的安全原子读写（仅改 model，备份/冲突/回滚）
  lib/prefs.js                       偏好校验、迁移与原子读写
  lib/codex-config.js                顶层 TOML 两 key 的安全更新与备份
  lib/quotas.js                      四家额度 adapter + 60s 缓存 + 降级
  locale/en.json / locale/zh.json    插件管理元数据
  icon.svg                           原创图标
  test/*.test.mjs                    197 项单测与 Host 路由集成测试
  docs/DESIGN.md                     设计与实现说明
```

## 收录声明 / Listing statement

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

## License

[MIT](./LICENSE)
