/**
 * Subagent board — Host half.
 *
 * Owns the preference store, the four quota adapters' HTTP surface, and the
 * dynamic system-prompt section that tells the model which model/effort to use
 * when delegating to agy or WorkBuddy. Codex preferences are written to the
 * top-level model / model_reasoning_effort keys of ~/.codex/config.toml;
 * OpenCode preferences are written to ~/.dsh/opencode-acp/settings.json.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  CATALOG,
  PROVIDER_IDS,
  OPENCODE_REGION_VALUES,
  OPENCODE_DATA_POLICY_VALUES,
  defaultEffortForModel,
  defaultPrefs,
  effortsForModel,
  opencodeModelMeta,
  publicCatalog,
} from './lib/catalog.js';
import { createPrefsStore, normalizePrefs, PrefsValidationError } from './lib/prefs.js';
import { readCodexConfig, updateCodexConfig } from './lib/codex-config.js';
import {
  readOpencodeSettings,
  updateOpencodeSettings,
  OpencodeSettingsConflictError,
} from './lib/opencode-settings.js';
import { createQuotaService, QUOTA_PROVIDER_IDS } from './lib/quotas.js';
import { createOpencodeCatalog, mergeEnvCaseInsensitive, parseOpencodeModelsOutput, OPENCODE_PROVIDER_ID } from './lib/opencode.js';

export const PACKAGE_NAME = '@local/dsh-subagent-board';
export const PACKAGE_VERSION = '0.4.0';
export const BOARD_ROUTE_PREFIX = '/plugins/subagent-board';
/**
 * `dsh-connect-workbuddy`'s models/refresh route is registered without
 * `auth: 'anonymous'`, so the Host WebServer's authorize hook challenges it
 * (401 without a browser session). The Web client must call it same-origin
 * instead; never forge a cookie here.
 */
const WB_UPSTREAM_MODELS_REFRESH_ROUTE = '/plugins/dsh-connect-workbuddy/models/refresh?region=cn';
const WB_UPSTREAM_BROWSER_HINT = Object.freeze({
  browserRoute: WB_UPSTREAM_MODELS_REFRESH_ROUTE,
  browserMethod: 'POST',
});
const WB_UPSTREAM_REFRESH_NOTE = 'Upstream model discovery requires browser authentication; call browserRoute from the Web client';
const DEFAULT_WB_UPSTREAM_REFRESH_TIMEOUT_MS = 20_000;
const SUBAGENT_MODEL_SELECTION_ENTRY_NAME = '@deepseek-ai/dsh-tool-subagent/model-selection-settings';

class BoardHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BoardHttpError';
    this.status = status;
    this.code = code;
  }
}

function safeMessage(error, fallback = 'Unexpected error') {
  const text = error && typeof error.message === 'string' ? error.message : '';
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/oc_[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 300) || fallback;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function modelInCatalog(providerId, model, catalog = CATALOG) {
  const provider = catalog && catalog.providers ? catalog.providers[providerId] : null;
  return Boolean(provider && typeof model === 'string' && Array.isArray(provider.models) && provider.models.some((item) => item && item.id === model));
}

/**
 * Adopt an OpenCode model found in dsh-opencode-acp's settings file without
 * leaving a now-invalid effort behind. A model may narrow or drop the effort
 * choices its predecessor accepted (e.g. an effort-capable model replaced by a
 * plain one), so normalize the pair before handing it to normalizePrefs().
 */
function withAdoptedOpencodeModel(entry, model, catalog) {
  const provider = catalog.providers[OPENCODE_PROVIDER_ID];
  const allowed = effortsForModel(OPENCODE_PROVIDER_ID, model, catalog);
  let effort = entry && entry.effort;
  if (allowed.length === 0) {
    const modelEntry = (provider.models || []).find((item) => item && item.id === model);
    const fallbackEffort = (modelEntry && typeof modelEntry.defaultEffort === 'string' && modelEntry.defaultEffort)
      || (provider.defaultPrefs && typeof provider.defaultPrefs.effort === 'string' && provider.defaultPrefs.effort)
      || 'default';
    if (typeof effort !== 'string' || (effort !== '' && effort !== 'default' && effort !== fallbackEffort)) {
      effort = fallbackEffort;
    }
  } else if (!allowed.includes(effort)) {
    const fallbackEffort = defaultEffortForModel(OPENCODE_PROVIDER_ID, model, catalog);
    effort = typeof fallbackEffort === 'string' && allowed.includes(fallbackEffort) ? fallbackEffort : allowed[0];
  }
  return { ...entry, model, effort };
}

function effortInCatalog(providerId, effort, model, catalog = CATALOG) {
  if (typeof effort !== 'string') return false;
  if (typeof model === 'string') {
    return effortsForModel(providerId, model, catalog).includes(effort);
  }
  const provider = catalog && catalog.providers ? catalog.providers[providerId] : null;
  return Boolean(provider && Array.isArray(provider.efforts) && provider.efforts.includes(effort));
}

/**
 * Prompt text injected on every model step. Preferences are re-read from the
 * store each time so a save takes effect without a restart.
 */
export function buildPreferencePrompt(prefs, codexActual = prefs.codex, opencodeActual = prefs.opencode) {
  const codexLine = codexActual && typeof codexActual.model === 'string' && typeof codexActual.effort === 'string'
    ? `- Codex: model=${JSON.stringify(codexActual.model)} and reasoning_effort=${JSON.stringify(codexActual.effort)} are written to the top-level keys of ~/.codex/config.toml; the next Codex subagent launch reads those values.`
    : '- Codex: settings live in the top-level model and model_reasoning_effort keys of ~/.codex/config.toml, but the current values could not be read.';
  const ocModel = opencodeActual && typeof opencodeActual.model === 'string' && opencodeActual.model.trim()
    ? opencodeActual.model.trim()
    : null;
  const opencodeLine = ocModel
    ? `- OpenCode (opencode): model=${JSON.stringify(ocModel)} is configured in ~/.dsh/opencode-acp/settings.json; when calling the subagent_opencode tool, pass only description, prompt (and optional name) — do not pass model or effort parameters (not supported by its schema).`
    : '- OpenCode (opencode): settings live in ~/.dsh/opencode-acp/settings.json, but the current model could not be read; when calling the subagent_opencode tool, pass only description, prompt (and optional name) — do not pass model or effort parameters.';
  return [
    'Subagent Board preferences (persisted by the user; use these when delegating unless the current user request explicitly overrides them):',
    `- Antigravity (agy): when calling the agy_ask tool, pass model=${JSON.stringify(prefs.agy.model)} and effort=${JSON.stringify(prefs.agy.effort)}.`,
    `- WorkBuddy (wb): when calling the subagent tool with provider "workbuddy", pass model=${JSON.stringify(prefs.wb.model)} and reasoning_effort=${JSON.stringify(prefs.wb.effort)}. Do not prepend "workbuddy/" to the model id.`,
    codexLine,
    opencodeLine,
    'If a delegation tool rejects the preferred value, report that limitation instead of silently using a different model.',
  ].join('\n');
}

function initialPrefs(store, homeDir) {
  // First activation: mirror the current top-level Codex model/effort so the
  // panel opens on the values that are actually in effect.
  try {
    if (existsSync(store.filePath)) return;
    const current = store.get();
    let next = current;
    const config = readCodexConfig({ homeDir });
    if (modelInCatalog('codex', config.model) && effortInCatalog('codex', config.effort)) {
      next = { ...next, codex: { model: config.model, effort: config.effort } };
    }
    const ocSettings = readOpencodeSettings({ homeDir });
    if (!ocSettings.error && modelInCatalog(OPENCODE_PROVIDER_ID, ocSettings.model)) {
      next = { ...next, [OPENCODE_PROVIDER_ID]: { ...next[OPENCODE_PROVIDER_ID], model: ocSettings.model } };
    }
    if (next !== current) store.save(next);
  } catch {
    // Seeding is best effort; the store already holds valid defaults.
  }
}

function samePair(a, b) {
  return Boolean(a && b && a.model === b.model && a.effort === b.effort);
}

function samePrefs(a, b) {
  return PROVIDER_IDS.every((id) => samePair(a && a[id], b && b[id]));
}

function validPair(providerId, pair, catalog = CATALOG) {
  return Boolean(pair && modelInCatalog(providerId, pair.model, catalog) && effortInCatalog(providerId, pair.effort, pair.model, catalog));
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 2000;
const DEFAULT_AGY_MODELS_CACHE_TTL_MS = 300_000;
const DEFAULT_AGY_MODELS_RETRY_COOLDOWN_MS = 30_000;
const DEFAULT_AGY_MODELS_TIMEOUT_MS = 20_000;
const DEFAULT_AGY_MODELS_WAIT_MS = 50;
const DEFAULT_CATALOG_STALE_MS = 15 * 60_000;
const AGY_MODELS_STDOUT_LIMIT_BYTES = 256 * 1024;
const CATALOG_SOURCE_VALUES = Object.freeze(['live', 'cache', 'last-good', 'static', 'fallback']);
const CATALOG_SOURCE_SET = new Set(CATALOG_SOURCE_VALUES);

function toIsoTimestampOrNull(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return null;
}

function isCatalogTimestampStale(iso, nowValue = Date.now(), staleMs = DEFAULT_CATALOG_STALE_MS) {
  if (!iso) return true;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return true;
  return (nowValue - ms) > staleMs;
}

function withCatalogMeta(provider, { source, updatedAt = null, error, now = Date.now(), staleMs = DEFAULT_CATALOG_STALE_MS } = {}) {
  if (!isObject(provider)) return provider;
  const catalogSource = CATALOG_SOURCE_SET.has(source) ? source : 'static';
  const catalogUpdatedAt = catalogSource === 'static' ? null : toIsoTimestampOrNull(updatedAt);
  const catalogStale = (catalogSource === 'last-good' || catalogSource === 'static' || catalogSource === 'fallback')
    ? true
    : isCatalogTimestampStale(catalogUpdatedAt, now, staleMs);
  const catalogError = typeof error === 'string' && error.trim()
    ? safeMessage({ message: error }, 'Catalog unavailable')
    : undefined;
  const out = {
    ...provider,
    catalogSource,
    catalogUpdatedAt,
    catalogStale,
  };
  if (catalogError) out.catalogError = catalogError;
  else delete out.catalogError;
  return out;
}

function stampCatalogMeta(catalog, metaByProvider, nowValue = Date.now()) {
  if (!isObject(catalog) || !isObject(catalog.providers)) return catalog;
  const nextProviders = { ...catalog.providers };
  for (const id of PROVIDER_IDS) {
    if (!isObject(nextProviders[id])) continue;
    const meta = metaByProvider && metaByProvider[id];
    if (meta) {
      nextProviders[id] = withCatalogMeta(nextProviders[id], { ...meta, now: nowValue });
    } else if (!CATALOG_SOURCE_SET.has(nextProviders[id].catalogSource)) {
      nextProviders[id] = withCatalogMeta(nextProviders[id], { source: 'static', updatedAt: null, now: nowValue });
    }
  }
  return { ...catalog, providers: nextProviders };
}

function extractCatalogMeta(catalog) {
  const out = {};
  if (!isObject(catalog) || !isObject(catalog.providers)) return out;
  for (const id of PROVIDER_IDS) {
    const prov = catalog.providers[id];
    if (!isObject(prov) || !CATALOG_SOURCE_SET.has(prov.catalogSource)) continue;
    out[id] = {
      source: prov.catalogSource,
      updatedAt: prov.catalogUpdatedAt ?? null,
      ...(typeof prov.catalogError === 'string' && prov.catalogError ? { error: prov.catalogError } : {}),
    };
  }
  return out;
}
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORT_SUFFIXES = [...EFFORT_ORDER].sort((a, b) => b.length - a.length || a.localeCompare(b));
const DSH_AGY_LINK_FALLBACK_MARKERS = [
  'gemini-4-argon',
  'gemini-pro-orchestrator-g1-pro',
  'gemini-3.8-flash',
  'gpt-oss-120b-medium',
];

function sortEfforts(list) {
  const rank = new Map(EFFORT_ORDER.map((id, index) => [id, index]));
  return [...list].sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : EFFORT_ORDER.length;
    const rb = rank.has(b) ? rank.get(b) : EFFORT_ORDER.length;
    if (ra !== rb) return ra - rb;
    return 0;
  });
}

function withTimeout(promise, timeoutMs, signal) {
  let timer;
  let onAbort;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    if (signal && signal.aborted) {
      finish(reject, new Error('Catalog discovery aborted'));
      return;
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(reject, new Error('Catalog discovery timed out'));
      }, timeoutMs);
    }
    if (signal) {
      onAbort = () => finish(reject, new Error('Catalog discovery aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

const OPENCODE_LLM_PROVIDER_ID = 'opencode';
const OPENCODE_MODEL_INFO_CONCURRENCY = 4;

function extractContextInfo(info) {
  if (!isObject(info)) return {};
  if (typeof info.provider === 'string' && info.provider.trim() && info.provider.trim() !== OPENCODE_LLM_PROVIDER_ID) {
    return {};
  }
  const out = {};
  const rawCtx = isObject(info.context) ? info.context.contextWindow : undefined;
  if (typeof rawCtx === 'number' && Number.isFinite(rawCtx) && rawCtx > 0) {
    out.contextWindow = Math.floor(rawCtx);
  }
  if (typeof info.defaultMaxTokens === 'number' && Number.isFinite(info.defaultMaxTokens) && info.defaultMaxTokens > 0) {
    out.defaultMaxTokens = Math.floor(info.defaultMaxTokens);
  }
  return out;
}

function extractReasoningInfo(info) {
  if (!isObject(info)) return { efforts: null, defaultEffort: undefined };
  const reasoning = isObject(info.reasoning) ? info.reasoning : null;
  let rawList = null;
  if (reasoning && Array.isArray(reasoning.efforts)) {
    rawList = reasoning.efforts.map((item) => (typeof item === 'string' ? item : isObject(item) ? item.id : null));
  } else if (reasoning && Array.isArray(reasoning.supportedEfforts)) {
    rawList = reasoning.supportedEfforts;
  } else if (Array.isArray(info.efforts)) {
    rawList = info.efforts.map((item) => (typeof item === 'string' ? item : isObject(item) ? item.id : null));
  }
  if (!Array.isArray(rawList)) {
    return { efforts: null, defaultEffort: undefined };
  }
  const efforts = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    efforts.push(id);
  }
  if (efforts.length === 0) {
    return { efforts: null, defaultEffort: undefined };
  }
  const rawDefault = (reasoning && typeof reasoning.defaultEffort === 'string' ? reasoning.defaultEffort : undefined)
    ?? (typeof info.defaultEffort === 'string' ? info.defaultEffort : undefined);
  const defaultEffort = typeof rawDefault === 'string' && efforts.includes(rawDefault.trim())
    ? rawDefault.trim()
    : undefined;
  return { efforts, defaultEffort };
}

function resolveModelLabel(rawModel, id, staticLabels) {
  const staticLabel = staticLabels.get(id);
  const explicitLabel = typeof rawModel.label === 'string' ? rawModel.label.trim() : '';
  if (explicitLabel) return explicitLabel;
  const rawName = typeof rawModel.name === 'string' ? rawModel.name.trim() : '';
  if (rawName && rawName !== id) return rawName;
  return staticLabel || rawName || id;
}

const STATIC_ALLOWED_WB_IDS = Object.freeze(new Set(CATALOG.providers.wb.models.map((m) => m.id)));

function extractStringIdSet(value) {
  let items;
  if (Array.isArray(value)) {
    items = value;
  } else if (value instanceof Set) {
    items = Array.from(value);
  } else {
    return null;
  }
  const out = new Set();
  for (const item of items) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed) return null;
    out.add(trimmed);
  }
  return out.size > 0 ? out : null;
}

function extractAllowedWorkbuddyFromRoutes(routes) {
  if (!Array.isArray(routes) || routes.length === 0) return null;
  const wbSet = new Set();
  for (const route of routes) {
    if (!isObject(route) || typeof route.provider !== 'string' || typeof route.model !== 'string') {
      return null;
    }
    const provider = route.provider.trim();
    const model = route.model.trim();
    if (!provider || !model) return null;
    if (provider === 'workbuddy') {
      wbSet.add(model);
    }
  }
  return wbSet.size > 0 ? wbSet : null;
}

async function resolveAllowedWorkbuddyIds({ allowedWorkbuddyModels, subagentModelSelection, timeoutMs, signal } = {}) {
  if (allowedWorkbuddyModels !== undefined) {
    try {
      const raw = typeof allowedWorkbuddyModels === 'function'
        ? await withTimeout(Promise.resolve().then(() => allowedWorkbuddyModels()), timeoutMs, signal)
        : allowedWorkbuddyModels;
      const parsed = extractStringIdSet(raw);
      if (parsed) return parsed;
    } catch {
      // Fall through to subagentModelSelection or static allowlist fallback.
    }
  }
  if (subagentModelSelection !== undefined) {
    try {
      const selection = typeof subagentModelSelection === 'function'
        ? subagentModelSelection()
        : subagentModelSelection;
      if (selection && typeof selection.allowedRoutes === 'function') {
        const routes = await withTimeout(
          Promise.resolve().then(() => selection.allowedRoutes()),
          timeoutMs,
          signal,
        );
        const parsed = extractAllowedWorkbuddyFromRoutes(routes);
        if (parsed) return parsed;
      }
    } catch {
      // Fall back to static allowlist below on missing/throwing/invalid selection service.
    }
  }
  return new Set(STATIC_ALLOWED_WB_IDS);
}

