/**
 * Subagent board — Host half.
 *
 * Owns the preference store, the four quota adapters' HTTP surface, and the
 * dynamic system-prompt section that tells the model which model/effort to use
 * when delegating to agy or WorkBuddy. Codex preferences are written to the
 * top-level model / model_reasoning_effort keys of ~/.codex/config.toml.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { CATALOG, PROVIDER_IDS, defaultEffortForModel, defaultPrefs, effortsForModel, publicCatalog } from './lib/catalog.js';
import { createPrefsStore, normalizePrefs, PrefsValidationError } from './lib/prefs.js';
import { readCodexConfig, updateCodexConfig } from './lib/codex-config.js';
import { createQuotaService, QUOTA_PROVIDER_IDS } from './lib/quotas.js';

export const PACKAGE_NAME = '@local/dsh-subagent-board';
export const PACKAGE_VERSION = '0.1.0';
export const BOARD_ROUTE_PREFIX = '/plugins/subagent-board';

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
export function buildPreferencePrompt(prefs, codexActual = prefs.codex) {
  const codexLine = codexActual && typeof codexActual.model === 'string' && typeof codexActual.effort === 'string'
    ? `- Codex: model=${JSON.stringify(codexActual.model)} and reasoning_effort=${JSON.stringify(codexActual.effort)} are written to the top-level keys of ~/.codex/config.toml; the next Codex subagent launch reads those values.`
    : '- Codex: settings live in the top-level model and model_reasoning_effort keys of ~/.codex/config.toml, but the current values could not be read.';
  return [
    'Subagent Board preferences (persisted by the user; use these when delegating unless the current user request explicitly overrides them):',
    `- Antigravity (agy): when calling the agy_ask tool, pass model=${JSON.stringify(prefs.agy.model)} and effort=${JSON.stringify(prefs.agy.effort)}.`,
    `- WorkBuddy (wb): when calling the subagent tool with provider "workbuddy", pass model=${JSON.stringify(prefs.wb.model)} and reasoning_effort=${JSON.stringify(prefs.wb.effort)}. Do not prepend "workbuddy/" to the model id.`,
    codexLine,
    'If a delegation tool rejects the preferred value, report that limitation instead of silently using a different model.',
  ].join('\n');
}

function initialPrefs(store, homeDir) {
  // First activation: mirror the current top-level Codex model/effort so the
  // panel opens on the values that are actually in effect.
  try {
    if (existsSync(store.filePath)) return;
    const current = store.get();
    const config = readCodexConfig({ homeDir });
    if (modelInCatalog('codex', config.model) && effortInCatalog('codex', config.effort)) {
      store.save({ ...current, codex: { model: config.model, effort: config.effort } });
    }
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
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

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
      if (typeof timer.unref === 'function') timer.unref();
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

async function queryLlmProvider(llmClient, llmProviderId, signal, timeoutMs, { allowedModelIds = null } = {}) {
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

  if (typeof llmClient.resolveModelInfo !== 'function') {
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
      queryLlmProvider(llmClient, 'workbuddy', signal, timeoutMs, {
        allowedModelIds: allowedWorkbuddyIds,
      }).then((models) =>
        models ? ['wb', { models, replaceModels: true }] : null,
      ),
    );
  }

  const agyProviderId = registeredSet
    ? (registeredSet.has('agy') ? 'agy' : registeredSet.has('antigravity') ? 'antigravity' : null)
    : 'agy';
  if (agyProviderId) {
    tasks.push(
      queryLlmProvider(llmClient, agyProviderId, signal, timeoutMs).then((models) =>
        models ? ['agy', { models, replaceModels: false, appendExtra: agyProviderId === 'agy' }] : null,
      ),
    );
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

/**
 * Pure-ish controller shared by the Host routes and integration tests.
 * All filesystem work is under the supplied homeDir.
 */
