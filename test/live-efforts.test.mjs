import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, BOARD_ROUTE_PREFIX, createBoard } from '../index.js';
import { CATALOG, defaultEffortForModel, effortsForModel, publicCatalog } from '../lib/catalog.js';
import { normalizePrefs, PrefsValidationError } from '../lib/prefs.js';

function tempHome(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-board-live-efforts-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: null, items: [] }; },
  async refresh() { return { updatedAt: null, items: [] }; },
};

function makeFakeCtx(llm, subagentModelSelection) {
  const ctx = {
    routes: [],
    disposers: [],
    promptSection: null,
    get(name) {
      if (name === 'systemPrompt') {
        return { section(def) { ctx.promptSection = def; return () => { ctx.promptSection = null; }; } };
      }
      if (name === 'llm') return typeof llm === 'function' ? llm() : llm;
      if (name === 'subagentModelSelection') {
        return typeof subagentModelSelection === 'function' ? subagentModelSelection() : subagentModelSelection;
      }
      return undefined;
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') ctx.disposers.push(disposer);
      return disposer;
    },
    webServer: {
      register(route) {
        ctx.routes.push(route);
        return () => {
          const idx = ctx.routes.indexOf(route);
          if (idx >= 0) ctx.routes.splice(idx, 1);
        };
      },
    },
    dispose() {
      for (const d of this.disposers.splice(0).reverse()) d();
    },
  };
  return ctx;
}

async function withServer(ctx, run) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((r) => r.path === pathname);
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'TEST_SERVER', message: String(error && error.message) } }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function jsonRequest(base, routePath, { method = 'GET', body } = {}) {
  const res = await fetch(base + routePath, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json };
}

test('1) static CATALOG and publicCatalog contain no hardcoded hy4flash model-level efforts', () => {
  const hy = CATALOG.providers.wb.models.find((m) => m.id === 'hy4flash');
  assert.ok(hy);
  assert.equal(hy.efforts, undefined);
  assert.equal(hy.defaultEffort, undefined);

  const pub = publicCatalog();
  const pubHy = pub.providers.wb.models.find((m) => m.id === 'hy4flash');
  assert.equal(pubHy.efforts, undefined);
  assert.equal(pubHy.defaultEffort, undefined);
});

