import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CATALOG,
  PROVIDER_ORDER,
  PROVIDER_IDS,
  OPENCODE_DOCS_URL,
  OPENCODE_MODEL_META,
  OPENCODE_REGION_VALUES,
  OPENCODE_DATA_POLICY_VALUES,
  defaultPrefs,
  effortsForModel,
  defaultEffortForModel,
  opencodeModelMeta,
  publicCatalog,
} from '../lib/catalog.js';
import { createPrefsStore, normalizePrefs, PrefsValidationError } from '../lib/prefs.js';
import { apply, buildPreferencePrompt, createBoard, BOARD_ROUTE_PREFIX } from '../index.js';
import { EventEmitter } from 'node:events';

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'subagent-board-opencode-'));
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.dsh', 'opencode-acp'), { recursive: true });
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n',
    'utf8',
  );
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function opencodeSettingsPath(home) {
  return join(home, '.dsh', 'opencode-acp', 'settings.json');
}

function writeOpencodeSettings(home, value) {
  writeFileSync(opencodeSettingsPath(home), JSON.stringify(value, null, 2) + '\n', 'utf8');
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: '2026-12-21T12:00:00.000Z', items: [] }; },
  async refresh() { return { updatedAt: '2026-12-21T12:00:00.000Z', items: [] }; },
};

function fakeCtx() {
  const ctx = {
    routes: [],
    promptSection: null,
    get(name) {
      if (name === 'systemPrompt') {
        return { section(def) { ctx.promptSection = def; return () => { ctx.promptSection = null; }; } };
      }
      return undefined;
    },
    effect(cb) { return cb(); },
    webServer: {
      register(route) {
        ctx.routes.push(route);
        return () => {};
      },
    },
  };
  return ctx;
}