function filterCatalogWorkbuddy(catalog, allowedWbIds) {
  if (!(allowedWbIds instanceof Set) || allowedWbIds.size === 0) return catalog;
  const wb = catalog && catalog.providers ? catalog.providers.wb : null;
  if (!wb || !Array.isArray(wb.models)) return catalog;

  const filteredModels = wb.models.filter((m) => m && typeof m.id === 'string' && allowedWbIds.has(m.id));
  if (filteredModels.length === 0) return null;
  if (filteredModels.length === wb.models.length) return catalog;

  const nextWb = {
    ...wb,
    models: filteredModels,
  };
  const collected = new Set();
  for (const m of filteredModels) {
    if (Array.isArray(m.efforts)) {
      for (const e of m.efforts) collected.add(e);
    }
  }
  if (collected.size > 0) {
    nextWb.efforts = sortEfforts(collected);
  }
  const candidateCatalog = {
    ...catalog,
    providers: {
      ...catalog.providers,
      wb: nextWb,
    },
  };
  const prevDefModel = wb.defaultPrefs && typeof wb.defaultPrefs.model === 'string'
    ? wb.defaultPrefs.model
    : undefined;
  const defModel = prevDefModel && filteredModels.some((m) => m.id === prevDefModel)
    ? prevDefModel
    : filteredModels[0].id;
  const allowedForDef = effortsForModel('wb', defModel, candidateCatalog);
  const prevDefEffort = wb.defaultPrefs && typeof wb.defaultPrefs.effort === 'string'
    ? wb.defaultPrefs.effort
    : undefined;
  const defEffort = (prevDefEffort && allowedForDef.includes(prevDefEffort) ? prevDefEffort : undefined)
    ?? defaultEffortForModel('wb', defModel, candidateCatalog);
  nextWb.defaultPrefs = { model: defModel, effort: defEffort };
  return candidateCatalog;
}

function resolveFallbackCatalog(lastGoodCatalog, allowedWbIds) {
  if (lastGoodCatalog) {
    const filteredLastGood = filterCatalogWorkbuddy(structuredClone(lastGoodCatalog), allowedWbIds);
    if (filteredLastGood) return filteredLastGood;
  }
  const base = publicCatalog(CATALOG);
  return filterCatalogWorkbuddy(base, allowedWbIds) || base;
}

const OPENCODE_REGION_SET = new Set(OPENCODE_REGION_VALUES);
const OPENCODE_DATA_POLICY_SET = new Set(OPENCODE_DATA_POLICY_VALUES);

function mergeOpencodeMeta(entry, rawModel) {
  const base = opencodeModelMeta(entry.id);
  const merged = { ...base };
  // Live `--verbose` / resolveModelInfo context wins over static fallback.
  if (typeof entry.contextWindow === 'number' && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0) {
    delete merged.contextWindow;
  } else if (typeof merged.contextWindow !== 'number' && isObject(rawModel)
      && typeof rawModel.contextWindow === 'number' && Number.isFinite(rawModel.contextWindow)
      && rawModel.contextWindow > 0) {
    merged.contextWindow = Math.floor(rawModel.contextWindow);
  }
  if (typeof entry.defaultMaxTokens === 'number' && Number.isFinite(entry.defaultMaxTokens) && entry.defaultMaxTokens > 0) {
    delete merged.defaultMaxTokens;
  } else if (typeof merged.defaultMaxTokens !== 'number' && isObject(rawModel)
      && typeof rawModel.defaultMaxTokens === 'number' && Number.isFinite(rawModel.defaultMaxTokens)
      && rawModel.defaultMaxTokens > 0) {
    merged.defaultMaxTokens = Math.floor(rawModel.defaultMaxTokens);
  }
  if (isObject(rawModel)) {
    if (typeof rawModel.region === 'string' && OPENCODE_REGION_SET.has(rawModel.region)) {
      merged.region = rawModel.region;
    }
    if (typeof rawModel.hosting === 'string' && rawModel.hosting.trim()) {
      merged.hosting = rawModel.hosting.trim();
    }
    if (typeof rawModel.regionNote === 'string' && rawModel.regionNote.trim()) {
      merged.regionNote = rawModel.regionNote.trim();
    }
    if (typeof rawModel.dataPolicy === 'string' && OPENCODE_DATA_POLICY_SET.has(rawModel.dataPolicy)) {
      merged.dataPolicy = rawModel.dataPolicy;
    }
    if (typeof rawModel.dataNote === 'string' && rawModel.dataNote.trim()) {
      merged.dataNote = rawModel.dataNote.trim();
    }
    if (typeof rawModel.metaSource === 'string' && rawModel.metaSource.trim()) {
      merged.metaSource = rawModel.metaSource.trim();
    }
    if (typeof rawModel.metaUpdatedAt === 'string' && rawModel.metaUpdatedAt.trim()) {
      merged.metaUpdatedAt = rawModel.metaUpdatedAt.trim();
    }
  }
  Object.assign(entry, merged);
}

function buildProviderFromDiscovered(providerId, rawProvider, baseProvider, { replaceModels = true, allowedModelIds = null } = {}) {
  if (!isObject(rawProvider) || !Array.isArray(rawProvider.models)) return null;
  const staticModels = Array.isArray(baseProvider.models) ? baseProvider.models : [];
  const staticLabels = new Map(staticModels.map((m) => [m.id, m.label]));
  const seen = new Set();
  const discoveredEntries = [];

  for (const rawModel of rawProvider.models) {
    if (!isObject(rawModel) || typeof rawModel.id !== 'string') continue;
    const id = rawModel.id.trim();
    if (!id || seen.has(id)) continue;
    if (allowedModelIds instanceof Set && !allowedModelIds.has(id)) continue;
    seen.add(id);
    const { efforts, defaultEffort } = extractReasoningInfo(rawModel);
    const entry = {
      id,
      label: resolveModelLabel(rawModel, id, staticLabels),
    };
    if (efforts && efforts.length > 0) {
      entry.efforts = efforts;
      if (defaultEffort) entry.defaultEffort = defaultEffort;
    }
    if (typeof rawModel.contextWindow === 'number' && Number.isFinite(rawModel.contextWindow) && rawModel.contextWindow > 0) {
      entry.contextWindow = Math.floor(rawModel.contextWindow);
    }
    if (typeof rawModel.defaultMaxTokens === 'number' && Number.isFinite(rawModel.defaultMaxTokens) && rawModel.defaultMaxTokens > 0) {
      entry.defaultMaxTokens = Math.floor(rawModel.defaultMaxTokens);
    }
    if (providerId === OPENCODE_PROVIDER_ID) {
      mergeOpencodeMeta(entry, rawModel);
    }
    discoveredEntries.push(entry);
  }

  if (discoveredEntries.length === 0) return null;

  let nextModels;
  if (replaceModels) {
    nextModels = discoveredEntries;
  } else {
    const byId = new Map(discoveredEntries.map((m) => [m.id, m]));
    const appendExtra = rawProvider.appendExtra !== false;
    nextModels = staticModels.map((m) => {
      const live = byId.get(m.id);
      if (!live) return { ...m };
      byId.delete(m.id);
      const merged = {
        id: m.id,
        label: live.label || m.label,
      };
      if (live.efforts) merged.efforts = live.efforts;
      if (live.defaultEffort) merged.defaultEffort = live.defaultEffort;
      if (typeof live.contextWindow === 'number') merged.contextWindow = live.contextWindow;
      if (typeof live.defaultMaxTokens === 'number') merged.defaultMaxTokens = live.defaultMaxTokens;
      return merged;
    });
    if (appendExtra) {
      for (const extra of byId.values()) {
        nextModels.push(extra);
      }
    }
    if (allowedModelIds instanceof Set) {
      nextModels = nextModels.filter((m) => allowedModelIds.has(m.id));
    }
  }

  if (nextModels.length === 0) return null;

  let nextEfforts;
  if (Array.isArray(rawProvider.efforts)) {
    const validProvEfforts = [];
    const effSeen = new Set();
    for (const item of rawProvider.efforts) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || effSeen.has(trimmed)) continue;
      effSeen.add(trimmed);
      validProvEfforts.push(trimmed);
    }
    if (validProvEfforts.length > 0) nextEfforts = validProvEfforts;
  }
  if (!nextEfforts) {
    const collected = new Set();
    for (const m of nextModels) {
      if (Array.isArray(m.efforts)) {
        for (const e of m.efforts) collected.add(e);
      }
    }
    if (!replaceModels && Array.isArray(baseProvider.efforts)) {
      for (const e of baseProvider.efforts) collected.add(e);
    }
    nextEfforts = collected.size > 0
      ? sortEfforts(collected)
      : (Array.isArray(baseProvider.efforts) ? [...baseProvider.efforts] : []);
  }
  if (nextEfforts.length === 0) return null;

  const candidateProvider = {
    ...baseProvider,
    models: nextModels,
    efforts: nextEfforts,
  };
  const candidateCatalog = { providers: { [providerId]: candidateProvider } };

  const rawDefModel = isObject(rawProvider.defaultPrefs) && typeof rawProvider.defaultPrefs.model === 'string'
    ? rawProvider.defaultPrefs.model.trim()
    : (baseProvider.defaultPrefs && baseProvider.defaultPrefs.model);
  const defModel = rawDefModel && nextModels.some((m) => m.id === rawDefModel)
    ? rawDefModel
    : nextModels[0].id;

  const allowedForDef = effortsForModel(providerId, defModel, candidateCatalog);
  const rawDefEffort = isObject(rawProvider.defaultPrefs) && typeof rawProvider.defaultPrefs.effort === 'string'
    ? rawProvider.defaultPrefs.effort.trim()
    : undefined;
  const defEffort = (rawDefEffort && allowedForDef.includes(rawDefEffort) ? rawDefEffort : undefined)
    ?? defaultEffortForModel(providerId, defModel, candidateCatalog);

  if (typeof defEffort !== 'string' || !allowedForDef.includes(defEffort)) return null;

  candidateProvider.defaultPrefs = { model: defModel, effort: defEffort };
  return candidateProvider;
}

function normalizeDiscoveredCatalog(raw, baseCatalog = CATALOG, { allowedWorkbuddyIds = null } = {}) {
  const base = publicCatalog(baseCatalog);
  if (!isObject(raw)) return { catalog: base, hasLiveData: false };
  const rawProviders = isObject(raw.providers) ? raw.providers : raw;
  if (!isObject(rawProviders)) return { catalog: base, hasLiveData: false };

  let hasLiveData = false;
  for (const id of PROVIDER_IDS) {
    if (!Object.hasOwn(rawProviders, id) || !isObject(rawProviders[id])) continue;
    const rawProv = rawProviders[id];
    const replaceModels = typeof rawProv.replaceModels === 'boolean' ? rawProv.replaceModels : id === 'wb';
    const nextProvider = buildProviderFromDiscovered(id, rawProv, base.providers[id], {
      replaceModels,
      allowedModelIds: id === 'wb' ? allowedWorkbuddyIds : null,
    });
    if (nextProvider) {
      base.providers[id] = nextProvider;
      hasLiveData = true;
    }
  }
  return { catalog: base, hasLiveData };
}

async function queryLlmProvider(llmClient, llmProviderId, signal, timeoutMs, { allowedModelIds = null, resolveInfo = true } = {}) {
  const listed = await withTimeout(
    Promise.resolve().then(() => llmClient.listModels(llmProviderId)),
    timeoutMs,
    signal,
  );
  if (!Array.isArray(listed)) return null;
  const validItems = [];
  const seen = new Set();
  for (const item of listed) {
    if (!isObject(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    if (allowedModelIds instanceof Set && !allowedModelIds.has(id)) continue;
    seen.add(id);
    validItems.push({ ...item, id });
  }
  if (validItems.length === 0) return null;

  if (!resolveInfo || typeof llmClient.resolveModelInfo !== 'function') {
    return validItems;
  }

  const resolvedResults = await Promise.allSettled(
    validItems.map((item) =>
      withTimeout(
        Promise.resolve().then(() => llmClient.resolveModelInfo(llmProviderId, item.id, signal)),
        timeoutMs,
        signal,
      ),
    ),
  );

  return validItems.map((item, idx) => {
    const res = resolvedResults[idx];
    if (!res || res.status !== 'fulfilled' || !isObject(res.value)) {
      return item;
    }
    const resolved = res.value;
    const resolvedReasoning = extractReasoningInfo(resolved);
    const listReasoning = extractReasoningInfo(item);
    return {
      ...item,
      ...(typeof resolved.name === 'string' && resolved.name.trim() ? { name: resolved.name } : {}),
      ...(resolvedReasoning.efforts ? { reasoning: resolved.reasoning } : listReasoning.efforts ? { reasoning: item.reasoning } : {}),
    };
  });
}

/**
 * Build the public `wb` provider view (models, efforts, defaultPrefs, and
 * catalog metadata) from already-intersected `llm.listModels('workbuddy')`
 * records. Shared by normal catalog discovery and the explicit refresh route
 * so both paths stay in lockstep.
 */
function buildWorkbuddyProviderFromDiscovered(models, allowedWbIds, nowValue = Date.now()) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const built = buildProviderFromDiscovered('wb', { models, replaceModels: true }, publicCatalog(CATALOG).providers.wb, {
    replaceModels: true,
    allowedModelIds: allowedWbIds,
  });
  if (!built) return null;
  return withCatalogMeta(built, {
    source: 'live',
    updatedAt: nowValue,
    now: nowValue,
  });
}

async function discoverWorkbuddyFromLlm(llmClient, allowedWbIds, signal, timeoutMs, nowValue = Date.now()) {
  const models = await queryLlmProvider(llmClient, 'workbuddy', signal, timeoutMs, {
    allowedModelIds: allowedWbIds,
  });
  if (!models || models.length === 0) return null;
  const provider = buildWorkbuddyProviderFromDiscovered(models, allowedWbIds, nowValue);
  if (!provider) return null;
  return { models, provider };
}

function splitAgyEffortSuffix(slug) {
  const id = typeof slug === 'string' ? slug.trim() : '';
  for (const effort of AGY_EFFORT_SUFFIXES) {
    const suffix = `-${effort}`;
    if (id.length > suffix.length && id.endsWith(suffix)) {
      return { base: id.slice(0, -suffix.length), effort };
    }
  }
  return { base: id, effort: undefined };
}

function stripAgyEffortLabel(label, effort) {
  if (typeof label !== 'string') return '';
  const escaped = effort.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return label.replace(new RegExp(`\\s*(?:\\(${escaped}\\)|-\\s*${escaped}|${escaped})\\s*$`, 'i'), '').trim();
}

function pickAgyDefaultEffort(efforts) {
  for (const pref of ['high', 'medium', 'low']) {
    if (efforts.includes(pref)) return pref;
  }
  return efforts[0];
}

function isStaleAgyLinkFallback(models) {
  if (!Array.isArray(models) || models.length === 0) return false;
  const ids = new Set(models.map((m) => (m && typeof m.id === 'string' ? m.id.trim() : '')).filter(Boolean));
  return DSH_AGY_LINK_FALLBACK_MARKERS.every((marker) => ids.has(marker)) && !ids.has('gemini-helium');
}

function stripAnsiAndBom(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function extractAgyModelsJson(parsed) {
  let arr = null;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (isObject(parsed)) {
    for (const key of ['models', 'items', 'data', 'result']) {
      if (Array.isArray(parsed[key])) {
        arr = parsed[key];
        break;
      }
    }
  }
  if (!arr) return null;
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id) out.push({ id, name: id });
      continue;
    }
    if (!isObject(item)) continue;
    const rawSlug = item.slug ?? item.id ?? item.name ?? item.model;
    const rawLabel = item.label ?? item.display_name ?? item.displayName ?? item.title ?? rawSlug;
    if (typeof rawSlug === 'string' && rawSlug.trim()) {
      const id = rawSlug.trim();
      const name = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : id;
      out.push({ id, name });
    }
  }
  return out;
}

/**
 * Parse `agy models` CLI stdout (`<slug>\t<label>` / `<slug>  <label>` / JSON)
 * into deduplicated `{ id, name }` records while skipping status/noise lines.
 */
export function parseAgyModelsOutput(stdout) {
  const text = stripAnsiAndBom(stdout ?? '').trim();
  if (!text) return [];

  let candidates = null;
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      candidates = extractAgyModelsJson(JSON.parse(text));
    } catch {
      candidates = null;
    }
  }

  if (!candidates) {
    candidates = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(fetching\b|error\b|failed\b|warning\b|please sign in\b|tip:|loading\b|note:|usage:)/i.test(line)) {
        continue;
      }
      const match = line.match(/^(\S+)(?:\t+|\s{2,})(.+)$/);
      if (match && match[1] && match[2]) {
        candidates.push({ id: match[1].trim(), name: match[2].trim() });
      } else if (/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(line)) {
        candidates.push({ id: line, name: line });
      }
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const item of candidates) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    deduped.push({ id, name });
  }
  return deduped;
}

/**
 * Normalize agy/antigravity discovered model entries into base-id entries
 * with aggregated effort sets. Already-resolved entries (with explicit
 * reasoning/efforts) pass through untouched; raw effort-suffixed slugs
 * (e.g. `gemini-helium-high`..`-low`) fold into one base model when a bare
 * base or sibling effort slug exists, while orchestrator and lone slugs
 * remain verbatim.
 */
