import { randomUUID } from 'node:crypto';
import nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { CATALOG, PROVIDER_IDS, defaultEffortForModel, defaultPrefs, effortsForModel } from './catalog.js';

export class PrefsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrefsValidationError';
  }
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function requireObject(value, field) {
  if (!isPlainObject(value)) {
    throw new PrefsValidationError(`${field} must be an object`);
  }
}

export function normalizePrefs(input, catalog = CATALOG) {
  requireObject(input, 'prefs');
  const defaults = defaultPrefs(catalog);
  const result = {};
  for (const id of PROVIDER_IDS) {
    const provider = catalog.providers[id];
    const entry = Object.hasOwn(input, id) ? input[id] : {};
    requireObject(entry, id);
    const fallbackModel = (provider.defaultPrefs && provider.defaultPrefs.model) ?? defaults[id].model;
    const model = Object.hasOwn(entry, 'model') ? entry.model : fallbackModel;
    if (typeof model !== 'string' || !provider.models.some(item => item.id === model)) {
      throw new PrefsValidationError(`${id}.model must be a supported model ID`);
    }
    const allowedEfforts = effortsForModel(id, model, catalog);
    const modelEntry = provider.models.find(item => item.id === model);
    if (allowedEfforts.length === 0 && id === 'opencode') {
      const fallbackEffort = (modelEntry && typeof modelEntry.defaultEffort === 'string' && modelEntry.defaultEffort)
        || (provider.defaultPrefs && typeof provider.defaultPrefs.effort === 'string' && provider.defaultPrefs.effort)
        || 'default';
      const effort = Object.hasOwn(entry, 'effort') ? entry.effort : fallbackEffort;
      if (typeof effort !== 'string' || (effort !== '' && effort !== 'default' && effort !== fallbackEffort)) {
        throw new PrefsValidationError(`${id}.effort must be a supported effort level`);
      }
      result[id] = { model, effort: effort || fallbackEffort };
      continue;
    }
    const effort = Object.hasOwn(entry, 'effort')
      ? entry.effort
      : defaultEffortForModel(id, model, catalog);
    if (typeof effort !== 'string' || !allowedEfforts.includes(effort)) {
      if (modelEntry && Array.isArray(modelEntry.efforts) && modelEntry.efforts.length > 0) {
        throw new PrefsValidationError(
          `${id}.effort must be a supported effort level for model ${model} (allowed: ${allowedEfforts.join(', ')})`
        );
      }
      throw new PrefsValidationError(`${id}.effort must be a supported effort level`);
    }
    result[id] = { model, effort };
  }
  return result;
}

function migrateLegacyPrefs(raw, catalog) {
  if (!isPlainObject(raw)) return false;
  let migrated = false;

  // Legacy stored value: `minimal` is no longer offered for Codex models.
  // Migrate only this known case on load; HTTP validation stays strict.
  if (Object.hasOwn(raw, 'codex') && isPlainObject(raw.codex) && raw.codex.effort === 'minimal') {
    raw.codex = { ...raw.codex, effort: 'low' };
    migrated = true;
  }

  // Legacy 3-provider prefs.json (agy/codex/wb only): fill default opencode
  // entry on load while preserving all existing provider selections.
  const hasLegacyProvider =
    Object.hasOwn(raw, 'agy') || Object.hasOwn(raw, 'codex') || Object.hasOwn(raw, 'wb');
  if (hasLegacyProvider && !Object.hasOwn(raw, 'opencode') && catalog && catalog.providers && catalog.providers.opencode) {
    const ocDefaults = defaultPrefs(catalog).opencode;
    if (ocDefaults && typeof ocDefaults.model === 'string') {
      raw.opencode = {
        model: ocDefaults.model,
        effort: typeof ocDefaults.effort === 'string' && ocDefaults.effort ? ocDefaults.effort : 'default',
      };
      migrated = true;
    }
  }

  // Model-level effort narrowing (e.g. wb hy4flash only supports `high`):
  // if model is valid and defines model-level efforts, migrate outdated effort strings
  // to the model's default effort while preserving other providers.
  for (const id of PROVIDER_IDS) {
    if (!Object.hasOwn(raw, id) || !isPlainObject(raw[id])) continue;
    const entry = raw[id];
    const provider = catalog && catalog.providers ? catalog.providers[id] : null;
    if (!provider) continue;
    const model = Object.hasOwn(entry, 'model') ? entry.model : provider.defaultPrefs.model;
    if (typeof model !== 'string') continue;
    const modelEntry = Array.isArray(provider.models)
      ? provider.models.find(item => item && item.id === model)
      : null;
    if (!modelEntry || !Array.isArray(modelEntry.efforts) || modelEntry.efforts.length === 0) continue;
    if (!Object.hasOwn(entry, 'effort') || typeof entry.effort !== 'string') continue;
    if (!modelEntry.efforts.includes(entry.effort)) {
      const fallbackEffort = defaultEffortForModel(id, model, catalog);
      if (typeof fallbackEffort === 'string' && modelEntry.efforts.includes(fallbackEffort)) {
        raw[id] = { ...entry, effort: fallbackEffort };
        migrated = true;
      }
    }
  }

  return migrated;
}