test('2) live llm discovery (listModels + resolveModelInfo) drives options dynamically without model-name hardcoding', async (t) => {
  const homeDir = tempHome(t);
  let wbModels = [
    { id: 'hy4flash', name: 'Hy4 Flash · x0.03', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
    { id: 'tiny-low-only', name: 'Tiny Low Only · x0.01', efforts: ['low'], defaultEffort: 'low' },
  ];

  const fakeLlm = {
    listProviders() {
      return [
        { id: 'workbuddy', name: 'WorkBuddy' },
        { id: 'antigravity', name: 'Antigravity' },
      ];
    },
    async listModels(provider) {
      if (provider === 'workbuddy') {
        // Real DSH llm.listModels strips reasoning; resolveModelInfo supplies it.
        return wbModels.map((m) => ({ provider: 'workbuddy', id: m.id, name: m.name }));
      }
      if (provider === 'antigravity') {
        return [
          { provider: 'antigravity', id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen' },
          { provider: 'antigravity', id: 'gemini-4-neon', name: 'Gemini Neon' },
          { provider: 'antigravity', id: 'gemini-helium', name: 'Gemini Helium' },
        ];
      }
      return [];
    },
    async resolveModelInfo(provider, modelId) {
      if (provider === 'workbuddy') {
        const hit = wbModels.find((m) => m.id === modelId);
        if (!hit) throw new Error(`Unknown model ${modelId}`);
        return {
          provider: 'workbuddy',
          id: hit.id,
          name: hit.name,
          reasoning: {
            efforts: hit.efforts.map((id) => ({ id, name: id })),
            ...(hit.defaultEffort ? { defaultEffort: hit.defaultEffort } : {}),
          },
        };
      }
      if (provider === 'antigravity' && ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium'].includes(modelId)) {
        return {
          provider: 'antigravity',
          id: modelId,
          name: modelId,
          reasoning: {
            efforts: ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, name: id })),
            defaultEffort: 'high',
          },
        };
      }
      throw new Error('not found');
    },
  };

  const selection = {
    allowedRoutes() {
      return wbModels.map((m) => ({ provider: 'workbuddy', model: m.id }));
    },
  };
  const ctx = makeFakeCtx(fakeLlm, selection);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    const res1 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(res1.status, 200);
    const wbOpts1 = res1.json.options.providers.wb;
    assert.deepEqual(wbOpts1.models.map((m) => m.id), ['hy4flash', 'deepseek-v4.1-flash', 'tiny-low-only']);
    assert.deepEqual(effortsForModel('wb', 'hy4flash', res1.json.options), ['high']);
    assert.deepEqual(effortsForModel('wb', 'deepseek-v4.1-flash', res1.json.options), ['low', 'high', 'max']);
    assert.deepEqual(effortsForModel('wb', 'tiny-low-only', res1.json.options), ['low']);
    assert.equal(defaultEffortForModel('wb', 'tiny-low-only', res1.json.options), 'low');

    // Live antigravity capabilities replace agy lineup and attach real per-model efforts (including gemini-helium)
    assert.deepEqual(effortsForModel('agy', 'gemini-4-hydrogen', res1.json.options), ['low', 'medium', 'high', 'xhigh']);
    assert.ok(res1.json.options.providers.agy.models.some((m) => m.id === 'gemini-4-neon'));
    assert.ok(res1.json.options.providers.agy.models.some((m) => m.id === 'gemini-helium'));

    // Dynamic update: drop 'max' from deepseek-v4.1-flash and add a new model
    wbModels = [
      { id: 'hy4flash', name: 'Hy4 Flash · x0.03', efforts: ['high'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'brand-new-model', name: 'Brand New · x0.25', efforts: ['medium', 'max'], defaultEffort: 'medium' },
    ];

    const res2 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(res2.status, 200);
    assert.deepEqual(res2.json.options.providers.wb.models.map((m) => m.id), [
      'hy4flash',
      'deepseek-v4.1-flash',
      'brand-new-model',
    ]);
    assert.deepEqual(effortsForModel('wb', 'deepseek-v4.1-flash', res2.json.options), ['low', 'high']);
    assert.equal(defaultEffortForModel('wb', 'deepseek-v4.1-flash', res2.json.options), 'high');
    assert.deepEqual(effortsForModel('wb', 'brand-new-model', res2.json.options), ['medium', 'max']);
    assert.equal(res2.json.options.providers.wb.models.some((m) => m.id === 'tiny-low-only'), false);
  });
});

test('3) listModels-only supportedEfforts shape (without resolveModelInfo) is also supported and falls back cleanly when defaultEffort omitted', async (t) => {
  const homeDir = tempHome(t);
  const fakeLlm = {
    async listModels(provider) {
      if (provider !== 'workbuddy') return [];
      return [
        { id: 'hy4flash', reasoning: { supportedEfforts: ['high'] } },
        { id: 'custom-model', name: 'Custom Model', reasoning: { supportedEfforts: ['low', 'medium'] } },
      ];
    },
  };

  const board = createBoard({
    homeDir,
    quotaService: quotaStub,
    llm: fakeLlm,
    allowedWorkbuddyModels: ['hy4flash', 'custom-model'],
  });
  const state = await board.getState();

  // Static label fallback when name is omitted in fake
  const hy = state.options.providers.wb.models.find((m) => m.id === 'hy4flash');
  assert.equal(hy.label, 'Hy4 Flash · x0.03');
  assert.deepEqual(hy.efforts, ['high']);
  assert.equal(defaultEffortForModel('wb', 'hy4flash', state.options), 'high');

  const custom = state.options.providers.wb.models.find((m) => m.id === 'custom-model');
  assert.equal(custom.label, 'Custom Model');
  assert.deepEqual(custom.efforts, ['low', 'medium']);
  assert.equal(defaultEffortForModel('wb', 'custom-model', state.options), 'low');
});