export function foldAgyDiscoveredModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const valid = [];
  const seenRaw = new Set();
  for (const item of rawModels) {
    if (!isObject(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id || seenRaw.has(id)) continue;
    seenRaw.add(id);
    valid.push({ ...item, id });
  }
  if (valid.length === 0) return [];

  const rawIds = new Set(valid.map((m) => m.id));
  const siblingCounts = new Map();
  for (const item of valid) {
    if (extractReasoningInfo(item).efforts) continue;
    if (!item.id.startsWith('gemini') && !item.id.startsWith('argon') && !item.id.startsWith('claude')) continue;
    const split = splitAgyEffortSuffix(item.id);
    if (split.effort) {
      siblingCounts.set(split.base, (siblingCounts.get(split.base) || 0) + 1);
    }
  }

  const foldedMap = new Map();
  const order = [];
  for (const item of valid) {
    const existingReasoning = extractReasoningInfo(item);
    const canFold = !existingReasoning.efforts
      && (item.id.startsWith('gemini') || item.id.startsWith('argon') || item.id.startsWith('claude'));
    if (canFold) {
      const { base, effort } = splitAgyEffortSuffix(item.id);
      if (effort && (rawIds.has(base) || (siblingCounts.get(base) || 0) > 1)) {
        const rawName = typeof item.label === 'string' && item.label.trim()
          ? item.label.trim()
          : (typeof item.name === 'string' ? item.name.trim() : '');
        const cleaned = stripAgyEffortLabel(rawName, effort);
        let group = foldedMap.get(base);
        if (!group) {
          group = {
            id: base,
            name: cleaned && cleaned !== item.id ? cleaned : base,
            efforts: new Set(),
            explicit: null,
          };
          foldedMap.set(base, group);
          order.push(base);
        } else if (group.name === base && cleaned && cleaned !== item.id && cleaned !== base) {
          group.name = cleaned;
        }
        group.efforts.add(effort);
        continue;
      }
    }

    const baseId = item.id;
    const itemName = typeof item.label === 'string' && item.label.trim()
      ? item.label.trim()
      : (typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '');
    let entry = foldedMap.get(baseId);
    if (!entry) {
      entry = {
        id: baseId,
        explicit: item,
        efforts: new Set(),
        name: itemName || baseId,
      };
      foldedMap.set(baseId, entry);
      order.push(baseId);
    } else {
      entry.explicit = item;
      if (itemName && itemName !== baseId) {
        entry.name = itemName;
      }
    }
  }

  return order.map((id) => {
    const entry = foldedMap.get(id);
    if (entry.explicit) {
      const explicitReasoning = extractReasoningInfo(entry.explicit);
      if (!explicitReasoning.efforts && entry.efforts.size > 0) {
        const sorted = sortEfforts(entry.efforts);
        const def = pickAgyDefaultEffort(sorted);
        return {
          ...entry.explicit,
          name: entry.name,
          reasoning: {
            supportedEfforts: sorted,
            ...(def ? { defaultEffort: def } : {}),
          },
        };
      }
      return entry.explicit;
    }
    const sorted = sortEfforts(entry.efforts);
    const def = pickAgyDefaultEffort(sorted);
    return {
      id: entry.id,
      name: entry.name,
      reasoning: {
        supportedEfforts: sorted,
        ...(def ? { defaultEffort: def } : {}),
      },
    };
  });
}

