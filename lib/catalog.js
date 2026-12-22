/**
 * Static model / effort catalog exposed to the Subagent Board client.
 *
 * Model ids are exactly what the corresponding delegation tool expects:
 *  - agy:  agy_ask({ model, effort })
 *  - wb:   subagent({ provider: 'workbuddy', model, reasoning_effort })  (no provider prefix)
 *  - codex: written verbatim to ~/.codex/config.toml (model + model_reasoning_effort)
 *  - opencode: discovered dynamically from `opencode models` CLI via lib/opencode.js
 */
export const PROVIDER_ORDER = ['agy', 'codex', 'wb', 'opencode'];

/**
 * Official OpenCode Console model docs (https://opencode.ai/docs/zen/ redirects here).
 * models.dev/api.json does NOT include hosting, region, retention, or training fields.
 */
export const OPENCODE_DOCS_URL = 'https://opencode.ai/docs/console/models/';
export const OPENCODE_PRIVACY_URL = 'https://opencode.ai/docs/console/models/#privacy';
export const OPENCODE_META_CHECKED_AT = '2026-12-21';

export const OPENCODE_REGION_VALUES = Object.freeze(['direct', 'overseas', 'restricted', 'unknown']);
export const OPENCODE_DATA_POLICY_VALUES = Object.freeze([
  'no-train-zdr',
  'no-train-retained',
  'feedback',
  'may-train',
  'unknown',
]);

/**
 * Curated per-model region & data-policy metadata for OpenCode free models.
 * `contextWindow` is a static fallback verified from
 * `opencode models opencode --verbose` (2026-12-22); live CLI metadata wins.
 *
 * Only verified facts are recorded here; dynamic models absent from this table
 * default to `{ region: 'unknown', dataPolicy: 'unknown', metaSource: OPENCODE_DOCS_URL }`.
 *
 * Sources (verified 2026-12-21):
 * - Official Console docs (redirect target of opencode.ai/docs/zen/):
 *   "All our models are hosted in the US and EU. Our providers follow a zero-retention
 *    policy and do not use your data for model training, with the following exceptions:"
 * - Session e3c07ee1-0f75-4860-8e92-e9016beeb9b1 CLI/API tests (mainland China direct vs proxy).
 *
 * To update: edit entries below after re-checking OPENCODE_PRIVACY_URL and re-testing CLI reachability.
 */