test('4) real-shape prefs (hy4flash/max) migrates to high on state load, updates disk/memory/prompt, and POST /prefs validates against live capabilities', async (t) => {
  const homeDir = tempHome(t);
  const prefsPath = path.join(homeDir, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      agy: { model: 'gemini-4-hydrogen', effort: 'high' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'hy4flash', effort: 'max' },
    }, null, 2) + '\n',
    'utf8'
  );

  let wbCapabilities = [
    { id: 'hy4flash', name: 'Hy4 Flash · x0.03', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'low' } },
    { id: 'low-only', name: 'Low Only', reasoning: { supportedEfforts: ['low'] } },
  ];

  const fakeLlm = {
    async listModels(provider) {
      return provider === 'workbuddy' ? wbCapabilities : [];
    },
  };

  const selection = {
    allowedRoutes() {
      return wbModels.map((m) => ({ provider: 'workbuddy', model: m.id }));
    },
  };
  const ctx = makeFakeCtx(fakeLlm, selection);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    const stateRes = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(stateRes.status, 200);
    assert.deepEqual(stateRes.json.prefs, {
      agy: { model: 'gemini-4-hydrogen', effort: 'high' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'hy4flash', effort: 'high' },
      opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
    });

    // Disk persisted migrated value and preserved agy/codex
    assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')), stateRes.json.prefs);

    // Prompt text reflects migrated value and never emits reasoning_effort="max" for hy4flash
    const prompt = ctx.promptSection.text();
    assert.match(prompt, /provider "workbuddy", pass model="hy4flash" and reasoning_effort="high"/);
    assert.doesNotMatch(prompt, /reasoning_effort="max"/);

    // normalizePrefs with live options rejects hy4flash/max and accepts hy4flash/high
    assert.throws(
      () => normalizePrefs({ wb: { model: 'hy4flash', effort: 'max' } }, stateRes.json.options),
      (err) => err instanceof PrefsValidationError && err.message.includes('wb.effort')
    );
    assert.equal(
      normalizePrefs({ wb: { model: 'hy4flash', effort: 'high' } }, stateRes.json.options).wb.effort,
      'high'
    );

    // POST /prefs rejects hy4flash/max with 400 INVALID_PREFS
    const badSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-hydrogen', effort: 'high' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'hy4flash', effort: 'max' },
        },
        base: stateRes.json.prefs,
      },
    });
    assert.equal(badSave.status, 400);
    assert.equal(badSave.json.error.code, 'INVALID_PREFS');
    assert.match(badSave.json.error.message, /wb\.effort/);

    // POST /prefs accepts deepseek-v4.1-flash/max and returns live options (not static catalog)
    const okSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-hydrogen', effort: 'high' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'deepseek-v4.1-flash', effort: 'max' },
        },
        base: stateRes.json.prefs,
      },
    });
    assert.equal(okSave.status, 200);
    assert.deepEqual(okSave.json.prefs.wb, { model: 'deepseek-v4.1-flash', effort: 'max' });
    assert.deepEqual(effortsForModel('wb', 'hy4flash', okSave.json.options), ['high']);

    // Capability source changes mid-session (deepseek-v4.1-flash drops 'max') -> save with 'max' gets 400 and does not write
    wbCapabilities = [
      { id: 'hy4flash', name: 'Hy4 Flash · x0.03', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11', reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'low' } },
    ];
    const staleCapSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-neon', effort: 'high' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'deepseek-v4.1-flash', effort: 'max' },
        },
      },
    });
    assert.equal(staleCapSave.status, 400);
    assert.equal(staleCapSave.json.error.code, 'INVALID_PREFS');
    assert.equal(JSON.parse(fs.readFileSync(prefsPath, 'utf8')).agy.model, 'gemini-4-hydrogen');
  });
});