async function resolveOpencodeModelContext(models, { llm, resolveModelInfo, timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS } = {}) {
  if (!Array.isArray(models) || models.length === 0) return models;
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_DISCOVERY_TIMEOUT_MS;
  let resolveFn = null;
  if (typeof resolveModelInfo === 'function') {
    resolveFn = (providerId, modelId, signal) => resolveModelInfo(providerId, modelId, signal);
  } else {
    const llmClient = typeof llm === 'function' ? llm() : llm;
    if (!llmClient || typeof llmClient.resolveModelInfo !== 'function') {
      return models;
    }
    // The legacy context bridge belongs to @malipetek/dsh-external-agents'
    // `acp-opencode` route. Once that plugin is gone, keep resolving nothing
    // through the LLM; the provider-free path is `opencode models --verbose`
    // plus the static metadata from lib/catalog.js.
    if (typeof llmClient.listProviders === 'function') {
      try {
        const providers = await withTimeout(
          Promise.resolve().then(() => llmClient.listProviders()),
          budgetMs,
        );
        const hasAcpOpencode = Array.isArray(providers) && providers.some(
          (p) => isObject(p) && typeof p.id === 'string'
            && (p.id.trim() === 'acp-opencode' || p.id.trim() === OPENCODE_LLM_PROVIDER_ID),
        );
        if (!hasAcpOpencode) return models;
      } catch {
        return models;
      }
    }
    resolveFn = (providerId, modelId, signal) => llmClient.resolveModelInfo(providerId, modelId, signal);
  }

  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* ignore */ }
  }, budgetMs);
  timer.unref?.();

  try {
    const enriched = models.map((m) => (isObject(m) ? { ...m } : m));
    let nextIndex = 0;
    const workerCount = Math.min(OPENCODE_MODEL_INFO_CONCURRENCY, enriched.length);

    const runWorker = async () => {
      while (nextIndex < enriched.length) {
        const idx = nextIndex++;
        const item = enriched[idx];
        if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
        // Verbose CLI output already supplies authoritative context limits.
        if (typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0 || controller.signal.aborted) return;
        try {
          const info = await withTimeout(
            Promise.resolve().then(() => resolveFn(OPENCODE_LLM_PROVIDER_ID, item.id, controller.signal)),
            remaining,
            controller.signal,
          );
          const ctxInfo = extractContextInfo(info);
          if (typeof ctxInfo.contextWindow === 'number') {
            item.contextWindow = ctxInfo.contextWindow;
          }
          if (typeof ctxInfo.defaultMaxTokens === 'number') {
            item.defaultMaxTokens = ctxInfo.defaultMaxTokens;
          }
        } catch {
          // Best-effort enrichment: omit context fields on per-model failure/timeout.
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return enriched;
  } catch {
    return models;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverFromLlm(resolveLlm, { signal, timeoutMs, allowedWorkbuddyIds } = {}) {
  const llmClient = typeof resolveLlm === 'function' ? resolveLlm() : resolveLlm;
  if (!llmClient || typeof llmClient.listModels !== 'function') return null;

  let registeredSet = null;
  if (typeof llmClient.listProviders === 'function') {
    try {
      const providers = await withTimeout(
        Promise.resolve().then(() => llmClient.listProviders()),
        timeoutMs,
        signal,
      );
      if (Array.isArray(providers)) {
        registeredSet = new Set(
          providers
            .filter((p) => isObject(p) && typeof p.id === 'string' && p.id.trim())
            .map((p) => p.id.trim()),
        );
      }
    } catch {
      registeredSet = null;
    }
  }

  const tasks = [];
  if (!registeredSet || registeredSet.has('workbuddy')) {
    tasks.push(
      discoverWorkbuddyFromLlm(llmClient, allowedWorkbuddyIds, signal, timeoutMs).then((hit) =>
        hit ? ['wb', { models: hit.models, replaceModels: true }] : null,
      ),
    );
  }

  const agyProviderIds = registeredSet
    ? (registeredSet.has('agy') ? ['agy'] : registeredSet.has('antigravity') ? ['antigravity'] : [])
    : ['agy', 'antigravity'];
  if (agyProviderIds.length > 0) {
    tasks.push((async () => {
      for (const pid of agyProviderIds) {
        try {
          const models = await queryLlmProvider(llmClient, pid, signal, timeoutMs);
          if (!models || models.length === 0) continue;
          if (pid === 'antigravity' && isStaleAgyLinkFallback(models)) return null;
          const folded = foldAgyDiscoveredModels(models);
          if (folded.length > 0) {
            return ['agy', { models: folded, replaceModels: true }];
          }
        } catch {
          // Try next candidate provider id when listProviders is absent.
        }
      }
      return null;
    })());
  }

  if (!registeredSet || registeredSet.has('codex')) {
    tasks.push(
      queryLlmProvider(llmClient, 'codex', signal, timeoutMs).then((models) =>
        models ? ['codex', { models, replaceModels: false, appendExtra: true }] : null,
      ),
    );
  }

  if (tasks.length === 0) return null;
  const settled = await Promise.allSettled(tasks);
  const providersOut = {};
  let any = false;
  for (const item of settled) {
    if (item.status === 'fulfilled' && Array.isArray(item.value)) {
      const [boardId, payload] = item.value;
      providersOut[boardId] = payload;
      any = true;
    }
  }
  return any ? { providers: providersOut } : null;
}

function pairFromBase(value, field) {
  if (!isObject(value) || typeof value.model !== 'string' || typeof value.effort !== 'string') {
    throw new BoardHttpError(400, 'INVALID_BASE', `base.${field} must contain string model and effort`);
  }
  return { model: value.model, effort: value.effort };
}

function sanitizeEnvEntries(source) {
  if (!isObject(source)) return {};
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof k === 'string' && k !== '' && typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function windowsQuote(arg) {
  if (!/[ \t\n\v"]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\+)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped.replace(/"/g, '\\"')}"`;
}

function readActiveAgyPoolAccount(homeDir) {
  try {
    const raw = readFileSync(join(homeDir, '.dsh', 'agy-accounts', 'pool.json'), 'utf8');
    const pool = JSON.parse(stripAnsiAndBom(raw));
    const accounts = Array.isArray(pool?.accounts) ? pool.accounts : [];
    const activeId = typeof pool?.activeId === 'string' ? pool.activeId.trim() : '';
    const active = activeId
      ? accounts.find((acc) => isObject(acc) && acc.id === activeId && acc.enabled !== false)
      : null;
    if (active) return active;
    return accounts.find((acc) => isObject(acc) && acc.enabled !== false) || null;
  } catch {
    return null;
  }
}

/**
 * Resolve `agy` executable, proxy env, and optional isolated account home env
 * from `dsh-agy-link` config (without hardcoding proxy ports), falling back to
 * `pool.json` active account `proxyUrl` and `baseEnv`.
 */
export function resolveAgyEnvAndBin({
  ctx,
  configService,
  homeDir = homedir(),
  baseEnv = process.env,
  platform = process.platform,
  agyEnvOverride,
  agyBinOverride,
} = {}) {
  const linkCfg = resolveAgyLinkConfig(ctx, configService);
  const poolAccount = readActiveAgyPoolAccount(homeDir);

  const explicitBin = typeof agyBinOverride === 'string' && agyBinOverride.trim()
    ? agyBinOverride.trim()
    : '';
  const agyBin = explicitBin || linkCfg.agyBin || 'agy';

  const poolProxy = poolAccount && typeof poolAccount.proxyUrl === 'string'
    ? poolAccount.proxyUrl.trim()
    : '';
  const proxyUrl = linkCfg.proxyUrl || poolProxy || '';

  const env = { ...sanitizeEnvEntries(baseEnv) };
  if (env.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  if (env.AGY_CLI_INTERACTIVE_HEADLESS === undefined) env.AGY_CLI_INTERACTIVE_HEADLESS = '1';
  if (env.AGY_CLI_NONINTERACTIVE_HEADLESS === undefined) env.AGY_CLI_NONINTERACTIVE_HEADLESS = '1';
  if (env.BROWSER === undefined) env.BROWSER = 'none';
  if (env.CI === undefined) env.CI = '1';

  // Relocate home only for non-systemHome isolated accounts; leave primary systemHome untouched.
  if (poolAccount && poolAccount.systemHome !== true && typeof poolAccount.dir === 'string' && poolAccount.dir.trim()) {
    const dir = poolAccount.dir.trim();
    const geminiDir = join(dir, '.gemini');
    env.HOME = dir;
    env.GEMINI_CLI_HOME = geminiDir;
    env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    env.ANTIGRAVITY_APP_DATA_DIR = join(geminiDir, 'antigravity-cli');
    if (platform === 'win32') {
      env.USERPROFILE = dir;
      const m = dir.match(/^([A-Za-z]:)(.*)$/);
      if (m) {
        env.HOMEDRIVE = m[1];
        env.HOMEPATH = m[2] || '\\';
      }
    }
  }

  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.ALL_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.all_proxy = proxyUrl;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
  }

  if (agyEnvOverride !== undefined && agyEnvOverride !== null) {
    let extra = null;
    try {
      extra = typeof agyEnvOverride === 'function' ? agyEnvOverride() : agyEnvOverride;
    } catch {
      extra = null;
    }
    Object.assign(env, sanitizeEnvEntries(extra));
  }

  return { agyBin, env };
}

function normalizeAgyRunnerResult(raw) {
  if (typeof raw === 'string') {
    return foldAgyDiscoveredModels(parseAgyModelsOutput(raw));
  }
  if (Array.isArray(raw)) {
    return foldAgyDiscoveredModels(raw);
  }
  if (isObject(raw)) {
    if (typeof raw.stdout === 'string') {
      return foldAgyDiscoveredModels(parseAgyModelsOutput(raw.stdout));
    }
    if (Array.isArray(raw.models)) {
      return foldAgyDiscoveredModels(raw.models);
    }
  }
  return [];
}

function makeDefaultAgyModelsRunner({
  resolveEnvAndBin,
  timeoutMs = DEFAULT_AGY_MODELS_TIMEOUT_MS,
  spawnImpl = spawn,
  platform = process.platform,
}) {
  return function defaultRunAgyModels({ signal, timeoutMs: callTimeoutMs } = {}) {
    const budgetMs = Number.isFinite(callTimeoutMs) && callTimeoutMs > 0 ? callTimeoutMs : timeoutMs;
    const { agyBin, env } = resolveEnvAndBin();
    const isWin = platform === 'win32';
    const isCmd = isWin && /\.(cmd|bat)$/i.test(agyBin);
    const cmd = isCmd ? 'cmd.exe' : agyBin;
    const args = isCmd ? ['/d', '/s', '/c', `${windowsQuote(agyBin)} models`] : ['models'];

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      let child = null;
      let stdoutBytes = 0;
      let overflowed = false;
      const chunks = [];
      const decoder = new StringDecoder('utf8');

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // ignore
          }
          onAbort = null;
        }
      };

      const forceKillChild = () => {
        if (!child) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        if (isWin && spawnImpl === spawn && Number.isInteger(child.pid) && child.pid > 0) {
          try {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.on('error', () => {});
            killer.unref?.();
          } catch {
            // ignore
          }
        }
      };

      const finish = (fn, value, { forceKill = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (forceKill) forceKillChild();
        fn(value);
      };

      const fail = (message, { forceKill = true } = {}) => {
        finish(reject, new Error(message), { forceKill });
      };

      if (signal && signal.aborted) {
        fail('agy models aborted', { forceKill: false });
        return;
      }

      try {
        child = spawnImpl(cmd, args, {
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        fail('agy models failed to start', { forceKill: false });
        return;
      }

      if (!child || typeof child !== 'object') {
        fail('agy models failed to start', { forceKill: false });
        return;
      }

      if (signal) {
        onAbort = () => fail('agy models aborted', { forceKill: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        fail('agy models timed out', { forceKill: true });
      }, budgetMs);
      timer.unref?.();

      // Drain stderr without retaining or surfacing it to avoid leaking account/proxy details.
      child.stderr?.on?.('data', () => {});
      child.stderr?.on?.('error', () => {});
      child.stdout?.on?.('error', () => {});

      child.stdout?.on?.('data', (chunk) => {
        if (settled || overflowed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buf.length;
        if (stdoutBytes > AGY_MODELS_STDOUT_LIMIT_BYTES) {
          overflowed = true;
          fail('agy models output too large', { forceKill: true });
          return;
        }
        chunks.push(decoder.write(buf));
      });

      child.on?.('error', (err) => {
        const code = err && typeof err === 'object' ? err.code : '';
        const msg = code === 'ENOENT' ? 'agy CLI not found' : 'agy models failed to start';
        fail(msg, { forceKill: false });
      });

      child.on?.('close', (code) => {
        if (settled) return;
        if (typeof code === 'number' && code !== 0) {
          fail(`agy models exited with code ${code}`, { forceKill: false });
          return;
        }
        const stdout = chunks.join('') + decoder.end();
        const models = normalizeAgyRunnerResult(stdout);
        if (models.length === 0) {
          fail('agy models returned no models', { forceKill: false });
          return;
        }
        finish(resolve, { models }, { forceKill: false });
      });
    });
  };
}

/**
 * Pure-ish controller shared by the Host routes and integration tests.
 * All filesystem work is under the supplied homeDir.
 */
export function createBoard(boardOptions = {}) {
  const {
    homeDir = homedir(),
    quotaService,
    quotaOptions = {},
    getCredential,
    codexEnv,
    runCodexLiveRead,
    discoverCatalog,
    llm,
    subagentModelSelection,
    configEditor,
    allowedWorkbuddyModels,
    discoveryTimeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
    agyCliEnabled,
    agyEnv,
    agyBin,
    agyBaseEnv,
    agyPlatform,
    agyEnvResolver,
    agySpawnImpl,
    runAgyModels,
    agyModelsCacheTtlMs = DEFAULT_AGY_MODELS_CACHE_TTL_MS,
    agyModelsRetryCooldownMs,
    agyModelsTimeoutMs = DEFAULT_AGY_MODELS_TIMEOUT_MS,
    agyModelsWaitMs = DEFAULT_AGY_MODELS_WAIT_MS,
    opencodeCatalog,
    opencodeCliEnabled,
    runOpencode,
    opencodeCommand,
    opencodeEnv,
    opencodeCacheTtlMs,
    opencodeTimeoutMs,
    opencodePlatform,
    opencodeSpawnImpl,
    resolveModelInfo,
    opencodeModelInfoTimeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
    runWbUpstreamRefresh,
    wbUpstreamRefreshTimeoutMs = DEFAULT_WB_UPSTREAM_REFRESH_TIMEOUT_MS,
    now = Date.now,
  } = boardOptions;

  const store = createPrefsStore({ homeDir });
  store.load();
  initialPrefs(store, homeDir);

  const timeoutMs = Number.isFinite(discoveryTimeoutMs) && discoveryTimeoutMs > 0
    ? discoveryTimeoutMs
    : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const agyTtlMs = Number.isFinite(agyModelsCacheTtlMs) && agyModelsCacheTtlMs >= 0
    ? agyModelsCacheTtlMs
    : DEFAULT_AGY_MODELS_CACHE_TTL_MS;
  const agyRetryCooldownMs = Number.isFinite(agyModelsRetryCooldownMs) && agyModelsRetryCooldownMs >= 0
    ? agyModelsRetryCooldownMs
    : Math.min(agyTtlMs, DEFAULT_AGY_MODELS_RETRY_COOLDOWN_MS);
  const agyTimeoutMs = Number.isFinite(agyModelsTimeoutMs) && agyModelsTimeoutMs > 0
    ? agyModelsTimeoutMs
    : DEFAULT_AGY_MODELS_TIMEOUT_MS;
  const agyWaitMs = Number.isFinite(agyModelsWaitMs) && agyModelsWaitMs >= 0
    ? Math.min(agyModelsWaitMs, 1500)
    : DEFAULT_AGY_MODELS_WAIT_MS;
  const opencodeInfoTimeoutMs = Number.isFinite(opencodeModelInfoTimeoutMs) && opencodeModelInfoTimeoutMs > 0
    ? opencodeModelInfoTimeoutMs
    : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const wbUpstreamTimeoutMs = Number.isFinite(wbUpstreamRefreshTimeoutMs) && wbUpstreamRefreshTimeoutMs > 0
    ? wbUpstreamRefreshTimeoutMs
    : DEFAULT_WB_UPSTREAM_REFRESH_TIMEOUT_MS;
  const wbUpstreamRunner = typeof runWbUpstreamRefresh === 'function' ? runWbUpstreamRefresh : null;
  const nowMs = typeof now === 'function' ? now : Date.now;

  const hasIsolationOverrides = Object.hasOwn(boardOptions, 'homeDir')
    || quotaService !== undefined
    || llm !== undefined
    || discoverCatalog !== undefined;
  const useAgyCli = agyCliEnabled !== undefined
    ? Boolean(agyCliEnabled)
    : (runAgyModels !== undefined || agySpawnImpl !== undefined
        ? runAgyModels !== null
        : !hasIsolationOverrides);

  const useOpencodeCli = opencodeCatalog !== undefined
    ? Boolean(opencodeCatalog)
    : (opencodeCliEnabled !== undefined
        ? Boolean(opencodeCliEnabled)
        : (runOpencode !== undefined ? runOpencode !== null : !hasIsolationOverrides));

  const opencodeCatalogService = !useOpencodeCli
    ? null
    : (opencodeCatalog && typeof opencodeCatalog.getCatalog === 'function'
        ? opencodeCatalog
        : createOpencodeCatalog({
          homeDir,
          ...(typeof runOpencode === 'function' ? { runOpencode } : {}),
          // Resolved per probe: changing the command in dsh-opencode-acp's
          // settings page (for example switching to a side-installed CLI)
          // must not require reloading this plugin.
          ...(opencodeCommand !== undefined ? { command: opencodeCommand } : {
            command: () => {
              try {
                return readOpencodeSettings({ homeDir }).command ?? undefined;
              } catch {
                return undefined;
              }
            },
          }),
          ...(opencodeEnv !== undefined
            ? { env: opencodeEnv }
            : {
              // Mirror dsh-opencode-acp: extra settings.env entries overlay the
              // Host environment; they do not replace it. Windows names are
              // case-insensitive, so a colliding spelling is dropped instead of
              // silently shadowing the user's proxy setting.
              env: () => {
                try {
                  const settings = readOpencodeSettings({ homeDir });
                  return mergeEnvCaseInsensitive(process.env, settings.env, opencodePlatform ?? process.platform);
                } catch {
                  return process.env;
                }
              },
            }),
          ...(Number.isFinite(opencodeCacheTtlMs) && opencodeCacheTtlMs >= 0 ? { cacheTtlMs: opencodeCacheTtlMs } : {}),
          ...(Number.isFinite(opencodeTimeoutMs) && opencodeTimeoutMs > 0 ? { timeoutMs: opencodeTimeoutMs } : {}),
          ...(opencodePlatform !== undefined ? { platform: opencodePlatform } : {}),
          ...(opencodeSpawnImpl !== undefined ? { spawnImpl: opencodeSpawnImpl } : {}),
          now: nowMs,
        }));

  let lastGoodOpencodeProvider = null;

  const resolveEnvAndBin = typeof agyEnvResolver === 'function'
    ? agyEnvResolver
    : () => resolveAgyEnvAndBin({
      homeDir,
      baseEnv: agyBaseEnv,
      platform: agyPlatform,
      agyEnvOverride: agyEnv,
      agyBinOverride: agyBin,
    });

  const agyCliRunner = !useAgyCli
    ? null
    : (typeof runAgyModels === 'function'
        ? runAgyModels
        : makeDefaultAgyModelsRunner({
          resolveEnvAndBin,
          timeoutMs: agyTimeoutMs,
          ...(agySpawnImpl !== undefined ? { spawnImpl: agySpawnImpl } : {}),
          ...(agyPlatform !== undefined ? { platform: agyPlatform } : {}),
        }));

  const agyCliCache = {
    models: null,
    updatedAt: 0,
    successSeq: 0,
    lastAttemptAt: 0,
    lastError: null,
    inFlight: null,
    abortController: null,
  };

  const discoverFn = typeof discoverCatalog === 'function'
    ? discoverCatalog
    : (llm ? ({ signal, timeoutMs: budgetMs, allowedWorkbuddyIds }) => discoverFromLlm(llm, {
      signal,
      timeoutMs: budgetMs,
      allowedWorkbuddyIds,
    }) : null);

  let lastGoodCatalog = null;
  let lastGoodCatalogMeta = {};
  let inFlightDiscovery = null;
  let disposed = false;

  function triggerAgyCliRefresh({ force = false } = {}) {
    if (disposed || !agyCliRunner) return null;
    if (agyCliCache.inFlight) return agyCliCache.inFlight;
    const cur = nowMs();
    if (!force && agyCliCache.models && (cur - agyCliCache.updatedAt) < agyTtlMs) {
      return Promise.resolve(agyCliCache.models);
    }
    if (
      !force
      && agyCliCache.lastAttemptAt > 0
      && agyCliCache.lastAttemptAt > agyCliCache.updatedAt
      && (cur - agyCliCache.lastAttemptAt) < agyRetryCooldownMs
    ) {
      return agyCliCache.models ? Promise.resolve(agyCliCache.models) : null;
    }

    const controller = new AbortController();
    agyCliCache.abortController = controller;
    agyCliCache.lastAttemptAt = cur;

    const run = (async () => {
      try {
        const raw = await withTimeout(
          Promise.resolve().then(() => agyCliRunner({
            signal: controller.signal,
            timeoutMs: agyTimeoutMs,
          })),
          agyTimeoutMs,
          controller.signal,
        );
        if (disposed) return agyCliCache.models;
        const folded = normalizeAgyRunnerResult(raw);
        if (folded.length > 0) {
          agyCliCache.models = folded;
          agyCliCache.updatedAt = nowMs();
          agyCliCache.successSeq += 1;
          agyCliCache.lastError = null;
          return folded;
        }
        agyCliCache.lastError = 'agy models returned no models';
      } catch (err) {
        if (!controller.signal.aborted) {
          try { controller.abort(); } catch { /* ignore */ }
        }
        if (!disposed) {
          agyCliCache.lastError = safeMessage(err, 'agy models failed');
        }
      } finally {
        if (agyCliCache.abortController === controller) {
          agyCliCache.abortController = null;
        }
        if (agyCliCache.inFlight === run) {
          agyCliCache.inFlight = null;
        }
      }
      return agyCliCache.models;
    })();

    agyCliCache.inFlight = run;
    // Refresh effective catalog & prefs in background once CLI probe finishes.
    void run.then((models) => {
      if (!disposed && Array.isArray(models) && models.length > 0) {
        void syncCatalog({ skipAgyCli: true }).catch(() => {});
      }
    }).catch(() => {});
    return run;
  }

  async function waitBrieflyForAgyCli(promise) {
    if (!promise || agyWaitMs <= 0) return;
    let timer = null;
    try {
      await Promise.race([
        promise.catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(resolve, agyWaitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  function reconcileAgainstCatalog(catalog) {
    if (disposed) return store.get();
    if (useAgyCli && !agyCliCache.models) {
      const currentAgy = store.get().agy;
      if (validPair('agy', currentAgy, CATALOG) && !validPair('agy', currentAgy, catalog)) {
        const guarded = {
          ...catalog,
          providers: {
            ...catalog.providers,
            agy: publicCatalog(CATALOG).providers.agy,
          },
        };
        return store.reconcile(guarded).prefs;
      }
    }
    return store.reconcile(catalog).prefs;
  }

  async function resolveOpencodeProvider({ force = false } = {}) {
    const staticOpencode = publicCatalog(CATALOG).providers[OPENCODE_PROVIDER_ID];
    const nowValue = nowMs();
    if (disposed || !opencodeCatalogService) {
      return withCatalogMeta(staticOpencode, { source: 'static', updatedAt: null, now: nowValue });
    }
    const opencodeBudgetMs = Number.isFinite(opencodeTimeoutMs) && opencodeTimeoutMs > 0
      ? opencodeTimeoutMs
      : DEFAULT_AGY_MODELS_TIMEOUT_MS;
    try {
      const raw = await withTimeout(
        Promise.resolve().then(() => opencodeCatalogService.getCatalog({ force })),
        opencodeBudgetMs,
      );
      const afterNow = nowMs();
      if (disposed) {
        if (lastGoodOpencodeProvider) {
          const prev = structuredClone(lastGoodOpencodeProvider);
          return withCatalogMeta(prev, {
            source: 'last-good',
            updatedAt: prev.catalogUpdatedAt ?? prev.updatedAt ?? null,
            now: afterNow,
          });
        }
        return withCatalogMeta(staticOpencode, { source: 'static', updatedAt: null, now: afterNow });
      }
      if (isObject(raw) && Array.isArray(raw.models) && raw.models.length > 0) {
        const enrichedModels = await resolveOpencodeModelContext(raw.models, {
          llm,
          resolveModelInfo,
          timeoutMs: opencodeInfoTimeoutMs,
        });
        if (disposed) {
          if (lastGoodOpencodeProvider) {
            const prev = structuredClone(lastGoodOpencodeProvider);
            return withCatalogMeta(prev, {
              source: 'last-good',
              updatedAt: prev.catalogUpdatedAt ?? prev.updatedAt ?? null,
              now: nowMs(),
            });
          }
          return withCatalogMeta(staticOpencode, { source: 'static', updatedAt: null, now: nowMs() });
        }
        const hasAnyEfforts = enrichedModels.some(
          (m) => isObject(m) && Array.isArray(m.efforts) && m.efforts.some((e) => typeof e === 'string' && e.trim()),
        );
        const preparedModels = hasAnyEfforts
          ? enrichedModels.map((m) => {
            if (!isObject(m)) return m;
            const hasModelEfforts = Array.isArray(m.efforts) && m.efforts.some((e) => typeof e === 'string' && e.trim());
            return hasModelEfforts ? m : { ...m, efforts: ['default'], defaultEffort: 'default' };
          })
          : enrichedModels;
        const normalized = buildProviderFromDiscovered(
          OPENCODE_PROVIDER_ID,
          { models: preparedModels, replaceModels: true },
          staticOpencode,
        );
        if (normalized) {
          const metaError = typeof raw.error === 'string' && raw.error.trim()
            ? safeMessage({ message: raw.error }, 'OpenCode catalog error')
            : undefined;
          const legacySource = typeof raw.source === 'string' ? raw.source : undefined;
          const legacyUpdatedAt = raw.updatedAt === null || typeof raw.updatedAt === 'string'
            ? raw.updatedAt
            : undefined;
          const mappedSource = (legacySource === 'fallback' || metaError)
            ? 'last-good'
            : (legacySource === 'cache'
              ? 'cache'
              : (legacySource === 'cli'
                ? 'live'
                : (legacySource === 'static' ? 'static' : 'fallback')));
          const mappedUpdatedAt = mappedSource === 'static'
            ? null
            : (legacyUpdatedAt !== undefined
              ? legacyUpdatedAt
              : (mappedSource === 'live' ? new Date(nowMs()).toISOString() : null));
          const enriched = withCatalogMeta({
            ...normalized,
            ...(legacySource !== undefined ? { source: legacySource } : {}),
            ...(legacyUpdatedAt !== undefined ? { updatedAt: legacyUpdatedAt } : {}),
            ...(metaError ? { error: metaError } : {}),
          }, {
            source: mappedSource,
            updatedAt: mappedUpdatedAt,
            error: metaError,
            now: nowMs(),
          });
          lastGoodOpencodeProvider = structuredClone(enriched);
          return enriched;
        }
      }
      const errText = isObject(raw) && typeof raw.error === 'string' && raw.error.trim()
        ? safeMessage({ message: raw.error }, 'OpenCode catalog unavailable')
        : undefined;
      if (lastGoodOpencodeProvider) {
        const fallback = structuredClone(lastGoodOpencodeProvider);
        return withCatalogMeta(
          errText ? { ...fallback, error: errText, source: 'fallback' } : fallback,
          {
            source: 'last-good',
            updatedAt: fallback.catalogUpdatedAt ?? fallback.updatedAt ?? null,
            error: errText,
            now: nowMs(),
          },
        );
      }
      return withCatalogMeta(
        errText ? { ...staticOpencode, error: errText, source: 'fallback' } : staticOpencode,
        {
          source: 'static',
          updatedAt: null,
          error: errText,
          now: nowMs(),
        },
      );
    } catch (err) {
      const errText = safeMessage(err, 'OpenCode catalog failed');
      if (lastGoodOpencodeProvider) {
        const fallback = structuredClone(lastGoodOpencodeProvider);
        return withCatalogMeta(
          { ...fallback, error: errText, source: 'fallback' },
          {
            source: 'last-good',
            updatedAt: fallback.catalogUpdatedAt ?? fallback.updatedAt ?? null,
            error: errText,
            now: nowMs(),
          },
        );
      }
      return withCatalogMeta(
        { ...staticOpencode, error: errText, source: 'fallback' },
        {
          source: 'static',
          updatedAt: null,
          error: errText,
          now: nowMs(),
        },
      );
    }
  }

  async function attachOpencode(baseCatalog, opencodePromise) {
    if (!opencodePromise) {
      return stampCatalogMeta(baseCatalog, {}, nowMs());
    }
    const opencodeProv = await opencodePromise;
    if (!opencodeProv) {
      return stampCatalogMeta(baseCatalog, {}, nowMs());
    }
    return stampCatalogMeta({
      ...baseCatalog,
      providers: {
        ...baseCatalog.providers,
        [OPENCODE_PROVIDER_ID]: opencodeProv,
      },
    }, {}, nowMs());
  }

  function agyCliCatalogMeta() {
    const updatedIso = agyCliCache.updatedAt > 0 ? new Date(agyCliCache.updatedAt).toISOString() : null;
    if (agyCliCache.lastError) {
      return { source: 'last-good', updatedAt: updatedIso, error: agyCliCache.lastError };
    }
    return { source: 'cache', updatedAt: updatedIso };
  }

  function buildNonOpencodeMeta({
    rawProviders,
    mergedCatalog,
    usedLastGoodBase,
    cliModelsNow,
    agySeqBefore,
    discoveryError,
    nowValue,
  }) {
    const meta = {};
    const nowIso = new Date(nowValue).toISOString();

    // agy
    if (cliModelsNow) {
      const refreshedNow = agyCliCache.successSeq > agySeqBefore && !agyCliCache.lastError;
      if (refreshedNow) {
        meta.agy = { source: 'live', updatedAt: new Date(agyCliCache.updatedAt).toISOString() };
      } else {
        meta.agy = agyCliCatalogMeta();
      }
    } else if (rawProviders && isObject(rawProviders.agy) && mergedCatalog && mergedCatalog.providers.agy) {
      const replaceAgy = typeof rawProviders.agy.replaceModels === 'boolean' ? rawProviders.agy.replaceModels : false;
      meta.agy = {
        source: replaceAgy ? 'live' : 'fallback',
        updatedAt: nowIso,
        ...(agyCliCache.lastError ? { error: agyCliCache.lastError } : {}),
      };
    } else if (usedLastGoodBase && lastGoodCatalogMeta.agy && lastGoodCatalogMeta.agy.source !== 'static') {
      meta.agy = {
        source: 'last-good',
        updatedAt: lastGoodCatalogMeta.agy.updatedAt ?? null,
        ...(agyCliCache.lastError
          ? { error: agyCliCache.lastError }
          : (discoveryError ? { error: discoveryError } : {})),
      };
    } else {
      meta.agy = {
        source: 'static',
        updatedAt: null,
        ...(agyCliCache.lastError
          ? { error: agyCliCache.lastError }
          : (discoveryError ? { error: discoveryError } : {})),
      };
    }

    // codex
    if (rawProviders && isObject(rawProviders.codex) && mergedCatalog && mergedCatalog.providers.codex) {
      const replaceCodex = typeof rawProviders.codex.replaceModels === 'boolean' ? rawProviders.codex.replaceModels : false;
      meta.codex = {
        source: replaceCodex ? 'live' : 'fallback',
        updatedAt: nowIso,
      };
    } else if (usedLastGoodBase && lastGoodCatalogMeta.codex && lastGoodCatalogMeta.codex.source !== 'static') {
      meta.codex = {
        source: 'last-good',
        updatedAt: lastGoodCatalogMeta.codex.updatedAt ?? null,
        ...(discoveryError ? { error: discoveryError } : {}),
      };
    } else {
      meta.codex = {
        source: 'static',
        updatedAt: null,
        ...(discoveryError ? { error: discoveryError } : {}),
      };
    }

    // wb
    if (rawProviders && isObject(rawProviders.wb) && mergedCatalog && mergedCatalog.providers.wb) {
      const replaceWb = typeof rawProviders.wb.replaceModels === 'boolean' ? rawProviders.wb.replaceModels : true;
      meta.wb = {
        source: replaceWb ? 'live' : 'fallback',
        updatedAt: nowIso,
      };
    } else if (usedLastGoodBase && lastGoodCatalogMeta.wb && lastGoodCatalogMeta.wb.source !== 'static') {
      meta.wb = {
        source: 'last-good',
        updatedAt: lastGoodCatalogMeta.wb.updatedAt ?? null,
        ...(discoveryError ? { error: discoveryError } : {}),
      };
    } else {
      meta.wb = {
        source: 'static',
        updatedAt: null,
        ...(discoveryError ? { error: discoveryError } : {}),
      };
    }

    return meta;
  }

  async function resolveEffectiveCatalog({ force = false, skipAgyCli = false } = {}) {
    if (disposed) {
      return stampCatalogMeta(publicCatalog(CATALOG), {}, nowMs());
    }
    const opencodePromise = opencodeCatalogService ? resolveOpencodeProvider({ force }) : null;
    const agySeqBefore = agyCliCache.successSeq;
    if (useAgyCli && !skipAgyCli) {
      const cliTask = triggerAgyCliRefresh({ force });
      if (cliTask && (!agyCliCache.models || force || (nowMs() - agyCliCache.updatedAt) >= agyTtlMs)) {
        await waitBrieflyForAgyCli(cliTask);
      }
    }
    if (disposed) {
      return stampCatalogMeta(publicCatalog(CATALOG), {}, nowMs());
    }

    const hasCliModels = useAgyCli && Array.isArray(agyCliCache.models) && agyCliCache.models.length > 0;
    if (!discoverFn && !hasCliModels) {
      const staticMeta = {
        agy: {
          source: 'static',
          updatedAt: null,
          ...(agyCliCache.lastError ? { error: agyCliCache.lastError } : {}),
        },
        codex: { source: 'static', updatedAt: null },
        wb: { source: 'static', updatedAt: null },
      };
      if (allowedWorkbuddyModels === undefined && subagentModelSelection === undefined) {
        return attachOpencode(stampCatalogMeta(publicCatalog(CATALOG), staticMeta, nowMs()), opencodePromise);
      }
      const allowedWbIds = await resolveAllowedWorkbuddyIds({
        allowedWorkbuddyModels,
        subagentModelSelection,
        timeoutMs,
      });
      return attachOpencode(stampCatalogMeta(resolveFallbackCatalog(null, allowedWbIds), staticMeta, nowMs()), opencodePromise);
    }
    if (inFlightDiscovery && !hasCliModels) {
      return attachOpencode(await inFlightDiscovery, opencodePromise);
    }

    const task = (async () => {
      const controller = new AbortController();
      const allowedWbIds = await resolveAllowedWorkbuddyIds({
        allowedWorkbuddyModels,
        subagentModelSelection,
        timeoutMs,
        signal: controller.signal,
      });
      let rawProviders = null;
      let discoveryError = null;
      if (discoverFn) {
        try {
          const raw = await withTimeout(
            Promise.resolve().then(() => discoverFn({
              baseCatalog: publicCatalog(CATALOG),
              currentPrefs: store.get(),
              signal: controller.signal,
              timeoutMs,
              allowedWorkbuddyIds: allowedWbIds,
            })),
            timeoutMs,
            controller.signal,
          );
          if (disposed) {
            const fallbackCat = resolveFallbackCatalog(lastGoodCatalog, allowedWbIds);
            const fallbackMeta = buildNonOpencodeMeta({
              rawProviders: null,
              mergedCatalog: fallbackCat,
              usedLastGoodBase: Boolean(lastGoodCatalog),
              cliModelsNow: null,
              agySeqBefore,
              discoveryError: 'Catalog discovery aborted',
              nowValue: nowMs(),
            });
            return stampCatalogMeta(fallbackCat, fallbackMeta, nowMs());
          }
          if (isObject(raw)) {
            const inner = isObject(raw.providers) ? raw.providers : raw;
            if (isObject(inner)) rawProviders = { ...inner };
          }
        } catch (err) {
          discoveryError = safeMessage(err, 'Catalog discovery failed');
          if (!controller.signal.aborted) {
            try { controller.abort(); } catch { /* ignore */ }
          }
          // Fall back to last-good live catalog or static catalog below (still honoring CLI agy models).
        }
      }

      const cliModelsNow = useAgyCli && Array.isArray(agyCliCache.models) && agyCliCache.models.length > 0
        ? agyCliCache.models
        : null;
      const nowValue = nowMs();

      if (cliModelsNow) {
        const usedLastGoodBase = !rawProviders && Boolean(lastGoodCatalog);
        const baseForMerge = rawProviders
          ? CATALOG
          : resolveFallbackCatalog(lastGoodCatalog, allowedWbIds);
        const mergedRaw = {
          providers: {
            ...(rawProviders || {}),
            agy: { models: cliModelsNow, replaceModels: true },
          },
        };
        const { catalog, hasLiveData } = normalizeDiscoveredCatalog(mergedRaw, baseForMerge, {
          allowedWorkbuddyIds: allowedWbIds,
        });
        if (hasLiveData) {
          const filteredCatalog = filterCatalogWorkbuddy(catalog, allowedWbIds) || catalog;
          const validRawProviders = rawProviders ? { ...rawProviders } : null;
          if (validRawProviders) {
            const checkBase = publicCatalog(CATALOG);
            for (const id of ['codex', 'wb']) {
              if (!isObject(validRawProviders[id])) continue;
              const rep = typeof validRawProviders[id].replaceModels === 'boolean' ? validRawProviders[id].replaceModels : id === 'wb';
              const built = buildProviderFromDiscovered(id, validRawProviders[id], checkBase.providers[id], {
                replaceModels: rep,
                allowedModelIds: id === 'wb' ? allowedWbIds : null,
              });
              if (!built) delete validRawProviders[id];
            }
          }
          const meta = buildNonOpencodeMeta({
            rawProviders: validRawProviders,
            mergedCatalog: filteredCatalog,
            usedLastGoodBase,
            cliModelsNow,
            agySeqBefore,
            discoveryError,
            nowValue,
          });
          const stamped = stampCatalogMeta(filteredCatalog, meta, nowValue);
          lastGoodCatalog = structuredClone(filteredCatalog);
          lastGoodCatalogMeta = extractCatalogMeta(stamped);
          return stamped;
        }
      } else if (rawProviders) {
        const { catalog, hasLiveData } = normalizeDiscoveredCatalog({ providers: rawProviders }, CATALOG, {
          allowedWorkbuddyIds: allowedWbIds,
        });
        if (hasLiveData) {
          const filteredCatalog = filterCatalogWorkbuddy(catalog, allowedWbIds) || catalog;
          const validRawProviders = { ...rawProviders };
          const checkBase = publicCatalog(CATALOG);
          for (const id of ['agy', 'codex', 'wb']) {
            if (!isObject(validRawProviders[id])) continue;
            const rep = typeof validRawProviders[id].replaceModels === 'boolean' ? validRawProviders[id].replaceModels : id === 'wb';
            const built = buildProviderFromDiscovered(id, validRawProviders[id], checkBase.providers[id], {
              replaceModels: rep,
              allowedModelIds: id === 'wb' ? allowedWbIds : null,
            });
            if (!built) delete validRawProviders[id];
          }
          const meta = buildNonOpencodeMeta({
            rawProviders: validRawProviders,
            mergedCatalog: filteredCatalog,
            usedLastGoodBase: false,
            cliModelsNow: null,
            agySeqBefore,
            discoveryError,
            nowValue,
          });
          const stamped = stampCatalogMeta(filteredCatalog, meta, nowValue);
          lastGoodCatalog = structuredClone(filteredCatalog);
          lastGoodCatalogMeta = extractCatalogMeta(stamped);
          return stamped;
        }
      }
      const fallbackCat = resolveFallbackCatalog(lastGoodCatalog, allowedWbIds);
      const fallbackMeta = buildNonOpencodeMeta({
        rawProviders: null,
        mergedCatalog: fallbackCat,
        usedLastGoodBase: Boolean(lastGoodCatalog),
        cliModelsNow: null,
        agySeqBefore,
        discoveryError,
        nowValue,
      });
      return stampCatalogMeta(fallbackCat, fallbackMeta, nowValue);
    })();

    const run = task.finally(() => {
      if (inFlightDiscovery === run) inFlightDiscovery = null;
    });
    inFlightDiscovery = run;
    return attachOpencode(await run, opencodePromise);
  }

  const quota = quotaService ?? createQuotaService({
    homeDir,
    getCredential: getCredential ?? (async () => undefined),
    ...quotaOptions,
    ...(codexEnv !== undefined ? { codexEnv } : {}),
    ...(runCodexLiveRead !== undefined ? { runCodexLiveRead } : {}),
  });

  async function quotaSnapshot({ force = false } = {}) {
    try {
      const snapshot = await quota.getSnapshot({ force });
      return snapshot && typeof snapshot === 'object'
        ? snapshot
        : { updatedAt: null, items: [] };
    } catch (error) {
      return { updatedAt: null, items: [], error: safeMessage(error, 'Quota snapshot failed') };
    }
  }

  let saveInFlight = false;
  let saveView = null;

  function readCodexView() {
    try {
      const config = readCodexConfig({ homeDir });
      return { model: config.model, effort: config.effort, exists: config.exists, error: null };
    } catch (error) {
      return { model: null, effort: null, exists: true, error: safeMessage(error, 'Could not read Codex config') };
    }
  }

  function readOpencodeView() {
    const settings = readOpencodeSettings({ homeDir });
    return { model: settings.model, exists: settings.exists, error: settings.error };
  }

  // While a save/compensation is in flight, readers keep seeing the pre-save
  // committed view rather than a config value that may still be rolled back.
  function codexView() {
    return saveInFlight && saveView ? { ...saveView.codex } : readCodexView();
  }

  function opencodeView() {
    return saveInFlight && saveView ? { ...saveView.opencode } : readOpencodeView();
  }

  async function getState({ force = false } = {}) {
    const [snapshot, catalog] = await Promise.all([
      quotaSnapshot({ force }),
      resolveEffectiveCatalog({ force }),
    ]);
    let prefs = reconcileAgainstCatalog(catalog);
    // The effective OpenCode model is the one in dsh-opencode-acp's settings file.
    const ocView = opencodeView();
    if (!saveInFlight && !ocView.error && ocView.exists
        && modelInCatalog(OPENCODE_PROVIDER_ID, ocView.model, catalog)
        && prefs[OPENCODE_PROVIDER_ID].model !== ocView.model) {
      const adopted = withAdoptedOpencodeModel(prefs[OPENCODE_PROVIDER_ID], ocView.model, catalog);
      try {
        store.save({ ...prefs, [OPENCODE_PROVIDER_ID]: adopted }, catalog);
        prefs = store.get();
      } catch {
        // A read-only/unwritable prefs.json must not turn GET /state into a
        // 500. Return the aligned view in memory; the next writable save (or
        // the client's next POST) can persist it.
        prefs = { ...prefs, [OPENCODE_PROVIDER_ID]: adopted };
      }
    }
    return {
      ok: true,
      prefs,
      options: publicCatalog(catalog),
      quota: snapshot,
      codex: codexView(),
      opencode: ocView,
      meta: { name: PACKAGE_NAME, version: PACKAGE_VERSION, now: new Date().toISOString() },
    };
  }

  // Serialize the whole save operation (baseline check, Codex + OpenCode
  // updates, prefs commit, compensation). Overlapping UI saves must not interleave.
  let saveChain = Promise.resolve();
  function savePrefs(input, options = {}) {
    const task = saveChain.then(async () => {
      saveInFlight = true;
      saveView = { codex: readCodexView(), opencode: readOpencodeView() };
      try {
        return await savePrefsInner(input, options);
      } finally {
        saveInFlight = false;
        saveView = null;
      }
    });
    saveChain = task.catch(() => {});
    return task;
  }

  async function savePrefsInner(input, { base } = {}) {
    const catalog = await resolveEffectiveCatalog();
    const current = store.get();
    // Legacy 3-provider callers may omit opencode; keep the stored opencode choice.
    const opencodeSupplied = isObject(input) && Object.hasOwn(input, OPENCODE_PROVIDER_ID);
    const effectiveInput = isObject(input) && !opencodeSupplied && isObject(current[OPENCODE_PROVIDER_ID])
      ? { ...input, [OPENCODE_PROVIDER_ID]: { ...current[OPENCODE_PROVIDER_ID] } }
      : input;
    // Throws PrefsValidationError (mapped to 400 by the route).
    const next = normalizePrefs(effectiveInput, catalog);

    let config;
    try {
      config = readCodexConfig({ homeDir });
    } catch (error) {
      throw new BoardHttpError(500, 'CODEX_CONFIG_UNREADABLE', `Could not read Codex config safely: ${safeMessage(error)}`);
    }
    const diskCodex = { model: config.model, effort: config.effort };
    let diskOpencode;
    try {
      diskOpencode = readOpencodeSettings({ homeDir });
      if (diskOpencode.error) {
        throw new Error(diskOpencode.error);
      }
    } catch (error) {
      throw new BoardHttpError(500, 'OPENCODE_SETTINGS_UNREADABLE', `Could not read OpenCode settings safely: ${safeMessage(error)}`);
    }
    const baseObject = base === undefined || base === null ? null : base;
    if (baseObject !== null && !isObject(baseObject)) {
      throw new BoardHttpError(400, 'INVALID_BASE', 'base must be an object');
    }
    if (baseObject !== null) {
      for (const id of ['agy', 'codex', 'wb']) {
        if (!Object.hasOwn(baseObject, id)) {
          throw new BoardHttpError(400, 'INVALID_BASE', `base.${id} is required when base is supplied`);
        }
      }
    }

    const final = {};
    for (const id of PROVIDER_IDS) {
      final[id] = { ...next[id] };
    }

    // Rebase untouched providers onto the current saved values; reject edits
    // made against a baseline that has since moved in another session.
    for (const id of ['agy', 'wb']) {
      if (!baseObject || !Object.hasOwn(baseObject, id)) continue;
      const basePair = pairFromBase(baseObject[id], id);
      if (!samePair(basePair, current[id])) {
        if (samePair(next[id], basePair)) {
          final[id] = { ...current[id] };
        } else {
          throw new BoardHttpError(409, 'PREFS_CONFLICT', `${id} preferences changed elsewhere; reload and try again`);
        }
      }
    }

    // OpenCode uses its own on-disk settings file (like Codex), not the
    // prefs.json conflict loop above.
    let opencodeApplied = null;
    let writesOpencode = false;
    let opencodeExpected;
    const diskOpencodeModel = modelInCatalog(OPENCODE_PROVIDER_ID, diskOpencode.model, catalog)
      ? diskOpencode.model
      : null;
    const baseOpencodePair = baseObject && Object.hasOwn(baseObject, OPENCODE_PROVIDER_ID)
      ? pairFromBase(baseObject[OPENCODE_PROVIDER_ID], OPENCODE_PROVIDER_ID)
      : null;
    if (baseObject) {
      if (baseOpencodePair) {
        const touched = !samePair(next[OPENCODE_PROVIDER_ID], baseOpencodePair);
        if (touched) {
          if (baseOpencodePair.model === diskOpencode.model || !diskOpencodeModel) {
            writesOpencode = true;
            opencodeExpected = { model: diskOpencode.model };
            final[OPENCODE_PROVIDER_ID] = { ...next[OPENCODE_PROVIDER_ID] };
          } else {
            throw new BoardHttpError(409, 'OPENCODE_SETTINGS_CONFLICT', 'OpenCode settings changed on disk since this page loaded; reload and try again');
          }
        } else if (diskOpencodeModel) {
          final[OPENCODE_PROVIDER_ID] = withAdoptedOpencodeModel(current[OPENCODE_PROVIDER_ID], diskOpencodeModel, catalog);
        }
      } else if (diskOpencodeModel) {
        // Legacy 3-provider base: treat OpenCode as untouched and adopt disk drift.
        final[OPENCODE_PROVIDER_ID] = withAdoptedOpencodeModel(current[OPENCODE_PROVIDER_ID], diskOpencodeModel, catalog);
      }
    } else if (opencodeSupplied && next[OPENCODE_PROVIDER_ID].model !== diskOpencode.model && modelInCatalog(OPENCODE_PROVIDER_ID, next[OPENCODE_PROVIDER_ID].model, catalog)) {
      writesOpencode = true;
      opencodeExpected = { model: diskOpencode.model };
      final[OPENCODE_PROVIDER_ID] = { ...next[OPENCODE_PROVIDER_ID] };
    } else if (!opencodeSupplied && diskOpencodeModel && current[OPENCODE_PROVIDER_ID].model !== diskOpencodeModel) {
      // A legacy caller never asked about OpenCode: do not write its stale
      // prefs copy back over a newer model chosen in dsh-opencode-acp's own UI.
      final[OPENCODE_PROVIDER_ID] = withAdoptedOpencodeModel(current[OPENCODE_PROVIDER_ID], diskOpencodeModel, catalog);
    }

    let codexApplied = null;
    let writesCodex = false;
    let codexExpected;
    if (baseObject) {
      const basePair = pairFromBase(baseObject.codex, 'codex');
      const touched = !samePair(next.codex, basePair);
      if (samePair(basePair, diskCodex)) {
        if (touched) {
          writesCodex = true;
          codexExpected = { ...diskCodex };
          final.codex = { ...next.codex };
        }
      } else if (touched) {
        if (!validPair('codex', diskCodex, catalog)) {
          // First-time setup, missing keys or an unsupported/migrated disk
          // value cannot be intentionally preserved by the selector; let an
          // explicit user change replace it (the updater still checks that the
          // same raw disk pair is present on every attempt).
          writesCodex = true;
          codexExpected = { ...diskCodex };
          final.codex = { ...next.codex };
        } else {
          throw new BoardHttpError(409, 'CODEX_CONFIG_CONFLICT', 'Codex config changed on disk since this page loaded; reload and try again');
        }
      } else if (validPair('codex', diskCodex, catalog)) {
        // The user did not touch Codex: adopt the effective on-disk pair rather
        // than overwriting a change made outside the board.
        final.codex = { ...diskCodex };
      } else {
        final.codex = { ...current.codex };
      }
    } else if (!samePair(next.codex, diskCodex)) {
      // Legacy callers that send only { prefs } retain the original meaning.
      writesCodex = true;
      codexExpected = { ...diskCodex };
      final.codex = { ...next.codex };
    }

    const finalNormalized = normalizePrefs(final, catalog);
    const prefsChanged = !samePrefs(current, finalNormalized);

    async function rollbackCodex() {
      if (!(writesCodex && codexApplied && codexApplied.changed)) return true;
      // Restore the actual pre-write disk pair, not the possibly different
      // value in the normalized prefs store (which may lag disk drift).
      if (typeof diskCodex.model !== 'string' || typeof diskCodex.effort !== 'string') return false;
      try {
        await updateCodexConfig({
          homeDir,
          model: diskCodex.model,
          effort: diskCodex.effort,
          expected: { model: finalNormalized.codex.model, effort: finalNormalized.codex.effort },
        });
        return true;
      } catch {
        return false;
      }
    }

    // Apply the Codex change first, checking the expected disk pair on every
    // attempt; the in-memory prefs store is only updated after that succeeds,
    // so getState()/promptText() never expose an uncommitted Codex choice.
    if (writesCodex) {
      try {
        codexApplied = await updateCodexConfig({
          homeDir,
          model: finalNormalized.codex.model,
          effort: finalNormalized.codex.effort,
          expected: codexExpected,
        });
      } catch (error) {
        if (error && error.code === 'CODEX_CONFIG_CONFLICT') {
          throw new BoardHttpError(409, 'CODEX_CONFIG_CONFLICT', 'Codex config changed on disk while saving; reload and try again');
        }
        throw new BoardHttpError(500, 'CODEX_CONFIG_FAILED', `Could not update Codex config: ${safeMessage(error)}`);
      }
    }

    if (writesOpencode) {
      try {
        opencodeApplied = await updateOpencodeSettings({
          homeDir,
          model: finalNormalized[OPENCODE_PROVIDER_ID].model,
          expected: opencodeExpected,
        });
      } catch (error) {
        await rollbackCodex();
        if (error instanceof OpencodeSettingsConflictError || error?.code === 'OPENCODE_SETTINGS_CONFLICT') {
          throw new BoardHttpError(409, 'OPENCODE_SETTINGS_CONFLICT', 'OpenCode settings changed on disk while saving; reload and try again');
        }
        throw new BoardHttpError(500, 'OPENCODE_SETTINGS_FAILED', `Could not update OpenCode settings: ${safeMessage(error)}`);
      }
    }

    if (prefsChanged) {
      try {
        store.save(finalNormalized, catalog);
      } catch (error) {
        let opencodeRollbackDetail = null;
        if (writesOpencode && opencodeApplied && opencodeApplied.changed) {
          let rollbackOk = false;
          if (typeof diskOpencode.model === 'string' && diskOpencode.model) {
            try {
              await updateOpencodeSettings({
                homeDir,
                model: diskOpencode.model,
                expected: { model: finalNormalized[OPENCODE_PROVIDER_ID].model },
              });
              rollbackOk = true;
            } catch {
              rollbackOk = false;
            }
          }
          if (!rollbackOk) {
            opencodeRollbackDetail = opencodeApplied.backupPath
              ? `restore backup ${opencodeApplied.backupPath} if needed`
              : 'no OpenCode settings file existed before the save and the new values could not be rolled back';
          }
        }
        const codexRolledBack = await rollbackCodex();
        const codexRollbackDetail = !codexRolledBack
          ? (codexApplied && codexApplied.backupPath
            ? `restore backup ${codexApplied.backupPath} if needed`
            : 'no Codex config file existed before the save and the new values could not be rolled back')
          : null;
        if (opencodeRollbackDetail && codexRollbackDetail) {
          throw new BoardHttpError(500, 'SAVE_ROLLBACK_FAILED', `Preferences could not be saved and both rollbacks failed. OpenCode: ${opencodeRollbackDetail}; Codex: ${codexRollbackDetail}`);
        }
        if (opencodeRollbackDetail) {
          throw new BoardHttpError(500, 'OPENCODE_SETTINGS_ROLLBACK_FAILED', `Preferences could not be saved after OpenCode settings changed; ${opencodeRollbackDetail}`);
        }
        if (codexRollbackDetail) {
          throw new BoardHttpError(500, 'CODEX_CONFIG_ROLLBACK_FAILED', `Preferences could not be saved after Codex config changed; ${codexRollbackDetail}`);
        }
        throw new BoardHttpError(500, 'PREFS_SAVE_FAILED', `Could not save preferences: ${safeMessage(error)}`);
      }
    }

    const codexViewNow = readCodexView();
    const opencodeViewNow = readOpencodeView();
    return {
      prefs: store.get(),
      options: publicCatalog(catalog),
      codex: {
        ...codexViewNow,
        changed: Boolean(codexApplied && codexApplied.changed),
        backupCreated: Boolean(codexApplied && codexApplied.backupPath),
        backupPath: codexApplied && codexApplied.backupPath ? codexApplied.backupPath : null,
      },
      opencode: {
        ...opencodeViewNow,
        changed: Boolean(opencodeApplied && opencodeApplied.changed),
        backupCreated: Boolean(opencodeApplied && opencodeApplied.backupPath),
        backupPath: opencodeApplied && opencodeApplied.backupPath ? opencodeApplied.backupPath : null,
      },
    };
  }

  async function syncCatalog({ force = false, skipAgyCli = false } = {}) {
    const catalog = await resolveEffectiveCatalog({ force, skipAgyCli });
    if (!disposed) {
      reconcileAgainstCatalog(catalog);
    }
    return publicCatalog(catalog);
  }

  function dispose() {
    disposed = true;
    if (agyCliCache.abortController) {
      try { agyCliCache.abortController.abort(); } catch { /* ignore */ }
      agyCliCache.abortController = null;
    }
  }

  async function refreshQuota(provider) {
    if (provider !== undefined && provider !== null) {
      if (typeof provider !== 'string' || !QUOTA_PROVIDER_IDS.includes(provider)) {
        throw new BoardHttpError(400, 'INVALID_PROVIDER', 'Unknown quota provider');
      }
    }
    if (useAgyCli && (provider === undefined || provider === null || provider === 'agy')) {
      triggerAgyCliRefresh({ force: true });
    }
    if (opencodeCatalogService && (provider === undefined || provider === null)) {
      try { opencodeCatalogService.invalidate?.(); } catch { /* ignore */ }
    }
    return quota.refresh(provider === undefined || provider === null ? {} : { provider });
  }

  async function attemptWbUpstreamRefresh() {
    if (!wbUpstreamRunner) {
      // Verified from dsh-connect-workbuddy's route registration and the Host
      // WebServer authorize hook: no anonymous Host seam exists.
      return {
        attempted: false,
        accepted: false,
        note: WB_UPSTREAM_REFRESH_NOTE,
        ...WB_UPSTREAM_BROWSER_HINT,
      };
    }
    try {
      const result = await withTimeout(
        Promise.resolve().then(() => wbUpstreamRunner({ timeoutMs: wbUpstreamTimeoutMs })),
        wbUpstreamTimeoutMs,
      );
      const accepted = result === true || (isObject(result) && result.accepted === true);
      const needsBrowser = isObject(result) && result.needsBrowser === true;
      if (accepted) {
        return { attempted: true, accepted: true, note: 'Upstream model catalog refreshed' };
      }
      return {
        attempted: true,
        accepted: false,
        note: needsBrowser ? WB_UPSTREAM_REFRESH_NOTE : 'Upstream model catalog refresh was not accepted',
        ...(needsBrowser ? WB_UPSTREAM_BROWSER_HINT : {}),
      };
    } catch {
      // Never surface raw upstream responses or credentials in the response.
      return {
        attempted: true,
        accepted: false,
        note: 'Upstream model catalog refresh failed; showing current catalog',
      };
    }
  }

  /**
   * Re-resolve only the `wb` catalog (llm.listModels('workbuddy') ∩
   * subagentModelSelection.allowedRoutes()) after giving the upstream a chance
   * to refresh. Other providers, quota, prefs, and the system prompt are untouched.
   */
  async function refreshWorkbuddyModels() {
    const upstream = await attemptWbUpstreamRefresh();
    const controller = new AbortController();
    const allowedWbIds = await resolveAllowedWorkbuddyIds({
      allowedWorkbuddyModels,
      subagentModelSelection,
      timeoutMs,
      signal: controller.signal,
    });
    let provider = null;
    let discoveryFailed = false;
    try {
      const llmClient = typeof llm === 'function' ? llm() : llm;
      if (llmClient && typeof llmClient.listModels === 'function') {
        const hit = await discoverWorkbuddyFromLlm(llmClient, allowedWbIds, controller.signal, timeoutMs, nowMs());
        provider = hit ? hit.provider : null;
      } else if (discoverFn) {
        const raw = await withTimeout(
          Promise.resolve().then(() => discoverFn({
            baseCatalog: publicCatalog(CATALOG),
            currentPrefs: store.get(),
            signal: controller.signal,
            timeoutMs,
            allowedWorkbuddyIds: allowedWbIds,
          })),
          timeoutMs,
          controller.signal,
        );
        const rawObj = isObject(raw) ? (isObject(raw.providers) ? raw.providers : raw) : null;
        const rawWb = isObject(rawObj) ? rawObj.wb : null;
        if (rawWb && Array.isArray(rawWb.models)) {
          const replaceWb = typeof rawWb.replaceModels === 'boolean' ? rawWb.replaceModels : true;
          const builtWb = buildProviderFromDiscovered('wb', rawWb, publicCatalog(CATALOG).providers.wb, {
            replaceModels: replaceWb,
            allowedModelIds: allowedWbIds,
          });
          if (builtWb) {
            provider = withCatalogMeta(builtWb, {
              source: replaceWb ? 'live' : 'fallback',
              updatedAt: nowMs(),
              now: nowMs(),
            });
          }
        }
      }
    } catch {
      // Never surface raw upstream/error text from the refresh route.
      discoveryFailed = true;
    }
    if (!provider) {
      const fallbackBase = lastGoodCatalog && isObject(lastGoodCatalog.providers) && isObject(lastGoodCatalog.providers.wb)
        ? structuredClone(lastGoodCatalog.providers.wb)
        : publicCatalog(CATALOG).providers.wb;
      const filteredFallback = filterCatalogWorkbuddy({ providers: { wb: fallbackBase } }, allowedWbIds);
      const wbFallback = filteredFallback ? filteredFallback.providers.wb : fallbackBase;
      const prevMeta = lastGoodCatalogMeta.wb;
      const useLastGood = Boolean(prevMeta && prevMeta.source !== 'static');
      provider = withCatalogMeta(wbFallback, {
        source: useLastGood ? 'last-good' : 'static',
        updatedAt: useLastGood ? (prevMeta.updatedAt ?? null) : null,
        error: discoveryFailed ? 'WorkBuddy catalog discovery failed' : undefined,
        now: nowMs(),
      });
    } else if (!disposed) {
      const baseCatalog = lastGoodCatalog || publicCatalog(CATALOG);
      lastGoodCatalog = {
        ...baseCatalog,
        providers: {
          ...baseCatalog.providers,
          wb: structuredClone(provider),
        },
      };
      lastGoodCatalogMeta = {
        ...lastGoodCatalogMeta,
        ...extractCatalogMeta({ providers: { wb: provider } }),
      };
    }
    return { ok: true, provider: publicCatalog(provider), upstream };
  }

  /**
   * Manual-only authorization: append real upstream WorkBuddy routes that are
   * missing from `@deepseek-ai/dsh-tool-subagent/model-selection-settings`
   * via DSH's configEditor. Never clears the allowlist or touches other rows.
   * Calls are serialized per board so concurrent manual requests cannot race
   * the pre-check against `editRow`, and the reported `added` always reflects
   * what the locked `editRow` callback actually appended.
   */
  let authorizeChain = Promise.resolve();
  function authorizeWorkbuddyModels() {
    const run = authorizeChain.then(runAuthorizeWorkbuddyModels, runAuthorizeWorkbuddyModels);
    authorizeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function runAuthorizeWorkbuddyModels() {
    const editor = typeof configEditor === 'function' ? configEditor() : configEditor;
    if (!editor || typeof editor.editRow !== 'function'
        || (typeof editor.configuration !== 'function' && typeof editor.entries !== 'function')) {
      throw new BoardHttpError(501, 'AUTHORIZE_UNAVAILABLE', 'Configuration editor is unavailable');
    }
    let row = null;
    try {
      row = findModelSelectionConfigRow(editor);
    } catch {
      throw new BoardHttpError(500, 'AUTHORIZE_FAILED', 'Failed to read subagent model selection configuration');
    }
    if (!row) {
      throw new BoardHttpError(501, 'AUTHORIZE_UNAVAILABLE', 'Subagent model selection settings are unavailable');
    }

    let upstreamIds;
    try {
      const llmClient = typeof llm === 'function' ? llm() : llm;
      const listed = await queryLlmProvider(llmClient, 'workbuddy', undefined, timeoutMs, { resolveInfo: false });
      upstreamIds = (listed || []).map((item) => item.id);
    } catch {
      throw new BoardHttpError(500, 'AUTHORIZE_FAILED', 'Failed to read WorkBuddy upstream model catalog');
    }
    if (upstreamIds.length === 0) {
      throw new BoardHttpError(500, 'AUTHORIZE_FAILED', 'Failed to read WorkBuddy upstream model catalog');
    }

    const inherited = isObject(row.inherited) ? row.inherited : {};
    const current = isObject(row.entry?.options?.config) ? row.entry.options.config
      : (isObject(row.override) ? row.override : {});
    const existingRoutes = extractAllowedModelRoutes({ ...inherited, ...current });
    const existingWbIds = new Set(existingRoutes.filter((r) => r.provider === 'workbuddy').map((r) => r.model));
    const missing = upstreamIds.filter((id) => !existingWbIds.has(id));
    if (missing.length === 0) {
      return {
        ok: true,
        added: [],
        upstreamTotal: upstreamIds.length,
        allowedTotal: existingWbIds.size,
        changed: false,
      };
    }

    let addedInWrite = [];
    let allowedWbCount = existingWbIds.size;
    try {
      await editor.editRow(row.entry, (editCurrent, editInherited) => {
        const baseConfig = isObject(editInherited) ? editInherited : {};
        const ownConfig = isObject(editCurrent) ? editCurrent : {};
        const routes = extractAllowedModelRoutes({ ...baseConfig, ...ownConfig });
        const wbIds = new Set(routes.filter((r) => r.provider === 'workbuddy').map((r) => r.model));
        const additions = upstreamIds.filter((id) => !wbIds.has(id))
          .map((model) => ({ provider: 'workbuddy', model }));
        addedInWrite = additions;
        allowedWbCount = wbIds.size + additions.length;
        return {
          ...baseConfig,
          ...ownConfig,
          allowedModels: additions.length > 0 ? [...routes, ...additions] : routes,
        };
      });
    } catch (error) {
      if (isOverriddenConfigError(error)) {
        throw new BoardHttpError(409, 'AUTHORIZE_OVERRIDDEN', 'Subagent model selection settings are overridden by a higher layer');
      }
      throw new BoardHttpError(500, 'AUTHORIZE_FAILED', 'Failed to authorize WorkBuddy models');
    }

    return {
      ok: true,
      added: addedInWrite,
      upstreamTotal: upstreamIds.length,
      allowedTotal: allowedWbCount,
      changed: addedInWrite.length > 0,
    };
  }

  return {
    store,
    quota,
    getState,
    savePrefs,
    syncCatalog,
    dispose,
    refreshQuota,
    refreshWorkbuddyModels,
    authorizeWorkbuddyModels,
    quotaSnapshot,
    promptText: () => {
      let codexActual = null;
      let opencodeActual = null;
      if (saveInFlight) {
        codexActual = saveView && !saveView.codex.error && saveView.codex.model && saveView.codex.effort
          ? { model: saveView.codex.model, effort: saveView.codex.effort }
          : null;
        opencodeActual = saveView && !saveView.opencode.error && saveView.opencode.exists && saveView.opencode.model
          ? { model: saveView.opencode.model }
          : null;
      } else {
        try {
          const c = readCodexConfig({ homeDir });
          codexActual = c.model && c.effort ? { model: c.model, effort: c.effort } : null;
        } catch {
          codexActual = null;
        }
        const oc = readOpencodeSettings({ homeDir });
        opencodeActual = !oc.error && oc.exists && oc.model ? { model: oc.model } : null;
      }
      return buildPreferencePrompt(store.get(), codexActual, opencodeActual);
    },
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function isSameOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function hasLocalHostHeader(req) {
  const host = req.headers && req.headers.host;
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}

function isLocalRequest(req) {
  const remote = req.socket && req.socket.remoteAddress;
  return isLoopbackAddress(remote) && hasLocalHostHeader(req);
}

function rejectNonLocal(req, res) {
  if (isLocalRequest(req)) return false;
  sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_CLIENT', message: 'Only loopback clients are allowed' } });
  return true;
}

async function readJsonBody(req, maxBytes = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let done = false;
    let size = 0;
    const chunks = [];
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        finish(reject, new BoardHttpError(413, 'BODY_TOO_LARGE', 'Request body is too large'));
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (done) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        finish(resolve, {});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!isObject(parsed)) {
          finish(reject, new BoardHttpError(400, 'BAD_REQUEST', 'Request body must be a JSON object'));
          return;
        }
        finish(resolve, parsed);
      } catch {
        finish(reject, new BoardHttpError(400, 'BAD_REQUEST', 'Request body must be valid JSON'));
      }
    });
    req.on('error', (error) => finish(reject, new BoardHttpError(400, 'BAD_REQUEST', safeMessage(error, 'Could not read request body'))));
  });
}

async function resolveCredential(ctx, name) {
  try {
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
    if (!credentials || typeof credentials.resolve !== 'function') return undefined;
    const hit = await credentials.resolve(name);
    if (typeof hit === 'string') return hit || undefined;
    if (hit && typeof hit.value === 'string') return hit.value || undefined;
  } catch {
    // The quota adapter falls back to reading the local credential files.
  }
  return undefined;
}

function withRouteErrors(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      const status = error instanceof BoardHttpError ? error.status : 500;
      const code = error instanceof BoardHttpError ? error.code : 'INTERNAL_ERROR';
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: { code, message: safeMessage(error) } });
      } else if (!res.writableEnded) {
        try { res.end(); } catch { /* connection already gone */ }
      }
    }
  };
}

const CODEX_SUBAGENT_PACKAGE = '@deepseek-ai/dsh-subagent-codex';
const CODEX_SUBAGENT_ENTRY_IDS = new Set(['subagent-codex']);
const AGY_LINK_PACKAGES = ['dsh-agy-link', '@deepseek-ai/dsh-agy-link'];
const AGY_LINK_ENTRY_IDS = new Set(['agy-link']);

function unwrapConfigRef(ref) {
  if (!ref || typeof ref !== 'object') return ref;
  if (typeof ref.getSnapshot === 'function') return ref.getSnapshot();
  if (typeof ref.get === 'function') return ref.get();
  return ref;
}

function extractStringEnv(rawEnv) {
  const resolved = unwrapConfigRef(rawEnv);
  if (!isObject(resolved)) return null;
  const out = {};
  for (const [k, v] of Object.entries(resolved)) {
    if (typeof k === 'string' && k !== '' && typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function extractNonEmptyStringEnv(rawEnv) {
  const parsed = extractStringEnv(rawEnv);
  return parsed && Object.keys(parsed).length > 0 ? parsed : null;
}

function collectSyncedConfigObjects(synced) {
  if (!synced || typeof synced !== 'object') return [];
  const objs = [];
  const push = (obj) => {
    if (isObject(obj)) objs.push(obj);
  };
  push(synced);
  push(synced.value);
  push(synced.config);
  const whole = unwrapConfigRef(synced);
  if (isObject(whole) && whole !== synced) {
    push(whole);
    push(whole.value);
    push(whole.config);
  }
  return objs;
}

function isEntryDisabled(entry) {
  if (!entry || typeof entry !== 'object') return true;
  if (typeof entry.disabled === 'boolean') return entry.disabled;
  if (typeof entry.options?.disabled === 'boolean') return entry.options.disabled;
  return false;
}

function matchesPackageEntry(entry, packageNamesSet, entryIdsSet) {
  if (!entry || isEntryDisabled(entry)) return false;
  const name = typeof entry.options?.name === 'string' ? entry.options.name.trim() : '';
  if (name) return packageNamesSet.has(name);
  const id = typeof entry.options?.id === 'string' ? entry.options.id.trim() : '';
  return Boolean(entryIdsSet && id && entryIdsSet.has(id));
}

/**
 * Locate the single `subagentModelSelection` config row in DSH's configEditor.
 * `configuration()` supplies detached `inherited`/`override` layers; `entries()`
 * is the fallback when only the entry list is exposed.
 */
function findModelSelectionConfigRow(configEditor) {
  if (typeof configEditor.configuration === 'function') {
    const rows = configEditor.configuration();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (isObject(row) && isObject(row.entry) && row.entry.options?.name === SUBAGENT_MODEL_SELECTION_ENTRY_NAME) {
          return row;
        }
      }
    }
  }
  if (typeof configEditor.entries === 'function') {
    const entries = configEditor.entries();
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (isObject(entry) && entry.options?.name === SUBAGENT_MODEL_SELECTION_ENTRY_NAME) {
          return { entry, inherited: {}, override: {} };
        }
      }
    }
  }
  return null;
}

function extractAllowedModelRoutes(config) {
  const raw = isObject(config) ? config.allowedModels : null;
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isObject(item) || typeof item.provider !== 'string' || typeof item.model !== 'string') continue;
    const provider = item.provider.trim();
    const model = item.model.trim();
    if (!provider || !model) continue;
    const key = `${provider}\u0000${model}`;
    // `allowedRoutes()` rejects repeated routes; never persist duplicates.
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, provider, model });
  }
  return out;
}