async function serve(ctx, run) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((r) => r.path === pathname);
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }
    Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  try {
    await run({ get: (p) => req('GET', p), post: (p, b) => req('POST', p, b) });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

test('static catalog includes opencode with self-consistent defaults and preserves agy/codex/wb', () => {
  assert.deepEqual(Array.from(PROVIDER_ORDER), ['agy', 'codex', 'wb', 'opencode']);
  assert.deepEqual(Array.from(PROVIDER_IDS), ['agy', 'codex', 'wb', 'opencode']);
  const oc = CATALOG.providers.opencode;
  assert.ok(oc);
  assert.ok(Array.isArray(oc.models) && oc.models.length >= 1);
  assert.ok(oc.models.some((m) => m.id === oc.defaultPrefs.model));
  assert.ok(effortsForModel('opencode', oc.defaultPrefs.model).includes(oc.defaultPrefs.effort));
  assert.equal(defaultEffortForModel('opencode', oc.defaultPrefs.model), oc.defaultPrefs.effort);
  assert.equal(defaultPrefs().opencode.model, oc.defaultPrefs.model);
  assert.equal(defaultPrefs().opencode.effort, oc.defaultPrefs.effort);
  assert.equal(CATALOG.providers.agy.defaultPrefs.model, 'gemini-4-hydrogen');
  assert.equal(CATALOG.providers.codex.defaultPrefs.model, 'gpt-6.3-astra');
  assert.equal(CATALOG.providers.wb.defaultPrefs.model, 'deepseek-v4.1-flash');
});

test('prefs store migrates legacy 3-provider prefs.json by filling opencode default and preserving original 3', (t) => {
  const homeDir = tempHome(t);
  const store = createPrefsStore({ homeDir });
  mkdirSync(join(homeDir, '.dsh', 'subagent-board'), { recursive: true });
  writeFileSync(
    store.filePath,
    JSON.stringify({
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.2-sol', effort: 'minimal' },
      wb: { model: 'glm-5.4', effort: 'max' },
    }),
    'utf8',
  );

  const loaded = store.load();
  assert.deepEqual(loaded.agy, { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(loaded.codex, { model: 'gpt-6.2-sol', effort: 'low' });
  assert.deepEqual(loaded.wb, { model: 'glm-5.4', effort: 'max' });
  assert.deepEqual(loaded.opencode, defaultPrefs().opencode);

  const onDisk = JSON.parse(readFileSync(store.filePath, 'utf8'));
  assert.deepEqual(onDisk, loaded);
});

test('normalizePrefs validates opencode model and effort (including empty efforts catalog)', () => {
  const emptyEffortCatalog = publicCatalog();
  emptyEffortCatalog.providers.opencode.efforts = [];
  const normEmpty = normalizePrefs(
    { opencode: { model: 'opencode/big-pickle', effort: '' } },
    emptyEffortCatalog,
  );
  assert.deepEqual(normEmpty.opencode, { model: 'opencode/big-pickle', effort: 'default' });
  assert.throws(
    () => normalizePrefs({ opencode: { model: 'opencode/big-pickle', effort: 'ultra' } }, emptyEffortCatalog),
    PrefsValidationError,
  );
  assert.throws(
    () => normalizePrefs({ opencode: { model: 'opencode/nonexistent', effort: 'default' } }),
    PrefsValidationError,
  );
  assert.throws(
    () => normalizePrefs({ opencode: { model: 'opencode/big-pickle', effort: 'max' } }),
    PrefsValidationError,
  );
});

test('buildPreferencePrompt guides subagent_opencode with disk model and never fabricates model/effort args', () => {
  const text = buildPreferencePrompt({
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'deepseek-v4.1-flash', effort: 'low' },
    opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
  }, { model: 'gpt-6.3-astra', effort: 'high' }, { model: 'opencode/subq-savant-1.4-free' });
  assert.match(text, /OpenCode \(opencode\): model="opencode\/subq-savant-1\.4-free" is configured in ~\/\.dsh\/opencode-acp\/settings\.json/);
  assert.match(text, /subagent_opencode tool, pass only description, prompt \(and optional name\)/);
  assert.match(text, /do not pass model or effort parameters/);
  assert.doesNotMatch(text, /external_agents|\/external-agents|acp-opencode/);

  const textWithoutOc = buildPreferencePrompt({
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'deepseek-v4.1-flash', effort: 'low' },
  }, { model: 'gpt-6.3-astra', effort: 'high' }, null);
  assert.match(textWithoutOc, /current model could not be read/);
  assert.doesNotMatch(textWithoutOc, /external_agents|\/external-agents|acp-opencode/);
});

test('createBoard exposes dynamic opencode catalog, falls back to lastGood/static on error, and isolates other providers', async (t) => {
  const home = tempHome(t);
  let mode = 'dynamic';
  const fakeOpencodeCatalog = {
    async getCatalog() {
      if (mode === 'dynamic') {
        return {
          models: [
            { id: 'opencode/live-free', label: 'live-free (free)' },
            { id: 'opencode/live-pro', label: 'live-pro', efforts: ['low', 'high'], defaultEffort: 'low' },
          ],
          updatedAt: '2026-12-21T12:00:00.000Z',
          source: 'cli',
        };
      }
      if (mode === 'empty') {
        return { models: [], updatedAt: null, error: 'opencode returned empty', source: 'fallback' };
      }
      throw new Error('opencode failed with Bearer secret-token-123');
    },
    invalidate() {},
  };

  const board = createBoard({
    homeDir: home,
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
  });

  // Dynamic catalog populates options.providers.opencode; mixed efforts don't leak onto no-effort model
  const state1 = await board.getState();
  assert.equal(state1.ok, true);
  assert.equal(state1.options.providers.opencode.source, 'cli');
  assert.deepEqual(state1.options.providers.opencode.models.map((m) => m.id), [
    'opencode/live-free',
    'opencode/live-pro',
  ]);
  assert.deepEqual(effortsForModel('opencode', 'opencode/live-free', state1.options), ['default']);
  assert.deepEqual(effortsForModel('opencode', 'opencode/live-pro', state1.options), ['low', 'high']);
  assert.equal(state1.prefs.opencode.model, 'opencode/live-free');
  assert.equal(state1.prefs.opencode.effort, 'default');
  assert.equal(state1.prefs.agy.model, 'gemini-4-hydrogen');
  assert.equal(state1.prefs.codex.model, 'gpt-6.2-sol');

  // Empty or throwing catalog preserves lastGood and sanitizes secrets without blocking state
  mode = 'empty';
  const state2 = await board.getState();
  assert.equal(state2.ok, true);
  assert.deepEqual(state2.options.providers.opencode.models.map((m) => m.id), [
    'opencode/live-free',
    'opencode/live-pro',
  ]);
  assert.equal(state2.options.providers.opencode.source, 'fallback');

  mode = 'throw';
  const state3 = await board.getState();
  assert.equal(state3.ok, true);
  assert.deepEqual(state3.options.providers.opencode.models.map((m) => m.id), [
    'opencode/live-free',
    'opencode/live-pro',
  ]);
  assert.doesNotMatch(JSON.stringify(state3), /secret-token-123/);

  // Brand-new board with failing catalog falls back to static CATALOG.providers.opencode
  const boardFallback = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    opencodeCatalog: {
      async getCatalog() { throw new Error('CLI missing'); },
      invalidate() {},
    },
  });
  const fbState = await boardFallback.getState();
  assert.equal(fbState.ok, true);
  assert.deepEqual(
    fbState.options.providers.opencode.models.map((m) => m.id),
    CATALOG.providers.opencode.models.map((m) => m.id),
  );
  assert.equal(fbState.options.providers.opencode.source, 'fallback');
});