test('5) live capability source failure, timeout, and bad data degrade safely to last-good snapshot or static fallback and recover', async (t) => {
  // 5a) Never succeeded yet + error / timeout / bad data -> safe fallback to static catalog without crash or hang
  let mode = 'throw';
  const homeA = tempHome(t);
  const boardA = createBoard({
    homeDir: homeA,
    quotaService: quotaStub,
    discoveryTimeoutMs: 60,
    allowedWorkbuddyModels: [...CATALOG.providers.wb.models.map((m) => m.id), 'only-low'],
    discoverCatalog: async () => {
      if (mode === 'throw') throw new Error('llm exploded');
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'bad') return { providers: { wb: { models: [] } } };
      if (mode === 'garbage') return 'not-an-object';
      return {
        providers: {
          wb: {
            models: [
              { id: 'hy4flash', label: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
              { id: 'only-low', label: 'Only Low', efforts: ['low'], defaultEffort: 'low' },
            ],
          },
        },
      };
    },
  });

  for (const m of ['throw', 'hang', 'bad', 'garbage']) {
    mode = m;
    const state = await boardA.getState();
    assert.equal(state.ok, true);
    assert.equal(state.options.providers.wb.models.length, 17);
  }

  // Recovers as soon as source becomes healthy
  mode = 'ok';
  const recovered = await boardA.getState();
  assert.deepEqual(recovered.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'only-low']);
  assert.deepEqual(effortsForModel('wb', 'hy4flash', recovered.options), ['high']);

  // 5b) Previously succeeded -> failure / timeout / bad data keeps last-good live snapshot
  mode = 'throw';
  const afterThrow = await boardA.getState();
  assert.deepEqual(afterThrow.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'only-low']);
  assert.deepEqual(effortsForModel('wb', 'hy4flash', afterThrow.options), ['high']);

  mode = 'hang';
  const afterHang = await boardA.getState();
  assert.deepEqual(afterHang.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'only-low']);

  // Rejects hy4flash/max even while using last-good snapshot during outage
  await assert.rejects(
    () => boardA.savePrefs({
      agy: { model: 'gemini-4-hydrogen', effort: 'high' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'hy4flash', effort: 'max' },
    }),
    (err) => err instanceof PrefsValidationError && err.message.includes('wb.effort')
  );
});

test('6) live-only wb model persisted on disk survives restart once live discovery succeeds', async (t) => {
  const homeDir = tempHome(t);
  const prefsPath = path.join(homeDir, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      agy: { model: 'gemini-4-hydrogen', effort: 'high' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'live-only-model', effort: 'low' },
    }) + '\n',
    'utf8'
  );

  const board = createBoard({
    homeDir,
    quotaService: quotaStub,
    allowedWorkbuddyModels: ['live-only-model'],
    discoverCatalog: async () => ({
      providers: {
        wb: {
          models: [
            { id: 'live-only-model', label: 'Live Only', efforts: ['low', 'high'], defaultEffort: 'low' },
          ],
        },
      },
    }),
  });

  const state = await board.getState();
  assert.deepEqual(state.prefs.wb, { model: 'live-only-model', effort: 'low' });
  assert.match(board.promptText(), /model="live-only-model" and reasoning_effort="low"/);
});