export function createBoard({
  homeDir = homedir(),
  quotaService,
  quotaOptions = {},
  getCredential,
  discoverCatalog,
  llm,
  subagentModelSelection,
  allowedWorkbuddyModels,
  discoveryTimeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
} = {}) {
  const store = createPrefsStore({ homeDir });
  store.load();
  initialPrefs(store, homeDir);

  const timeoutMs = Number.isFinite(discoveryTimeoutMs) && discoveryTimeoutMs > 0
    ? discoveryTimeoutMs
    : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const discoverFn = typeof discoverCatalog === 'function'
    ? discoverCatalog
    : (llm ? ({ signal, timeoutMs: budgetMs, allowedWorkbuddyIds }) => discoverFromLlm(llm, {
      signal,
      timeoutMs: budgetMs,
      allowedWorkbuddyIds,
    }) : null);

  let lastGoodCatalog = null;
  let inFlightDiscovery = null;
  let disposed = false;

  async function resolveEffectiveCatalog() {
    if (disposed) {
      return publicCatalog(CATALOG);
    }
    if (!discoverFn) {
      if (allowedWorkbuddyModels === undefined && subagentModelSelection === undefined) {
        return publicCatalog(CATALOG);
      }
      const allowedWbIds = await resolveAllowedWorkbuddyIds({
        allowedWorkbuddyModels,
        subagentModelSelection,
        timeoutMs,
      });
      return resolveFallbackCatalog(null, allowedWbIds);
    }
    if (inFlightDiscovery) {
      return inFlightDiscovery;
    }
    const task = (async () => {
      const controller = new AbortController();
      const allowedWbIds = await resolveAllowedWorkbuddyIds({
        allowedWorkbuddyModels,
        subagentModelSelection,
        timeoutMs,
        signal: controller.signal,
      });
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
          return resolveFallbackCatalog(lastGoodCatalog, allowedWbIds);
        }
        const { catalog, hasLiveData } = normalizeDiscoveredCatalog(raw, CATALOG, {
          allowedWorkbuddyIds: allowedWbIds,
        });
        if (hasLiveData) {
          const filteredCatalog = filterCatalogWorkbuddy(catalog, allowedWbIds) || catalog;
          lastGoodCatalog = structuredClone(filteredCatalog);
          return filteredCatalog;
        }
      } catch {
        if (!controller.signal.aborted) {
          try { controller.abort(); } catch { /* ignore */ }
        }
        // Fall back to last-good live catalog or static catalog below.
      }
      return resolveFallbackCatalog(lastGoodCatalog, allowedWbIds);
    })();

    const run = task.finally(() => {
      if (inFlightDiscovery === run) inFlightDiscovery = null;
    });
    inFlightDiscovery = run;
    return run;
  }

  const quota = quotaService ?? createQuotaService({
    homeDir,
    getCredential: getCredential ?? (async () => undefined),
    ...quotaOptions,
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

  // While a save/compensation is in flight, readers keep seeing the pre-save
  // committed view rather than a TOML value that may still be rolled back.
  function codexView() {
    return saveInFlight && saveView ? { ...saveView } : readCodexView();
  }

  async function getState({ force = false } = {}) {
    const [snapshot, catalog] = await Promise.all([
      quotaSnapshot({ force }),
      resolveEffectiveCatalog(),
    ]);
    const { prefs } = store.reconcile(catalog);
    return {
      ok: true,
      prefs,
      options: publicCatalog(catalog),
      quota: snapshot,
      codex: codexView(),
      meta: { name: PACKAGE_NAME, version: PACKAGE_VERSION, now: new Date().toISOString() },
    };
  }

  // Serialize the whole save operation (baseline check, Codex update, prefs
  // commit, compensation). Overlapping UI saves must not interleave.
  let saveChain = Promise.resolve();
  function savePrefs(input, options = {}) {
    const task = saveChain.then(async () => {
      saveInFlight = true;
      saveView = readCodexView();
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
    // Throws PrefsValidationError (mapped to 400 by the route).
    const next = normalizePrefs(input, catalog);

    let config;
    try {
      config = readCodexConfig({ homeDir });
    } catch (error) {
      throw new BoardHttpError(500, 'CODEX_CONFIG_UNREADABLE', `Could not read Codex config safely: ${safeMessage(error)}`);
    }
    const diskCodex = { model: config.model, effort: config.effort };
    const current = store.get();
    const baseObject = base === undefined || base === null ? null : base;
    if (baseObject !== null && !isObject(baseObject)) {
      throw new BoardHttpError(400, 'INVALID_BASE', 'base must be an object');
    }
    if (baseObject !== null) {
      for (const id of PROVIDER_IDS) {
        if (!Object.hasOwn(baseObject, id)) {
          throw new BoardHttpError(400, 'INVALID_BASE', `base.${id} is required when base is supplied`);
        }
      }
    }

    const final = {
      agy: { ...next.agy },
      codex: { ...next.codex },
      wb: { ...next.wb },
    };

    // Rebase untouched providers onto the current saved values; reject edits
    // made against a baseline that has since moved in another session.
    for (const id of ['agy', 'wb']) {
      if (!baseObject) continue;
      const basePair = pairFromBase(baseObject[id], id);
      if (!samePair(basePair, current[id])) {
        if (samePair(next[id], basePair)) {
          final[id] = { ...current[id] };
        } else {
          throw new BoardHttpError(409, 'PREFS_CONFLICT', `${id} preferences changed elsewhere; reload and try again`);
        }
      }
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

    if (prefsChanged) {
      try {
        store.save(finalNormalized, catalog);
      } catch (error) {
        if (writesCodex && codexApplied && codexApplied.changed) {
          let rollbackOk = false;
          // Restore the actual pre-write disk pair, not the possibly different
          // value in the normalized prefs store (which may lag disk drift).
          if (typeof diskCodex.model === 'string' && typeof diskCodex.effort === 'string') {
            try {
              await updateCodexConfig({
                homeDir,
                model: diskCodex.model,
                effort: diskCodex.effort,
                expected: { model: finalNormalized.codex.model, effort: finalNormalized.codex.effort },
              });
              rollbackOk = true;
            } catch {
              rollbackOk = false;
            }
          }
          if (!rollbackOk) {
            const detail = codexApplied.backupPath
              ? `restore backup ${codexApplied.backupPath} if needed`
              : 'no Codex config file existed before the save and the new values could not be rolled back';
            throw new BoardHttpError(500, 'CODEX_CONFIG_ROLLBACK_FAILED', `Preferences could not be saved after Codex config changed; ${detail}`);
          }
        }
        throw new BoardHttpError(500, 'PREFS_SAVE_FAILED', `Could not save preferences: ${safeMessage(error)}`);
      }
    }

    const view = readCodexView();
    return {
      prefs: store.get(),
      options: publicCatalog(catalog),
      codex: {
        ...view,
        changed: Boolean(codexApplied && codexApplied.changed),
        backupCreated: Boolean(codexApplied && codexApplied.backupPath),
        backupPath: codexApplied && codexApplied.backupPath ? codexApplied.backupPath : null,
      },
    };
  }

  async function syncCatalog() {
    const catalog = await resolveEffectiveCatalog();
    if (!disposed) {
      store.reconcile(catalog);
    }
    return publicCatalog(catalog);
  }

  function dispose() {
    disposed = true;
  }

  async function refreshQuota(provider) {
    if (provider !== undefined && provider !== null) {
      if (typeof provider !== 'string' || !QUOTA_PROVIDER_IDS.includes(provider)) {
        throw new BoardHttpError(400, 'INVALID_PROVIDER', 'Unknown quota provider');
      }
    }
    return quota.refresh(provider === undefined || provider === null ? {} : { provider });
  }

  return {
    store,
    quota,
    getState,
    savePrefs,
    syncCatalog,
    dispose,
    refreshQuota,
    quotaSnapshot,
    promptText: () => {
      let actual = null;
      if (saveInFlight) {
        actual = saveView && !saveView.error && saveView.model && saveView.effort
          ? { model: saveView.model, effort: saveView.effort }
          : null;
      } else {
        try {
          const c = readCodexConfig({ homeDir });
          actual = c.model && c.effort ? { model: c.model, effort: c.effort } : null;
        } catch {
          actual = null;
        }
      }
      return buildPreferencePrompt(store.get(), actual);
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

export const inject = ['webServer'];

/**
 * Cordis entry point.
 */
export function apply(ctx, config = {}) {
  const options = {
    getCredential: (name) => resolveCredential(ctx, name),
    llm: () => (typeof ctx.get === 'function' ? ctx.get('llm') : undefined),
    subagentModelSelection: () => (typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined),
  };
  // These optional overrides are mainly useful for isolated integration tests;
  // the bundle's cordis.patch.yml passes no config.
  if (config && typeof config === 'object') {
    if (typeof config.homeDir === 'string' && config.homeDir) options.homeDir = config.homeDir;
    if (config.quotaService && typeof config.quotaService === 'object') options.quotaService = config.quotaService;
    if (config.quotaOptions && typeof config.quotaOptions === 'object') options.quotaOptions = config.quotaOptions;
    if (typeof config.discoverCatalog === 'function') options.discoverCatalog = config.discoverCatalog;
    if (config.llm !== undefined) options.llm = config.llm;
    if (config.subagentModelSelection !== undefined) options.subagentModelSelection = config.subagentModelSelection;
    if (config.allowedWorkbuddyModels !== undefined) options.allowedWorkbuddyModels = config.allowedWorkbuddyModels;
    if (Number.isFinite(config.discoveryTimeoutMs) && config.discoveryTimeoutMs > 0) {
      options.discoveryTimeoutMs = config.discoveryTimeoutMs;
    }
  }
  const board = createBoard(options);
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => board.dispose());
    } catch { /* ignore */ }
  }
  // Best-effort non-blocking warmup so systemPrompt reflects live capabilities even before GET /state.
  void board.syncCatalog().catch(() => {});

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
      for (const id of PROVIDER_IDS) {
        const pair = input[id];
        if (!isObject(pair) || typeof pair.model !== 'string' || typeof pair.effort !== 'string') {
          return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PREFS', message: `prefs.${id} must contain string model and effort` } });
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
}

export { PROVIDER_IDS, defaultPrefs };
