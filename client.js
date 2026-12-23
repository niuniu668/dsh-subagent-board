window.__ModuleLoader__.load({
  id: '@local/dsh-subagent-board',
  factory(require) {
    'use strict';

    const React = require('react');
    const {
      createElement: h,
      useState,
      useEffect,
      useRef,
      useCallback,
      useMemo,
    } = React;

    const NS = 'subagent-board';
    const SLOT_NAME = 'conversation.view';
    const SLOT_ID = 'subagent-board';
    const SLOT_ORDER = 30;
    const AUTO_REFRESH_MS = 90000;
    const WB_MODELS_AUTO_REFRESH_MS = 15 * 60 * 1000;
    const WB_MODELS_REFRESH_TIMEOUT_MS = 60000;
    const AGY_POLL_MS = 1750;
    const AGY_SYNC_TIMEOUT_MS = 33000;
    const PROVIDER_ORDER = ['agy', 'codex', 'wb', 'opencode'];
    const QUOTA_ORDER = ['opencode-go', 'agy', 'codex', 'workbuddy'];

    const ENDPOINTS = {
      state: '/plugins/subagent-board/state',
      prefs: '/plugins/subagent-board/prefs',
      refresh: '/plugins/subagent-board/refresh',
      modelsRefresh: '/plugins/subagent-board/models/refresh',
      modelsAuthorize: '/plugins/subagent-board/models/authorize',
      agySync: '/plugins/agy-link/pool/refresh-quota',
    };

    const DICTS = {
      zh: {
        'board.title': '子代理面板',
        'board.tab': '子代理',
        'board.subtitle': '管理子代理的默认模型与推理档位，查看各平台额度。',
        'board.short': '子代理',
        'board.expand': '展开子代理面板',
        'board.collapse': '收起子代理面板',
        'board.updatedAt': '更新于 {time}',
        'board.loading': '正在加载子代理与额度信息…',
        'board.loadError': '加载失败：{message}',
        'board.retry': '重试',
        'board.refresh': '刷新额度',
        'board.refreshing': '刷新中…',
        'board.emptyOptions': '正在等待模型目录…',
        'prefs.title': '默认子代理配置',
        'prefs.modelLabel': '{provider} 模型',
        'prefs.effortLabel': '{provider} 思考档位',
        'prefs.effortDefault': '默认',
        'prefs.effortAcpManaged': '由 ACP 托管',
        'prefs.effortAcpManagedTitle': '思考档位由 OpenCode ACP 会话侧自行决定；subagent_opencode 与 dsh-opencode-acp 均不提供 effort 配置项，也不接受 model/effort 参数。',
        'opencode.contextLabel': '上下文 {size}',
        'opencode.contextUnknown': '上下文未知',
        'opencode.contextTitle': '来自 OpenCode 模型目录的参考上下文容量（仅供展示，不影响压缩预算）。',
        'opencode.contextTitleWithMax': '上下文窗口 {window}，默认最大输出 {max}（来自 OpenCode 模型目录的参考值，仅供展示，不影响压缩预算）。',
        'opencode.region.direct': '大陆直连',
        'opencode.region.overseas': '需海外网络',
        'opencode.region.restricted': '地区受限',
        'opencode.region.unknown': '地区未知',
        'opencode.region.defaultTitle': '服务托管/地区说明请查阅 OpenCode Console 文档（opencode.ai/docs/console/models/，原 /docs/zen 重定向至此）。',
        'opencode.hosting.usEu': '官方说明：模型托管于美国与欧盟（US & EU）。',
        'opencode.data.noTrainZdr': '不训练 · 零保留',
        'opencode.data.noTrainRetained': '不训练 · 有保留',
        'opencode.data.feedback': '收集反馈',
        'opencode.data.mayTrain': '可能用于训练',
        'opencode.data.unknown': '数据政策未知',
        'opencode.data.defaultTitle': '数据保留与训练政策请查阅 OpenCode Console 文档（opencode.ai/docs/console/models/）；免费模型可能存在例外。',
        'opencode.meta.source': '来源：{url}',
        'opencode.meta.checked': '核对日期：{date}',
        'prefs.save': '保存更改',
        'prefs.saving': '保存中…',
        'prefs.reset': '还原',
        'prefs.unsaved': '有未保存的更改',
        'prefs.dirtyBadge': '已修改',
        'prefs.saved': '已保存偏好设置',
        'prefs.savedCodexBackup': '已保存（Codex 已备份至 {backup}）',
        'prefs.saveError': '保存失败：{message}',
        'prefs.codexReadError': 'Codex 全局配置读取异常：{message}',
        'prefs.opencodeReadError': 'OpenCode 配置读取异常：{message}',
        'prefs.savedOpencodeDiskOnly': '偏好与配置文件已落盘；若未热更新，请重启 DSH 或在 OpenCode 委派页点击保存。',
        'note.agy': '通过系统提示词注入 agy_ask 默认参数（当前对话覆盖除外）。',
        'note.codex': '全局生效，保存变更前自动备份 ~/.codex/config.toml。',
        'note.wb': '通过系统提示词注入 WorkBuddy 子代理默认参数。',
        'wb.models.update': '更新模型',
        'wb.models.updating': '更新中…',
        'wb.models.updated': '已更新 · {time}',
        'wb.models.updatedAuthorized': '已更新 · 授权 {count} 个新模型 · {time}',
        'wb.models.updatedNoNew': '已更新 · 无新模型',
        'wb.models.error': '更新失败：{message}',
        'wb.models.timeout': '请求超时',
        'wb.models.updateTitle': '重新发现 WorkBuddy 上游模型目录，并把上游新增模型加入子代理白名单（可能包含高价模型）；必要时会调用上游同源刷新接口。自动刷新不会修改白名单。',
        'note.opencode': '模型写入 ~/.dsh/opencode-acp/settings.json 并同步到运行中的 dsh-opencode-acp；系统提示词指导使用 subagent_opencode（无 model/effort 参数）。档位由 OpenCode ACP 会话托管；上下文、地区与数据政策为只读参考。',
        'quota.title': '各平台额度',
        'agy.asOf': '数据截至 {time}',
        'agy.unknown': '采样时间未知',
        'agy.stale': '数据可能已过期',
        'agy.age': '约 {minutes} 分钟前',
        'agy.sync': '同步 agy 额度',
        'agy.syncAll': '同步 agy 全部账号',
        'agy.syncing': '同步中…',
        'agy.updated': '已收到新采样',
        'agy.timeout': '同步超时，尚未收到新采样',
        'agy.failed': '同步失败，请稍后重试',
        'agy.auth': '同步未授权，请在已登录的 DSH 中重试',
        'agy.unavailable': '未找到 agy-link 同步接口',
        'quota.used': '已用 {pct}%',
        'quota.remaining': '剩余 {pct}%',
        'quota.compact.used': '已用 {pct}%',
        'quota.compact.remaining': '剩余 {pct}%',
        'quota.compact.staleTag': '陈旧',
        'quota.window.5h': '5 小时',
        'quota.window.rolling': '5 小时',
        'quota.window.primary': '5 小时',
        'quota.window.week': '本周',
        'quota.window.weekly': '本周',
        'quota.window.month': '本月',
        'quota.window.monthly': '本月',
        'quota.window.7d': '7 天',
        'quota.window.secondary': '7 天',
        'quota.resetsAt': '重置 {time}',
        'quota.lastSuccess': '上次成功 {time}',
        'quota.stale': '缓存/陈旧',
        'quota.errorTag': '异常',
        'quota.pastReset': '已过重置时间',
        'quota.sourceLive': '实时',
        'quota.sourceLocal': '本地缓存',
        'quota.empty': '暂无额度数据',
        'quota.creditsUnit': '积分',
        'quota.unavailable': '额度暂不可用',
        'quota.wbAuth401': '上游网关 401（登录态可能已失效），请在 WorkBuddy 客户端重新登录后刷新',
        'quota.summary.loading': '额度加载中…',
        'quota.summary.error': '额度读取失败',
        'provider.opencode-go': 'OpenCode Go',
        'provider.opencode': 'OpenCode',
        'provider.agy': 'agy',
        'provider.codex': 'Codex',
        'provider.workbuddy': 'WorkBuddy',
        'catalog.live': '实时',
        'catalog.liveAt': '实时 · {time}',
        'catalog.cache': '缓存',
        'catalog.cacheAt': '缓存 · {time}',
        'catalog.lastGood': '上次结果',
        'catalog.lastGoodAt': '上次结果 · {time}',
        'catalog.static': '静态目录',
        'catalog.fallback': '降级合并',
        'catalog.fallbackAt': '降级合并 · {time}',
        'catalog.title.live': '本次请求直接从 DSH llm 或 CLI 查询的模型目录（不含额度数据时间）。',
        'catalog.title.cache': 'TTL 缓存内的模型目录，到期后自动刷新（不含额度数据时间）。',
        'catalog.title.lastGood': '本次查询失败，当前沿用上次成功的模型目录。',
        'catalog.title.static': '当前使用内置静态兜底模型目录，不会随上游自动增删。',
        'catalog.title.fallback': '静态目录与实时信息合并（可能不会自动移除已下线模型）。',
        'catalog.sampledAt': '目录采样时间：{time}',
        'catalog.error': '最近错误：{message}',
        'catalog.staleHint': '目录数据可能已过期或缺少采样时间。',
      },
      en: {
        'board.title': 'Subagent board',
        'board.tab': 'Subagents',
        'board.subtitle': 'Manage default subagent models and reasoning effort, and view provider quotas.',
        'board.short': 'Subagents',
        'board.expand': 'Expand subagent board',
        'board.collapse': 'Collapse subagent board',
        'board.updatedAt': 'Updated {time}',
        'board.loading': 'Loading subagent settings and quotas…',
        'board.loadError': 'Failed to load: {message}',
        'board.retry': 'Retry',
        'board.refresh': 'Refresh',
        'board.refreshing': 'Refreshing…',
        'board.emptyOptions': 'Waiting for model catalog…',
        'prefs.title': 'Default Subagent Preferences',
        'prefs.modelLabel': '{provider} model',
        'prefs.effortLabel': '{provider} reasoning effort',
        'prefs.effortDefault': 'Default',
        'prefs.effortAcpManaged': 'Managed by ACP',
        'prefs.effortAcpManagedTitle': 'Reasoning effort is chosen by the OpenCode ACP session; neither subagent_opencode nor dsh-opencode-acp exposes an effort option or accepts model/effort parameters.',
        'opencode.contextLabel': 'Context {size}',
        'opencode.contextUnknown': 'Context unknown',
        'opencode.contextTitle': 'Reference context capacity from the OpenCode model catalog (display only; does not affect compaction budgets).',
        'opencode.contextTitleWithMax': 'Context window {window}, default max output {max} (reference values from the OpenCode model catalog; display only, does not affect compaction budgets).',
        'opencode.region.direct': 'Direct',
        'opencode.region.overseas': 'Proxy needed',
        'opencode.region.restricted': 'Region-limited',
        'opencode.region.unknown': 'Region unknown',
        'opencode.region.defaultTitle': 'See OpenCode Console docs (opencode.ai/docs/console/models/, target of /docs/zen) for hosting and regional availability.',
        'opencode.hosting.usEu': 'Official docs: models are hosted in the US and EU.',
        'opencode.data.noTrainZdr': 'No train · ZDR',
        'opencode.data.noTrainRetained': 'No train · Retained',
        'opencode.data.feedback': 'Feedback collected',
        'opencode.data.mayTrain': 'May train',
        'opencode.data.unknown': 'Data policy unknown',
        'opencode.data.defaultTitle': 'See OpenCode Console docs (opencode.ai/docs/console/models/) for retention and training terms; free models may have exceptions.',
        'opencode.meta.source': 'Source: {url}',
        'opencode.meta.checked': 'Checked: {date}',
        'prefs.save': 'Save changes',
        'prefs.saving': 'Saving…',
        'prefs.reset': 'Reset',
        'prefs.unsaved': 'Unsaved changes',
        'prefs.dirtyBadge': 'modified',
        'prefs.saved': 'Preferences saved',
        'prefs.savedCodexBackup': 'Saved (Codex config backed up to {backup})',
        'prefs.saveError': 'Save failed: {message}',
        'prefs.codexReadError': 'Codex global config error: {message}',
        'prefs.opencodeReadError': 'OpenCode settings error: {message}',
        'prefs.savedOpencodeDiskOnly': 'Preferences and settings file saved; if not hot-reloaded, restart DSH or save in the OpenCode delegation settings page.',
        'note.agy': 'Injected into system prompt for agy_ask unless overridden.',
        'note.codex': 'Applies globally; auto-backs up ~/.codex/config.toml.',
        'note.wb': 'Injected into system prompt for WorkBuddy subagent calls.',
        'wb.models.update': 'Update models',
        'wb.models.updating': 'Updating…',
        'wb.models.updated': 'Updated · {time}',
        'wb.models.updatedAuthorized': 'Updated · authorized {count} new model(s) · {time}',
        'wb.models.updatedNoNew': 'Updated · no new models',
        'wb.models.error': 'Update failed: {message}',
        'wb.models.timeout': 'Request timed out',
        'wb.models.updateTitle': 'Re-discover the WorkBuddy upstream model catalog and add newly discovered models to the subagent allowlist (may include expensive models); calls the upstream same-origin refresh route when required. Automatic refresh never changes the allowlist.',
        'note.opencode': 'Model is written to ~/.dsh/opencode-acp/settings.json and synced to the running dsh-opencode-acp; system prompt guides subagent_opencode (no model/effort parameters). Effort is managed by the OpenCode ACP session; context, region, and data policy are read-only reference.',
        'quota.title': 'Provider Quotas',
        'agy.asOf': 'Data as of {time}',
        'agy.unknown': 'Sample time unknown',
        'agy.stale': 'Stale',
        'agy.age': '{minutes} min old',
        'agy.sync': 'Sync agy quota',
        'agy.syncAll': 'Sync all agy accounts',
        'agy.syncing': 'Syncing…',
        'agy.updated': 'New sample received',
        'agy.timeout': 'Sync timed out waiting for a new sample',
        'agy.failed': 'Sync failed. Try again later.',
        'agy.auth': 'Sync unauthorized. Sign in to DSH and retry.',
        'agy.unavailable': 'agy-link sync endpoint unavailable',
        'quota.used': '{pct}% used',
        'quota.remaining': '{pct}% left',
        'quota.compact.used': '{pct}% used',
        'quota.compact.remaining': '{pct}% left',
        'quota.compact.staleTag': 'stale',
        'quota.window.5h': '5h',
        'quota.window.rolling': '5h',
        'quota.window.primary': '5h',
        'quota.window.week': 'week',
        'quota.window.weekly': 'week',
        'quota.window.month': 'month',
        'quota.window.monthly': 'month',
        'quota.window.7d': '7d',
        'quota.window.secondary': '7d',
        'quota.resetsAt': 'Resets {time}',
        'quota.lastSuccess': 'Last ok {time}',
        'quota.stale': 'Stale',
        'quota.errorTag': 'Error',
        'quota.pastReset': 'Past reset',
        'quota.sourceLive': 'Live',
        'quota.sourceLocal': 'Local',
        'quota.empty': 'No quota data',
        'quota.creditsUnit': 'credits',
        'quota.unavailable': 'Quota unavailable',
        'quota.wbAuth401': 'Upstream gateway 401 (session may have expired). Sign in to WorkBuddy desktop and refresh.',
        'quota.summary.loading': 'Loading quotas…',
        'quota.summary.error': 'Quota error',
        'provider.opencode-go': 'OpenCode Go',
        'provider.opencode': 'OpenCode',
        'provider.agy': 'agy',
        'provider.codex': 'Codex',
        'provider.workbuddy': 'WorkBuddy',
        'catalog.live': 'Live',
        'catalog.liveAt': 'Live · {time}',
        'catalog.cache': 'Cached',
        'catalog.cacheAt': 'Cached · {time}',
        'catalog.lastGood': 'Last good',
        'catalog.lastGoodAt': 'Last good · {time}',
        'catalog.static': 'Static',
        'catalog.fallback': 'Fallback',
        'catalog.fallbackAt': 'Fallback · {time}',
        'catalog.title.live': 'Model catalog queried live from DSH llm or CLI for this request (separate from quota timestamps).',
        'catalog.title.cache': 'Model catalog served from TTL cache; refreshes automatically when expired (separate from quota timestamps).',
        'catalog.title.lastGood': 'Latest query failed; keeping the last successful model catalog.',
        'catalog.title.static': 'Using the built-in static fallback model catalog; does not auto-update from upstream.',
        'catalog.title.fallback': 'Static catalog merged with live info (removed upstream models may remain listed).',
        'catalog.sampledAt': 'Catalog sampled at: {time}',
        'catalog.error': 'Last error: {message}',
        'catalog.staleHint': 'Catalog sample may be stale or missing a timestamp.',
      },
    };

    const STYLES = `
.sb-root,
.sb-root * {
  box-sizing: border-box;
}

.sb-root {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  font-family: inherit;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.4;
}

.sb-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  width: 100%;
  min-width: 0;
  padding: 5px 10px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.sb-strip:hover {
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}

.sb-strip:focus-visible,
.sb-btn:focus-visible,
.sb-select:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

.sb-strip-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 280px;
}

.sb-strip-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  flex-shrink: 0;
}

.sb-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 210px;
  min-width: 0;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-chip-dirty {
  border-color: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-label-primary);
}

.sb-chip-name {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  flex-shrink: 0;
}

.sb-chip-val {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-strip-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
  margin-left: auto;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}

.sb-qpill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  min-width: 0;
}

.sb-qpill-err {
  color: var(--dsw-alias-state-error-primary);
}

.sb-qpill-warn {
  color: var(--dsw-alias-state-warn-primary);
}

.sb-qpill-ok {
  color: var(--dsw-alias-label-secondary);
}

.sb-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
  transition: transform 140ms ease;
  flex-shrink: 0;
}

.sb-chevron-open {
  transform: rotate(180deg);
}

.sb-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  min-width: 0;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}

.sb-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.sb-header-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.sb-header-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.sb-header-time {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

.sb-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.sb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
}

.sb-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-overlay);
}

.sb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sb-btn-primary {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}

.sb-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-bg-layer-1));
}

.sb-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.sb-section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.sb-prefs-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.sb-pref-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
}

.sb-pref-item-dirty {
  border-color: var(--dsw-alias-state-warn-primary);
}

.sb-pref-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.sb-pref-label {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 78px;
  max-width: 100%;
  font-weight: 600;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}

.sb-pref-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: 1 1 240px;
  min-width: 0;
}

.sb-select {
  min-width: 0;
  max-width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.4;
}

.sb-select-model {
  flex: 2 1 170px;
}

.sb-select-effort {
  flex: 1 1 95px;
}

.sb-select option {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}

.sb-wb-models {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  font-size: 11px;
  overflow-wrap: anywhere;
}

.sb-pref-note {
  margin: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.sb-pref-note-warn {
  color: var(--dsw-alias-state-warn-primary);
}

.sb-prefs-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.sb-prefs-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
}

.sb-prefs-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.sb-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 10px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
}

.sb-badge-warn {
  border-color: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}

.sb-badge-err {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
}

.sb-badge-ok {
  border-color: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}

.sb-badge-idle {
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
}

.sb-context-badge {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

.sb-meta-badge {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-catalog-badge {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-msg-ok {
  color: var(--dsw-alias-state-success-primary);
}

.sb-msg-err {
  color: var(--dsw-alias-state-error-primary);
}

.sb-msg-warn {
  color: var(--dsw-alias-state-warn-primary);
}

.sb-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
}

.sb-banner-err {
  border-color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary);
}

.sb-quota-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 8px;
  min-width: 0;
}

.sb-qcard {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}

.sb-qcard-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 6px;
  min-width: 0;
}

.sb-qcard-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}

.sb-qcard-tags {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.sb-qcard-error {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}

.sb-qcard-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

.sb-agy-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 6px;
}

.sb-agy-source .sb-badge {
  white-space: normal;
  overflow-wrap: anywhere;
}

.sb-win-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.sb-win-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.sb-win-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  min-width: 0;
}

.sb-win-name {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

.sb-win-stats {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-win-pct {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.sb-bar-track {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay);
  overflow: hidden;
}

.sb-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 180ms ease;
}

.sb-bar-ok {
  background: var(--dsw-alias-brand-primary);
}

.sb-bar-good {
  background: var(--dsw-alias-state-success-primary);
}

.sb-bar-warn {
  background: var(--dsw-alias-state-warn-primary);
}

.sb-bar-err {
  background: var(--dsw-alias-state-error-primary);
}

.sb-acct-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px dashed var(--dsw-alias-border-l1);
  min-width: 0;
}

.sb-acct-block:first-child {
  padding-top: 0;
  border-top: 0;
}

.sb-acct-name {
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-credits-box {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 4px 0;
}

.sb-credits-num {
  font-size: 18px;
  font-weight: 700;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}

.sb-credits-unit {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

@media (max-width: 719px) {
  .sb-strip {
    padding: 6px 8px;
  }
  .sb-strip-right {
    margin-left: 0;
    width: 100%;
  }
  .sb-card {
    padding: 10px;
  }
  .sb-pref-label {
    min-width: 100%;
  }
  .sb-quota-grid {
    grid-template-columns: 1fr;
  }
}
.sb-page {
  display: block;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  padding: 16px 20px 32px;
  background: var(--dsw-alias-bg-base);
}
.sb-page-inner {
  width: 100%;
  max-width: 960px;
  margin: 0 auto;
}
.sb-page .sb-card {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  gap: 16px;
}
.sb-page-heading {
  align-items: flex-start;
  gap: 6px 12px;
}
.sb-page-title-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sb-page .sb-header-title {
  margin: 0;
  font-size: 18px;
  line-height: 1.35;
}
.sb-page-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
@media (max-width: 719px) {
  .sb-page {
    padding: 12px 12px 24px;
  }
}
`;

    function clampPercent(val) {
      const n = Number(val);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(100, Math.round(n)));
    }

    function pad2(n) {
      return String(n).padStart(2, '0');
    }

    function formatTimeShort(isoOrMs, now = new Date()) {
      if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
      const d = new Date(isoOrMs);
      if (Number.isNaN(d.getTime())) return '';
      const sameDay =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
      const hhmm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      if (sameDay) return hhmm;
      const year = d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '-';
      return year + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hhmm;
    }

    // Automatic wb catalog refresh is throttled: only when the catalog is
    // stale, the page is visible, nothing is already in flight, and the
    // throttle window has elapsed.
    function shouldAutoRefreshWbModels(options) {
      const opts = options || {};
      if (opts.catalogStale !== true) return false;
      if (opts.visible === false) return false;
      if (opts.inFlight === true) return false;
      const interval = Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
        ? opts.intervalMs
        : WB_MODELS_AUTO_REFRESH_MS;
      const now = Number.isFinite(opts.now) ? opts.now : Date.now();
      const last = Number.isFinite(opts.lastAutoAt) ? opts.lastAutoAt : 0;
      if (last <= 0) return true;
      return now - last >= interval;
    }

    function agySourceText(sample, tr, now = Date.now()) {
      const time = formatTimeShort(sample.dataUpdatedAt, new Date(now));
      const label = time ? tr('agy.asOf', { time }) : tr('agy.unknown');
      if (!time) return { label, warning: tr('agy.stale') };
      const minutes = Math.max(0, Math.round((now - Date.parse(sample.dataUpdatedAt)) / 60000));
      const warning = sample.dataStale ? tr('agy.stale') + ' · ' + tr('agy.age', { minutes }) : '';
      return { label, warning };
    }

    function hasExpiredWindowReset(sample, now = Date.now()) {
      const wins = Array.isArray(sample && sample.windows) ? sample.windows : [];
      for (const w of wins) {
        if (!w || typeof w.resetsAt !== 'string' || !w.resetsAt) continue;
        const ms = Date.parse(w.resetsAt);
        if (Number.isFinite(ms) && ms <= now) return true;
      }
      return false;
    }

    function codexSourceText(sample, tr, now = Date.now()) {
      const time = formatTimeShort(sample && sample.dataUpdatedAt, new Date(now));
      const label = time ? tr('agy.asOf', { time }) : tr('agy.unknown');
      const pastReset = hasExpiredWindowReset(sample, now);
      const isStale = Boolean(sample && (sample.dataStale || sample.stale)) || pastReset;
      if (!time) {
        const warning = isStale
          ? (pastReset ? tr('agy.stale') + ' · ' + tr('quota.pastReset') : tr('agy.stale'))
          : '';
        return { label, warning };
      }
      if (!isStale) return { label, warning: '' };
      if (pastReset) {
        return { label, warning: tr('agy.stale') + ' · ' + tr('quota.pastReset') };
      }
      const minutes = Math.max(0, Math.round((now - Date.parse(sample.dataUpdatedAt)) / 60000));
      return { label, warning: tr('agy.stale') + ' · ' + tr('agy.age', { minutes }) };
    }

    function formatTimeSec(isoOrMs) {
      if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
      const d = new Date(isoOrMs);
      if (Number.isNaN(d.getTime())) return '';
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    }

    const CATALOG_SOURCES = new Set(['live', 'cache', 'last-good', 'static', 'fallback']);

    function catalogSourceMeta(prov, tr, now = Date.now()) {
      if (!prov || typeof prov !== 'object' || typeof prov.catalogSource !== 'string') return null;
      const source = prov.catalogSource;
      if (!CATALOG_SOURCES.has(source)) return null;
      const time = formatTimeShort(prov.catalogUpdatedAt, new Date(now));
      const stale = Boolean(prov.catalogStale)
        || source === 'last-good'
        || source === 'static'
        || source === 'fallback'
        || ((source === 'live' || source === 'cache') && !time);

      let label;
      let titleKey;
      if (source === 'live') {
        label = time ? tr('catalog.liveAt', { time }) : tr('catalog.live');
        titleKey = 'catalog.title.live';
      } else if (source === 'cache') {
        label = time ? tr('catalog.cacheAt', { time }) : tr('catalog.cache');
        titleKey = 'catalog.title.cache';
      } else if (source === 'last-good') {
        label = time ? tr('catalog.lastGoodAt', { time }) : tr('catalog.lastGood');
        titleKey = 'catalog.title.lastGood';
      } else if (source === 'fallback') {
        label = time ? tr('catalog.fallbackAt', { time }) : tr('catalog.fallback');
        titleKey = 'catalog.title.fallback';
      } else {
        label = tr('catalog.static');
        titleKey = 'catalog.title.static';
      }

      const text = stale ? '! ' + label : label;
      const tone = stale ? 'warn' : (source === 'live' ? 'ok' : 'idle');
      const titleLines = [tr(titleKey)];
      if (time) titleLines.push(tr('catalog.sampledAt', { time }));
      if (stale && (source === 'live' || source === 'cache')) titleLines.push(tr('catalog.staleHint'));
      if (typeof prov.catalogError === 'string' && prov.catalogError.trim()) {
        titleLines.push(tr('catalog.error', { message: prov.catalogError.trim() }));
      }

      return {
        source,
        time,
        stale,
        tone,
        text,
        title: titleLines.join('\n'),
      };
    }

    function formatTemplate(str, vars) {
      if (!vars || typeof str !== 'string') return str;
      return str.replace(/\{(\w+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null
          ? String(vars[key])
          : match
      );
    }

    function detectLang(locale) {
      let raw = '';
      try {
        if (locale) {
          if (typeof locale.getLocale === 'function') {
            const v = locale.getLocale();
            raw = typeof v === 'string' ? v : (v && (v.id || v.locale || v.lang)) || '';
          }
          if (!raw && typeof locale.getSnapshot === 'function') {
            const snap = locale.getSnapshot();
            if (snap) {
              const v = snap.current ?? snap.locale ?? snap.activeLocale ?? snap.id ?? snap.lang;
              raw = typeof v === 'string' ? v : (v && (v.id || v.locale)) || '';
            }
          }
          if (!raw && typeof locale.current === 'string') {
            raw = locale.current;
          }
        }
      } catch {}
      if (!raw && typeof document !== 'undefined' && document.documentElement) {
        raw = document.documentElement.lang || '';
      }
      if (!raw && typeof navigator !== 'undefined') {
        raw = navigator.language || '';
      }
      const normalized = String(raw || '').trim().toLowerCase();
      if (!normalized) return 'zh';
      if (normalized.startsWith('zh')) return 'zh';
      return 'en';
    }

    function registerLocaleDictionaries(ctx) {
      const locale = ctx && ctx.locale;
      if (!locale || typeof locale.register !== 'function') return undefined;
      const registerOnce = () => {
        const disposers = [];
        try {
          const d = locale.register(NS, { zh: DICTS.zh, en: DICTS.en });
          if (typeof d === 'function') disposers.push(d);
        } catch (err) {
          const msg = String((err && err.message) || err);
          if (!/already/i.test(msg)) {
            try {
              const d1 = locale.register(NS, 'zh', DICTS.zh);
              if (typeof d1 === 'function') disposers.push(d1);
            } catch {}
            try {
              const d2 = locale.register(NS, 'en', DICTS.en);
              if (typeof d2 === 'function') disposers.push(d2);
            } catch {}
          }
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose();
            } catch {}
          }
        };
      };

      if (typeof ctx.effect === 'function') {
        try {
          return ctx.effect(registerOnce, 'subagent-board: locale dictionaries');
        } catch {
          return registerOnce();
        }
      }
      return registerOnce();
    }

    function createTranslator(locale) {
      let bound = null;
      try {
        if (locale && typeof locale.bind === 'function') {
          bound = locale.bind(NS);
        }
      } catch {
        bound = null;
      }

      return function tr(key, vars) {
        if (typeof bound === 'function') {
          try {
            const res = bound(key, vars);
            if (
              typeof res === 'string' &&
              res.length > 0 &&
              res !== key &&
              res !== NS + '.' + key &&
              res !== NS + ':' + key
            ) {
              return formatTemplate(res, vars);
            }
          } catch {}
        }
        const lang = detectLang(locale);
        const dict = DICTS[lang] || DICTS.en;
        const raw = Object.prototype.hasOwnProperty.call(dict, key)
          ? dict[key]
          : Object.prototype.hasOwnProperty.call(DICTS.en, key)
          ? DICTS.en[key]
          : key;
        return formatTemplate(raw, vars);
      };
    }

    function extractErrorMessage(json, status) {
      if (json && typeof json === 'object') {
        if (json.error && typeof json.error === 'object' && typeof json.error.message === 'string') {
          return json.error.message;
        }
        if (typeof json.error === 'string' && json.error) {
          return json.error;
        }
        if (typeof json.message === 'string' && json.message) {
          return json.message;
        }
      }
      return status ? 'HTTP ' + status : 'Request failed';
    }

    function extractErrorCode(json) {
      if (json && typeof json === 'object') {
        if (json.error && typeof json.error === 'object' && typeof json.error.code === 'string') {
          return json.error.code;
        }
        if (typeof json.code === 'string' && json.code) {
          return json.code;
        }
      }
      return '';
    }

    function createHttpError(message, status, code) {
      const err = new Error(message || (status ? 'HTTP ' + status : 'Request failed'));
      if (typeof status === 'number') err.status = status;
      if (code) err.code = code;
      return err;
    }

    function isConflictError(err) {
      if (!err || typeof err !== 'object') return false;
      return err.status === 409 || err.code === 'PREFS_CONFLICT'
        || err.code === 'CODEX_CONFIG_CONFLICT' || err.code === 'OPENCODE_SETTINGS_CONFLICT';
    }

    async function fetchJson(url, options) {
      const res = await fetch(url, {
        credentials: 'same-origin',
        ...options,
      });
      let json = null;
      if (typeof res.text === 'function') {
        const text = await res.text();
        if (res.ok) {
          const trimmed = String(text || '').trim();
          if (!trimmed) {
            throw createHttpError('Invalid JSON response from server', res.status, 'INVALID_JSON');
          }
          try {
            json = JSON.parse(trimmed);
          } catch {
            throw createHttpError('Invalid JSON response from server', res.status, 'INVALID_JSON');
          }
          if (!json || typeof json !== 'object' || Array.isArray(json)) {
            throw createHttpError('Invalid response payload', res.status, 'INVALID_PAYLOAD');
          }
        } else {
          try {
            const trimmed = String(text || '').trim();
            json = trimmed ? JSON.parse(trimmed) : null;
          } catch {
            json = null;
          }
        }
      } else if (typeof res.json === 'function') {
        try {
          json = await res.json();
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          if (res.ok) {
            throw createHttpError('Invalid JSON response from server', res.status, 'INVALID_JSON');
          }
          json = null;
        }
        if (res.ok && (!json || typeof json !== 'object' || Array.isArray(json))) {
          throw createHttpError('Invalid response payload', res.status, 'INVALID_PAYLOAD');
        }
      } else if (res.ok) {
        throw createHttpError('Invalid JSON response from server', res.status, 'INVALID_JSON');
      }

      if (!res.ok) {
        throw createHttpError(extractErrorMessage(json, res.status), res.status, extractErrorCode(json));
      }
      if (json && typeof json === 'object' && json.ok === false) {
        throw createHttpError(extractErrorMessage(json, res.status), res.status, extractErrorCode(json));
      }
      return json;
    }

    // `dsh-opencode-acp` caches settings.json in memory at activation; the
    // browser is the only caller that can authenticate to its same-origin
    // settings route. 404 means the plugin is absent (disk write still succeeded).
    async function syncOpencodeHotSettings(model, signal) {
      try {
        const res = await fetch('/.dsh-opencode-acp/settings', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model }),
          ...(signal ? { signal } : {}),
        });
        return Boolean(res && (res.ok || res.status === 404));
      } catch {
        return false;
      }
    }

    function getProviderKeys(options, prefs) {
      const fromOpts = options && options.providers ? Object.keys(options.providers) : [];
      const fromPrefs = prefs && typeof prefs === 'object' ? Object.keys(prefs) : [];
      const all = Array.from(new Set([...PROVIDER_ORDER, ...fromOpts, ...fromPrefs]));
      return all.filter((id) => (options && options.providers && options.providers[id]) || (prefs && prefs[id]));
    }

    function getModelEntry(options, providerId, modelId) {
      const opt = options && options.providers ? options.providers[providerId] : null;
      if (!opt || !Array.isArray(opt.models) || typeof modelId !== 'string') return null;
      return opt.models.find((m) => m && m.id === modelId) || null;
    }

    function getEffortsForModel(options, providerId, modelId) {
      const opt = options && options.providers ? options.providers[providerId] : null;
      if (!opt) return [];
      const modelEntry = getModelEntry(options, providerId, modelId);
      if (modelEntry && Array.isArray(modelEntry.efforts) && modelEntry.efforts.length > 0) {
        return modelEntry.efforts;
      }
      return Array.isArray(opt.efforts) ? opt.efforts : [];
    }

    function getDefaultEffortForModel(options, providerId, modelId) {
      const opt = options && options.providers ? options.providers[providerId] : null;
      if (!opt) return '';
      const allowed = getEffortsForModel(options, providerId, modelId);
      const modelEntry = getModelEntry(options, providerId, modelId);
      if (modelEntry && typeof modelEntry.defaultEffort === 'string' && allowed.includes(modelEntry.defaultEffort)) {
        return modelEntry.defaultEffort;
      }
      const provDef = opt.defaultPrefs && typeof opt.defaultPrefs.effort === 'string' ? opt.defaultPrefs.effort : '';
      if (provDef && allowed.includes(provDef)) {
        return provDef;
      }
      return typeof allowed[0] === 'string' ? allowed[0] : '';
    }

    function shouldDisableEffortSelect(providerId, efforts) {
      if (!Array.isArray(efforts) || efforts.length === 0) return true;
      if (providerId === 'opencode' && efforts.length === 1 && efforts[0] === 'default') return true;
      return false;
    }

    function formatTokenCount(tokens) {
      if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
      const n = Math.floor(tokens);
      const formatUnit = (val, unit) => {
        const rounded = Math.abs(val - Math.round(val)) < 0.05
          ? String(Math.round(val))
          : String(Math.round(val * 10) / 10).replace(/\.0$/, '');
        return rounded + unit;
      };
      if (n >= 1048576 && n % 1048576 === 0) return (n / 1048576) + 'M';
      if (n >= 1000000 && n % 1000000 === 0) return (n / 1000000) + 'M';
      if (n >= 1000000) return formatUnit(n / 1000000, 'M');
      if (n >= 1024 && n % 1024 === 0) return (n / 1024) + 'K';
      if (n >= 1000 && n % 1000 === 0) return (n / 1000) + 'K';
      if (n >= 1000) return formatUnit(n / 1000, 'K');
      return String(n);
    }

    function getOpencodeContextMeta(modelEntry, tr) {
      const ctxText = formatTokenCount(modelEntry && modelEntry.contextWindow);
      const maxText = formatTokenCount(modelEntry && modelEntry.defaultMaxTokens);
      if (!ctxText) {
        return {
          text: tr('opencode.contextUnknown'),
          title: tr('opencode.contextTitle'),
          known: false,
        };
      }
      return {
        text: tr('opencode.contextLabel', { size: ctxText }),
        title: maxText
          ? tr('opencode.contextTitleWithMax', { window: ctxText, max: maxText })
          : tr('opencode.contextTitle'),
        known: true,
      };
    }

    function appendMetaTitleParts(lines, modelEntry, tr) {
      if (modelEntry && typeof modelEntry.metaSource === 'string' && modelEntry.metaSource.trim()) {
        lines.push(tr('opencode.meta.source', { url: modelEntry.metaSource.trim() }));
      }
      if (modelEntry && typeof modelEntry.metaUpdatedAt === 'string' && modelEntry.metaUpdatedAt.trim()) {
        lines.push(tr('opencode.meta.checked', { date: modelEntry.metaUpdatedAt.trim() }));
      }
      return lines.join('\n');
    }

    function getOpencodeRegionMeta(modelEntry, tr) {
      const region = modelEntry && typeof modelEntry.region === 'string' ? modelEntry.region : 'unknown';
      const hosting = modelEntry && typeof modelEntry.hosting === 'string' ? modelEntry.hosting : '';
      const note = modelEntry && typeof modelEntry.regionNote === 'string' ? modelEntry.regionNote.trim() : '';
      let text;
      let tone;
      if (region === 'direct') {
        text = tr('opencode.region.direct');
        tone = 'ok';
      } else if (region === 'overseas') {
        text = tr('opencode.region.overseas');
        tone = 'warn';
      } else if (region === 'restricted') {
        text = tr('opencode.region.restricted');
        tone = 'err';
      } else {
        text = tr('opencode.region.unknown');
        tone = 'idle';
      }
      const lines = [];
      if (note) lines.push(note);
      if (hosting === 'us-eu' && !/hosted in us\/eu/i.test(note)) lines.push(tr('opencode.hosting.usEu'));
      if (lines.length === 0) lines.push(tr('opencode.region.defaultTitle'));
      return {
        region,
        text,
        tone,
        title: appendMetaTitleParts(lines, modelEntry, tr),
      };
    }

    function getOpencodeDataPolicyMeta(modelEntry, tr) {
      const policy = modelEntry && typeof modelEntry.dataPolicy === 'string' ? modelEntry.dataPolicy : 'unknown';
      const note = modelEntry && typeof modelEntry.dataNote === 'string' ? modelEntry.dataNote.trim() : '';
      let text;
      let tone;
      if (policy === 'no-train-zdr') {
        text = tr('opencode.data.noTrainZdr');
        tone = 'ok';
      } else if (policy === 'no-train-retained') {
        text = tr('opencode.data.noTrainRetained');
        tone = 'idle';
      } else if (policy === 'feedback') {
        text = tr('opencode.data.feedback');
        tone = 'warn';
      } else if (policy === 'may-train') {
        text = tr('opencode.data.mayTrain');
        tone = 'warn';
      } else {
        text = tr('opencode.data.unknown');
        tone = 'idle';
      }
      const lines = note ? [note] : [tr('opencode.data.defaultTitle')];
      return {
        policy,
        text,
        tone,
        title: appendMetaTitleParts(lines, modelEntry, tr),
      };
    }

    function normalizeDraftPrefs(prefs, options) {
      const out = {};
      const keys = getProviderKeys(options, prefs);
      const list = keys.length > 0 ? keys : PROVIDER_ORDER;
      for (const id of list) {
        const opt = options && options.providers ? options.providers[id] : null;
        const src = prefs && prefs[id] ? prefs[id] : null;
        const defModel =
          (opt && opt.defaultPrefs && opt.defaultPrefs.model) ||
          (opt && Array.isArray(opt.models) && opt.models[0] && opt.models[0].id) ||
          '';
        const model = (src && typeof src.model === 'string' && src.model) || defModel;
        const allowedEfforts = getEffortsForModel(options, id, model);
        const rawEffort = src && typeof src.effort === 'string' ? src.effort : '';
        let effort = rawEffort;
        if (allowedEfforts.length > 0) {
          if (!effort || !allowedEfforts.includes(effort)) {
            effort = getDefaultEffortForModel(options, id, model);
          }
        } else if (!effort) {
          effort =
            (opt && opt.defaultPrefs && opt.defaultPrefs.effort) ||
            (opt && Array.isArray(opt.efforts) && opt.efforts[0]) ||
            '';
        }
        out[id] = { model, effort };
      }
      return out;
    }

    function cloneProviderPref(pref) {
      if (!pref || typeof pref !== 'object') return { model: '', effort: '' };
      return {
        model: typeof pref.model === 'string' ? pref.model : '',
        effort: typeof pref.effort === 'string' ? pref.effort : '',
      };
    }

    function clonePrefs(prefs) {
      const out = {};
      if (!prefs || typeof prefs !== 'object') return out;
      for (const key of Object.keys(prefs)) {
        out[key] = cloneProviderPref(prefs[key]);
      }
      return out;
    }

    function sameProviderPref(a, b) {
      const pa = a || {};
      const pb = b || {};
      return (pa.model || '') === (pb.model || '') && (pa.effort || '') === (pb.effort || '');
    }

    function prefsDiffer(a, b, keys) {
      const list = keys && keys.length ? keys : PROVIDER_ORDER;
      for (const id of list) {
        if (!sameProviderPref(a && a[id], b && b[id])) {
          return true;
        }
      }
      return false;
    }

    function isValidPrefsPayload(prefs, requiredKeys, options) {
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return false;
      const keys = requiredKeys && requiredKeys.length ? requiredKeys : PROVIDER_ORDER;
      for (const id of keys) {
        const entry = prefs[id];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        if (typeof entry.model !== 'string' || !entry.model) return false;
        if (typeof entry.effort !== 'string' || !entry.effort) return false;
        const opt = options && options.providers ? options.providers[id] : null;
        if (opt) {
          if (Array.isArray(opt.models) && opt.models.length > 0 && !opt.models.some((m) => m && m.id === entry.model)) {
            return false;
          }
          const allowedEfforts = getEffortsForModel(options, id, entry.model);
          if (allowedEfforts.length > 0 && !allowedEfforts.includes(entry.effort)) {
            return false;
          }
        }
      }
      return true;
    }

    function isValidQuotaSnapshot(quota) {
      return Boolean(quota && typeof quota === 'object' && !Array.isArray(quota) && Array.isArray(quota.items));
    }

    function hasCompleteCatalogState(sd) {
      return Boolean(
        sd &&
          typeof sd === 'object' &&
          sd.options &&
          typeof sd.options === 'object' &&
          sd.options.providers &&
          typeof sd.options.providers === 'object' &&
          sd.prefs &&
          typeof sd.prefs === 'object'
      );
    }

    function isValidCodexDiskValue(codexInfo, options) {
      if (!codexInfo || typeof codexInfo !== 'object' || codexInfo.error) return false;
      if (typeof codexInfo.model !== 'string' || !codexInfo.model) return false;
      if (typeof codexInfo.effort !== 'string' || !codexInfo.effort) return false;
      const codexOpts = options && options.providers && options.providers.codex;
      if (!codexOpts) return false;
      const models = Array.isArray(codexOpts.models) ? codexOpts.models : [];
      const efforts = getEffortsForModel(options, 'codex', codexInfo.model);
      return models.some((m) => m && m.id === codexInfo.model) && efforts.includes(codexInfo.effort);
    }

    function isValidOpencodeDiskValue(opencodeInfo, options) {
      if (!opencodeInfo || typeof opencodeInfo !== 'object' || opencodeInfo.error) return false;
      if (!opencodeInfo.exists || typeof opencodeInfo.model !== 'string' || !opencodeInfo.model) return false;
      const ocOpts = options && options.providers && options.providers.opencode;
      if (!ocOpts || !Array.isArray(ocOpts.models)) return false;
      return ocOpts.models.some((m) => m && m.id === opencodeInfo.model);
    }

    function resolveEffectiveServerSaved(rawPrefs, codexInfo, options, opencodeInfo) {
      const serverSaved = normalizeDraftPrefs(rawPrefs, options);
      if (isValidCodexDiskValue(codexInfo, options)) {
        serverSaved.codex = {
          model: codexInfo.model,
          effort: codexInfo.effort,
        };
      }
      if (isValidOpencodeDiskValue(opencodeInfo, options)) {
        const allowed = getEffortsForModel(options, 'opencode', opencodeInfo.model);
        const currentEffort = serverSaved.opencode && typeof serverSaved.opencode.effort === 'string'
          ? serverSaved.opencode.effort
          : '';
        const effort = (allowed.length === 0 && (currentEffort === '' || currentEffort === 'default'))
          || allowed.includes(currentEffort)
          ? currentEffort
          : (getDefaultEffortForModel(options, 'opencode', opencodeInfo.model) || 'default');
        serverSaved.opencode = {
          model: opencodeInfo.model,
          effort: effort || 'default',
        };
      }
      return serverSaved;
    }

    function createEmptyPrefsState() {
      return {
        savedPrefs: null,
        draft: null,
        localEdits: {},
        editBase: {},
      };
    }

    function reconcilePrefsOnServerState(prevState, rawPrefs, codexInfo, options, opencodeInfo) {
      const serverSaved = resolveEffectiveServerSaved(rawPrefs, codexInfo, options, opencodeInfo);
      const prev = prevState || createEmptyPrefsState();
      const keys = getProviderKeys(options, serverSaved);
      const wasDirty = Boolean(
        prev.savedPrefs && prev.draft && prefsDiffer(prev.savedPrefs, prev.draft, keys)
      );

      if (!wasDirty || !prev.savedPrefs || !prev.draft) {
        return {
          savedPrefs: clonePrefs(serverSaved),
          draft: clonePrefs(serverSaved),
          localEdits: {},
          editBase: {},
        };
      }

      const prevLocalEdits = prev.localEdits || {};
      const prevEditBase = prev.editBase || {};
      const nextDraft = clonePrefs(serverSaved);
      const nextLocalEdits = {};
      const nextEditBase = {};

      const allKeys = Array.from(new Set([...keys, ...Object.keys(prevLocalEdits)]));
      for (const id of allKeys) {
        if (!prevLocalEdits[id]) {
          if (serverSaved[id]) {
            nextDraft[id] = cloneProviderPref(serverSaved[id]);
          }
          continue;
        }
        let localDraftVal = prev.draft[id] ? cloneProviderPref(prev.draft[id]) : null;
        const serverVal = serverSaved[id];
        if (localDraftVal && options && options.providers && options.providers[id]) {
          const allowedEfforts = getEffortsForModel(options, id, localDraftVal.model);
          if (allowedEfforts.length > 0 && !allowedEfforts.includes(localDraftVal.effort)) {
            localDraftVal.effort = getDefaultEffortForModel(options, id, localDraftVal.model);
          }
        }
        if (localDraftVal && serverVal && sameProviderPref(localDraftVal, serverVal)) {
          nextDraft[id] = cloneProviderPref(serverVal);
        } else {
          nextDraft[id] = cloneProviderPref(localDraftVal || serverVal);
          nextLocalEdits[id] = true;
          nextEditBase[id] = cloneProviderPref(prevEditBase[id] || prev.savedPrefs[id] || serverVal);
        }
      }

      return {
        savedPrefs: clonePrefs(serverSaved),
        draft: nextDraft,
        localEdits: nextLocalEdits,
        editBase: nextEditBase,
      };
    }

    function applyLocalFieldEdit(prevState, providerId, field, value, options) {
      const prev = prevState || createEmptyPrefsState();
      const prevSaved = prev.savedPrefs || {};
      const nextDraft = clonePrefs(prev.draft || prevSaved);
      const nextLocalEdits = { ...(prev.localEdits || {}) };
      const nextEditBase = clonePrefs(prev.editBase || {});

      if (!nextLocalEdits[providerId]) {
        nextEditBase[providerId] = cloneProviderPref(prevSaved[providerId] || nextDraft[providerId]);
        nextLocalEdits[providerId] = true;
      }

      const updated = cloneProviderPref(nextDraft[providerId]);
      if (field === 'model') {
        updated.model = value;
        if (options && options.providers && options.providers[providerId]) {
          const allowed = getEffortsForModel(options, providerId, value);
          if (allowed.length > 0 && !allowed.includes(updated.effort)) {
            updated.effort = getDefaultEffortForModel(options, providerId, value);
          }
        }
      } else if (field === 'effort') {
        if (options && options.providers && options.providers[providerId]) {
          const allowed = getEffortsForModel(options, providerId, updated.model);
          if (allowed.length > 0 && !allowed.includes(value)) {
            if (!allowed.includes(updated.effort)) {
              updated.effort = getDefaultEffortForModel(options, providerId, updated.model);
            }
          } else {
            updated.effort = value;
          }
        } else {
          updated.effort = value;
        }
      } else {
        updated[field] = value;
      }

      nextDraft[providerId] = updated;

      if (prevSaved[providerId] && sameProviderPref(nextDraft[providerId], prevSaved[providerId])) {
        delete nextLocalEdits[providerId];
        delete nextEditBase[providerId];
      }

      return {
        savedPrefs: prev.savedPrefs,
        draft: nextDraft,
        localEdits: nextLocalEdits,
        editBase: nextEditBase,
      };
    }

    function resetDraftToSaved(prevState) {
      const prev = prevState || createEmptyPrefsState();
      if (!prev.savedPrefs) return prev;
      return {
        savedPrefs: prev.savedPrefs,
        draft: clonePrefs(prev.savedPrefs),
        localEdits: {},
        editBase: {},
      };
    }

    function applySaveSuccess(rawPrefs, codexInfo, options, opencodeInfo) {
      const nextSaved = resolveEffectiveServerSaved(rawPrefs, codexInfo, options, opencodeInfo);
      return {
        savedPrefs: clonePrefs(nextSaved),
        draft: clonePrefs(nextSaved),
        localEdits: {},
        editBase: {},
      };
    }

    function buildSaveRequestPayload(prefsState, keys) {
      const state = prefsState || createEmptyPrefsState();
      const draft = state.draft || {};
      const savedPrefs = state.savedPrefs || {};
      const localEdits = state.localEdits || {};
      const editBase = state.editBase || {};
      const list = keys && keys.length ? keys : PROVIDER_ORDER;

      const prefsOut = {};
      const baseOut = {};
      for (const id of list) {
        prefsOut[id] = cloneProviderPref(draft[id] || savedPrefs[id]);
        baseOut[id] = localEdits[id]
          ? cloneProviderPref(editBase[id] || savedPrefs[id] || draft[id])
          : cloneProviderPref(savedPrefs[id] || draft[id]);
      }
      return { prefs: prefsOut, base: baseOut };
    }

    function findModelLabel(options, providerId, modelId) {
      if (!modelId) return '—';
      const opt = options && options.providers && options.providers[providerId];
      if (opt && Array.isArray(opt.models)) {
        const found = opt.models.find((m) => m && m.id === modelId);
        if (found && found.label) return found.label;
      }
      return modelId;
    }

    function normalizeQuotaItems(quota) {
      const items = quota && Array.isArray(quota.items) ? quota.items : [];
      const byId = new Map();
      for (const it of items) {
        if (it && it.id) byId.set(it.id, it);
      }
      const ordered = [];
      for (const id of QUOTA_ORDER) {
        if (byId.has(id)) {
          ordered.push(byId.get(id));
          byId.delete(id);
        }
      }
      for (const rest of byId.values()) {
        ordered.push(rest);
      }
      return ordered;
    }

    function extractQuotaSnapshot(payload) {
      if (!payload || typeof payload !== 'object') return null;
      if (payload.quota && typeof payload.quota === 'object') return payload.quota;
      if (payload.snapshot && typeof payload.snapshot === 'object') return payload.snapshot;
      if (Array.isArray(payload.items)) return payload;
      return null;
    }

    function waitForAgyPoll(signal) {
      return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, AGY_POLL_MS);
        function onAbort() {
          clearTimeout(timer);
          reject(signal.reason);
        }
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    // Only the browser can authenticate to agy-link. The returned pool is a
    // pre-refresh snapshot. Never render it or pass it to the board Host.
    async function syncAgyQuota(target, controller) {
      const { signal } = controller;
      const before = Date.parse(target.dataUpdatedAt);
      const startedAt = Date.now();
      const post = (url, body) => fetchJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      const deadline = setTimeout(() => controller.abort('timeout'), AGY_SYNC_TIMEOUT_MS);
      try {
        signal.throwIfAborted();
        const accepted = await post(ENDPOINTS.agySync, target.id ? { id: target.id } : {});
        signal.throwIfAborted();
        if (accepted.ok !== true || accepted.pending !== true) return { status: 'failed' };
        for (;;) {
          await waitForAgyPoll(signal);
          signal.throwIfAborted();
          const payload = await post(ENDPOINTS.refresh, { provider: 'agy' });
          signal.throwIfAborted();
          const quota = extractQuotaSnapshot(payload);
          const item = isValidQuotaSnapshot(quota) && quota.items.find((it) => it?.id === 'agy');
          if (payload.ok !== true || item?.ok !== true || item.stale) return { status: 'failed' };
          const sample = target.id
            ? item.accounts?.find((a) => a.id === target.id && a.quotaGroup === target.quotaGroup)
            : item;
          const after = Date.parse(sample?.dataUpdatedAt);
          // With no baseline, an old sample rediscovered after a read error
          // cannot confirm this sync. Require a sample from this attempt.
          if (Number.isFinite(before) ? after > before : after >= startedAt) {
            return { status: 'updated', quota };
          }
        }
      } catch (err) {
        if (signal.aborted) return { status: signal.reason === 'timeout' ? 'timeout' : null };
        if (err?.status === 401 || err?.status === 403) return { status: 'auth' };
        if (err?.status === 404) return { status: 'unavailable' };
        return { status: 'failed' };
      } finally {
        clearTimeout(deadline);
      }
    }

    function BoardIcon() {
      return h(
        'svg',
        {
          width: 13,
          height: 13,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
        h('line', { x1: 5, y1: 6.5, x2: 11, y2: 6.5 }),
        h('line', { x1: 5, y1: 9.5, x2: 9, y2: 9.5 })
      );
    }

    function ChevronIcon(props) {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          className: props && props.open ? 'sb-chevron sb-chevron-open' : 'sb-chevron',
        },
        h('polyline', { points: '4 6 8 10 12 6' })
      );
    }

    function RefreshIcon() {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.4-3.65' }),
        h('polyline', { points: '13.5 2.5 13.5 5.5 10.5 5.5' })
      );
    }

    function pickToneClass(mode, pct) {
      if (mode === 'remaining') {
        if (pct <= 10) return 'sb-bar-err';
        if (pct <= 25) return 'sb-bar-warn';
        return 'sb-bar-good';
      }
      if (pct >= 90) return 'sb-bar-err';
      if (pct >= 75) return 'sb-bar-warn';
      return 'sb-bar-ok';
    }

    function localizeWindowName(win, tr) {
      if (!win || typeof win !== 'object') return '';
      const candidates = [];
      if (typeof win.id === 'string' && win.id) candidates.push(win.id.toLowerCase());
      if (typeof win.name === 'string' && win.name) candidates.push(win.name.toLowerCase());
      for (const candidate of candidates) {
        const key = 'quota.window.' + candidate;
        const localized = tr(key);
        if (localized && localized !== key) return localized;
      }
      return win.name || win.id || '';
    }

    function renderWindowRow(win, mode, tr, keyPrefix) {
      const pct = clampPercent(mode === 'remaining' ? win.remainingPercent : win.usedPercent);
      const pctLabel = mode === 'remaining' ? tr('quota.remaining', { pct }) : tr('quota.used', { pct });
      const resetText = formatTimeShort(win.resetsAt);
      const name = localizeWindowName(win, tr);
      return h(
        'div',
        { key: keyPrefix + '-' + (win.id || name), className: 'sb-win-row' },
        h(
          'div',
          { className: 'sb-win-top' },
          h('span', { className: 'sb-win-name' }, name),
          h(
            'span',
            { className: 'sb-win-stats' },
            h('span', { className: 'sb-win-pct' }, pctLabel),
            resetText ? h('span', null, tr('quota.resetsAt', { time: resetText })) : null
          )
        ),
        h(
          'div',
          {
            className: 'sb-bar-track',
            role: 'progressbar',
            'aria-label': name ? name + ' ' + pctLabel : pctLabel,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': pct,
          },
          h('div', {
            className: 'sb-bar-fill ' + pickToneClass(mode, pct),
            style: { width: pct + '%' },
          })
        )
      );
    }

    function buildQuotaSummaryText(item, tr) {
      if (!item) return null;
      const shortNames = {
        'opencode-go': 'OpenCode',
        agy: 'agy',
        codex: 'Codex',
        workbuddy: 'WB',
      };
      const label = shortNames[item.id] || item.label || item.id;
      const isErr = item.ok === false;
      const isStale = Boolean(item.stale || item.dataStale);
      const statusSuffix = isStale
        ? ' (' + tr('quota.compact.staleTag') + '!)'
        : isErr
        ? ' !'
        : '';

      if (item.id === 'workbuddy') {
        const bal = item.credits && typeof item.credits.balance === 'number' ? item.credits.balance : null;
        if (bal !== null && Number.isFinite(bal)) {
          return {
            text: label + ' ' + bal.toFixed(2) + statusSuffix,
            cls: isErr || isStale ? 'sb-qpill sb-qpill-warn' : 'sb-qpill sb-qpill-ok',
          };
        }
        return {
          text: label + (isStale ? ' (' + tr('quota.compact.staleTag') + '!)' : isErr ? ' !' : ' —'),
          cls: isErr ? 'sb-qpill sb-qpill-err' : isStale ? 'sb-qpill sb-qpill-warn' : 'sb-qpill sb-qpill-ok',
        };
      }

      const wins =
        Array.isArray(item.windows) && item.windows.length > 0
          ? item.windows
          : item.id === 'agy' && Array.isArray(item.accounts) && item.accounts[0] && Array.isArray(item.accounts[0].windows)
          ? item.accounts[0].windows
          : [];
      const first = wins[0];
      if (!first) {
        return {
          text: label + (isStale ? ' (' + tr('quota.compact.staleTag') + '!)' : isErr ? ' !' : ' —'),
          cls: isErr ? 'sb-qpill sb-qpill-err' : isStale ? 'sb-qpill sb-qpill-warn' : 'sb-qpill sb-qpill-ok',
        };
      }
      if (item.id === 'agy') {
        const pct = clampPercent(first.remainingPercent);
        const pctText = tr('quota.compact.remaining', { pct });
        return {
          text: label + ' ' + pctText + statusSuffix,
          cls: isErr || isStale || pct <= 15 ? 'sb-qpill sb-qpill-warn' : 'sb-qpill sb-qpill-ok',
        };
      }
      const pct = clampPercent(first.usedPercent);
      const winLabel = item.id === 'opencode-go' ? localizeWindowName(first, tr) : '';
      const winTag = winLabel ? ' ' + winLabel : '';
      const pctText = tr('quota.compact.used', { pct });
      return {
        text: label + winTag + ' ' + pctText + statusSuffix,
        cls: isErr || isStale || pct >= 85 ? 'sb-qpill sb-qpill-warn' : 'sb-qpill sb-qpill-ok',
      };
    }

    function buildCompactAriaLabel({ expanded, summaries, loading, loadError, tr }) {
      const action = expanded ? tr('board.collapse') : tr('board.expand');
      const parts = [];
      if (Array.isArray(summaries) && summaries.length > 0) {
        for (const s of summaries) {
          if (s && s.text) parts.push(s.text);
        }
      } else if (loading) {
        parts.push(tr('quota.summary.loading'));
      } else if (!loadError) {
        parts.push(tr('quota.empty'));
      }
      if (loadError) {
        parts.push(tr('quota.summary.error'));
      }
      return parts.length > 0 ? action + ' — ' + parts.join(', ') : action;
    }

    function createSubagentBoardComponent(locale) {
      return function SubagentBoard() {
        const [, setLocaleRev] = useState(0);
        const [loading, setLoading] = useState(true);
        const [refreshing, setRefreshing] = useState(false);
        const [saving, setSaving] = useState(false);
        const [loadError, setLoadError] = useState(null);
        const [saveFeedback, setSaveFeedback] = useState(null);
        const [stateData, setStateData] = useState(null);
        const [prefsState, setPrefsState] = useState(createEmptyPrefsState);
        const [lastFetchedAt, setLastFetchedAt] = useState(null);
        const [agySync, setAgySync] = useState(null);
        const [wbModelsRefresh, setWbModelsRefresh] = useState(null);
        const syncing = agySync?.status === 'syncing';
        const wbModelsBusy = wbModelsRefresh?.status === 'loading';

        const savedPrefs = prefsState.savedPrefs;
        const draft = prefsState.draft;

        const mountedRef = useRef(true);
        const stateDataRef = useRef(null);
        const prefsStateRef = useRef(prefsState);
        const activeControllersRef = useRef(null);
        if (!activeControllersRef.current) {
          activeControllersRef.current = new Set();
        }
        const activeGetControllerRef = useRef(null);
        const manualQuotaRef = useRef(null);
        const pollTimerRef = useRef(null);
        const requestSeqRef = useRef(0);
        const wbModelsInFlightRef = useRef(false);
        const wbModelsSilentRef = useRef(false);
        const wbModelsRunSeqRef = useRef(0);
        const wbModelsQueuedManualRef = useRef(false);
        const wbModelsLastAutoRef = useRef(0);
        const wbModelsControllerRef = useRef(null);
        const wbModelsRefreshRef = useRef(null);
        stateDataRef.current = stateData;
        prefsStateRef.current = prefsState;

        const trackController = useCallback((controller) => {
          if (controller && activeControllersRef.current) {
            activeControllersRef.current.add(controller);
          }
        }, []);

        const untrackController = useCallback((controller) => {
          if (controller && activeControllersRef.current) {
            activeControllersRef.current.delete(controller);
          }
        }, []);

        const abortGetRequest = useCallback(() => {
          const ctrl = activeGetControllerRef.current;
          if (!ctrl) return;
          activeGetControllerRef.current = null;
          if (activeControllersRef.current) {
            activeControllersRef.current.delete(ctrl);
          }
          try {
            ctrl.abort();
          } catch {}
        }, []);

        const abortAllRequests = useCallback(() => {
          activeGetControllerRef.current = null;
          const set = activeControllersRef.current;
          if (!set) return;
          for (const ctrl of Array.from(set)) {
            try {
              ctrl.abort();
            } catch {}
          }
          set.clear();
        }, []);

        useEffect(() => {
          if (!locale || typeof locale.subscribe !== 'function') return undefined;
          let active = true;
          try {
            const unsub = locale.subscribe(() => {
              if (active) setLocaleRev((n) => n + 1);
            });
            return typeof unsub === 'function'
              ? () => {
                  active = false;
                  unsub();
                }
              : () => {
                  active = false;
                };
          } catch {
            return undefined;
          }
        }, []);

        const t = createTranslator(locale);

        const providerKeys = useMemo(
          () => getProviderKeys(stateData && stateData.options, savedPrefs || draft),
          [stateData, savedPrefs, draft]
        );

        const isDirty = useMemo(
          () => Boolean(savedPrefs && draft && prefsDiffer(savedPrefs, draft, providerKeys)),
          [savedPrefs, draft, providerKeys]
        );

        const loadState = useCallback(async ({ silent = false } = {}) => {
          if (!mountedRef.current) return;
          const keepQuota = Boolean(manualQuotaRef.current);
          abortGetRequest();
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          activeGetControllerRef.current = controller;
          trackController(controller);
          const seq = ++requestSeqRef.current;

          if (!silent && !stateDataRef.current) {
            setLoading(true);
          }

          try {
            const url = ENDPOINTS.state + '?_=' + Date.now();
            const payload = await fetchJson(url, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              ...(controller ? { signal: controller.signal } : {}),
            });
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            if (!payload || typeof payload !== 'object') {
              throw createHttpError('Invalid state response from server', 200, 'INVALID_STATE');
            }
            const options = payload.options && typeof payload.options === 'object' ? payload.options : null;
            if (!options || !options.providers || !payload.prefs || typeof payload.prefs !== 'object') {
              throw createHttpError('Incomplete state response from server', 200, 'INVALID_STATE');
            }
            const nextQuota = extractQuotaSnapshot(payload);
            if (!isValidQuotaSnapshot(nextQuota)) {
              throw createHttpError('Invalid quota snapshot from server', 200, 'INVALID_QUOTA');
            }
            const effectiveSaved = resolveEffectiveServerSaved(payload.prefs, payload.codex, options, payload.opencode);
            setStateData((prev) => ({
              prefs: effectiveSaved,
              options,
              quota: keepQuota && prev ? prev.quota : nextQuota,
              codex: payload.codex || null,
              opencode: payload.opencode || null,
            }));
            if (!keepQuota) setAgySync(null);
            setPrefsState((prev) =>
              reconcilePrefsOnServerState(prev, payload.prefs, payload.codex, options, payload.opencode)
            );
            setLoadError(null);
            setLastFetchedAt(Date.now());
          } catch (err) {
            if (!mountedRef.current || seq !== requestSeqRef.current) return;
            if (err && err.name === 'AbortError') return;
            setLoadError(err && err.message ? err.message : 'Network error');
          } finally {
            untrackController(controller);
            if (activeGetControllerRef.current === controller) {
              activeGetControllerRef.current = null;
            }
            if (mountedRef.current && seq === requestSeqRef.current) {
              setLoading(false);
            }
          }
        }, [abortGetRequest, trackController, untrackController]);

        // Manual / automatic WorkBuddy model-catalog refresh. The Host route
        // resolves the latest wb provider view and may ask the browser to call
        // the upstream same-origin refresh route first (it needs browser auth).
        const refreshWbModels = useCallback(async ({ silent = false } = {}) => {
          if (!mountedRef.current) return;
          if (wbModelsInFlightRef.current) {
            // Never drop a manual click made during a silent auto-refresh: queue
            // one manual (authorizing) run after the current background run.
            if (!silent && wbModelsSilentRef.current) {
              wbModelsQueuedManualRef.current = true;
              setWbModelsRefresh({ status: 'loading' });
            }
            return;
          }
          wbModelsInFlightRef.current = true;
          wbModelsSilentRef.current = Boolean(silent);
          const runSeq = ++wbModelsRunSeqRef.current;
          if (!silent) setWbModelsRefresh({ status: 'loading' });
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          wbModelsControllerRef.current = controller;
          trackController(controller);
          let timer = null;
          let timedOut = false;
          if (controller && typeof setTimeout === 'function') {
            timer = setTimeout(() => {
              timedOut = true;
              try {
                controller.abort();
              } catch {}
            }, WB_MODELS_REFRESH_TIMEOUT_MS);
          }
          try {
            const payload = await fetchJson(ENDPOINTS.modelsRefresh, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ provider: 'wb' }),
              ...(controller ? { signal: controller.signal } : {}),
            });
            if (!mountedRef.current) return;
            const provider =
              payload && payload.provider && typeof payload.provider === 'object' ? payload.provider : null;
            const upstream =
              payload && payload.upstream && typeof payload.upstream === 'object' ? payload.upstream : null;
            let usedBrowserRoute = false;
            if (upstream && typeof upstream.browserRoute === 'string' && upstream.browserRoute) {
              usedBrowserRoute = true;
              const method =
                typeof upstream.browserMethod === 'string' && upstream.browserMethod
                  ? upstream.browserMethod.toUpperCase()
                  : 'POST';
              const init = {
                method,
                headers: { Accept: 'application/json' },
                ...(controller ? { signal: controller.signal } : {}),
              };
              if (method !== 'GET' && method !== 'HEAD') {
                init.headers['Content-Type'] = 'application/json';
                init.body = JSON.stringify(
                  upstream.browserBody && typeof upstream.browserBody === 'object' ? upstream.browserBody : {}
                );
              }
              await fetchJson(upstream.browserRoute, init);
              if (!mountedRef.current) return;
            }

            // Automatic runs ONLY refresh the catalog view; they must never
            // modify the subagent model allowlist.
            if (silent) {
              if (usedBrowserRoute) {
                await loadState({ silent: true });
              } else {
                const baseOptions = stateDataRef.current && stateDataRef.current.options;
                if (provider && baseOptions && baseOptions.providers) {
                  const mergedOptions = {
                    ...baseOptions,
                    providers: { ...baseOptions.providers, wb: provider },
                  };
                  setStateData((prev) => (prev ? { ...prev, options: mergedOptions } : prev));
                  const sd = stateDataRef.current;
                  setPrefsState((prev) =>
                    reconcilePrefsOnServerState(
                      prev,
                      (prev && prev.savedPrefs) || {},
                      sd && sd.codex,
                      mergedOptions,
                      sd && sd.opencode
                    )
                  );
                }
              }
              return;
            }

            // Manual click: authorize upstream-only additions, then reload the
            // allowlist-filtered state so the row shows the effective catalog.
            const authPayload = await fetchJson(ENDPOINTS.modelsAuthorize, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ provider: 'wb' }),
              ...(controller ? { signal: controller.signal } : {}),
            });
            if (!mountedRef.current) return;
            const addedCount =
              authPayload && Array.isArray(authPayload.added) ? authPayload.added.length : 0;
            await loadState({ silent: true });
            if (!mountedRef.current) return;
            setWbModelsRefresh({ status: 'ok', at: Date.now(), added: addedCount });
          } catch (err) {
            if (!mountedRef.current) return;
            if (err && err.name === 'AbortError') {
              // Hidden/unmount aborts clear the controller reference first.
              if (silent || wbModelsControllerRef.current !== controller) return;
              setWbModelsRefresh({
                status: 'error',
                message: timedOut ? t('wb.models.timeout') : (err.message || t('wb.models.timeout')),
              });
              return;
            }
            if (silent) return;
            setWbModelsRefresh({
              status: 'error',
              message: err && err.message ? err.message : 'Network error',
            });
          } finally {
            if (timer) clearTimeout(timer);
            untrackController(controller);
            if (wbModelsControllerRef.current === controller) {
              wbModelsControllerRef.current = null;
            }
            // A late-settling run that was already superseded by hide/unmount or
            // a newer run must not release the newer run's in-flight lock.
            if (wbModelsRunSeqRef.current === runSeq) {
              wbModelsInFlightRef.current = false;
              wbModelsSilentRef.current = false;
              const doc = typeof document !== 'undefined' ? document : null;
              const visible = !(doc && doc.visibilityState === 'hidden');
              const runQueuedManual = Boolean(
                wbModelsQueuedManualRef.current && mountedRef.current && visible
              );
              wbModelsQueuedManualRef.current = false;
              if (runQueuedManual && wbModelsRefreshRef.current) {
                void wbModelsRefreshRef.current.refresh({ silent: false });
              }
            }
          }
        }, [trackController, untrackController, loadState, t]);

        const maybeAutoRefreshWbModels = useCallback(() => {
          if (!mountedRef.current) return;
          const doc = typeof document !== 'undefined' ? document : null;
          const wb =
            stateDataRef.current &&
            stateDataRef.current.options &&
            stateDataRef.current.options.providers
              ? stateDataRef.current.options.providers.wb
              : null;
          const now = Date.now();
          if (
            !shouldAutoRefreshWbModels({
              catalogStale: Boolean(wb && wb.catalogStale === true),
              visible: !(doc && doc.visibilityState === 'hidden'),
              inFlight: wbModelsInFlightRef.current,
              lastAutoAt: wbModelsLastAutoRef.current,
              now,
              intervalMs: WB_MODELS_AUTO_REFRESH_MS,
            })
          ) {
            return;
          }
          wbModelsLastAutoRef.current = now;
          void refreshWbModels({ silent: true });
        }, [refreshWbModels]);

        wbModelsRefreshRef.current = { refresh: refreshWbModels, maybeAuto: maybeAutoRefreshWbModels };

        useEffect(() => {
          mountedRef.current = true;
          const doc = typeof document !== 'undefined' ? document : null;

          const stopPolling = () => {
            if (pollTimerRef.current !== null) {
              clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
          };

          const startPolling = () => {
            stopPolling();
            pollTimerRef.current = setInterval(() => {
              if (manualQuotaRef.current || doc?.visibilityState === 'hidden') return;
              void loadState({ silent: true }).then(() => {
                const api = wbModelsRefreshRef.current;
                if (api && typeof api.maybeAuto === 'function') api.maybeAuto();
              });
            }, AUTO_REFRESH_MS);
          };

          const isHidden = Boolean(doc && doc.visibilityState === 'hidden');
          if (!isHidden) {
            void loadState({ silent: false });
            startPolling();
          }

          const handleVisibilityChange = () => {
            if (!mountedRef.current || !doc) return;
            if (doc.visibilityState === 'hidden') {
              stopPolling();
              ++requestSeqRef.current;
              abortGetRequest();
              manualQuotaRef.current?.abort();
              manualQuotaRef.current = null;
              ++wbModelsRunSeqRef.current;
              wbModelsQueuedManualRef.current = false;
              const wbCtrl = wbModelsControllerRef.current;
              if (wbCtrl) {
                wbModelsControllerRef.current = null;
                try {
                  wbCtrl.abort();
                } catch {}
              }
              wbModelsInFlightRef.current = false;
              wbModelsSilentRef.current = false;
              setWbModelsRefresh(null);
              setAgySync(null);
              setRefreshing(false);
            } else {
              void loadState({ silent: true });
              startPolling();
            }
          };

          if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', handleVisibilityChange);
          }

          return () => {
            mountedRef.current = false;
            ++requestSeqRef.current;
            manualQuotaRef.current = null;
            stopPolling();
            if (doc && typeof doc.removeEventListener === 'function') {
              doc.removeEventListener('visibilitychange', handleVisibilityChange);
            }
            abortAllRequests();
          };
        }, [loadState, abortGetRequest, abortAllRequests]);

        // Serialize the two manual actions and invalidate older GETs even if
        // the transport ignores cancellation. Save/conflict loads can still rebase prefs.
        const beginQuotaRequest = useCallback(() => {
          ++requestSeqRef.current;
          abortGetRequest();
          const controller = new AbortController();
          manualQuotaRef.current = controller;
          trackController(controller);
          return controller;
        }, [abortGetRequest, trackController]);

        const handleAgySync = useCallback(async (target) => {
          if (!mountedRef.current || manualQuotaRef.current) return;
          const controller = beginQuotaRequest();
          setAgySync({ id: target.id, status: 'syncing' });
          try {
            const result = await syncAgyQuota(target, controller);
            if (!mountedRef.current || manualQuotaRef.current !== controller) return;
            if (result.quota) {
              setStateData((prev) => prev && { ...prev, quota: result.quota });
              setLastFetchedAt(Date.now());
            }
            setAgySync(result.status ? { id: target.id, status: result.status } : null);
          } finally {
            untrackController(controller);
            if (manualQuotaRef.current === controller) manualQuotaRef.current = null;
          }
        }, [beginQuotaRequest, untrackController]);

        const handleRefresh = useCallback(async () => {
          if (refreshing || manualQuotaRef.current || !mountedRef.current) return;
          setRefreshing(true);
          setAgySync(null);
          if (!hasCompleteCatalogState(stateDataRef.current)) {
            try {
              await loadState({ silent: false });
            } finally {
              if (mountedRef.current) setRefreshing(false);
            }
            return;
          }
          const controller = beginQuotaRequest();
          try {
            const payload = await fetchJson(ENDPOINTS.refresh, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({}),
              ...(controller ? { signal: controller.signal } : {}),
            });
            if (!mountedRef.current || manualQuotaRef.current !== controller) return;
            const nextQuota = extractQuotaSnapshot(payload);
            if (!payload || payload.ok !== true || !isValidQuotaSnapshot(nextQuota)) {
              throw createHttpError('Invalid quota refresh response from server', 200, 'INVALID_QUOTA');
            }
            setStateData((prev) => ({
              prefs: (prev && prev.prefs) || (prefsStateRef.current && prefsStateRef.current.savedPrefs) || {},
              options: (prev && prev.options) || null,
              quota: nextQuota,
              codex: (prev && prev.codex) || null,
              opencode: (prev && prev.opencode) || null,
            }));
            setLoadError(null);
            setLastFetchedAt(Date.now());
          } catch (err) {
            if (!mountedRef.current || manualQuotaRef.current !== controller) return;
            if (err && err.name === 'AbortError') return;
            setLoadError(err && err.message ? err.message : 'Refresh failed');
          } finally {
            untrackController(controller);
            if (manualQuotaRef.current === controller) {
              manualQuotaRef.current = null;
              if (mountedRef.current) setRefreshing(false);
            }
          }
        }, [refreshing, loadState, beginQuotaRequest, untrackController]);

        const handleFieldChange = useCallback((providerId, field, value) => {
          setSaveFeedback(null);
          const currentOptions = stateDataRef.current && stateDataRef.current.options;
          setPrefsState((prev) => applyLocalFieldEdit(prev, providerId, field, value, currentOptions));
        }, []);

        const handleResetDraft = useCallback(() => {
          setPrefsState((prev) => resetDraftToSaved(prev));
          setSaveFeedback(null);
        }, []);

        const handleSavePrefs = useCallback(async () => {
          const curPrefsState = prefsStateRef.current;
          if (!curPrefsState || !curPrefsState.draft || saving || !isDirty) return;
          setSaving(true);
          setSaveFeedback(null);
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          trackController(controller);
          try {
            const reqBody = buildSaveRequestPayload(curPrefsState, providerKeys);
            const payload = await fetchJson(ENDPOINTS.prefs, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify(reqBody),
              ...(controller ? { signal: controller.signal } : {}),
            });
            if (!mountedRef.current) return;
            const nextOptions =
              (payload && payload.options && payload.options.providers ? payload.options : null) ||
              (stateDataRef.current && stateDataRef.current.options) ||
              null;
            if (!payload || payload.ok !== true || !isValidPrefsPayload(payload.prefs, providerKeys, nextOptions)) {
              throw createHttpError('Invalid preferences response from server', 200, 'INVALID_PREFS_RESPONSE');
            }
            const nextPrefsState = applySaveSuccess(payload.prefs, payload.codex, nextOptions, payload.opencode);
            const nextQuota = extractQuotaSnapshot(payload);
            setPrefsState(nextPrefsState);
            setStateData((prev) =>
              prev
                ? {
                    ...prev,
                    prefs: nextPrefsState.savedPrefs,
                    options: nextOptions || prev.options,
                    quota: isValidQuotaSnapshot(nextQuota) ? nextQuota : prev.quota,
                    codex: payload.codex !== undefined ? payload.codex : prev.codex,
                    opencode: payload.opencode !== undefined ? payload.opencode : prev.opencode,
                  }
                : prev
            );
            const prevOcModel = curPrefsState.savedPrefs && curPrefsState.savedPrefs.opencode
              ? curPrefsState.savedPrefs.opencode.model
              : null;
            const nextOcModel = nextPrefsState.savedPrefs.opencode
              ? nextPrefsState.savedPrefs.opencode.model
              : null;
            let opencodeDiskOnly = false;
            if (nextOcModel && (nextOcModel !== prevOcModel || (payload.opencode && payload.opencode.changed))) {
              opencodeDiskOnly = !(await syncOpencodeHotSettings(nextOcModel, controller ? controller.signal : undefined));
            }
            if (!mountedRef.current) return;
            if (payload.opencode && payload.opencode.error) {
              setSaveFeedback({
                kind: 'err',
                text: t('prefs.saveError', { message: String(payload.opencode.error) }),
              });
            } else if (opencodeDiskOnly) {
              setSaveFeedback({
                kind: 'err',
                text: t('prefs.savedOpencodeDiskOnly'),
              });
            } else if (payload.codex && payload.codex.error) {
              setSaveFeedback({
                kind: 'err',
                text: t('prefs.saveError', { message: String(payload.codex.error) }),
              });
            } else {
              const backupPath =
                payload.codex && payload.codex.changed && payload.codex.backupPath
                  ? payload.codex.backupPath
                  : null;
              setSaveFeedback({
                kind: 'ok',
                text: backupPath
                  ? t('prefs.savedCodexBackup', { backup: backupPath })
                  : t('prefs.saved'),
              });
            }
          } catch (err) {
            if (!mountedRef.current) return;
            if (err && err.name === 'AbortError') {
              setSaveFeedback({
                kind: 'err',
                text: t('prefs.saveError', { message: (err && err.message) || 'Request aborted' }),
              });
              return;
            }
            setSaveFeedback({
              kind: 'err',
              text: t('prefs.saveError', { message: (err && err.message) || 'Unknown error' }),
            });
            if (isConflictError(err)) {
              void loadState({ silent: true });
            }
          } finally {
            untrackController(controller);
            if (mountedRef.current) setSaving(false);
          }
        }, [saving, isDirty, providerKeys, t, loadState, trackController, untrackController]);

        const options = stateData && stateData.options ? stateData.options : null;
        const hasOptions = Boolean(options && options.providers);
        const quotaItems = normalizeQuotaItems(stateData && stateData.quota);
        const updatedIso = (stateData && stateData.quota && stateData.quota.updatedAt) || lastFetchedAt;
        const updatedText = formatTimeSec(updatedIso);

        const renderPrefsSection = () => {
          if (!hasOptions) {
            return h(
              'div',
              { className: 'sb-section' },
              h('h4', { className: 'sb-section-title' }, t('prefs.title')),
              h('div', { className: 'sb-banner' }, t('board.emptyOptions'))
            );
          }

          const codexError =
            stateData && stateData.codex && typeof stateData.codex.error === 'string' && stateData.codex.error
              ? stateData.codex.error
              : null;
          const opencodeError =
            stateData && stateData.opencode && typeof stateData.opencode.error === 'string' && stateData.opencode.error
              ? stateData.opencode.error
              : null;

          return h(
            'div',
            { className: 'sb-section' },
            h('h4', { className: 'sb-section-title' }, t('prefs.title')),
            h(
              'div',
              { className: 'sb-prefs-list' },
              providerKeys.map((id) => {
                const prov = options.providers[id];
                if (!prov) return null;
                const cur = (draft && draft[id]) || { model: '', effort: '' };
                const saved = (savedPrefs && savedPrefs[id]) || { model: '', effort: '' };
                const rowDirty = cur.model !== saved.model || cur.effort !== saved.effort;
                const models = Array.isArray(prov.models) ? prov.models : [];
                const efforts = getEffortsForModel(options, id, cur.model);
                const hasCurrentModel = !cur.model || models.some((m) => m && m.id === cur.model);
                const hasCurrentEffort = !cur.effort || efforts.includes(cur.effort);
                const noteKey = prov.noteKey || 'note.' + id;
                const noteText = t(noteKey);
                const showNote = noteText && noteText !== noteKey;
                const isOpencodeManaged = id === 'opencode' && shouldDisableEffortSelect(id, efforts);
                const catalogMeta = catalogSourceMeta(prov, t);
                const selectedModelEntry = id === 'opencode' ? getModelEntry(options, id, cur.model) : null;
                const opencodeContextMeta = id === 'opencode' ? getOpencodeContextMeta(selectedModelEntry, t) : null;
                const opencodeRegionMeta = id === 'opencode' ? getOpencodeRegionMeta(selectedModelEntry, t) : null;
                const opencodeDataMeta = id === 'opencode' ? getOpencodeDataPolicyMeta(selectedModelEntry, t) : null;

                return h(
                  'div',
                  {
                    key: id,
                    className: rowDirty ? 'sb-pref-item sb-pref-item-dirty' : 'sb-pref-item',
                  },
                  h(
                    'div',
                    { className: 'sb-pref-row' },
                    h(
                      'span',
                      { className: 'sb-pref-label' },
                      prov.label || id,
                      catalogMeta
                        ? h(
                            'span',
                            {
                              className: 'sb-badge sb-badge-' + catalogMeta.tone + ' sb-catalog-badge',
                              title: catalogMeta.title,
                              'data-catalog-source': catalogMeta.source,
                              'data-catalog-stale': catalogMeta.stale ? 'true' : 'false',
                            },
                            catalogMeta.text
                          )
                        : null,
                      rowDirty ? h('span', { className: 'sb-badge sb-badge-warn' }, t('prefs.dirtyBadge')) : null
                    ),
                    h(
                      'div',
                      { className: 'sb-pref-controls' },
                      h(
                        'select',
                        {
                          className: 'sb-select sb-select-model',
                          'aria-label': t('prefs.modelLabel', { provider: prov.label || id }),
                          value: cur.model,
                          disabled: saving || models.length === 0,
                          onChange: (e) => handleFieldChange(id, 'model', e.target.value),
                        },
                        !hasCurrentModel
                          ? h('option', { key: '__cur_' + cur.model, value: cur.model }, cur.model)
                          : null,
                        models.map((m) =>
                          h('option', { key: m.id, value: m.id }, m.label || m.id)
                        )
                      ),
                      opencodeContextMeta
                        ? h(
                            'span',
                            {
                              className: 'sb-badge sb-badge-idle sb-context-badge',
                              title: opencodeContextMeta.title,
                            },
                            opencodeContextMeta.text
                          )
                        : null,
                      opencodeRegionMeta
                        ? h(
                            'span',
                            {
                              className: 'sb-badge sb-badge-' + opencodeRegionMeta.tone + ' sb-meta-badge sb-region-badge',
                              title: opencodeRegionMeta.title,
                            },
                            opencodeRegionMeta.text
                          )
                        : null,
                      opencodeDataMeta
                        ? h(
                            'span',
                            {
                              className: 'sb-badge sb-badge-' + opencodeDataMeta.tone + ' sb-meta-badge sb-data-badge',
                              title: opencodeDataMeta.title,
                            },
                            opencodeDataMeta.text
                          )
                        : null,
                      h(
                        'select',
                        {
                          className: 'sb-select sb-select-effort',
                          'aria-label': t('prefs.effortLabel', { provider: prov.label || id }),
                          title: isOpencodeManaged ? t('prefs.effortAcpManagedTitle') : undefined,
                          value: efforts.length === 0 ? (cur.effort || 'default') : cur.effort,
                          disabled: saving || shouldDisableEffortSelect(id, efforts),
                          onChange: (e) => handleFieldChange(id, 'effort', e.target.value),
                        },
                        efforts.length === 0
                          ? h(
                              'option',
                              { key: '__default', value: cur.effort || 'default' },
                              isOpencodeManaged ? t('prefs.effortAcpManaged') : t('prefs.effortDefault')
                            )
                          : [
                              !hasCurrentEffort
                                ? h('option', { key: '__cur_' + cur.effort, value: cur.effort }, cur.effort)
                                : null,
                              ...efforts.map((eff) =>
                                h(
                                  'option',
                                  { key: eff, value: eff },
                                  isOpencodeManaged && eff === 'default'
                                    ? t('prefs.effortAcpManaged')
                                    : (id === 'opencode' && eff === 'default' ? t('prefs.effortDefault') : eff)
                                )
                              ),
                            ]
                      ),
                      id === 'wb'
                        ? h(
                            'span',
                            { className: 'sb-wb-models' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'sb-btn',
                                disabled: saving || wbModelsBusy,
                                title: t('wb.models.updateTitle'),
                                onClick: () => void refreshWbModels({ silent: false }),
                              },
                              wbModelsBusy ? t('wb.models.updating') : t('wb.models.update')
                            ),
                            wbModelsRefresh && wbModelsRefresh.status === 'ok'
                              ? h(
                                  'span',
                                  { className: 'sb-msg-ok', role: 'status' },
                                  typeof wbModelsRefresh.added === 'number'
                                    ? wbModelsRefresh.added > 0
                                      ? t('wb.models.updatedAuthorized', {
                                          count: wbModelsRefresh.added,
                                          time: formatTimeShort(wbModelsRefresh.at),
                                        })
                                      : t('wb.models.updatedNoNew')
                                    : t('wb.models.updated', { time: formatTimeShort(wbModelsRefresh.at) })
                                )
                              : null,
                            wbModelsRefresh && wbModelsRefresh.status === 'error'
                              ? h(
                                  'span',
                                  { className: 'sb-msg-err', role: 'alert' },
                                  t('wb.models.error', { message: wbModelsRefresh.message })
                                )
                              : null
                          )
                        : null
                    )
                  ),
                  showNote
                    ? h(
                        'p',
                        {
                          className: id === 'codex' ? 'sb-pref-note sb-pref-note-warn' : 'sb-pref-note',
                        },
                        noteText
                      )
                    : null,
                  id === 'codex' && codexError
                    ? h(
                        'p',
                        { className: 'sb-pref-note sb-msg-err', role: 'alert' },
                        t('prefs.codexReadError', { message: codexError })
                      )
                    : null,
                  id === 'opencode' && opencodeError
                    ? h(
                        'p',
                        { className: 'sb-pref-note sb-msg-err', role: 'alert' },
                        t('prefs.opencodeReadError', { message: opencodeError })
                      )
                    : null
                );
              })
            ),
            h(
              'div',
              { className: 'sb-prefs-footer' },
              h(
                'div',
                { className: 'sb-prefs-status' },
                isDirty
                  ? h('span', { className: 'sb-msg-warn' }, t('prefs.unsaved'))
                  : saveFeedback
                  ? h(
                      'span',
                      { className: saveFeedback.kind === 'ok' ? 'sb-msg-ok' : 'sb-msg-err' },
                      saveFeedback.text
                    )
                  : null,
                isDirty && saveFeedback && saveFeedback.kind === 'err'
                  ? h('span', { className: 'sb-msg-err' }, saveFeedback.text)
                  : null
              ),
              h(
                'div',
                { className: 'sb-prefs-actions' },
                isDirty
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'sb-btn',
                        disabled: saving,
                        onClick: handleResetDraft,
                      },
                      t('prefs.reset')
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'sb-btn sb-btn-primary',
                    disabled: !isDirty || saving || !hasOptions,
                    onClick: () => void handleSavePrefs(),
                  },
                  saving ? t('prefs.saving') : t('prefs.save')
                )
              )
            )
          );
        };

        const renderAgySource = (sample, account) => {
          const { label, warning } = agySourceText(sample, t);
          const target = account || { dataUpdatedAt: sample.dataUpdatedAt };
          const status = agySync?.id === target.id ? agySync?.status : null;
          const buttonLabel = status === 'syncing' ? 'agy.syncing' : account ? 'agy.sync' : 'agy.syncAll';
          return h(
            'div',
            { className: 'sb-agy-source sb-qcard-meta' },
            h('span', null, label),
            account?.canSync === false ? null : h('button', {
              type: 'button',
              className: 'sb-btn',
              disabled: syncing || refreshing || loading,
              onClick: () => void handleAgySync(target),
            }, t(buttonLabel)),
            warning ? h('span', { className: 'sb-badge sb-badge-warn' }, warning) : null,
            status && status !== 'syncing'
              ? h('span', {
                  role: 'status',
                  className: status === 'updated' ? 'sb-qcard-meta' : 'sb-qcard-error',
                }, t('agy.' + status))
              : null
          );
        };

        const renderCodexSource = (item) => {
          const { label, warning } = codexSourceText(item, t);
          return h(
            'div',
            { className: 'sb-agy-source sb-qcard-meta' },
            h('span', null, label),
            warning ? h('span', { className: 'sb-badge sb-badge-warn' }, warning) : null
          );
        };

        const renderQuotaCard = (item) => {
          const mode = item.id === 'agy' ? 'remaining' : 'used';
          const titleKey = 'provider.' + item.id;
          const localizedTitle = t(titleKey);
          const title = localizedTitle && localizedTitle !== titleKey ? localizedTitle : item.label || item.id;
          const lastOk = formatTimeShort(item.lastSuccessAt);
          const hasAccounts = item.id === 'agy' && Array.isArray(item.accounts) && item.accounts.length > 0;
          const gemini = hasAccounts && item.accounts.every((a) => a.quotaGroup === 'google');
          const hasWindows = Array.isArray(item.windows) && item.windows.length > 0;
          const hasCredits =
            item.credits && typeof item.credits.balance === 'number' && Number.isFinite(item.credits.balance);
          const showCodexSource =
            item.id === 'codex' && (hasWindows || item.dataUpdatedAt !== undefined || item.dataStale !== undefined);

          return h(
            'div',
            { key: item.id, className: 'sb-qcard' },
            h(
              'div',
              { className: 'sb-qcard-head' },
              h('span', { className: 'sb-qcard-title' }, gemini ? title + ' · Gemini' : title),
              h(
                'span',
                { className: 'sb-qcard-tags' },
                item.plan ? h('span', { className: 'sb-badge sb-badge-idle' }, String(item.plan)) : null,
                item.id === 'codex' && item.dataSource
                  ? h(
                      'span',
                      { className: 'sb-badge sb-badge-idle' },
                      t(item.dataSource === 'live' ? 'quota.sourceLive' : 'quota.sourceLocal')
                    )
                  : null,
                item.ok === false
                  ? h(
                      'span',
                      { className: item.stale ? 'sb-badge sb-badge-warn' : 'sb-badge sb-badge-err' },
                      item.stale ? t('quota.stale') : t('quota.errorTag')
                    )
                  : null
              )
            ),
            item.ok === false
              ? h(
                  'div',
                  { className: 'sb-qcard-error' },
                  item.id === 'workbuddy' && item.errorCode === 'WB_AUTH_401'
                    ? t('quota.wbAuth401')
                    : item.error || t('quota.unavailable'),
                  lastOk
                    ? h('div', { className: 'sb-qcard-meta' }, t('quota.lastSuccess', { time: lastOk }))
                    : null
                )
              : null,
            item.id === 'agy' && !hasAccounts ? renderAgySource(item, null) : null,
            showCodexSource ? renderCodexSource(item) : null,
            hasAccounts && agySync?.status === 'updated' && !agySync.id
              ? h('span', { role: 'status', className: 'sb-qcard-meta' }, t('agy.updated'))
              : null,
            hasCredits
              ? h(
                  'div',
                  { className: 'sb-credits-box' },
                  h('span', { className: 'sb-credits-num' }, item.credits.balance.toFixed(2)),
                  h('span', { className: 'sb-credits-unit' }, t('quota.creditsUnit'))
                )
              : null,
            hasAccounts
              ? h(
                  'div',
                  { className: 'sb-win-list' },
                  item.accounts.map((acc, idx) => {
                    const wins = Array.isArray(acc && acc.windows) ? acc.windows : [];
                    return h(
                      'div',
                      { key: (acc && acc.id) || String(idx), className: 'sb-acct-block' },
                      h('div', { className: 'sb-acct-name' }, acc.name || acc.id,
                        !gemini && acc.quotaGroup ? ' · ' + acc.quotaGroup : ''),
                      renderAgySource(item.accounts.length === 1 ? item : acc, acc),
                      wins.map((w) => renderWindowRow(w, mode, t, item.id + '-' + ((acc && acc.id) || idx)))
                    );
                  })
                )
              : hasWindows
              ? h(
                  'div',
                  { className: 'sb-win-list' },
                  item.windows.map((w) => renderWindowRow(w, mode, t, item.id))
                )
              : !hasCredits && item.ok !== false
              ? h('div', { className: 'sb-qcard-meta' }, t('quota.empty'))
              : null
          );
        };

        const renderPageContent = () => {
          return h(
            'div',
            { className: 'sb-card sb-card-page', role: 'region', 'aria-label': t('board.title') },
            h(
              'div',
              { className: 'sb-header' },
              h(
                'div',
                { className: 'sb-header-info sb-page-heading' },
                h(
                  'div',
                  { className: 'sb-page-title-row' },
                  h('h3', { className: 'sb-header-title' }, t('board.title')),
                  h('p', { className: 'sb-page-subtitle' }, t('board.subtitle'))
                ),
                updatedText
                  ? h('span', { className: 'sb-header-time' }, t('board.updatedAt', { time: updatedText }))
                  : null
              ),
              h(
                'div',
                { className: 'sb-header-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'sb-btn',
                    disabled: refreshing || syncing || loading,
                    onClick: () => void handleRefresh(),
                  },
                  h(RefreshIcon, null),
                  refreshing ? t('board.refreshing') : t('board.refresh')
                )
              )
            ),
            loading && !stateData
              ? h('div', { className: 'sb-banner' }, t('board.loading'))
              : null,
            loadError
              ? h(
                  'div',
                  { className: 'sb-banner sb-banner-err', role: 'alert' },
                  h('span', null, t('board.loadError', { message: loadError })),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'sb-btn',
                      onClick: () =>
                        void (hasCompleteCatalogState(stateData)
                          ? handleRefresh()
                          : loadState({ silent: false })),
                    },
                    t('board.retry')
                  )
                )
              : null,
            stateData ? renderPrefsSection() : null,
            stateData
              ? h(
                  'div',
                  { className: 'sb-section' },
                  h('h4', { className: 'sb-section-title' }, t('quota.title')),
                  quotaItems.length > 0
                    ? h('div', { className: 'sb-quota-grid' }, quotaItems.map(renderQuotaCard))
                    : h('div', { className: 'sb-banner' }, t('quota.empty'))
                )
              : null
          );
        };

        return h(
          'div',
          { className: 'sb-root sb-page' },
          h('style', null, STYLES),
          h('div', { className: 'sb-page-inner' }, renderPageContent())
        );
      };
    }

    const plugin = {
      inject: ['slots', 'locale'],
      apply(ctx) {
        if (!ctx) return;
        registerLocaleDictionaries(ctx);
        const SubagentBoard = createSubagentBoardComponent(ctx.locale);
        const label = createTranslator(ctx.locale);
        if (ctx.slots && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
          try {
            ctx.slots.inject(SLOT_NAME, () =>
              ctx.slots.register(
                {
                  name: SLOT_NAME,
                  id: SLOT_ID,
                  order: SLOT_ORDER,
                  label: () => label('board.tab'),
                },
                SubagentBoard
              )
            );
          } catch (err) {
            try {
              console.warn('[dsh-subagent-board] slot registration failed:', err);
            } catch {}
          }
        }
      },
    };

    Object.defineProperty(plugin, '__test', {
      enumerable: false,
      value: {
        DICTS,
        PROVIDER_ORDER,
        WB_MODELS_AUTO_REFRESH_MS,
        shouldAutoRefreshWbModels,
        createTranslator,
        fetchJson,
        agySourceText,
        codexSourceText,
        catalogSourceMeta,
        syncAgyQuota,
        isConflictError,
        getProviderKeys,
        getModelEntry,
        getEffortsForModel,
        getDefaultEffortForModel,
        shouldDisableEffortSelect,
        formatTokenCount,
        getOpencodeContextMeta,
        getOpencodeRegionMeta,
        getOpencodeDataPolicyMeta,
        normalizeDraftPrefs,
        isValidPrefsPayload,
        isValidQuotaSnapshot,
        hasCompleteCatalogState,
        isValidCodexDiskValue,
        isValidOpencodeDiskValue,
        syncOpencodeHotSettings,
        resolveEffectiveServerSaved,
        createEmptyPrefsState,
        reconcilePrefsOnServerState,
        applyLocalFieldEdit,
        resetDraftToSaved,
        applySaveSuccess,
        buildSaveRequestPayload,
        localizeWindowName,
        buildQuotaSummaryText,
        buildCompactAriaLabel,
      },
    });

    return plugin;
  },
});