test('HTTP routes: POST /prefs validates dynamic opencode model/effort, preserves opencode on legacy 3-provider save, persists and updates prompt', async (t) => {
  const home = tempHome(t);
  const ctx = fakeCtx();
  const fakeOpencodeCatalog = {
    async getCatalog() {
      return {
        models: [
          { id: 'opencode/dyn-free', label: 'dyn-free (free)' },
          { id: 'opencode/dyn-reasoning', label: 'dyn-reasoning', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        updatedAt: '2026-12-21T12:05:00.000Z',
        source: 'cli',
      };
    },
    invalidate() {},
  };

  writeOpencodeSettings(home, {
    model: 'opencode/dyn-free',
    command: 'C:\\My Tools\\opencode.exe',
    env: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    customKeep: 'yes',
  });
  apply(ctx, { homeDir: home, quotaService: quotaStub, opencodeCatalog: fakeOpencodeCatalog });

  await serve(ctx, async ({ get, post }) => {
    const initial = await get(`${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(initial.status, 200);
    assert.equal(initial.json.options.providers.opencode.models.length, 2);
    assert.deepEqual(initial.json.opencode, {
      model: 'opencode/dyn-free', exists: true, error: null,
    });

    // Invalid effort rejected against dynamic model efforts
    const badEffort = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...initial.json.prefs,
        opencode: { model: 'opencode/dyn-reasoning', effort: 'max' },
      },
    });
    assert.equal(badEffort.status, 400);
    assert.equal(badEffort.json.error.code, 'INVALID_PREFS');

    // Valid save persists opencode choice and updates systemPrompt
    const saved = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...initial.json.prefs,
        opencode: { model: 'opencode/dyn-reasoning', effort: 'low' },
      },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json.prefs.opencode, { model: 'opencode/dyn-reasoning', effort: 'low' });
    assert.equal(saved.json.opencode.model, 'opencode/dyn-reasoning');
    assert.equal(saved.json.opencode.changed, true);
    assert.ok(saved.json.opencode.backupPath);
    assert.equal(JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8')).model, 'opencode/dyn-reasoning');
    assert.match(ctx.promptSection.text(), /model="opencode\/dyn-reasoning" is configured in ~\/\.dsh\/opencode-acp\/settings\.json/);

    // Legacy 3-provider POST preserves saved opencode preference
    const legacy = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        agy: { model: 'gemini-4-neon', effort: 'high' },
        codex: { model: 'gpt-6.2-sol', effort: 'medium' },
        wb: { model: 'glm-5.4', effort: 'high' },
      },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.prefs.agy.model, 'gemini-4-neon');
    assert.deepEqual(legacy.json.prefs.opencode, { model: 'opencode/dyn-reasoning', effort: 'low' });

    // Stale base on opencode returns 409 PREFS_CONFLICT
    const conflict = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...legacy.json.prefs,
        opencode: { model: 'opencode/dyn-free', effort: 'default' },
      },
      base: {
        ...legacy.json.prefs,
        opencode: { model: 'opencode/dyn-free', effort: 'default' },
      },
    });
    // Note: when base equals next for opencode it rebases; conflict happens when base != current AND next != base.
    assert.equal(conflict.status, 200);
    assert.deepEqual(conflict.json.prefs.opencode, { model: 'opencode/dyn-reasoning', effort: 'low' });

    // External edit to settings.json is adopted when the user did not touch OpenCode
    writeOpencodeSettings(home, {
      model: 'opencode/dyn-free',
      cwdMode: 'fixed',
      cwdFixed: '/tmp/external',
      command: 'C:\\My Tools\\opencode.exe',
    });
    const adopted = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...conflict.json.prefs,
        agy: { model: 'gemini-4-neon', effort: 'high' },
      },
      base: {
        ...conflict.json.prefs,
        opencode: { model: 'opencode/dyn-reasoning', effort: 'low' },
      },
    });
    assert.equal(adopted.status, 200);
    assert.equal(adopted.json.prefs.opencode.model, 'opencode/dyn-free');
    const afterAdopt = JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8'));
    assert.equal(afterAdopt.model, 'opencode/dyn-free');
    assert.equal(afterAdopt.cwdFixed, '/tmp/external');
    assert.equal(afterAdopt.command, 'C:\\My Tools\\opencode.exe');

    // Editing against a stale base while settings.json drifted returns 409 OPENCODE_SETTINGS_CONFLICT
    const realConflict = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...adopted.json.prefs,
        opencode: { model: 'opencode/dyn-free', effort: 'default' },
      },
      base: {
        ...adopted.json.prefs,
        opencode: { model: 'opencode/dyn-reasoning', effort: 'high' },
      },
    });
    assert.equal(realConflict.status, 409);
    assert.equal(realConflict.json.error.code, 'OPENCODE_SETTINGS_CONFLICT');
  });
});

test('opencode context enrichment: attaches contextWindow/defaultMaxTokens via llm.resolveModelInfo, respects concurrency cap, caches in lastGood, and leaves other providers unchanged', async (t) => {
  const home = tempHome(t);
  let active = 0;
  let maxActive = 0;
  let catalogFails = false;
  const calledProviders = [];

  const models = Array.from({ length: 10 }, (_, idx) => ({
    id: `opencode/test-model-${idx}`,
    label: `test-model-${idx}`,
  }));

  const fakeOpencodeCatalog = {
    async getCatalog() {
      if (catalogFails) throw new Error('cli temporarily down');
      return { models, updatedAt: '2026-12-21T12:10:00.000Z', source: 'cli' };
    },
    invalidate() {},
  };

  const fakeLlm = {
    async listProviders() {
      // Legacy path: only an actually-registered acp-opencode route may be
      // enriched through llm.resolveModelInfo (the old external-agents plugin).
      return [{ id: 'workbuddy' }, { id: 'codex' }, { id: 'acp-opencode' }];
    },
    async listModels() {
      return [];
    },
    async resolveModelInfo(providerId, modelId) {
      calledProviders.push(providerId);
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (modelId === 'opencode/test-model-0') {
        return {
          provider: 'opencode',
          id: modelId,
          context: { contextWindow: 4194304 },
          defaultMaxTokens: 131072,
        };
      }
      if (modelId === 'opencode/test-model-1') {
        return {
          provider: 'opencode',
          id: modelId,
          context: { contextWindow: 200000 },
        };
      }
      if (modelId === 'opencode/test-model-2') {
        return {
          provider: 'other-provider',
          id: modelId,
          context: { contextWindow: 999999 },
          defaultMaxTokens: 8192,
        };
      }
      return {
        provider: 'opencode',
        id: modelId,
        context: { contextWindow: 0 },
        defaultMaxTokens: -5,
      };
    },
  };

  const board = createBoard({
    homeDir: home,
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
    llm: fakeLlm,
    opencodeModelInfoTimeoutMs: 2000,
  });

  const state = await board.getState();
  assert.equal(state.ok, true);
  assert.ok(calledProviders.length === 10);
  assert.ok(calledProviders.every((p) => p === 'opencode'));
  assert.ok(maxActive <= 4, `expected concurrency <= 4, got ${maxActive}`);

  const ocModels = state.options.providers.opencode.models;
  const m0 = ocModels.find((m) => m.id === 'opencode/test-model-0');
  const m1 = ocModels.find((m) => m.id === 'opencode/test-model-1');
  const m2 = ocModels.find((m) => m.id === 'opencode/test-model-2');
  const m3 = ocModels.find((m) => m.id === 'opencode/test-model-3');

  assert.equal(m0.contextWindow, 4194304);
  assert.equal(m0.defaultMaxTokens, 131072);
  assert.equal(m1.contextWindow, 200000);
  assert.equal(Object.hasOwn(m1, 'defaultMaxTokens'), false);
  assert.equal(Object.hasOwn(m2, 'contextWindow'), false);
  assert.equal(Object.hasOwn(m2, 'defaultMaxTokens'), false);
  assert.equal(Object.hasOwn(m3, 'contextWindow'), false);
  assert.equal(Object.hasOwn(m3, 'defaultMaxTokens'), false);

  // Other providers do not gain opencode context metadata
  assert.equal(state.options.providers.agy.models.every((m) => !Object.hasOwn(m, 'contextWindow')), true);
  assert.equal(state.options.providers.codex.models.every((m) => !Object.hasOwn(m, 'contextWindow')), true);

  // Fallback after CLI failure preserves cached contextWindow/defaultMaxTokens from lastGood
  catalogFails = true;
  const fbState = await board.getState();
  assert.equal(fbState.ok, true);
  const fbM0 = fbState.options.providers.opencode.models.find((m) => m.id === 'opencode/test-model-0');
  assert.equal(fbM0.contextWindow, 4194304);
  assert.equal(fbM0.defaultMaxTokens, 131072);
});

test('opencode context enrichment: throwing/timing-out resolveModelInfo omits fields and keeps catalog healthy', async (t) => {
  const fakeOpencodeCatalog = {
    async getCatalog() {
      return {
        models: [
          { id: 'opencode/err-model', label: 'err-model' },
          { id: 'opencode/slow-model', label: 'slow-model' },
        ],
        updatedAt: '2026-12-21T12:15:00.000Z',
        source: 'cli',
      };
    },
    invalidate() {},
  };

  // Throwing resolver
  const boardThrow = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
    resolveModelInfo: async () => { throw new Error('boom'); },
  });
  const sThrow = await boardThrow.getState();
  assert.equal(sThrow.ok, true);
  assert.deepEqual(
    sThrow.options.providers.opencode.models.map((m) => m.id),
    ['opencode/err-model', 'opencode/slow-model'],
  );
  for (const m of sThrow.options.providers.opencode.models) {
    assert.equal(Object.hasOwn(m, 'contextWindow'), false);
    assert.equal(Object.hasOwn(m, 'defaultMaxTokens'), false);
  }

  // Timeout budget
  const started = Date.now();
  const boardTimeout = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
    opencodeModelInfoTimeoutMs: 60,
    resolveModelInfo: async () => new Promise((r) => setTimeout(() => r({
      provider: 'opencode',
      context: { contextWindow: 1048576 },
    }), 500)),
  });
  const sTimeout = await boardTimeout.getState();
  const elapsed = Date.now() - started;
  assert.equal(sTimeout.ok, true);
  assert.ok(elapsed < 400, `expected short timeout fallback, took ${elapsed}ms`);
  assert.deepEqual(
    sTimeout.options.providers.opencode.models.map((m) => m.id),
    ['opencode/err-model', 'opencode/slow-model'],
  );
  for (const m of sTimeout.options.providers.opencode.models) {
    assert.equal(Object.hasOwn(m, 'contextWindow'), false);
    assert.equal(Object.hasOwn(m, 'defaultMaxTokens'), false);
  }
});

test('opencode context: verbose/static context works without any llm provider registration or resolveModelInfo', async (t) => {
  let resolveCalls = 0;
  const fakeOpencodeCatalog = {
    async getCatalog() {
      return {
        models: [
          { id: 'opencode/subq-savant-1.4-free', label: 'subq-savant' },
          { id: 'opencode/unregistered-model', label: 'unregistered-model' },
        ],
        updatedAt: '2026-12-21T12:20:00.000Z',
        source: 'cli',
      };
    },
    invalidate() {},
  };
  const fakeLlm = {
    async listProviders() {
      return [{ id: 'workbuddy' }, { id: 'codex' }];
    },
    async listModels() {
      return [];
    },
    async resolveModelInfo() {
      resolveCalls += 1;
      return { provider: 'opencode', context: { contextWindow: 1048576 } };
    },
  };
  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
    llm: fakeLlm,
  });
  const state = await board.getState();
  assert.equal(state.ok, true);
  assert.equal(resolveCalls, 0);
  const byId = new Map(state.options.providers.opencode.models.map((m) => [m.id, m]));
  assert.equal(byId.get('opencode/subq-savant-1.4-free').contextWindow, 4194304);
  assert.equal(Object.hasOwn(byId.get('opencode/unregistered-model'), 'contextWindow'), false);
});

test('opencode region & dataPolicy metadata: static catalog invariants, unknown fallback, and helper cloning', () => {
  const regionSet = new Set(OPENCODE_REGION_VALUES);
  const policySet = new Set(OPENCODE_DATA_POLICY_VALUES);

  for (const model of CATALOG.providers.opencode.models) {
    assert.ok(regionSet.has(model.region), `invalid region for ${model.id}: ${model.region}`);
    assert.ok(policySet.has(model.dataPolicy), `invalid dataPolicy for ${model.id}: ${model.dataPolicy}`);
    assert.equal(model.hosting, 'us-eu', `expected official US/EU hosting on ${model.id}`);
    assert.ok(typeof model.metaSource === 'string' && model.metaSource.startsWith('https://opencode.ai/docs/'));
    assert.ok(typeof model.metaUpdatedAt === 'string' && model.metaUpdatedAt.length === 10);
  }

  // Spot-check verified classifications from Console docs & session e3c07ee1
  const byId = new Map(CATALOG.providers.opencode.models.map((m) => [m.id, m]));
  assert.equal(byId.get('opencode/muse-ember-1.1-free').region, 'overseas');
  assert.equal(byId.get('opencode/muse-ember-1.1-free').dataPolicy, 'no-train-retained');
  assert.equal(byId.get('opencode/subq-savant-1.4-free').region, 'direct');
  assert.equal(byId.get('opencode/subq-savant-1.4-free').dataPolicy, 'no-train-retained');
  assert.equal(byId.get('opencode/deepseek-v4.1-flash-free').dataPolicy, 'no-train-zdr');
  assert.equal(byId.get('opencode/hy4-flash-free').dataPolicy, 'no-train-zdr');
  assert.equal(byId.get('opencode/big-pickle').dataPolicy, 'may-train');
  assert.equal(byId.get('opencode/flint-v1.1-free').dataPolicy, 'may-train');
  assert.equal(byId.get('opencode/iceman-free').dataPolicy, 'may-train');
  assert.equal(byId.get('opencode/nemotron-3.5-lightning-free').dataPolicy, 'may-train');
  assert.equal(byId.get('opencode/nemotron-3.5-super-vl-free').dataPolicy, 'may-train');
  assert.equal(byId.get('opencode/mimo-v2.6-flash-free').dataPolicy, 'feedback');

  // Deprecated historical entries remain lookup-able when an older CLI cache exposes them
  assert.equal(OPENCODE_MODEL_META['opencode/tinsel-alpha-free'].region, 'restricted');
  assert.equal(OPENCODE_MODEL_META['opencode/tidepool-alpha-free'].dataPolicy, 'may-train');

  // Unknown dynamic model never fabricates claims
  const unknown = opencodeModelMeta('opencode/brand-new-unknown-model');
  assert.deepEqual(unknown, {
    region: 'unknown',
    dataPolicy: 'unknown',
    metaSource: OPENCODE_DOCS_URL,
  });

  // Returned object is a fresh copy (mutating does not affect catalog)
  const copy = opencodeModelMeta('opencode/subq-savant-1.4-free');
  copy.region = 'restricted';
  assert.equal(opencodeModelMeta('opencode/subq-savant-1.4-free').region, 'direct');

  // Prototype-pollution / non-string safety
  assert.equal(opencodeModelMeta('toString').region, 'unknown');
  assert.equal(opencodeModelMeta(null).dataPolicy, 'unknown');
});

test('opencode region & dataPolicy metadata merges onto dynamic models, defaults unknown, accepts valid overrides, and leaves other providers clean', async (t) => {
  const home = tempHome(t);
  let failCatalog = false;
  const fakeOpencodeCatalog = {
    async getCatalog() {
      if (failCatalog) throw new Error('cli down');
      return {
        models: [
          { id: 'opencode/muse-ember-1.1-free', label: 'Muse Ember 1.1 (free)' },
          { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash (free)' },
          { id: 'opencode/unseen-model-free', label: 'Unseen (free)' },
          {
            id: 'opencode/override-model',
            label: 'Override',
            region: 'direct',
            regionNote: 'Verified locally',
            dataPolicy: 'no-train-zdr',
            dataNote: 'Custom note',
          },
          {
            id: 'opencode/invalid-override',
            label: 'Invalid Override',
            region: 'mars',
            dataPolicy: 'magic',
          },
        ],
        updatedAt: '2026-12-21T13:00:00.000Z',
        source: 'cli',
      };
    },
    invalidate() {},
  };

  const board = createBoard({
    homeDir: home,
    quotaService: quotaStub,
    opencodeCatalog: fakeOpencodeCatalog,
  });

  const state = await board.getState();
  assert.equal(state.ok, true);
  const byId = new Map(state.options.providers.opencode.models.map((m) => [m.id, m]));

  // Known dynamic model gets curated metadata
  const muse = byId.get('opencode/muse-ember-1.1-free');
  assert.equal(muse.region, 'overseas');
  assert.equal(muse.hosting, 'us-eu');
  assert.equal(muse.dataPolicy, 'no-train-retained');
  assert.match(muse.regionNote, /proxy/i);
  assert.match(muse.metaSource, /^https:\/\/opencode\.ai\/docs\/console\/models\//);

  const ds = byId.get('opencode/deepseek-v4.1-flash-free');
  assert.equal(ds.region, 'direct');
  assert.equal(ds.dataPolicy, 'no-train-zdr');

  // Unknown dynamic model gets explicit unknown without fabricated hosting/notes
  const unseen = byId.get('opencode/unseen-model-free');
  assert.equal(unseen.region, 'unknown');
  assert.equal(unseen.dataPolicy, 'unknown');
  assert.equal(Object.hasOwn(unseen, 'hosting'), false);
  assert.equal(Object.hasOwn(unseen, 'regionNote'), false);
  assert.equal(Object.hasOwn(unseen, 'dataNote'), false);
  assert.equal(unseen.metaSource, OPENCODE_DOCS_URL);

  // Explicit valid overrides are preserved; invalid enum overrides fall back to unknown
  const over = byId.get('opencode/override-model');
  assert.equal(over.region, 'direct');
  assert.equal(over.regionNote, 'Verified locally');
  assert.equal(over.dataPolicy, 'no-train-zdr');
  assert.equal(over.dataNote, 'Custom note');

  const badOver = byId.get('opencode/invalid-override');
  assert.equal(badOver.region, 'unknown');
  assert.equal(badOver.dataPolicy, 'unknown');

  // Other providers are untouched
  for (const pid of ['agy', 'codex', 'wb']) {
    for (const m of state.options.providers[pid].models) {
      assert.equal(Object.hasOwn(m, 'region'), false);
      assert.equal(Object.hasOwn(m, 'dataPolicy'), false);
      assert.equal(Object.hasOwn(m, 'hosting'), false);
    }
  }

  // Fallback keeps cached metadata intact
  failCatalog = true;
  const fb = await board.getState();
  assert.equal(fb.ok, true);
  assert.equal(
    fb.options.providers.opencode.models.find((m) => m.id === 'opencode/muse-ember-1.1-free').region,
    'overseas',
  );
});

test('static opencode catalog provides contextWindow fallback for all 10 curated models', () => {
  assert.equal(CATALOG.providers.opencode.models.length, 10);
  const expected = {
    'opencode/subq-savant-1.4-free': 4194304,
    'opencode/big-pickle': 200000,
    'opencode/deepseek-v4.1-flash-free': 200000,
    'opencode/flint-v1.1-free': 262144,
    'opencode/hy4-flash-free': 1048576,
    'opencode/iceman-free': 262144,
    'opencode/mimo-v2.6-flash-free': 200000,
    'opencode/muse-ember-1.1-free': 1048576,
    'opencode/nemotron-3.5-lightning-free': 262144,
    'opencode/nemotron-3.5-super-vl-free': 1048576,
  };
  for (const model of CATALOG.providers.opencode.models) {
    assert.equal(model.contextWindow, expected[model.id], `static contextWindow for ${model.id}`);
    assert.equal(opencodeModelMeta(model.id).contextWindow, expected[model.id]);
  }
});

test('initialPrefs seeds opencode.model from ~/.dsh/opencode-acp/settings.json when prefs.json is absent', (t) => {
  const home = tempHome(t);
  writeOpencodeSettings(home, {
    model: 'opencode/deepseek-v4.1-flash-free',
    command: 'C:\\Custom\\opencode.exe',
    unknownField: { keep: true },
  });
  const board = createBoard({ homeDir: home, quotaService: quotaStub });
  const prefs = board.store.get();
  assert.equal(prefs.codex.model, 'gpt-6.2-sol', 'Codex seeding still works');
  assert.equal(prefs.opencode.model, 'opencode/deepseek-v4.1-flash-free');
  assert.deepEqual(JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8')).unknownField, { keep: true });
});

test('getState exposes opencode view and aligns stored prefs with settings.json (including unreadable/missing)', async (t) => {
  const home = tempHome(t);
  writeOpencodeSettings(home, { model: 'opencode/hy4-flash-free', command: 'C:\\Custom\\opencode.exe' });
  const board = createBoard({ homeDir: home, quotaService: quotaStub });
  const state = await board.getState();
  assert.deepEqual(state.opencode, { model: 'opencode/hy4-flash-free', exists: true, error: null });
  assert.equal(state.prefs.opencode.model, 'opencode/hy4-flash-free');
  assert.match(board.promptText(), /model="opencode\/hy4-flash-free" is configured in ~\/\.dsh\/opencode-acp\/settings\.json/);

  // External edit is reflected on the next getState without POST /prefs
  writeOpencodeSettings(home, { model: 'opencode/iceman-free', command: 'C:\\Custom\\opencode.exe' });
  const state2 = await board.getState();
  assert.equal(state2.opencode.model, 'opencode/iceman-free');
  assert.equal(state2.prefs.opencode.model, 'opencode/iceman-free');
  assert.match(board.promptText(), /model="opencode\/iceman-free"/);

  // Corrupt file reports error without overwriting and keeps the last valid prefs choice
  const broken = '{ not valid json';
  writeFileSync(opencodeSettingsPath(home), broken, 'utf8');
  const state3 = await board.getState();
  assert.equal(state3.opencode.exists, true);
  assert.equal(state3.opencode.model, null);
  assert.match(state3.opencode.error, /Cannot safely read OpenCode settings\.json/);
  assert.equal(state3.prefs.opencode.model, 'opencode/iceman-free');
  assert.equal(readFileSync(opencodeSettingsPath(home), 'utf8'), broken);
  assert.doesNotMatch(board.promptText(), /external_agents|\/external-agents|acp-opencode/);
  assert.match(board.promptText(), /current model could not be read/);

  // Missing settings file reports exists:false and keeps prefs
  rmSync(opencodeSettingsPath(home));
  const state4 = await board.getState();
  assert.equal(state4.opencode.exists, false);
  assert.equal(state4.opencode.model, null);
  assert.equal(state4.opencode.error, null);
  assert.equal(state4.prefs.opencode.model, 'opencode/iceman-free');
});

test('POST /prefs returns 500 OPENCODE_SETTINGS_UNREADABLE when settings.json is corrupt', async (t) => {
  const home = tempHome(t);
  const ctx = fakeCtx();
  writeFileSync(opencodeSettingsPath(home), '{ broken', 'utf8');
  apply(ctx, { homeDir: home, quotaService: quotaStub });
  await serve(ctx, async ({ get, post }) => {
    const state = await get(`${BOARD_ROUTE_PREFIX}/state`);
    const res = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: { ...state.json.prefs, agy: { model: 'gemini-4-neon', effort: 'high' } },
      base: state.json.prefs,
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'OPENCODE_SETTINGS_UNREADABLE');
    assert.equal(readFileSync(opencodeSettingsPath(home), 'utf8'), '{ broken');
  });
});

test('savePrefs rolls back both settings.json and codex/config.toml when prefs.json save fails', async (t) => {
  const home = tempHome(t);
  const codexFile = join(home, '.codex', 'config.toml');
  const originalCodex = readFileSync(codexFile, 'utf8');
  writeOpencodeSettings(home, {
    model: 'opencode/subq-savant-1.4-free',
    command: 'C:\\Custom\\opencode.exe',
    env: { A: 'B' },
  });
  const originalOpencode = readFileSync(opencodeSettingsPath(home), 'utf8');
  const board = createBoard({ homeDir: home, quotaService: quotaStub });
  const cur = board.store.get();
  board.store.save = () => { throw new Error('simulated prefs.json write failure'); };

  await assert.rejects(
    () => board.savePrefs({
      ...cur,
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      opencode: { model: 'opencode/big-pickle', effort: 'default' },
    }, { base: cur }),
    (error) => error.code === 'PREFS_SAVE_FAILED',
  );
  assert.equal(readFileSync(codexFile, 'utf8'), originalCodex, 'Codex config rolled back');
  assert.equal(readFileSync(opencodeSettingsPath(home), 'utf8'), originalOpencode, 'OpenCode settings rolled back');
  assert.deepEqual(board.store.get(), cur);
});

test('createBoard passes settings.json command and env into the opencode CLI runner', async (t) => {
  const home = tempHome(t);
  writeOpencodeSettings(home, {
    model: 'opencode/subq-savant-1.4-free',
    command: 'C:\\My Tools\\opencode.exe',
    env: { MY_PROXY: 'http://127.0.0.1:7890' },
  });
  const spawns = [];
  const spawnImpl = (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('opencode/big-pickle\n'));
      child.emit('close', 0);
    });
    return child;
  };
  const board = createBoard({
    homeDir: home,
    quotaService: quotaStub,
    opencodeCliEnabled: true,
    opencodePlatform: 'win32',
    opencodeSpawnImpl: spawnImpl,
  });
  const state = await board.getState();
  assert.deepEqual(state.options.providers.opencode.models.map((m) => m.id), ['opencode/big-pickle']);
  assert.equal(spawns.length, 1, 'verbose probe only, no plain fallback');
  assert.equal(spawns[0].cmd, 'C:\\My Tools\\opencode.exe', '.exe spawned directly');
  assert.equal(spawns[0].opts.env.MY_PROXY, 'http://127.0.0.1:7890');
  assert.deepEqual(spawns[0].args, ['models', 'opencode', '--verbose']);

  // The command is re-read per probe: a change in dsh-opencode-acp's settings
  // page applies to the next catalog refresh without reloading this plugin.
  writeOpencodeSettings(home, {
    model: 'opencode/subq-savant-1.4-free',
    command: 'D:\\Side Install\\opencode.exe',
    env: { MY_PROXY: 'http://127.0.0.1:7891' },
  });
  await board.getState({ force: true });
  assert.equal(spawns.length, 2, 'forced refresh probes the CLI again');
  assert.equal(spawns[1].cmd, 'D:\\Side Install\\opencode.exe');
  assert.equal(spawns[1].opts.env.MY_PROXY, 'http://127.0.0.1:7891');
});

test('legacy 3-provider POST without base adopts external settings.json drift instead of overwriting it', async (t) => {
  const home = tempHome(t);
  const ctx = fakeCtx();
  const fakeOpencodeCatalog = {
    async getCatalog() {
      return {
        models: [
          { id: 'opencode/dyn-free', label: 'dyn-free (free)' },
          { id: 'opencode/dyn-reasoning', label: 'dyn-reasoning', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        updatedAt: '2026-12-21T12:30:00.000Z',
        source: 'cli',
      };
    },
    invalidate() {},
  };
  writeOpencodeSettings(home, { model: 'opencode/dyn-free', command: 'C:\\My Tools\\opencode.exe' });
  apply(ctx, { homeDir: home, quotaService: quotaStub, opencodeCatalog: fakeOpencodeCatalog });

  await serve(ctx, async ({ get, post }) => {
    const initial = await get(`${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(initial.status, 200);
    const saved = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        ...initial.json.prefs,
        opencode: { model: 'opencode/dyn-reasoning', effort: 'low' },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8')).model, 'opencode/dyn-reasoning');

    // dsh-opencode-acp's own settings page changes the model outside the board.
    writeOpencodeSettings(home, { model: 'opencode/dyn-free', command: 'C:\\My Tools\\opencode.exe' });
    const legacy = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
      prefs: {
        agy: { model: 'gemini-4-neon', effort: 'high' },
        codex: { model: 'gpt-6.2-sol', effort: 'medium' },
        wb: { model: 'glm-5.4', effort: 'high' },
      },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.prefs.opencode.model, 'opencode/dyn-free');
    assert.equal(JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8')).model, 'opencode/dyn-free');
    assert.equal(JSON.parse(readFileSync(opencodeSettingsPath(home), 'utf8')).command, 'C:\\My Tools\\opencode.exe');
  });
});

test('opencode maps legacy source/updatedAt/error to unified catalogSource/catalogUpdatedAt/catalogStale while preserving legacy fields', async (t) => {
  let clock = Date.parse('2026-12-23T08:00:00.000Z');
  let mode = 'cli';
  const freshIso = '2026-12-23T07:59:00.000Z';
  const staleIso = '2026-12-23T07:30:00.000Z';

  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    opencodeCatalog: {
      async getCatalog() {
        if (mode === 'cli') {
          return { models: [{ id: 'opencode/dyn-a', label: 'dyn-a' }], updatedAt: freshIso, source: 'cli' };
        }
        if (mode === 'cache') {
          return { models: [{ id: 'opencode/dyn-a', label: 'dyn-a' }], updatedAt: freshIso, source: 'cache' };
        }
        if (mode === 'stale-cache') {
          return { models: [{ id: 'opencode/dyn-a', label: 'dyn-a' }], updatedAt: staleIso, source: 'cache' };
        }
        if (mode === 'fallback') {
          return {
            models: [{ id: 'opencode/dyn-a', label: 'dyn-a' }],
            updatedAt: freshIso,
            source: 'fallback',
            error: 'cli error Bearer tok_secret',
          };
        }
        throw new Error('hard crash');
      },
      invalidate() {},
    },
  });

  // cli -> live + legacy preserved
  const sCli = await board.getState();
  const ocCli = sCli.options.providers.opencode;
  assert.equal(ocCli.source, 'cli');
  assert.equal(ocCli.updatedAt, freshIso);
  assert.equal(ocCli.catalogSource, 'live');
  assert.equal(ocCli.catalogUpdatedAt, freshIso);
  assert.equal(ocCli.catalogStale, false);

  // fresh cache -> cache + stale:false
  mode = 'cache';
  const sCache = await board.getState();
  const ocCache = sCache.options.providers.opencode;
  assert.equal(ocCache.source, 'cache');
  assert.equal(ocCache.catalogSource, 'cache');
  assert.equal(ocCache.catalogUpdatedAt, freshIso);
  assert.equal(ocCache.catalogStale, false);

  // stale cache (> 15m) -> cache + stale:true
  mode = 'stale-cache';
  const sStaleCache = await board.getState();
  const ocStale = sStaleCache.options.providers.opencode;
  assert.equal(ocStale.source, 'cache');
  assert.equal(ocStale.catalogSource, 'cache');
  assert.equal(ocStale.catalogUpdatedAt, staleIso);
  assert.equal(ocStale.catalogStale, true);

  // fallback with error -> last-good + stale:true + redacted catalogError + legacy preserved
  mode = 'fallback';
  const sFb = await board.getState();
  const ocFb = sFb.options.providers.opencode;
  assert.equal(ocFb.source, 'fallback');
  assert.equal(ocFb.updatedAt, freshIso);
  assert.equal(ocFb.catalogSource, 'last-good');
  assert.equal(ocFb.catalogUpdatedAt, freshIso);
  assert.equal(ocFb.catalogStale, true);
  assert.match(ocFb.catalogError, /\[redacted\]/);
  assert.doesNotMatch(ocFb.catalogError, /tok_secret/);

  // Brand new board throwing on first probe -> static + null updatedAt + stale:true + legacy fallback
  const boardStatic = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    opencodeCatalog: {
      async getCatalog() { throw new Error('opencode missing'); },
      invalidate() {},
    },
  });
  const sStatic = await boardStatic.getState();
  const ocStatic = sStatic.options.providers.opencode;
  assert.equal(ocStatic.source, 'fallback');
  assert.equal(ocStatic.catalogSource, 'static');
  assert.equal(ocStatic.catalogUpdatedAt, null);
  assert.equal(ocStatic.catalogStale, true);
  assert.match(ocStatic.catalogError, /opencode missing/);
});