export function createPrefsStore({ homeDir = homedir(), catalog = CATALOG, fs = nodeFs } = {}) {
  const filePath = resolve(homeDir, '.dsh', 'subagent-board', 'prefs.json');
  let current;
  let fellBackOnLoad = false;

  function writePrefsFile(prefs) {
    fs.mkdirSync(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(prefs, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, filePath);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  }

  function load(activeCatalog = catalog) {
    fellBackOnLoad = false;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const migrated = migrateLegacyPrefs(raw, activeCatalog);
      current = normalizePrefs(raw, activeCatalog);
      if (migrated) {
        try {
          writePrefsFile(current);
        } catch {
          // Best-effort persist on load; keep migrated in-memory prefs if disk is read-only.
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError) &&
          !(error instanceof PrefsValidationError)) throw error;
      if (error instanceof PrefsValidationError) {
        fellBackOnLoad = true;
      }
      current = activeCatalog === CATALOG ? defaultPrefs() : normalizePrefs({}, activeCatalog);
    }
    return structuredClone(current);
  }

  function save(next, activeCatalog = catalog) {
    const prefs = normalizePrefs(next, activeCatalog);
    writePrefsFile(prefs);
    current = prefs;
    fellBackOnLoad = false;
    return structuredClone(current);
  }

  /**
   * Reconcile in-memory/stored prefs against a newly discovered live catalog.
   * Only providers whose current model or effort is invalid under `activeCatalog`
   * are migrated (e.g. wb hy4flash effort 'max' -> 'high'); valid providers are kept.
   */
  function reconcile(activeCatalog = catalog) {
    if (!current) load(activeCatalog);
    let source = current;
    let forceChanged = false;
    if (fellBackOnLoad) {
      fellBackOnLoad = false;
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const migrated = migrateLegacyPrefs(raw, activeCatalog);
        try {
          current = normalizePrefs(raw, activeCatalog);
          if (migrated) {
            try {
              writePrefsFile(current);
            } catch {
              // Best-effort persist on live migration; keep migrated in-memory prefs if disk is read-only.
            }
          }
          return { changed: migrated, prefs: structuredClone(current) };
        } catch (error) {
          if (error instanceof PrefsValidationError && isPlainObject(raw)) {
            // Disk prefs contain e.g. a disallowed/removed model for one provider;
            // migrate only the invalid provider(s) below while preserving valid ones.
            source = raw;
            forceChanged = true;
          }
        }
      } catch {
        // Disk prefs are unreadable or malformed JSON; keep fallback defaults without rewriting.
      }
    }
    const defaults = defaultPrefs(activeCatalog);
    const next = {};
    let changed = false;
    for (const id of PROVIDER_IDS) {
      const provider = activeCatalog && activeCatalog.providers ? activeCatalog.providers[id] : null;
      const models = provider && Array.isArray(provider.models) ? provider.models : [];
      const curEntry = source && source[id];
      if (isPlainObject(curEntry) && typeof curEntry.model === 'string' && models.some(item => item && item.id === curEntry.model)) {
        const allowed = effortsForModel(id, curEntry.model, activeCatalog);
        if (allowed.length === 0 && id === 'opencode') {
          const modelEntry = models.find(item => item && item.id === curEntry.model);
          const fallbackEffort = (modelEntry && typeof modelEntry.defaultEffort === 'string' && modelEntry.defaultEffort)
            || (provider.defaultPrefs && typeof provider.defaultPrefs.effort === 'string' && provider.defaultPrefs.effort)
            || 'default';
          if (typeof curEntry.effort === 'string' && (curEntry.effort === 'default' || curEntry.effort === fallbackEffort)) {
            next[id] = { model: curEntry.model, effort: curEntry.effort };
          } else {
            next[id] = { model: curEntry.model, effort: fallbackEffort };
            changed = true;
          }
        } else if (typeof curEntry.effort === 'string' && allowed.includes(curEntry.effort)) {
          next[id] = { model: curEntry.model, effort: curEntry.effort };
        } else {
          const fallbackEffort = defaultEffortForModel(id, curEntry.model, activeCatalog);
          if (typeof fallbackEffort === 'string' && allowed.includes(fallbackEffort)) {
            next[id] = { model: curEntry.model, effort: fallbackEffort };
          } else {
            next[id] = { ...defaults[id] };
          }
          changed = true;
        }
      } else {
        next[id] = { ...defaults[id] };
        changed = true;
      }
    }
    if (!changed && !forceChanged) return { changed: false, prefs: structuredClone(current) };
    const normalized = normalizePrefs(next, activeCatalog);
    current = normalized;
    try {
      writePrefsFile(current);
    } catch {
      // Best-effort persist on live migration; keep migrated in-memory prefs if disk is read-only.
    }
    return { changed: true, prefs: structuredClone(current) };
  }

  return { filePath, load, save, reconcile, get: () => current ? structuredClone(current) : load() };
}