function isOverriddenConfigError(error) {
  return Boolean(error && typeof error.message === 'string'
    && /overridden by a home patch or command-line overlay/i.test(error.message));
}

function collectEntryConfigs(entry) {
  const out = [];
  const seen = new Set();
  const push = (cfg) => {
    if (isObject(cfg) && !seen.has(cfg)) {
      seen.add(cfg);
      out.push(cfg);
    }
  };
  // In Cordis + cordis-plugin-loader, Fiber#effectiveConfig holds the resolved
  // config (with `!!js` expressions evaluated and schema defaults applied),
  // while Fiber#config / Fiber#rawConfig / Entry#options.config hold raw input.
  push(entry?.fiber?.effectiveConfig);
  push(entry?.fiber?.config);
  push(entry?.fiber?.rawConfig);
  push(entry?.options?.config);
  return out;
}

function resolvePackageConfigCandidates(ctx, packageNames, configServiceOverride, { entryIds } = {}) {
  const candidates = [];
  const names = new Set(Array.isArray(packageNames) ? packageNames : [packageNames]);
  const ids = entryIds instanceof Set
    ? entryIds
    : (Array.isArray(entryIds) ? new Set(entryIds) : null);

  try {
    const configSvc = configServiceOverride !== undefined
      ? configServiceOverride
      : (typeof ctx?.get === 'function' ? ctx.get('config') : undefined);
    if (configSvc && typeof configSvc.resolveConfigByPackage === 'function') {
      for (const pkg of names) {
        const synced = configSvc.resolveConfigByPackage(pkg);
        if (synced && typeof synced === 'object') {
          candidates.push({ kind: 'synced', synced });
        }
      }
    }
  } catch {
    // Fall through to other Host config services.
  }

  try {
    const configEditor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined;
    if (configEditor && typeof configEditor.configuration === 'function') {
      const rows = configEditor.configuration();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const entry = row && row.entry;
          if (!matchesPackageEntry(entry, names, ids)) continue;
          const entryConfigs = collectEntryConfigs(entry);
          candidates.push({
            kind: 'editorRow',
            entryConfig: entryConfigs[0],
            entryConfigs,
            inherited: row.inherited,
            override: row.override,
          });
        }
      }
    }
    if (configEditor && typeof configEditor.entries === 'function') {
      const entries = configEditor.entries();
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (!matchesPackageEntry(entry, names, ids)) continue;
          const entryConfigs = collectEntryConfigs(entry);
          candidates.push({
            kind: 'entry',
            entryConfig: entryConfigs[0],
            entryConfigs,
          });
        }
      }
    }
  } catch {
    // Fall through.
  }

  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : undefined;
    if (loader && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        if (!matchesPackageEntry(entry, names, ids)) continue;
        const entryConfigs = collectEntryConfigs(entry);
        candidates.push({
          kind: 'entry',
          entryConfig: entryConfigs[0],
          entryConfigs,
        });
      }
    }
  } catch {
    // Fall back to profile patch files / process.env / pool.json.
  }

  return candidates;
}

function stripYamlInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function parseYamlPatchScalar(raw) {
  const s = String(raw ?? '').trim();
  if (s === '') return { empty: true };
  if (/^!![a-zA-Z0-9_-]+(?:\s|$)/.test(s)) return { jsExpr: true };
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return { value: s.slice(1, -1).replace(/''/g, "'") };
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1).replace(/\\([\\"/bfnrt])/g, (_m, esc) => {
      switch (esc) {
        case '\\': return '\\';
        case '"': return '"';
        case '/': return '/';
        case 'b': return '\b';
        case 'f': return '\f';
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        default: return esc;
      }
    });
    return { value: inner };
  }
  if (s === '~' || s === 'null') return { empty: true };
  return { value: s };
}

function splitYamlKeyVal(text) {
  const idx = text.indexOf(':');
  if (idx <= 0) return null;
  if (idx + 1 < text.length && !/\s/.test(text[idx + 1])) return null;
  const keyRaw = text.slice(0, idx).trim();
  const parsedKey = parseYamlPatchScalar(keyRaw);
  if (parsedKey.empty || parsedKey.jsExpr || !parsedKey.value) return null;
  return {
    key: parsedKey.value,
    rawVal: text.slice(idx + 1).trim(),
  };
}

function parsePatchEntriesFromYaml(text) {
  const clean = stripAnsiAndBom(String(text || ''));
  const lines = clean.split(/\r?\n/);
  const entries = [];
  let rootDashIndent = null;
  let currentRoot = null;
  let currentItem = null;
  let insertPropIndent = null;
  let insertDashIndent = null;
  let configIndent = null;
  let envIndent = null;

  const finalizeItem = () => {
    if (currentItem) {
      entries.push(currentItem);
      currentItem = null;
    }
    configIndent = null;
    envIndent = null;
  };

  const finalizeRoot = () => {
    finalizeItem();
    currentRoot = null;
    insertPropIndent = null;
    insertDashIndent = null;
  };

  const applyEntryProperty = (item, key, rawVal, propIndent) => {
    if (key === 'id') {
      const p = parseYamlPatchScalar(rawVal);
      if (!p.empty && !p.jsExpr) item.id = p.value;
    } else if (key === 'name') {
      const p = parseYamlPatchScalar(rawVal);
      if (!p.empty && !p.jsExpr) item.name = p.value;
    } else if (key === 'disabled') {
      const p = parseYamlPatchScalar(rawVal);
      if (!p.empty && !p.jsExpr) {
        if (p.value === 'true') item.disabled = true;
        else if (p.value === 'false') item.disabled = false;
      }
    } else if (key === 'config') {
      item.hasConfig = true;
      configIndent = propIndent;
      envIndent = null;
    }
  };

  for (const rawLine of lines) {
    const line = stripYamlInlineComment(rawLine);
    if (line.trim() === '') continue;
    const indentMatch = line.match(/^(\s*)(.*)$/);
    const indent = indentMatch ? indentMatch[1].length : 0;
    const trimmed = indentMatch ? indentMatch[2] : line.trim();

    if (trimmed === '-' || /^-\s+/.test(trimmed)) {
      const afterDash = trimmed === '-' ? '' : trimmed.slice(1).trim();
      if (rootDashIndent === null || indent <= rootDashIndent) {
        if (rootDashIndent === null) rootDashIndent = indent;
        finalizeRoot();
        const kv = splitYamlKeyVal(afterDash);
        if (kv && kv.key === 'insert') {
          currentRoot = { kind: 'insert', dashIndent: indent };
          insertPropIndent = indent + 2;
        } else {
          currentRoot = { kind: 'entry', dashIndent: indent };
          currentItem = {
            id: '',
            name: '',
            disabled: undefined,
            hasConfig: false,
            env: {},
            dashIndent: indent,
            propIndent: null,
          };
          if (kv) {
            currentItem.propIndent = indent + 2;
            applyEntryProperty(currentItem, kv.key, kv.rawVal, indent + 2);
          }
        }
        continue;
      }
      if (currentRoot?.kind === 'insert' && insertPropIndent !== null && indent >= insertPropIndent) {
        if (insertDashIndent === null || indent === insertDashIndent) {
          insertDashIndent = indent;
          finalizeItem();
          currentItem = {
            id: '',
            name: '',
            disabled: undefined,
            hasConfig: false,
            env: {},
            dashIndent: indent,
            propIndent: null,
          };
          const kv = splitYamlKeyVal(afterDash);
          if (kv) {
            currentItem.propIndent = indent + 2;
            applyEntryProperty(currentItem, kv.key, kv.rawVal, indent + 2);
          }
          continue;
        }
      }
    }

    if (currentRoot?.kind === 'insert' && !currentItem) {
      const kv = splitYamlKeyVal(trimmed);
      if (kv && kv.key === 'insert' && indent > currentRoot.dashIndent) {
        insertPropIndent = indent;
      }
      continue;
    }

    if (!currentItem) continue;
    if (indent <= currentItem.dashIndent) {
      finalizeItem();
      continue;
    }
    if (currentItem.propIndent === null) {
      currentItem.propIndent = indent;
    }

    if (envIndent !== null && indent <= envIndent) {
      envIndent = null;
    }
    if (configIndent !== null && indent <= configIndent) {
      configIndent = null;
      envIndent = null;
    }

    const kv = splitYamlKeyVal(trimmed);
    if (!kv) continue;

    if (envIndent !== null && indent > envIndent) {
      const parsedVal = parseYamlPatchScalar(kv.rawVal);
      if (!parsedVal.empty && !parsedVal.jsExpr && typeof parsedVal.value === 'string') {
        currentItem.env[kv.key] = parsedVal.value;
      }
      continue;
    }

    if (configIndent !== null && indent > configIndent) {
      if (kv.key === 'env' && (kv.rawVal === '' || kv.rawVal === '{}')) {
        envIndent = indent;
      }
      continue;
    }

    if (indent === currentItem.propIndent) {
      if (kv.key === 'insert') {
        currentRoot = { kind: 'insert', dashIndent: currentItem.dashIndent };
        insertPropIndent = indent;
        currentItem = null;
        continue;
      }
      applyEntryProperty(currentItem, kv.key, kv.rawVal, indent);
    }
  }

  finalizeRoot();
  return entries;
}

