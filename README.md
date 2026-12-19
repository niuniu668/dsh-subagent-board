# Subagent board · 子代理面板

> **English summary:** `@local/dsh-subagent-board` is a zero-dependency [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) (`^0.3.0-rc.4`) plugin that adds a **Subagents** (`子代理`) tab to `conversation.view` alongside Chat, Trajectory, and Memory. It lets you inspect **OpenCode Go / agy / Codex / WorkBuddy** quotas at a glance, trigger manual `agy` quota sync with source-freshness indicators, and configure live-discovered models and reasoning effort levels for **agy**, **Codex**, and **WorkBuddy (`wb`)** subagents.

`@local/dsh-subagent-board` 是 DeepSeek Harness（DSH `0.3.0-rc.4+`）的 Web / Desktop 插件：在对话页顶部「对话 / 轨迹 / 记忆」标签旁增加「**子代理**」页面（`conversation.view`，`id="subagent-board"`，`order=30`），一屏查看 **OpenCode Go / agy / Codex / WorkBuddy** 四家额度（含 agy 源采样新鲜度提示与手动同步），并支持基于实时模型能力与路由白名单的 **agy / codex / wb** 子代理模型与推理档位切换。

- **适用版本**：DSH `^0.3.0-rc.4`（兼容 DSH `0.3.0-rc.4+` Desktop / Web profile）
- **当前版本**：`v0.2.0`（2026-12-19；新增 Codex 额度实时 RPC 刷新、agy 模型动态发现与 `gemini-helium`，详见 [CHANGELOG.md](./CHANGELOG.md)）
- **依赖与构建**：仅使用 Node.js 22+ 内置模块与 DSH 运行时内置 React，无需额外 npm 依赖或构建步骤
- **挂载位置**：`conversation.view` 会话视图标签页（对话 / 轨迹 / 记忆 / **子代理**）

## 功能特性

1. **独立视图页面**：页头包含标题、副标题、面板读取时间与刷新按钮；下方依次为子代理默认配置区与四家额度卡片。宽屏自适应网格，窄屏自动换行/单列，不占用输入框下方空间。
2. **实时模型目录、推理档位与路由白名单**：
   - 静态基础目录定义在 `lib/catalog.js`（不对特定模型硬编码档位上限）；Host 在 `GET /state`、`POST /prefs` 及激活预热时通过 `ctx.get('llm')` 实时查询各模型支持的推理档位与默认档位（`listModels` + `resolveModelInfo`，兼容 `reasoning.efforts` / `reasoning.supportedEfforts` / `defaultEffort`）。
   - **agy**：针对 DSH `llm`（`dsh-agy-link`）账号级 catalog 30 分钟轮询可能滞后的情况，面板 Host 内置缓存式 `agy models` CLI 动态发现（5 分钟内存缓存、`20s` 子进程超时、激活后台预热、过期后台刷新，不阻塞 `GET /state` 与 `POST /prefs`），从 `dsh-agy-link` 配置（`SyncedConfig` / `configEditor` / `loader`，回退 `pool.json` 账号 `proxyUrl` 与 `process.env`，不硬编码端口）读取代理与 `agyBin`（兼容 `systemHome: true` 主账号与独立 `dir` 隔离账号）；解析并折叠 effort 后缀为真实基础模型（当前如 8 个基础模型含 `gemini-helium`、`efforts=[low,medium,high,xhigh]`、`defaultEffort=high`）。`agy` CLI 结果作为权威目录（`replaceModels: true`）不会被旧 `llm`（`antigravity`）缓存覆盖；CLI 尚未就绪或失败时先保留最近成功快照，否则依次回退 `llm` (`antigravity`/`agy`) 与包含 `gemini-helium` 的 `lib/catalog.js` 静态目录（临时 fallback 不会覆盖已保存的 `gemini-helium` 偏好）。
   - **codex**：`gpt-6.3-astra`、`gpt-6.2-sol` 等与 `low/medium/high/xhigh/max`（旧偏好中的 `minimal` 在读取时自动迁移为 `low`）。
   - **wb（WorkBuddy）**：将 `llm.listModels('workbuddy')` 与当前允许的 subagent 路由白名单取交集（优先读取 Host `ctx.get('subagentModelSelection')?.allowedRoutes()` 中 `provider === 'workbuddy'` 的路由；若该服务不可用或返回异常形态，则退化为与静态 `CATALOG.providers.wb.models` 的 ID 集合取交集，避免暴露未授权路由），再读取每个允许模型的真实支持档位与默认档位（model 不带 `workbuddy/` 前缀）。
   - 客户端按当前选中模型动态渲染合法档位并自动适配默认值；若磁盘偏好中的模型或档位不再合法（例如受限模型仅支持 `high`），Host 会自动迁移为合法值并落盘。若实时发现超时（2s）或不可用，优先降级到进程内最近一次成功的实时能力快照（仍按最新允许集合过滤），其次回退静态目录。