export const OPENCODE_MODEL_META = Object.freeze({
  'opencode/subq-savant-1.4-free': Object.freeze({
    contextWindow: 4194304,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'no-train-retained',
    dataNote: 'Official: "Not used for model training, but requests are retained and may be reviewed by the provider to detect misuse."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/big-pickle': Object.freeze({
    contextWindow: 200000,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'may-train',
    dataNote: 'Official: "During its free period, collected data may be used to improve the model."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/deepseek-v4.1-flash-free': Object.freeze({
    contextWindow: 200000,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'no-train-zdr',
    dataNote: 'Official (DeepSeek V4.1 Flash 1214 Free): "Its provider follows a zero-retention policy and does not use your data for model training."',
    metaSource: OPENCODE_DOCS_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/flint-v1.1-free': Object.freeze({
    contextWindow: 262144,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'may-train',
    dataNote: 'Official: "During its free period, collected data may be used to improve the model. Data is retained for 30 days."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/hy4-flash-free': Object.freeze({
    contextWindow: 1048576,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'no-train-zdr',
    dataNote: 'Official: "Its provider follows a zero-retention policy and does not use your data for model training."',
    metaSource: OPENCODE_DOCS_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/iceman-free': Object.freeze({
    contextWindow: 262144,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'may-train',
    dataNote: 'Official: "During its free period, collected data is retained and used to improve the model."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/mimo-v2.6-flash-free': Object.freeze({
    contextWindow: 200000,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'feedback',
    dataNote: 'Official Free models section: "The team is using this time to collect feedback." Not listed separately in Privacy exceptions; confirm retention/training terms before sending sensitive data.',
    metaSource: OPENCODE_DOCS_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/muse-ember-1.1-free': Object.freeze({
    contextWindow: 1048576,
    region: 'overseas',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU; official: "only available in certain regions". Mainland direct returned "not available in your country"; works via proxy (2026-12-21 CLI test).',
    dataPolicy: 'no-train-retained',
    dataNote: 'Official: "Not used for model training. Data is retained for 30 days."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/nemotron-3.5-lightning-free': Object.freeze({
    contextWindow: 262144,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'may-train',
    dataNote: 'Official (NVIDIA free endpoints): "Trial use only — do not submit personal or confidential data. Your use is logged for security purposes and to improve NVIDIA products and services."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/nemotron-3.5-super-vl-free': Object.freeze({
    contextWindow: 1048576,
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK (2026-12-21 test).',
    dataPolicy: 'may-train',
    dataNote: 'Official (NVIDIA free endpoints): "Trial use only — do not submit personal or confidential data. Your use is logged for security purposes and to improve NVIDIA products and services."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  // Deprecated/removed models retained for metadata lookup if an older CLI cache still lists them.
  'opencode/tidepool-alpha-free': Object.freeze({
    region: 'unknown',
    hosting: 'us-eu',
    regionNote: 'Deprecated/removed from active list (2026-12-05 API returned HTTP 400 Model is unavailable).',
    dataPolicy: 'may-train',
    dataNote: 'Official: "During its free period, collected data is retained and used to improve the model."',
    metaSource: OPENCODE_PRIVACY_URL,
    metaUpdatedAt: OPENCODE_META_CHECKED_AT,
  }),
  'opencode/tinsel-alpha-free': Object.freeze({
    region: 'restricted',
    hosting: 'us-eu',
    regionNote: '2026-12-05 API test returned HTTP 403 RegionError (not available in your country); deprecated/removed by 2026-12-21.',
    dataPolicy: 'unknown',
    dataNote: 'Not listed in current official Console Privacy exceptions (2026-12-21). Check Console docs.',
    metaSource: OPENCODE_DOCS_URL,
    metaUpdatedAt: '2026-12-05',
  }),
});

/**
 * Return plain region/data-policy metadata for an OpenCode model id.
 * Unknown models never fabricate claims and default to `unknown` + docs URL.
 */
export function opencodeModelMeta(modelId) {
  const entry = typeof modelId === 'string' && Object.hasOwn(OPENCODE_MODEL_META, modelId)
    ? OPENCODE_MODEL_META[modelId]
    : null;
  if (!entry) {
    return {
      region: 'unknown',
      dataPolicy: 'unknown',
      metaSource: OPENCODE_DOCS_URL,
    };
  }
  return { ...entry };
}

function withOpencodeMeta(model) {
  return Object.freeze({ ...model, ...opencodeModelMeta(model.id) });
}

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
    opencode: Object.freeze({
      label: 'OpenCode',
      models: Object.freeze([
        withOpencodeMeta({ id: 'opencode/subq-savant-1.4-free', label: 'SubQ Savant 1.4 (free)' }),
        withOpencodeMeta({ id: 'opencode/big-pickle', label: 'Big Pickle (free)' }),
        withOpencodeMeta({ id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash (free)' }),
        withOpencodeMeta({ id: 'opencode/flint-v1.1-free', label: 'Flint 1.1 (free)' }),
        withOpencodeMeta({ id: 'opencode/hy4-flash-free', label: 'Hy4 flash (free)' }),
        withOpencodeMeta({ id: 'opencode/iceman-free', label: 'Iceman (free)' }),
        withOpencodeMeta({ id: 'opencode/mimo-v2.6-flash-free', label: 'MiMo-V2.6-Flash (free)' }),
        withOpencodeMeta({ id: 'opencode/muse-ember-1.1-free', label: 'Muse Ember 1.1 (free)' }),
        withOpencodeMeta({ id: 'opencode/nemotron-3.5-lightning-free', label: 'Nemotron 3.5 Lightning (free)' }),
        withOpencodeMeta({ id: 'opencode/nemotron-3.5-super-vl-free', label: 'Nemotron 3.5 Super VL (free)' }),
      ]),
      efforts: Object.freeze(['default']),
      defaultPrefs: Object.freeze({ model: 'opencode/subq-savant-1.4-free', effort: 'default' }),
      noteKey: 'note.opencode',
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