function resolveCodexPatchPaths(ctx, { homeDir, env } = {}) {
  const paths = [];
  const pushUnique = (p) => {
    if (typeof p === 'string' && p.trim() && !paths.includes(p)) {
      paths.push(p);
    }
  };

  let profileContext;
  try {
    profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined;
  } catch {
    profileContext = undefined;
  }

  if (isObject(profileContext)) {
    if (typeof profileContext.patchPath === 'string' && profileContext.patchPath.trim()) {
      pushUnique(profileContext.patchPath);
    } else if (typeof profileContext.dir === 'string' && profileContext.dir.trim()) {
      pushUnique(join(profileContext.dir, 'cordis.patch.yml'));
    }
    if (typeof profileContext.home === 'string' && profileContext.home.trim()) {
      pushUnique(join(profileContext.home, 'cordis.patch.yml'));
    }
    if (Array.isArray(profileContext.overlayPaths)) {
      for (const overlay of profileContext.overlayPaths) {
        pushUnique(overlay);
      }
    }
  } else if (typeof homeDir === 'string' && homeDir.trim()) {
    const profileDir = isObject(env) && typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.trim()
      ? env.DSH_PROFILE_DIR.trim()
      : join(homeDir, '.dsh', 'profiles', 'desktop');
    pushUnique(join(profileDir, 'cordis.patch.yml'));
    pushUnique(join(homeDir, '.dsh', 'cordis.patch.yml'));
  }

  return paths;
}