const REAL_17_WB_CAPABILITIES = [
  { id: 'hy4std', name: 'Hy4 · x0.29', efforts: ['high'], defaultEffort: 'high' },
  { id: 'hy4flash', name: 'Hy4 Flash · x0.03', efforts: ['high'], defaultEffort: 'high' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'minimax-m4', name: 'MiniMax-M4 · x0.35', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'minimax-m4-highspeed', name: 'MiniMax-M4-Highspeed · x0.70', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'glm-5.4', name: 'GLM-5.4 · x0.69', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
  { id: 'glm-5.3', name: 'GLM-5.3 · x0.69', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash · x0.08', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
  { id: 'glm-5.2', name: 'GLM-5.2 · x0.79', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
  { id: 'space-bunny', name: 'Space-Bunny · x0.08', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max' },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash · x0.08', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro · x0.97', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'kimi-k3-1', name: 'Kimi-K3 · x1.62', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview · x0.77', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro · x0.51', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'step-5', name: 'Step-5 · x0.33', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'mimo-v2.6-pro', name: 'Xiaomi MiMo-V2.6-Pro · x0.13', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
];

const EXTRA_DISALLOWED_WB_MODELS = [
  { id: 'fast-model', name: 'Fast Model', efforts: ['low', 'high'], defaultEffort: 'low' },
  { id: 'balanced-model', name: 'Balanced Model', efforts: ['medium', 'high'], defaultEffort: 'medium' },
  { id: 'deep-model', name: 'Deep Model', efforts: ['high', 'max'], defaultEffort: 'high' },
  { id: 'hy4flash-free', name: 'Hy4 Flash Free', efforts: ['high'], defaultEffort: 'high' },
];

function make21ModelFakeLlm(resolvedIds = []) {
  const all21 = [...REAL_17_WB_CAPABILITIES, ...EXTRA_DISALLOWED_WB_MODELS];
  return {
    listProviders() {
      return [{ id: 'workbuddy', name: 'WorkBuddy' }];
    },
    async listModels(provider) {
      if (provider !== 'workbuddy') return [];
      return all21.map((m) => ({ provider: 'workbuddy', id: m.id, name: m.name }));
    },
    async resolveModelInfo(provider, modelId) {
      if (provider !== 'workbuddy') throw new Error(`Unknown provider ${provider}`);
      resolvedIds.push(modelId);
      const hit = all21.find((m) => m.id === modelId);
      if (!hit) throw new Error(`Unknown model ${modelId}`);
      return {
        provider: 'workbuddy',
        id: hit.id,
        name: hit.name,
        reasoning: {
          efforts: hit.efforts.map((id) => ({ id, name: id })),
          defaultEffort: hit.defaultEffort,
        },
      };
    },
  };
}

test('7) 21 live llm models intersected with 17 allowedRoutes exposes only the 17 models and keeps real efforts', async (t) => {
  const homeDir = tempHome(t);
  const resolvedIds = [];
  const fakeLlm = make21ModelFakeLlm(resolvedIds);
  const selection = {
    allowedRoutes() {
      return [
        { provider: 'antigravity', model: 'gemini-4-hydrogen' },
        ...REAL_17_WB_CAPABILITIES.map((m) => ({ provider: 'workbuddy', model: m.id })),
      ];
    },
  };

  const ctx = makeFakeCtx(fakeLlm, selection);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(res.status, 200);
    const wbIds = res.json.options.providers.wb.models.map((m) => m.id);
    assert.equal(wbIds.length, 17);
    assert.deepEqual(wbIds, REAL_17_WB_CAPABILITIES.map((m) => m.id));
    for (const forbidden of ['fast-model', 'balanced-model', 'deep-model', 'hy4flash-free']) {
      assert.equal(wbIds.includes(forbidden), false);
      assert.equal(resolvedIds.includes(forbidden), false);
    }

    // Real efforts and defaults are preserved verbatim
    assert.deepEqual(effortsForModel('wb', 'hy4flash', res.json.options), ['high']);
    assert.equal(defaultEffortForModel('wb', 'hy4flash', res.json.options), 'high');
    assert.deepEqual(effortsForModel('wb', 'hy4std', res.json.options), ['high']);
    assert.equal(defaultEffortForModel('wb', 'hy4std', res.json.options), 'high');
    assert.deepEqual(effortsForModel('wb', 'glm-5.2', res.json.options), ['high', 'xhigh']);
    assert.deepEqual(effortsForModel('wb', 'space-bunny', res.json.options), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(defaultEffortForModel('wb', 'space-bunny', res.json.options), 'max');
    assert.deepEqual(effortsForModel('wb', 'deepseek-v4.1-flash', res.json.options), ['low', 'high', 'max']);
    assert.equal(defaultEffortForModel('wb', 'deepseek-v4.1-flash', res.json.options), 'high');

    // POST /prefs rejects disallowed fast-model even though llm.listModels returned it
    const badSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-hydrogen', effort: 'high' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'fast-model', effort: 'low' },
        },
        base: res.json.prefs,
      },
    });
    assert.equal(badSave.status, 400);
    assert.equal(badSave.json.error.code, 'INVALID_PREFS');
  });
});