3. **四家额度卡片与 agy 同步/新鲜度提示**：
   - 显示各窗口进度条、百分比和重置时间；agy 支持多账号分行显示、源采样时间（「数据截至」）及过期预警（未知时间、采样超过 75 分钟或窗口已到重置点）；WorkBuddy 显示积分余额。
   - **手动同步 agy 额度**：在已授权的 DSH 会话中点击账号旁的「同步 agy 额度」，浏览器同源调用 `POST /plugins/agy-link/pool/refresh-quota` 并轮询刷新账号池（33 秒上限），确认同组采样时间推进后更新卡片。
4. **独立缓存与故障降级**：四家适配器独立抓取、各自内存缓存 60 秒；单家失败时保留上次成功读数并标注陈旧与上次成功时间，不阻塞其余三家或面板打开。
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

> **设计说明**：DSH 的 `tools/pre-execute` 仅支持 allow/deny/cancel/ask，`tools/execute` 仅允许修改 signal；为避免侵入其它插件定义，本插件选择 `systemPrompt.section` 扩展点在每步动态读取当前偏好。

## 数据来源与隐私

| 来源 | 读取位置 | 说明 |
|---|---|---|
| OpenCode Go | DSH 凭据 `OPENCODE_GO_API_KEY`（优先 `ctx.credentials.resolve`，回退 `~/.dsh/.credentials.yaml` 的 refs 与 `~/.local/share/opencode/auth.json`），`GET https://opencode.ai/zen/go/v1/usage` | 只读取并展示 5h / 周 / 月 `percent` 与重置时间；Bearer token 仅在 Host 进程内存中使用，不落盘、不写日志、不返回前端。 |
| agy | `~/.dsh/agy-accounts/pool.json` 的 `accounts[].quotas` | 只展示启用账号，优先使用 `google` 组，否则取首个可用组，展示采样时间、5 小时与周剩余额度及重置时间。 |
| Codex | 本地 `~/.codex/sessions/**/*.jsonl` 最新 `rate_limits` 事件（快速/降级路径）+ `codex app-server --stdio` JSON-RPC `account/rateLimits/read`（实时路径） | 展示 primary (5h) / secondary (7d) 已用百分比、重置时间、`planType`、采样时间（「数据截至」）及过期/已过重置点预警；当本地快照缺失/过期或点击「刷新额度」时实时查询，仅读取数值与套餐字段，忽略账号 ID 与积分明细。 |
| WorkBuddy | `node <profile>/node_modules/dsh-connect-workbuddy/lib/bin.js status --json` | 通过 `ELECTRON_RUN_AS_NODE=1` 读取 `regions.cn.credits` 积分余额，限制 stdout 上限与超时。 |

### Codex 源新鲜度、实时刷新与代理环境说明