function resolvePackageEnvFromPatchFiles(patchPaths, packageNames, entryIds) {
  if (!Array.isArray(patchPaths) || patchPaths.length === 0) return undefined;
  const names = new Set(Array.isArray(packageNames) ? packageNames : [packageNames]);
  const ids = entryIds instanceof Set
    ? entryIds
    : (Array.isArray(entryIds) ? new Set(entryIds) : null);

  let resolvedEnv;
  for (const filePath of patchPaths) {
    let text;
    try {
      if (!existsSync(filePath)) continue;
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const items = parsePatchEntriesFromYaml(text);
    for (const item of items) {
      const nameMatch = item.name ? names.has(item.name) : false;
      const idMatch = !item.name && item.id && ids ? ids.has(item.id) : false;
      if (!nameMatch && !idMatch) continue;
      if (item.disabled === true) {
        resolvedEnv = undefined;
        continue;
      }
      if (item.hasConfig) {
        resolvedEnv = Object.keys(item.env).length > 0 ? { ...item.env } : undefined;
      }
    }
  }
  return resolvedEnv && Object.keys(resolvedEnv).length > 0 ? resolvedEnv : undefined;
}

function resolveAgyLinkConfig(ctx, configServiceOverride) {
  const result = { agyBin: '', proxyUrl: '' };
  const applyObj = (raw) => {
    const obj = unwrapConfigRef(raw);
    if (!isObject(obj)) return;
    if (!result.agyBin && typeof obj.agyBin === 'string' && obj.agyBin.trim()) {
      result.agyBin = obj.agyBin.trim();
    }
    if (!result.proxyUrl && typeof obj.proxyUrl === 'string' && obj.proxyUrl.trim()) {
      result.proxyUrl = obj.proxyUrl.trim();
    }
  };

  for (const candidate of resolvePackageConfigCandidates(ctx, AGY_LINK_PACKAGES, configServiceOverride, { entryIds: AGY_LINK_ENTRY_IDS })) {
    if (candidate.kind === 'synced') {
      for (const obj of collectSyncedConfigObjects(candidate.synced)) {
        applyObj(obj);
      }
    } else if (candidate.kind === 'editorRow') {
      for (const cfg of candidate.entryConfigs ?? [candidate.entryConfig]) {
        applyObj(cfg);
      }
      applyObj(candidate.override);
      applyObj(candidate.inherited);
    } else {
      for (const cfg of candidate.entryConfigs ?? [candidate.entryConfig]) {
        applyObj(cfg);
      }
    }
    if (result.agyBin && result.proxyUrl) break;
  }
  return result;
}

function extractEnvFromSyncedConfig(synced) {
  for (const obj of collectSyncedConfigObjects(synced)) {
    const parsed = extractNonEmptyStringEnv(obj.env);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Resolve the Codex subagent environment (e.g. proxy env vars) from DSH's
 * `@deepseek-ai/dsh-subagent-codex` configuration without hardcoding ports.
 *
 * Resolution order:
 * 1. `config.resolveConfigByPackage` (`SyncedConfig` when `env` is present and non-empty)
 * 2. `configEditor.configuration()` / `configEditor.entries()` (`Fiber#effectiveConfig`,
 *    `Fiber#config`/`rawConfig`, `Entry#options.config`, and `inherited`/`override` layers)
 * 3. `loader.entries()` (`Fiber#effectiveConfig`, `Fiber#config`/`rawConfig`, `Entry#options.config`)
 * 4. Profile/home/overlay `cordis.patch.yml` fallback via `profileContext` (or explicit `homeDir`)
 *    when `@deepseek-ai/dsh-subagent-codex` is not mounted in `loader` / `configEditor`.
 */
export function resolveCodexEnv(ctx, configServiceOverride, options = {}) {
  for (const candidate of resolvePackageConfigCandidates(ctx, CODEX_SUBAGENT_PACKAGE, configServiceOverride, { entryIds: CODEX_SUBAGENT_ENTRY_IDS })) {
    if (candidate.kind === 'synced') {
      const env = extractEnvFromSyncedConfig(candidate.synced);
      if (env) return env;
    } else if (candidate.kind === 'editorRow') {
      for (const cfg of candidate.entryConfigs ?? [candidate.entryConfig]) {
        const effectiveEnv = extractNonEmptyStringEnv(cfg?.env);
        if (effectiveEnv) return effectiveEnv;
      }
      const inheritedEnv = extractStringEnv(candidate.inherited?.env) || {};
      const overrideEnv = extractStringEnv(candidate.override?.env) || {};
      const merged = { ...inheritedEnv, ...overrideEnv };
      if (Object.keys(merged).length > 0) {
        return merged;
      }
    } else {
      for (const cfg of candidate.entryConfigs ?? [candidate.entryConfig]) {
        const env = extractNonEmptyStringEnv(cfg?.env);
        if (env) return env;
      }
    }
  }

  const patchPaths = Array.isArray(options?.patchPaths)
    ? options.patchPaths
    : resolveCodexPatchPaths(ctx, options);
  return resolvePackageEnvFromPatchFiles(patchPaths, [CODEX_SUBAGENT_PACKAGE], CODEX_SUBAGENT_ENTRY_IDS);
}

export const inject = ['webServer'];

/**
 * Cordis entry point.
 */
export function apply(ctx, config = {}) {
  const configOverride = config && typeof config === 'object' ? config.config : undefined;
  const configuredHomeDir = config && typeof config === 'object' && typeof config.homeDir === 'string' && config.homeDir
    ? config.homeDir
    : undefined;
  const codexPatchHomeDir = configuredHomeDir ?? homedir();
  const codexBaseEnv = config && typeof config === 'object' && config.quotaOptions && typeof config.quotaOptions === 'object'
    ? config.quotaOptions.env
    : undefined;
  const options = {
    getCredential: (name) => resolveCredential(ctx, name),
    llm: () => (typeof ctx.get === 'function' ? ctx.get('llm') : undefined),
    subagentModelSelection: () => (typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined),
    configEditor: () => (typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined),
    codexEnv: () => resolveCodexEnv(ctx, configOverride, {
      homeDir: codexPatchHomeDir,
      env: codexBaseEnv ?? process.env,
    }),
  };
  // These optional overrides are mainly useful for isolated integration tests;
  // the bundle's cordis.patch.yml passes no config.
  if (config && typeof config === 'object') {
    if (typeof config.homeDir === 'string' && config.homeDir) options.homeDir = config.homeDir;
    if (config.quotaService && typeof config.quotaService === 'object') options.quotaService = config.quotaService;
    if (config.quotaOptions && typeof config.quotaOptions === 'object') options.quotaOptions = config.quotaOptions;
    if (config.codexEnv !== undefined) {
      options.codexEnv = config.codexEnv;
    } else if (config.quotaOptions && typeof config.quotaOptions === 'object' && config.quotaOptions.codexEnv !== undefined) {
      options.codexEnv = config.quotaOptions.codexEnv;
    }
    if (config.runCodexLiveRead !== undefined) options.runCodexLiveRead = config.runCodexLiveRead;
    if (typeof config.discoverCatalog === 'function') options.discoverCatalog = config.discoverCatalog;
    if (config.llm !== undefined) options.llm = config.llm;
    if (config.subagentModelSelection !== undefined) options.subagentModelSelection = config.subagentModelSelection;
    if (config.configEditor !== undefined) options.configEditor = config.configEditor;
    if (config.allowedWorkbuddyModels !== undefined) options.allowedWorkbuddyModels = config.allowedWorkbuddyModels;
    if (Number.isFinite(config.discoveryTimeoutMs) && config.discoveryTimeoutMs > 0) {
      options.discoveryTimeoutMs = config.discoveryTimeoutMs;
    }
    if (config.agyCliEnabled !== undefined) options.agyCliEnabled = Boolean(config.agyCliEnabled);
    if (config.agyEnv !== undefined) options.agyEnv = config.agyEnv;
    if (typeof config.agyBin === 'string' && config.agyBin) options.agyBin = config.agyBin;
    if (config.agyBaseEnv !== undefined) options.agyBaseEnv = config.agyBaseEnv;
    if (typeof config.agyPlatform === 'string' && config.agyPlatform) options.agyPlatform = config.agyPlatform;
    if (config.agySpawnImpl !== undefined) options.agySpawnImpl = config.agySpawnImpl;
    if (config.runAgyModels !== undefined) options.runAgyModels = config.runAgyModels;
    if (Number.isFinite(config.agyModelsCacheTtlMs) && config.agyModelsCacheTtlMs >= 0) {
      options.agyModelsCacheTtlMs = config.agyModelsCacheTtlMs;
    }
    if (Number.isFinite(config.agyModelsRetryCooldownMs) && config.agyModelsRetryCooldownMs >= 0) {
      options.agyModelsRetryCooldownMs = config.agyModelsRetryCooldownMs;
    }
    if (Number.isFinite(config.agyModelsTimeoutMs) && config.agyModelsTimeoutMs > 0) {
      options.agyModelsTimeoutMs = config.agyModelsTimeoutMs;
    }
    if (Number.isFinite(config.agyModelsWaitMs) && config.agyModelsWaitMs >= 0) {
      options.agyModelsWaitMs = config.agyModelsWaitMs;
    }
    if (config.opencodeCatalog !== undefined) options.opencodeCatalog = config.opencodeCatalog;
    if (config.opencodeCliEnabled !== undefined) options.opencodeCliEnabled = Boolean(config.opencodeCliEnabled);
    if (config.runOpencode !== undefined) options.runOpencode = config.runOpencode;
    if (typeof config.opencodeCommand === 'string' && config.opencodeCommand) options.opencodeCommand = config.opencodeCommand;
    if (config.opencodeEnv !== undefined) options.opencodeEnv = config.opencodeEnv;
    if (Number.isFinite(config.opencodeCacheTtlMs) && config.opencodeCacheTtlMs >= 0) {
      options.opencodeCacheTtlMs = config.opencodeCacheTtlMs;
    }
    if (Number.isFinite(config.opencodeTimeoutMs) && config.opencodeTimeoutMs > 0) {
      options.opencodeTimeoutMs = config.opencodeTimeoutMs;
    }
    if (typeof config.opencodePlatform === 'string' && config.opencodePlatform) options.opencodePlatform = config.opencodePlatform;
    if (config.opencodeSpawnImpl !== undefined) options.opencodeSpawnImpl = config.opencodeSpawnImpl;
    if (typeof config.resolveModelInfo === 'function') options.resolveModelInfo = config.resolveModelInfo;
    if (Number.isFinite(config.opencodeModelInfoTimeoutMs) && config.opencodeModelInfoTimeoutMs > 0) {
      options.opencodeModelInfoTimeoutMs = config.opencodeModelInfoTimeoutMs;
    }
    if (typeof config.runWbUpstreamRefresh === 'function') options.runWbUpstreamRefresh = config.runWbUpstreamRefresh;
    if (Number.isFinite(config.wbUpstreamRefreshTimeoutMs) && config.wbUpstreamRefreshTimeoutMs > 0) {
      options.wbUpstreamRefreshTimeoutMs = config.wbUpstreamRefreshTimeoutMs;
    }
    if (typeof config.now === 'function') options.now = config.now;
  }

  const hasTestIsolationOverrides = Boolean(
    config && typeof config === 'object' && (
      config.homeDir !== undefined
      || config.quotaService !== undefined
      || config.llm !== undefined
      || config.discoverCatalog !== undefined
    ),
  );
  if (options.agyCliEnabled === undefined && options.runAgyModels === undefined && options.agySpawnImpl === undefined) {
    options.agyCliEnabled = !hasTestIsolationOverrides;
  }
  if (options.opencodeCliEnabled === undefined && options.opencodeCatalog === undefined && options.runOpencode === undefined) {
    options.opencodeCliEnabled = !hasTestIsolationOverrides;
  }

  options.agyEnvResolver = () => resolveAgyEnvAndBin({
    ctx,
    configService: configOverride,
    homeDir: options.homeDir ?? homedir(),
    baseEnv: options.agyBaseEnv ?? process.env,
    platform: options.agyPlatform ?? process.platform,
    agyEnvOverride: options.agyEnv,
    agyBinOverride: options.agyBin,
  });

  const board = createBoard(options);
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => board.dispose());
    } catch { /* ignore */ }
  }
  // Best-effort non-blocking warmup so systemPrompt reflects live capabilities even before GET /state.
  void board.syncCatalog().catch(() => {});

  // Refresh effective catalog when DSH llm adapters (e.g. dsh-agy-link boot probe or account switch) update.
  if (typeof ctx.on === 'function') {
    try {
      const off = ctx.on('llm/adapters-updated', () => {
        void board.syncCatalog().catch(() => {});
      });
      if (typeof off === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => off);
      }
    } catch {
      // Event subscription is best-effort; GET /state and POST /prefs still query live.
    }
  }

  // Register the dynamic prompt section when the service is present.
  try {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined;
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      ctx.effect(() => systemPrompt.section({
        name: 'subagent-board',
        order: 850,
        text: () => board.promptText(),
      }));
    }
  } catch {
    // The board still works without prompt injection; never break activation.
  }

  const register = (route) => ctx.effect(() => ctx.webServer.register(route));

  register({
    kind: 'exact',
    path: `${BOARD_ROUTE_PREFIX}/state`,
    auth: 'anonymous',
    handler: withRouteErrors(async (req, res) => {
      if (rejectNonLocal(req, res)) return;
      if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET' } });
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const force = url.searchParams.get('refresh') === '1';
      sendJson(res, 200, await board.getState({ force }));
    }),
  });

  register({
    kind: 'exact',
    path: `${BOARD_ROUTE_PREFIX}/prefs`,
    auth: 'anonymous',
    handler: withRouteErrors(async (req, res) => {
      if (rejectNonLocal(req, res)) return;
      if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
      }
      const body = await readJsonBody(req, 32 * 1024);
      if (!Object.hasOwn(body, 'prefs') || !isObject(body.prefs)) {
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PREFS', message: 'Request body must contain a prefs object' } });
      }
      const input = body.prefs;
      for (const id of ['agy', 'codex', 'wb']) {
        const pair = input[id];
        if (!isObject(pair) || typeof pair.model !== 'string' || typeof pair.effort !== 'string') {
          return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PREFS', message: `prefs.${id} must contain string model and effort` } });
        }
      }
      if (Object.hasOwn(input, OPENCODE_PROVIDER_ID)) {
        const pair = input[OPENCODE_PROVIDER_ID];
        if (!isObject(pair) || typeof pair.model !== 'string' || typeof pair.effort !== 'string') {
          return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PREFS', message: `prefs.${OPENCODE_PROVIDER_ID} must contain string model and effort` } });
        }
      }
      const base = Object.hasOwn(body, 'base') ? body.base : undefined;
      if (base !== undefined && !isObject(base)) {
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_BASE', message: 'base must be an object' } });
      }
      let result;
      try {
        result = await board.savePrefs(input, { base });
      } catch (error) {
        if (error instanceof PrefsValidationError) {
          return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PREFS', message: safeMessage(error) } });
        }
        throw error;
      }
      sendJson(res, 200, {
        ok: true,
        prefs: result.prefs,
        codex: result.codex,
        opencode: result.opencode,
        options: result.options,
      });
    }),
  });

  register({
    kind: 'exact',
    path: `${BOARD_ROUTE_PREFIX}/refresh`,
    auth: 'anonymous',
    handler: withRouteErrors(async (req, res) => {
      if (rejectNonLocal(req, res)) return;
      if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
      }
      const body = await readJsonBody(req, 4 * 1024);
      const quota = await board.refreshQuota(body.provider);
      sendJson(res, 200, { ok: true, quota });
    }),
  });

  register({
    kind: 'exact',
    path: `${BOARD_ROUTE_PREFIX}/models/refresh`,
    auth: 'anonymous',
    handler: withRouteErrors(async (req, res) => {
      if (rejectNonLocal(req, res)) return;
      if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
      }
      const body = await readJsonBody(req, 4 * 1024);
      if (body.provider !== 'wb') {
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PROVIDER', message: 'Only provider "wb" is supported' } });
      }
      try {
        sendJson(res, 200, await board.refreshWorkbuddyModels());
      } catch {
        sendJson(res, 500, { ok: false, error: { code: 'WB_MODELS_REFRESH_FAILED', message: 'WorkBuddy model refresh failed' } });
      }
    }),
  });

  register({
    kind: 'exact',
    path: `${BOARD_ROUTE_PREFIX}/models/authorize`,
    auth: 'anonymous',
    handler: withRouteErrors(async (req, res) => {
      if (rejectNonLocal(req, res)) return;
      if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
      }
      const body = await readJsonBody(req, 4 * 1024);
      if (body.provider !== 'wb') {
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PROVIDER', message: 'Only provider "wb" is supported' } });
      }
      try {
        sendJson(res, 200, await board.authorizeWorkbuddyModels());
      } catch (error) {
        if (error instanceof BoardHttpError) throw error;
        sendJson(res, 500, { ok: false, error: { code: 'AUTHORIZE_FAILED', message: 'WorkBuddy model authorization failed' } });
      }
    }),
  });
}

export { PROVIDER_IDS, defaultPrefs };