test('8) dynamic changes in subagentModelSelection and allowedWorkbuddyModels reflect immediately with real efforts', async (t) => {
  const homeDir = tempHome(t);
  const fakeLlm = make21ModelFakeLlm();
  let allowedIds = ['hy4flash', 'space-bunny'];
  const selection = {
    allowedRoutes() {
      return allowedIds.map((id) => ({ provider: 'workbuddy', model: id }));
    },
  };

  const ctx = makeFakeCtx(fakeLlm, selection);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    const res1 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(res1.status, 200);
    assert.deepEqual(res1.json.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'space-bunny']);
    assert.deepEqual(effortsForModel('wb', 'hy4flash', res1.json.options), ['high']);
    assert.deepEqual(effortsForModel('wb', 'space-bunny', res1.json.options), ['low', 'medium', 'high', 'xhigh', 'max']);

    // Expand allowed list dynamically to include glm-5.2 and fast-model
    allowedIds = ['hy4flash', 'space-bunny', 'glm-5.2', 'fast-model'];
    const res2 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(res2.status, 200);
    assert.deepEqual(res2.json.options.providers.wb.models.map((m) => m.id), [
      'hy4flash',
      'glm-5.2',
      'space-bunny',
      'fast-model',
    ]);
    assert.deepEqual(effortsForModel('wb', 'glm-5.2', res2.json.options), ['high', 'xhigh']);

    // Save newly allowed glm-5.2/xhigh
    const saveOk = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-hydrogen', effort: 'high' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'glm-5.2', effort: 'xhigh' },
        },
        base: res2.json.prefs,
      },
    });
    assert.equal(saveOk.status, 200);
    assert.deepEqual(saveOk.json.options.providers.wb.models.map((m) => m.id), [
      'hy4flash',
      'glm-5.2',
      'space-bunny',
      'fast-model',
    ]);
  });

  // Also test dynamic allowedWorkbuddyModels injection on createBoard
  let dynamicAllow = ['hy4flash', 'deepseek-v4.1-flash'];
  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    llm: fakeLlm,
    allowedWorkbuddyModels: () => dynamicAllow,
  });
  const s1 = await board.getState();
  assert.deepEqual(s1.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'deepseek-v4.1-flash']);
  dynamicAllow = ['hy4std'];
  const s2 = await board.getState();
  assert.deepEqual(s2.options.providers.wb.models.map((m) => m.id), ['hy4std']);
  assert.deepEqual(effortsForModel('wb', 'hy4std', s2.options), ['high']);
});

test('9) missing, undefined, throwing, or malformed subagentModelSelection falls back to static 17 intersection without leaking extra models', async (t) => {
  const fakeLlm = make21ModelFakeLlm();
  const static17Ids = CATALOG.providers.wb.models.map((m) => m.id);

  const selectionVariants = [
    undefined,
    null,
    {},
    { allowedRoutes: () => undefined },
    { allowedRoutes: () => { throw new Error('INVALID_MODEL_SELECTION_SETTINGS'); } },
    { allowedRoutes: () => [] },
    { allowedRoutes: () => [{ provider: 'workbuddy', model: '' }] },
    { allowedRoutes: () => [{ provider: 123, model: 'hy4flash' }] },
    { allowedRoutes: () => 'not-an-array' },
    { allowedRoutes: () => [{ provider: 'antigravity', model: 'gemini-4-hydrogen' }] },
  ];

  for (const variant of selectionVariants) {
    const board = createBoard({
      homeDir: tempHome(t),
      quotaService: quotaStub,
      llm: fakeLlm,
      subagentModelSelection: variant,
    });
    const state = await board.getState();
    const wbIds = state.options.providers.wb.models.map((m) => m.id);
    assert.equal(wbIds.length, 17);
    assert.deepEqual(wbIds, static17Ids);
    for (const forbidden of ['fast-model', 'balanced-model', 'deep-model', 'hy4flash-free']) {
      assert.equal(wbIds.includes(forbidden), false);
    }
    assert.deepEqual(effortsForModel('wb', 'hy4flash', state.options), ['high']);
    assert.deepEqual(effortsForModel('wb', 'space-bunny', state.options), ['low', 'medium', 'high', 'xhigh', 'max']);
  }

  // When llm fails after lastGoodCatalog is populated and allowed list shrinks, fallback filters lastGoodCatalog too
  let failLlm = false;
  let allowedList = ['hy4flash', 'space-bunny', 'glm-5.2'];
  const resilientLlm = {
    async listModels(provider) {
      if (failLlm) throw new Error('llm down');
      return fakeLlm.listModels(provider);
    },
    async resolveModelInfo(provider, id) {
      if (failLlm) throw new Error('llm down');
      return fakeLlm.resolveModelInfo(provider, id);
    },
  };
  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    llm: resilientLlm,
    allowedWorkbuddyModels: () => allowedList,
  });
  const okState = await board.getState();
  assert.deepEqual(okState.options.providers.wb.models.map((m) => m.id), ['hy4flash', 'glm-5.2', 'space-bunny']);

  failLlm = true;
  allowedList = ['hy4flash'];
  const outageState = await board.getState();
  assert.deepEqual(outageState.options.providers.wb.models.map((m) => m.id), ['hy4flash']);
  assert.deepEqual(effortsForModel('wb', 'hy4flash', outageState.options), ['high']);
});