- **「数据截至」与来源标签**：Codex 卡片展示采样时间（`dataUpdatedAt`，取自本地 rollout 事件 `timestamp` / 文件 mtime 或实时 RPC 读取时间）及来源标签（`本地缓存` / `实时`）。当源时间缺失、超过 5 小时或窗口已过重置点（`resetsAt <= now`）时，卡片会显示 `数据可能已过期`（含 `已过重置时间`）警告。
- **实时与降级策略**：`getSnapshot` 在本地快照新鲜且未过重置时间时直接返回本地结果（避免无谓启动子进程）；若本地缺失或已过期，或用户触发手动刷新（`POST /plugins/subagent-board/refresh` / `GET /state?refresh=1`），Host 通过 `codex app-server --stdio` 发送 `initialize` → `initialized` → `account/rateLimits/read` 获取实时额度。若实时 RPC 失败或超时，自动保留本地快照（标注陈旧/过期与简短可读错误），不阻塞其它三家。
- **代理与进程环境**：DSH Host 在启动 `codex app-server` 时会从 `@deepseek-ai/dsh-subagent-codex` 的插件配置（优先 `ctx.get('config')?.resolveConfigByPackage('@deepseek-ai/dsh-subagent-codex')` 的 `SyncedConfig` `env` 字段，回退 `configEditor`/`loader` 与 `process.env`）读取代理等环境变量（如配置中的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`），不在插件源码中硬编码代理端口。

### agy 源新鲜度与同步说明

- **「数据截至」显示 agy-link 源采样时间**；页头时间、`updatedAt` 与 `lastSuccessAt` 反映面板读取时间。
- 采样时间未知、超过 75 分钟（默认 60 分钟轮询 + 15 分钟宽限）或任一显示窗口已到重置点时，卡片会显示陈旧警告。
- 点击 **「同步 agy 额度」** 时，浏览器以 `credentials: 'same-origin'` 请求 `POST /plugins/agy-link/pool/refresh-quota`（需要有效 DSH 会话；匿名本地访问可能返回 401）。面板 Host 本身不读取或代理会话 Cookie。

### Host HTTP 路由与并发保护

三个路由使用 `auth: 'anonymous'` 并强制严格本地回环校验（socket 须为 `127.0.0.1` / `::1`，`Host` 须为 `localhost` / `127.0.0.1` / `[::1]`，POST 还校验 `Origin` 与 `Host` 同源）：

- `GET /plugins/subagent-board/state[?refresh=1]` → `{ ok, prefs, options, quota, codex, meta }`
- `POST /plugins/subagent-board/prefs`（`{ prefs, base? }`）→ 校验与并发基线检查（冲突返回 `409 PREFS_CONFLICT` / `CODEX_CONFIG_CONFLICT`），串行保存并在需要时原子更新 `~/.codex/config.toml`；若后续偏好落盘失败会自动回滚 Codex 配置或返回明确错误码与备份路径。
- `POST /plugins/subagent-board/refresh`（`{}` 或 `{ provider }`）→ `{ ok, quota }`

数据文件位置：
- 偏好文件：`~/.dsh/subagent-board/prefs.json`
- Codex 配置：`~/.codex/config.toml`（备份 `config.toml.bak-before-subagent-board-*`）
- 额度缓存：仅保存在 Host 进程内存（TTL 60 秒）

## 已知限制

- 若本机 `dsh-agy-link` 的 `agy_ask` 桥本身不可用或模型目录不匹配，面板仅传递用户选定的参数，无法修复外部桥插件自身错误；`codex` 与 `wb` 不受影响。
- 当前版本不含「近 N 次委派历史」。
- **验证边界说明**：已通过 111 项离线单测/集成测试与本地 Host 路由/实时 `agy models` 只读探针/Codex 只读 `account/rateLimits/read` 探针验证，但尚未使用 CUA 对运行中的 DSH Desktop GUI 窗口进行真实界面截图采集，页面实际视觉渲染需以本地运行结果为准。

## 开发与测试

在仓库根目录执行（Node.js 22+，无第三方测试依赖）：

```bash
node --check index.js client.js lib/*.js
node --test test/*.test.mjs
```

所有测试均为离线运行，使用 mock 与 `os.tmpdir()` 临时目录，不会修改真实 `~/.codex/config.toml`、`~/.dsh` 或访问外网。

## 仓库结构

```text
dsh-subagent-board/
  package.json / cordis.patch.yml    bundle 清单与挂载配置
  index.js                           Host apply、HTTP 路由、systemPrompt、偏好协调
  client.js                          无构建单文件 Client 插件（conversation.view 独立页面）
  lib/catalog.js                     静态基础目录与模型/档位查询 helper
  lib/prefs.js                       偏好校验、迁移与原子读写
  lib/codex-config.js                顶层 TOML 两 key 的安全更新与备份
  lib/quotas.js                      四家额度 adapter + 60s 缓存 + 降级
  locale/en.json / locale/zh.json    插件管理元数据
  icon.svg                           原创图标
  test/*.test.mjs                    111 项单测与 Host 路由集成测试
  docs/DESIGN.md                     设计与实现说明
```

## 收录声明 / Listing statement

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

## License

[MIT](./LICENSE)
