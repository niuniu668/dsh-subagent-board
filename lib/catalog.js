/**
 * Static model / effort catalog exposed to the Subagent Board client.
 *
 * Model ids are exactly what the corresponding delegation tool expects:
 *  - agy:  agy_ask({ model, effort })
 *  - wb:   subagent({ provider: 'workbuddy', model, reasoning_effort })  (no provider prefix)
 *  - codex: written verbatim to ~/.codex/config.toml (model + model_reasoning_effort)
 */
export const PROVIDER_ORDER = ['agy', 'codex', 'wb'];

export const CATALOG = Object.freeze({
  providers: Object.freeze({
    agy: Object.freeze({
      label: 'agy',
      models: Object.freeze([
        { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen' },
        { id: 'gemini-4-neon', label: 'Gemini Neon' },
        { id: 'gemini-4-carbon', label: 'Gemini Carbon' },
        {
          id: 'gemini-helium',
          label: 'Gemini Helium',
          efforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
          defaultEffort: 'high',
        },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
        { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
        { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      ]),
      efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
      defaultPrefs: Object.freeze({ model: 'gemini-4-hydrogen', effort: 'high' }),
      noteKey: 'note.agy',
    }),
    codex: Object.freeze({
      label: 'codex',
      models: Object.freeze([
        { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
        { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
        { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
        { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
        { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
      ]),
      efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
      defaultPrefs: Object.freeze({ model: 'gpt-6.3-astra', effort: 'high' }),
      noteKey: 'note.codex',
    }),
    wb: Object.freeze({
      label: 'wb',
      models: Object.freeze([
        { id: 'hy4std', label: 'Hy4 · x0.29' },
        { id: 'hy4flash', label: 'Hy4 Flash · x0.03' },
        { id: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash · x0.11' },
        { id: 'minimax-m4', label: 'MiniMax-M4 · x0.35' },
        { id: 'minimax-m4-highspeed', label: 'MiniMax-M4-Highspeed · x0.70' },
        { id: 'glm-5.4', label: 'GLM-5.4 · x0.69' },
        { id: 'glm-5.3', label: 'GLM-5.3 · x0.69' },
        { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash · x0.08' },
        { id: 'glm-5.2', label: 'GLM-5.2 · x0.79' },
        { id: 'space-bunny', label: 'Space-Bunny · x0.08' },
        { id: 'minimax-m3.1-flash', label: 'MiniMax-M3.1-Flash · x0.08' },
        { id: 'kimi-k3.1-pro', label: 'Kimi-K3.1-Pro · x0.97' },
        { id: 'kimi-k3-1', label: 'Kimi-K3 · x1.62' },
        { id: 'kimi-k2.8-preview', label: 'Kimi-K2.8-Preview · x0.77' },
        { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro · x0.51' },
        { id: 'step-5', label: 'Step-5 · x0.33' },
        { id: 'mimo-v2.6-pro', label: 'Xiaomi MiMo-V2.6-Pro · x0.13' },
      ]),
      efforts: Object.freeze(['low', 'high', 'max']),
      defaultPrefs: Object.freeze({ model: 'deepseek-v4.1-flash', effort: 'low' }),
      noteKey: 'note.wb',
    }),
  }),
});

export const PROVIDER_IDS = Object.freeze(PROVIDER_ORDER);

/** Plain, JSON-serializable copy for the browser. */
export function publicCatalog(catalog = CATALOG) {
  return JSON.parse(JSON.stringify(catalog));
}

/** Return allowed effort levels for a provider/model pair, falling back to provider efforts. */
export function effortsForModel(providerId, modelId, catalog = CATALOG) {
  const provider = catalog && catalog.providers ? catalog.providers[providerId] : null;
  if (!provider) return [];
  const model = typeof modelId === 'string' && Array.isArray(provider.models)
    ? provider.models.find(item => item && item.id === modelId)
    : null;
  if (model && Array.isArray(model.efforts) && model.efforts.length > 0) {
    return model.efforts;
  }
  return Array.isArray(provider.efforts) ? provider.efforts : [];
}

/** Return the default/fallback effort for a provider/model pair. */
export function defaultEffortForModel(providerId, modelId, catalog = CATALOG) {
  const provider = catalog && catalog.providers ? catalog.providers[providerId] : null;
  if (!provider) return undefined;
  const allowed = effortsForModel(providerId, modelId, catalog);
  const model = typeof modelId === 'string' && Array.isArray(provider.models)
    ? provider.models.find(item => item && item.id === modelId)
    : null;
  if (model && typeof model.defaultEffort === 'string' && allowed.includes(model.defaultEffort)) {
    return model.defaultEffort;
  }
  const providerDefault = provider.defaultPrefs && provider.defaultPrefs.effort;
  if (typeof providerDefault === 'string' && allowed.includes(providerDefault)) {
    return providerDefault;
  }
  return allowed[0];
}

/** Return default prefs for all providers in a catalog. */
export function defaultPrefs(catalog = CATALOG) {
  const out = {};
  for (const id of PROVIDER_ORDER) {
    const provider = catalog && catalog.providers ? catalog.providers[id] : null;
    const models = provider && Array.isArray(provider.models) ? provider.models : [];
    const configuredModel = provider && provider.defaultPrefs && typeof provider.defaultPrefs.model === 'string'
      ? provider.defaultPrefs.model
      : undefined;
    const model = configuredModel && models.some(item => item && item.id === configuredModel)
      ? configuredModel
      : (models[0] && models[0].id);
    const effort = defaultEffortForModel(id, model, catalog);
    out[id] = { model, effort };
  }
  return out;
}