test('10) selected wb model removed from allowed set migrates on reconcile and startup, persists, and never enters promptText', async (t) => {
  // 10a) Mid-session removal from allowed list
  const homeA = tempHome(t);
  const prefsPathA = path.join(homeA, '.dsh', 'subagent-board', 'prefs.json');
  const fakeLlm = make21ModelFakeLlm();
  let allowed = ['hy4flash', 'glm-5.4'];
  const selection = {
    allowedRoutes() {
      return allowed.map((id) => ({ provider: 'workbuddy', model: id }));
    },
  };
  const ctxA = makeFakeCtx(fakeLlm, selection);
  t.after(() => ctxA.dispose());
  apply(ctxA, { homeDir: homeA, quotaService: quotaStub });

  await withServer(ctxA, async (base) => {
    const init = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    const saveRes = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-neon', effort: 'xhigh' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'glm-5.4', effort: 'high' },
        },
        base: init.json.prefs,
      },
    });
    assert.equal(saveRes.status, 200);
    assert.match(ctxA.promptSection.text(), /model="glm-5\.4"/);

    // Now glm-5.4 is removed from allowedRoutes -> only hy4flash remains
    allowed = ['hy4flash'];
    const afterRemove = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(afterRemove.status, 200);
    assert.deepEqual(afterRemove.json.prefs, {
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'hy4flash', effort: 'high' },
      opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(prefsPathA, 'utf8')), afterRemove.json.prefs);
    const prompt = ctxA.promptSection.text();
    assert.match(prompt, /model="hy4flash" and reasoning_effort="high"/);
    assert.doesNotMatch(prompt, /glm-5\.4/);

    // Saving removed model fails with 400 INVALID_PREFS
    const rejected = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-neon', effort: 'xhigh' },
          codex: { model: 'gpt-6.3-astra', effort: 'high' },
          wb: { model: 'glm-5.4', effort: 'high' },
        },
        base: afterRemove.json.prefs,
      },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.json.error.code, 'INVALID_PREFS');
  });

  // 10b) Startup with previously-persisted disallowed model (e.g. fast-model) on disk
  const homeB = tempHome(t);
  const prefsPathB = path.join(homeB, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPathB), { recursive: true });
  fs.writeFileSync(
    prefsPathB,
    JSON.stringify({
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.2-sol', effort: 'medium' },
      wb: { model: 'fast-model', effort: 'low' },
    }, null, 2) + '\n',
    'utf8',
  );

  const boardB = createBoard({
    homeDir: homeB,
    quotaService: quotaStub,
    llm: fakeLlm,
    subagentModelSelection: {
      allowedRoutes() {
        return REAL_17_WB_CAPABILITIES.map((m) => ({ provider: 'workbuddy', model: m.id }));
      },
    },
  });

  // Even before getState(), promptText never exposes fast-model
  assert.doesNotMatch(boardB.promptText(), /fast-model/);

  const stateB = await boardB.getState();
  assert.deepEqual(stateB.prefs, {
    agy: { model: 'gemini-4-neon', effort: 'xhigh' },
    codex: { model: 'gpt-6.2-sol', effort: 'medium' },
    wb: { model: 'deepseek-v4.1-flash', effort: 'high' },
    opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPathB, 'utf8')), stateB.prefs);
  assert.doesNotMatch(boardB.promptText(), /fast-model/);
  assert.match(boardB.promptText(), /model="deepseek-v4\.1-flash" and reasoning_effort="high"/);
});

test('11) catalogSource/catalogUpdatedAt/catalogStale reflect wb live vs last-good and codex fallback merge vs static', async (t) => {
  let clock = Date.parse('2026-12-23T08:10:00.000Z');
  let failWb = false;
  let includeCodex = true;

  const fakeLlm = {
    listProviders() {
      return includeCodex
        ? [{ id: 'workbuddy' }, { id: 'codex' }]
        : [{ id: 'workbuddy' }];
    },
    async listModels(provider) {
      if (provider === 'workbuddy') {
        if (failWb) throw new Error('wb down');
        return [{ id: 'hy4flash', name: 'Hy4 Flash', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } }];
      }
      if (provider === 'codex') {
        return [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }];
      }
      return [];
    },
  };

  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    llm: fakeLlm,
    allowedWorkbuddyModels: ['hy4flash'],
  });

  // wb is replaceModels:true -> live; codex is replaceModels:false -> fallback merge + stale:true
  const s1 = await board.getState();
  assert.equal(s1.options.providers.wb.catalogSource, 'live');
  assert.equal(s1.options.providers.wb.catalogUpdatedAt, new Date(clock).toISOString());
  assert.equal(s1.options.providers.wb.catalogStale, false);

  assert.equal(s1.options.providers.codex.catalogSource, 'fallback');
  assert.equal(s1.options.providers.codex.catalogUpdatedAt, new Date(clock).toISOString());
  assert.equal(s1.options.providers.codex.catalogStale, true);

  assert.equal(s1.options.providers.agy.catalogSource, 'static');
  assert.equal(s1.options.providers.agy.catalogUpdatedAt, null);
  assert.equal(s1.options.providers.agy.catalogStale, true);

  // When both wb and codex stop returning live data -> last-good keeping prior timestamps
  clock += 60_000;
  failWb = true;
  includeCodex = false;
  const s2 = await board.getState();
  assert.equal(s2.options.providers.wb.catalogSource, 'last-good');
  assert.equal(s2.options.providers.wb.catalogUpdatedAt, s1.options.providers.wb.catalogUpdatedAt);
  assert.equal(s2.options.providers.wb.catalogStale, true);

  assert.equal(s2.options.providers.codex.catalogSource, 'last-good');
  assert.equal(s2.options.providers.codex.catalogUpdatedAt, s1.options.providers.codex.catalogUpdatedAt);
  assert.equal(s2.options.providers.codex.catalogStale, true);

  // When codex is never registered on llm -> static + null updatedAt + stale:true
  const boardNoCodex = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    llm: {
      listProviders: () => [{ id: 'workbuddy' }],
      listModels: async (p) => (p === 'workbuddy'
        ? [{ id: 'hy4flash', name: 'Hy4 Flash', reasoning: { supportedEfforts: ['high'] } }]
        : []),
    },
    allowedWorkbuddyModels: ['hy4flash'],
  });
  const s3 = await boardNoCodex.getState();
  assert.equal(s3.options.providers.codex.catalogSource, 'static');
  assert.equal(s3.options.providers.codex.catalogUpdatedAt, null);
  assert.equal(s3.options.providers.codex.catalogStale, true);
  assert.equal(s3.options.providers.wb.catalogSource, 'live');
  assert.equal(s3.options.providers.wb.catalogStale, false);
});
