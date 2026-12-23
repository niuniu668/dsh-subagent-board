import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  apply,
  BOARD_ROUTE_PREFIX,
  createBoard,
  foldAgyDiscoveredModels,
  parseAgyModelsOutput,
  resolveAgyEnvAndBin,
} from '../index.js';
import { CATALOG, defaultEffortForModel, defaultPrefs, effortsForModel } from '../lib/catalog.js';
import { normalizePrefs, PrefsValidationError } from '../lib/prefs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(__dirname, '..', 'client.js');

function tempHome(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-board-agy-list-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: null, items: [] }; },
  async refresh() { return { updatedAt: null, items: [] }; },
};

function makeFakeCtx(llm) {
  const listeners = new Map();
  const ctx = {
    routes: [],
    disposers: [],
    promptSection: null,
    get(name) {
      if (name === 'systemPrompt') {
        return { section(def) { ctx.promptSection = def; return () => { ctx.promptSection = null; }; } };
      }
      if (name === 'llm') return typeof llm === 'function' ? llm() : llm;
      return undefined;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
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

const OLD_7_AGY_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
];

const NEW_8_AGY_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
];

test('1) static CATALOG includes gemini-helium with low..xhigh efforts, default high, and keeps defaultPrefs valid', () => {
  const agy = CATALOG.providers.agy;
  assert.equal(agy.models.length, 8);
  const helium = agy.models.find((m) => m.id === 'gemini-helium');
  assert.ok(helium);
  assert.equal(helium.label, 'Gemini Helium');
  assert.deepEqual(Array.from(effortsForModel('agy', 'gemini-helium')), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(defaultEffortForModel('agy', 'gemini-helium'), 'high');

  // Default agy prefs (gemini-4-hydrogen/high) remain valid
  assert.deepEqual(defaultPrefs().agy, { model: 'gemini-4-hydrogen', effort: 'high' });
  assert.deepEqual(normalizePrefs({}).agy, { model: 'gemini-4-hydrogen', effort: 'high' });

  // gemini-helium accepts high/xhigh/low/medium, defaults omitted effort to high, rejects max
  assert.deepEqual(
    normalizePrefs({ agy: { model: 'gemini-helium', effort: 'high' } }).agy,
    { model: 'gemini-helium', effort: 'high' },
  );
  assert.deepEqual(
    normalizePrefs({ agy: { model: 'gemini-helium' } }).agy,
    { model: 'gemini-helium', effort: 'high' },
  );
  assert.throws(
    () => normalizePrefs({ agy: { model: 'gemini-helium', effort: 'max' } }),
    (err) => err instanceof PrefsValidationError && err.message.includes('agy.effort') && err.message.includes('gemini-helium'),
  );
});

test('2) dynamic antigravity provider refreshes from 7 to 8 models (adding gemini-helium), supports POST /prefs, removes retired model & updates efforts', async (t) => {
  const homeDir = tempHome(t);
  let liveAgy = OLD_7_AGY_MODELS;

  const fakeLlm = {
    listProviders() {
      return [{ id: 'antigravity', name: 'Antigravity (agy CLI)' }];
    },
    async listModels(provider) {
      if (provider !== 'antigravity') return [];
      return liveAgy.map((m) => ({ provider: 'antigravity', id: m.id, name: m.name }));
    },
    async resolveModelInfo(provider, modelId) {
      if (provider !== 'antigravity') throw new Error(`Unknown provider ${provider}`);
      const hit = liveAgy.find((m) => m.id === modelId);
      if (!hit) throw new Error(`Unknown model ${modelId}`);
      return {
        provider: 'antigravity',
        id: hit.id,
        name: hit.name,
        ...(hit.efforts ? {
          reasoning: {
            efforts: hit.efforts.map((id) => ({ id, name: id })),
            ...(hit.defaultEffort ? { defaultEffort: hit.defaultEffort } : {}),
          },
        } : {}),
      };
    },
  };

  const ctx = makeFakeCtx(fakeLlm);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    // Initially 7 models (no helium)
    const s1 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(s1.status, 200);
    assert.equal(s1.json.options.providers.agy.models.length, 7);
    assert.equal(s1.json.options.providers.agy.models.some((m) => m.id === 'gemini-helium'), false);
    assert.deepEqual(s1.json.options.providers.agy.efforts, ['low', 'medium', 'high', 'xhigh']);

    // Live source updates to 8 models (adds gemini-helium)
    liveAgy = NEW_8_AGY_MODELS;
    const s2 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(s2.status, 200);
    assert.equal(s2.json.options.providers.agy.models.length, 8);
    const helium = s2.json.options.providers.agy.models.find((m) => m.id === 'gemini-helium');
    assert.deepEqual(helium, {
      id: 'gemini-helium',
      label: 'Gemini Helium',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    assert.deepEqual(s2.json.options.providers.agy.efforts, ['low', 'medium', 'high', 'xhigh']);

    // POST /prefs rejects unsupported max for gemini-helium, accepts high
    const badSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-helium', effort: 'max' },
          codex: s2.json.prefs.codex,
          wb: s2.json.prefs.wb,
        },
        base: s2.json.prefs,
      },
    });
    assert.equal(badSave.status, 400);
    assert.equal(badSave.json.error.code, 'INVALID_PREFS');
    assert.match(badSave.json.error.message, /agy\.effort/);

    const okSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-helium', effort: 'high' },
          codex: s2.json.prefs.codex,
          wb: s2.json.prefs.wb,
        },
        base: s2.json.prefs,
      },
    });
    assert.equal(okSave.status, 200);
    assert.deepEqual(okSave.json.prefs.agy, { model: 'gemini-helium', effort: 'high' });
    assert.deepEqual(okSave.json.prefs.codex, s2.json.prefs.codex);
    assert.deepEqual(okSave.json.prefs.wb, s2.json.prefs.wb);
    assert.match(ctx.promptSection.text(), /agy_ask tool, pass model="gemini-helium" and effort="high"/);

    // Also validate removing a model and changing efforts on an existing model:
    // select gemini-4-carbon first, then remove gemini-4-carbon & narrow gemini-helium to [low, medium]
    const carbonSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-4-carbon', effort: 'medium' },
          codex: okSave.json.prefs.codex,
          wb: okSave.json.prefs.wb,
        },
        base: okSave.json.prefs,
      },
    });
    assert.equal(carbonSave.status, 200);

    liveAgy = NEW_8_AGY_MODELS
      .filter((m) => m.id !== 'gemini-4-carbon')
      .map((m) => (m.id === 'gemini-helium'
        ? { ...m, efforts: ['low', 'medium'], defaultEffort: 'medium' }
        : m));

    const s3 = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(s3.status, 200);
    assert.equal(s3.json.options.providers.agy.models.some((m) => m.id === 'gemini-4-carbon'), false);
    assert.deepEqual(effortsForModel('agy', 'gemini-helium', s3.json.options), ['low', 'medium']);
    assert.equal(defaultEffortForModel('agy', 'gemini-helium', s3.json.options), 'medium');

    // Removed agy model migrated on reconcile while codex and wb remain intact
    assert.deepEqual(s3.json.prefs.agy, { model: 'gemini-4-hydrogen', effort: 'high' });
    assert.deepEqual(s3.json.prefs.codex, carbonSave.json.prefs.codex);
    assert.deepEqual(s3.json.prefs.wb, carbonSave.json.prefs.wb);

    // Narrowed gemini-helium rejects xhigh now
    const badHeliumXhigh = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-helium', effort: 'xhigh' },
          codex: s3.json.prefs.codex,
          wb: s3.json.prefs.wb,
        },
        base: s3.json.prefs,
      },
    });
    assert.equal(badHeliumXhigh.status, 400);
    assert.equal(badHeliumXhigh.json.error.code, 'INVALID_PREFS');
  });
});

test('3) foldAgyDiscoveredModels and llm listModels-only slug folding aggregate 23 agy slugs, preserve orchestrators, and handle duplicates/unknowns', async (t) => {
  const raw23Slugs = [
    { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
    { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
    { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
    { id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
    { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
    { id: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
    { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
    { id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
    { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
    { id: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { id: 'gemini-helium-high', name: 'Gemini Helium (High)' }, // duplicate slug
    { id: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
    { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
    { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
    { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
    { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
    { id: 'gemini-solo-medium', name: 'Lone Gemini Medium' }, // lone suffixed slug without siblings -> verbatim
    { id: 'custom-preview-v1', name: 'Custom Preview' }, // unknown non-gemini/claude slug -> verbatim
  ];

  const folded = foldAgyDiscoveredModels(raw23Slugs);
  assert.deepEqual(folded.map((m) => m.id), [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'gemini-solo-medium',
    'custom-preview-v1',
  ]);
  const helium = folded.find((m) => m.id === 'gemini-helium');
  assert.equal(helium.name, 'Gemini Helium');
  assert.deepEqual(helium.reasoning, { supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' });

  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    llm: {
      async listModels(provider) {
        return provider === 'antigravity' ? raw23Slugs : [];
      },
    },
  });
  const state = await board.getState();
  assert.deepEqual(effortsForModel('agy', 'gemini-helium', state.options), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(defaultEffortForModel('agy', 'gemini-helium', state.options), 'high');
  assert.deepEqual(effortsForModel('agy', 'claude-opus-5-5', state.options), ['low', 'medium', 'high']);
  assert.equal(state.options.providers.agy.models.find((m) => m.id === 'gemini-pro-orchestrator').efforts, undefined);
  assert.ok(state.options.providers.agy.models.some((m) => m.id === 'custom-preview-v1'));
});

test('4) agy discovery failure/timeout falls back to lastGood or static catalog (with helium), and pre-probe fallback does not clobber saved helium prefs', async (t) => {
  // 4a) Outage before any success -> static catalog with gemini-helium, rejects max
  const homeA = tempHome(t);
  const boardA = createBoard({
    homeDir: homeA,
    quotaService: quotaStub,
    discoveryTimeoutMs: 50,
    llm: {
      listProviders() { return [{ id: 'antigravity', name: 'Antigravity' }]; },
      async listModels() { return new Promise(() => {}); },
    },
  });
  const fallbackState = await boardA.getState();
  assert.ok(fallbackState.options.providers.agy.models.some((m) => m.id === 'gemini-helium'));
  assert.deepEqual(effortsForModel('agy', 'gemini-helium', fallbackState.options), ['low', 'medium', 'high', 'xhigh']);
  await assert.rejects(
    () => boardA.savePrefs({
      agy: { model: 'gemini-helium', effort: 'max' },
      codex: fallbackState.prefs.codex,
      wb: fallbackState.prefs.wb,
    }),
    (err) => err instanceof PrefsValidationError && err.message.includes('agy.effort'),
  );

  // 4b) Success followed by failure -> keeps lastGood live agy snapshot (including custom live model)
  let fail = false;
  const boardB = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    llm: {
      listProviders() { return [{ id: 'antigravity', name: 'Antigravity' }]; },
      async listModels() {
        if (fail) throw new Error('antigravity down');
        return [
          ...NEW_8_AGY_MODELS.map((m) => ({ provider: 'antigravity', id: m.id, name: m.name })),
          { provider: 'antigravity', id: 'gemini-5-alpha', name: 'Gemini 5 Alpha' },
        ];
      },
      async resolveModelInfo(_p, id) {
        if (fail) throw new Error('antigravity down');
        return {
          provider: 'antigravity',
          id,
          name: id,
          reasoning: { efforts: ['low', 'medium', 'high', 'xhigh'].map((e) => ({ id: e, name: e })), defaultEffort: 'high' },
        };
      },
    },
  });
  const sOk = await boardB.getState();
  assert.ok(sOk.options.providers.agy.models.some((m) => m.id === 'gemini-5-alpha'));
  fail = true;
  const sOutage = await boardB.getState();
  assert.ok(sOutage.options.providers.agy.models.some((m) => m.id === 'gemini-5-alpha'));

  // 4c) dsh-agy-link pre-probe DEFAULT_FALLBACK_MODELS on startup does not wipe saved gemini-helium,
  // and llm/adapters-updated refreshes to live 8 models once ready
  const homeC = tempHome(t);
  const prefsPathC = path.join(homeC, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPathC), { recursive: true });
  fs.writeFileSync(
    prefsPathC,
    JSON.stringify({
      agy: { model: 'gemini-helium', effort: 'xhigh' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'deepseek-v4.1-flash', effort: 'low' },
    }, null, 2) + '\n',
    'utf8',
  );

  let ready = false;
  const preProbeFallback = [
    { provider: 'antigravity', id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
    { provider: 'antigravity', id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { provider: 'antigravity', id: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator (Argon)' },
    { provider: 'antigravity', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { provider: 'antigravity', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { provider: 'antigravity', id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { provider: 'antigravity', id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ];
  const ctxC = makeFakeCtx({
    listProviders() { return [{ id: 'antigravity', name: 'Antigravity' }]; },
    async listModels() {
      return ready
        ? NEW_8_AGY_MODELS.map((m) => ({ provider: 'antigravity', id: m.id, name: m.name }))
        : preProbeFallback;
    },
    async resolveModelInfo(_p, id) {
      const hit = NEW_8_AGY_MODELS.find((m) => m.id === id);
      return {
        provider: 'antigravity',
        id,
        name: hit ? hit.name : id,
        ...(hit && hit.efforts ? {
          reasoning: {
            efforts: hit.efforts.map((e) => ({ id: e, name: e })),
            defaultEffort: hit.defaultEffort,
          },
        } : {}),
      };
    },
  });
  t.after(() => ctxC.dispose());
  apply(ctxC, { homeDir: homeC, quotaService: quotaStub });
  await new Promise((r) => setTimeout(r, 25));

  // Saved gemini-helium survived pre-probe fallback
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPathC, 'utf8')).agy, { model: 'gemini-helium', effort: 'xhigh' });
  assert.match(ctxC.promptSection.text(), /model="gemini-helium" and effort="xhigh"/);

  // Boot probe finishes and emits llm/adapters-updated
  ready = true;
  ctxC.emit('llm/adapters-updated');
  await withServer(ctxC, async (base) => {
    const s = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(s.status, 200);
    assert.equal(s.json.options.providers.agy.models.length, 8);
    assert.deepEqual(s.json.prefs.agy, { model: 'gemini-helium', effort: 'xhigh' });
  });
});

test('5) client helpers dynamically render and validate gemini-helium and its efforts without hardcoding', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const loaded = [];
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded.push(entry); } } },
    console,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(source, sandbox, { filename: CLIENT_PATH });
  const factoryResult = loaded[0].factory((id) => {
    assert.equal(id, 'react');
    return {
      createElement: () => ({}),
      useState: (v) => [v, () => {}],
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    };
  });
  const h = factoryResult.__test;
  const options = {
    providers: {
      agy: {
        label: 'agy',
        models: NEW_8_AGY_MODELS.map((m) => ({
          id: m.id,
          label: m.name,
          ...(m.efforts ? { efforts: m.efforts, defaultEffort: m.defaultEffort } : {}),
        })),
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultPrefs: { model: 'gemini-4-hydrogen', effort: 'high' },
      },
      codex: { label: 'codex', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' }], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultPrefs: { model: 'gpt-6.3-astra', effort: 'high' } },
      wb: { label: 'wb', models: [{ id: 'hy4flash', label: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' }], efforts: ['high'], defaultPrefs: { model: 'hy4flash', effort: 'high' } },
    },
  };

  assert.deepEqual(Array.from(h.getEffortsForModel(options, 'agy', 'gemini-helium')), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(h.getDefaultEffortForModel(options, 'agy', 'gemini-helium'), 'high');
  assert.equal(
    h.isValidPrefsPayload(
      {
        agy: { model: 'gemini-helium', effort: 'high' },
        codex: { model: 'gpt-6.3-astra', effort: 'high' },
        wb: { model: 'hy4flash', effort: 'high' },
      },
      ['agy', 'codex', 'wb'],
      options,
    ),
    true,
  );
  assert.equal(
    h.isValidPrefsPayload(
      {
        agy: { model: 'gemini-helium', effort: 'max' },
        codex: { model: 'gpt-6.3-astra', effort: 'high' },
        wb: { model: 'hy4flash', effort: 'high' },
      },
      ['agy', 'codex', 'wb'],
      options,
    ),
    false,
  );

  // Switching from a model with 'max' effort (if legacy) to gemini-helium auto-adjusts effort to 'high'
  const initState = {
    savedPrefs: { agy: { model: 'gemini-pro-orchestrator', effort: 'max' }, codex: { model: 'gpt-6.3-astra', effort: 'high' }, wb: { model: 'hy4flash', effort: 'high' } },
    draft: { agy: { model: 'gemini-pro-orchestrator', effort: 'max' }, codex: { model: 'gpt-6.3-astra', effort: 'high' }, wb: { model: 'hy4flash', effort: 'high' } },
    localEdits: {},
    editBase: {},
  };
  const edited = h.applyLocalFieldEdit(initState, 'agy', 'model', 'gemini-helium', options);
  assert.equal(edited.draft.agy.model, 'gemini-helium');
  assert.equal(edited.draft.agy.effort, 'high');
});

const REAL_23_AGY_CLI_STDOUT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

function createFakeAgySpawn(handler) {
  const calls = [];
  const spawnImpl = (cmd, args, options) => {
    const child = new EventEmitter();
    child.pid = 51000 + calls.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killedWith = [];
    child.closed = false;
    child.kill = (sig = 'SIGTERM') => {
      child.killedWith.push(sig);
      if (!child.closed) {
        child.closed = true;
        queueMicrotask(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', null, sig);
        });
      }
      return true;
    };
    const record = { cmd, args, options, child };
    calls.push(record);
    queueMicrotask(() => handler(record));
    return child;
  };
  return { spawnImpl, calls };
}

test('6) parseAgyModelsOutput + foldAgyDiscoveredModels parse 23-line CLI stdout, out-of-order/duplicates/lone suffix, and empty/noise safely', () => {
  const parsed23 = parseAgyModelsOutput(`\uFEFF${REAL_23_AGY_CLI_STDOUT.replace(/\n/g, '\r\n')}`);
  assert.equal(parsed23.length, 23);
  const folded8 = foldAgyDiscoveredModels(parsed23);
  assert.deepEqual(folded8.map((m) => m.id), [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ]);
  const helium = folded8.find((m) => m.id === 'gemini-helium');
  assert.equal(helium.name, 'Gemini Helium');
  assert.deepEqual(helium.reasoning, { supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' });

  const carbon = folded8.find((m) => m.id === 'gemini-4-carbon');
  assert.equal(carbon.name, 'Gemini Carbon');
  assert.deepEqual(carbon.reasoning, { supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' });

  const opus = folded8.find((m) => m.id === 'claude-opus-5-5');
  assert.equal(opus.name, 'Claude Opus 5.5');
  assert.deepEqual(opus.reasoning, { supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' });

  const orch = folded8.find((m) => m.id === 'gemini-pro-orchestrator');
  assert.equal(orch.name, 'Orchestrator (Carbon)');
  assert.equal(orch.reasoning, undefined);

  // Out-of-order bare+suffixed, duplicate slugs, lone suffix, status/warning lines
  const messyStdout = [
    'Fetching available models...',
    'Warning: proxy notice',
    'gemini-helium-low\tgemini-helium-low',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-helium-high\tGemini Helium (High)', // duplicate
    'gemini-solo-medium\tLone Gemini Medium',
    'error: ignored trailer',
  ].join('\n');
  const messyFolded = foldAgyDiscoveredModels(parseAgyModelsOutput(messyStdout));
  assert.deepEqual(messyFolded.map((m) => m.id), ['gemini-helium', 'gemini-solo-medium']);
  assert.equal(messyFolded[0].name, 'Gemini Helium');
  assert.deepEqual(messyFolded[0].reasoning, { supportedEfforts: ['low', 'high'], defaultEffort: 'high' });

  // Empty / noise-only stdout -> empty array
  assert.deepEqual(parseAgyModelsOutput(''), []);
  assert.deepEqual(parseAgyModelsOutput('Fetching available models...\nPlease sign in\n'), []);
});

test('7) Host CLI warmup is non-blocking, authoritative over stale 7-model llm, preserves saved helium prefs, and validates POST /prefs', async (t) => {
  const homeDir = tempHome(t);
  const prefsPath = path.join(homeDir, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      agy: { model: 'gemini-helium', effort: 'xhigh' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
      wb: { model: 'deepseek-v4.1-flash', effort: 'low' },
    }, null, 2) + '\n',
    'utf8',
  );

  // Stale llm provider keeps returning only 7 models (no gemini-helium)
  const staleLlm = {
    listProviders() {
      return [{ id: 'antigravity', name: 'Antigravity' }];
    },
    async listModels(provider) {
      if (provider !== 'antigravity') return [];
      return OLD_7_AGY_MODELS.map((m) => ({ provider: 'antigravity', id: m.id, name: m.name }));
    },
    async resolveModelInfo(_p, id) {
      const hit = OLD_7_AGY_MODELS.find((m) => m.id === id);
      if (!hit) throw new Error('not found');
      return {
        provider: 'antigravity',
        id: hit.id,
        name: hit.name,
        ...(hit.efforts ? {
          reasoning: {
            efforts: hit.efforts.map((e) => ({ id: e, name: e })),
            defaultEffort: hit.defaultEffort,
          },
        } : {}),
      };
    },
  };

  let cliCalls = 0;
  let releaseCli;
  const cliGate = new Promise((resolve) => { releaseCli = resolve; });

  const ctx = makeFakeCtx(staleLlm);
  t.after(() => ctx.dispose());
  apply(ctx, {
    homeDir,
    quotaService: quotaStub,
    agyModelsWaitMs: 25,
    runAgyModels: async () => {
      cliCalls += 1;
      await cliGate;
      return REAL_23_AGY_CLI_STDOUT;
    },
  });

  await withServer(ctx, async (base) => {
    // Before CLI warmup finishes, GET /state does not block (< 2s) and falls back to 7 llm models
    // WITHOUT clobbering saved gemini-helium/xhigh in prefs.json
    const t0 = Date.now();
    const sPending = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    const elapsed = Date.now() - t0;
    assert.equal(sPending.status, 200);
    assert.ok(elapsed < 1000, `expected non-blocking GET /state, took ${elapsed}ms`);
    assert.equal(sPending.json.options.providers.agy.models.length, 7);
    assert.deepEqual(sPending.json.prefs.agy, { model: 'gemini-helium', effort: 'xhigh' });
    assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')).agy, { model: 'gemini-helium', effort: 'xhigh' });

    // Complete CLI warmup in background
    releaseCli();
    await new Promise((r) => setTimeout(r, 25));

    // After CLI warmup finishes, GET /state returns all 8 CLI models including gemini-helium
    // even though staleLlm still only returns 7 models!
    const sReady = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(sReady.status, 200);
    assert.equal(cliCalls, 1, 'warmup and concurrent state must share single CLI spawn');
    assert.equal(sReady.json.options.providers.agy.models.length, 8);
    const helium = sReady.json.options.providers.agy.models.find((m) => m.id === 'gemini-helium');
    assert.deepEqual(helium, {
      id: 'gemini-helium',
      label: 'Gemini Helium',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });

    // POST /prefs accepts gemini-helium/high and rejects gemini-helium/max + unknown model
    const badMax = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-helium', effort: 'max' },
          codex: sReady.json.prefs.codex,
          wb: sReady.json.prefs.wb,
        },
        base: sReady.json.prefs,
      },
    });
    assert.equal(badMax.status, 400);
    assert.equal(badMax.json.error.code, 'INVALID_PREFS');

    const badUnknown = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-unknown-model', effort: 'high' },
          codex: sReady.json.prefs.codex,
          wb: sReady.json.prefs.wb,
        },
        base: sReady.json.prefs,
      },
    });
    assert.equal(badUnknown.status, 400);
    assert.equal(badUnknown.json.error.code, 'INVALID_PREFS');

    const okSave = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
      method: 'POST',
      body: {
        prefs: {
          agy: { model: 'gemini-helium', effort: 'high' },
          codex: sReady.json.prefs.codex,
          wb: sReady.json.prefs.wb,
        },
        base: sReady.json.prefs,
      },
    });
    assert.equal(okSave.status, 200);
    assert.deepEqual(okSave.json.prefs.agy, { model: 'gemini-helium', effort: 'high' });
    assert.match(ctx.promptSection.text(), /model="gemini-helium" and effort="high"/);
  });
});

test('8) when CLI is not ready/failed and no llm provider exists, static CATALOG (8 models with helium) is used', async (t) => {
  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    runAgyModels: async () => {
      throw new Error('agy CLI failed');
    },
  });
  const s = await board.getState();
  assert.equal(s.options.providers.agy.models.length, 8);
  assert.ok(s.options.providers.agy.models.some((m) => m.id === 'gemini-helium'));
  assert.deepEqual(effortsForModel('agy', 'gemini-helium', s.options), ['low', 'medium', 'high', 'xhigh']);
});

test('9) CLI cache TTL expiry, concurrent deduplication, timeout/error keeping lastGood, force refresh, and dispose abort', async (t) => {
  let clock = 1_000_000;
  let mode = 'ok';
  let spawnCount = 0;
  let delayMs = 5;
  let capturedSignals = [];

  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    agyModelsCacheTtlMs: 300_000,
    agyModelsRetryCooldownMs: 30_000,
    agyModelsTimeoutMs: 60,
    agyModelsWaitMs: 30,
    runAgyModels: async ({ signal }) => {
      spawnCount += 1;
      capturedSignals.push(signal);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (mode === 'hang') {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (mode === 'fail') {
        throw new Error('network failed with Bearer secret_token');
      }
      if (mode === 'updated') {
        return `${REAL_23_AGY_CLI_STDOUT}\ngemini-5-preview-high\tGemini 5 Preview (High)\ngemini-5-preview-low\tGemini 5 Preview (Low)\n`;
      }
      return REAL_23_AGY_CLI_STDOUT;
    },
  });
  t.after(() => board.dispose());

  // Initial concurrent getState calls share one spawn
  const [s1a, s1b] = await Promise.all([board.getState(), board.getState()]);
  assert.equal(spawnCount, 1);
  assert.equal(s1a.options.providers.agy.models.length, 8);
  assert.equal(s1b.options.providers.agy.models.length, 8);

  // Within TTL -> cache hit, no new spawn
  clock += 100_000;
  await board.getState();
  assert.equal(spawnCount, 1);

  // Advance past 5m TTL, simulate failure -> keeps lastGood 8 models, respects retry cooldown
  clock += 250_000;
  mode = 'fail';
  const sAfterFail = await board.getState();
  assert.equal(spawnCount, 2);
  assert.equal(sAfterFail.options.providers.agy.models.length, 8);
  assert.ok(sAfterFail.options.providers.agy.models.some((m) => m.id === 'gemini-helium'));

  // Within 30s retry cooldown -> does not hammer CLI
  clock += 5_000;
  await board.getState();
  assert.equal(spawnCount, 2);

  // Advance past cooldown & simulate timeout -> times out cleanly, keeps lastGood
  clock += 30_000;
  mode = 'hang';
  delayMs = 0;
  const sBeforeTimeout = await board.getState();
  assert.equal(spawnCount, 3);
  assert.equal(sBeforeTimeout.options.providers.agy.models.length, 8);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(capturedSignals[2].aborted, true);

  // Force refresh (?refresh=1) bypasses cooldown and recovers with updated list
  mode = 'updated';
  delayMs = 5;
  const sRecovered = await board.getState({ force: true });
  assert.equal(spawnCount, 4);
  assert.equal(sRecovered.options.providers.agy.models.length, 9);
  assert.ok(sRecovered.options.providers.agy.models.some((m) => m.id === 'gemini-5-preview'));

  // refreshQuota('agy') triggers non-blocking CLI background refresh too
  clock += 1_000; // still within TTL, so only force refresh triggers
  mode = 'ok';
  await board.refreshQuota('agy');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCount, 5);
  const sAfterQuotaRefresh = await board.getState();
  assert.equal(sAfterQuotaRefresh.options.providers.agy.models.length, 8);

  // Dispose aborts an in-flight hang cleanly
  mode = 'hang';
  delayMs = 0;
  void board.getState({ force: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(spawnCount, 6);
  board.dispose();
  assert.equal(capturedSignals[5].aborted, true);
});

test('10) resolveAgyEnvAndBin + default spawn runner read proxyUrl/agyBin from config (no hardcoded 7900), support isolated vs systemHome accounts, and handle errors safely', async (t) => {
  // 10a) SyncedConfigRef proxyUrl & agyBin + systemHome:true primary account (does not overwrite HOME)
  const homeA = tempHome(t);
  fs.mkdirSync(path.join(homeA, '.dsh', 'agy-accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(homeA, '.dsh', 'agy-accounts', 'pool.json'),
    JSON.stringify({
      activeId: 'acc_primary',
      accounts: [
        { id: 'acc_primary', enabled: true, systemHome: true, dir: '', proxyUrl: 'http://127.0.0.1:19999' },
      ],
    }),
    'utf8',
  );
  const ctxA = {
    get(name) {
      if (name === 'config') {
        return {
          resolveConfigByPackage(pkg) {
            if (pkg !== 'dsh-agy-link') return undefined;
            return {
              getSnapshot() {
                return { agyBin: 'C:\\custom\\agy.exe', proxyUrl: 'http://127.0.0.1:18888' };
              },
            };
          },
        };
      }
      return undefined;
    },
  };
  const resolvedA = resolveAgyEnvAndBin({
    ctx: ctxA,
    homeDir: homeA,
    baseEnv: { HOME: 'C:\\RealHome', USERPROFILE: 'C:\\RealHome', PATH: 'C:\\bin' },
    platform: 'win32',
  });
  assert.equal(resolvedA.agyBin, 'C:\\custom\\agy.exe');
  assert.equal(resolvedA.env.HTTP_PROXY, 'http://127.0.0.1:18888');
  assert.equal(resolvedA.env.HTTPS_PROXY, 'http://127.0.0.1:18888');
  assert.equal(resolvedA.env.ALL_PROXY, 'http://127.0.0.1:18888');
  assert.equal(resolvedA.env.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(resolvedA.env.HOME, 'C:\\RealHome');
  assert.equal(resolvedA.env.USERPROFILE, 'C:\\RealHome');

  // 10b) Pool fallback proxyUrl + isolated account (systemHome:false, non-empty dir) relocates HOME/USERPROFILE
  const homeB = tempHome(t);
  const isoDir = path.join(homeB, '.dsh', 'agy-accounts', 'acc_iso');
  fs.mkdirSync(isoDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeB, '.dsh', 'agy-accounts', 'pool.json'),
    JSON.stringify({
      activeId: 'acc_iso',
      accounts: [
        { id: 'acc_iso', enabled: true, systemHome: false, dir: isoDir, proxyUrl: 'http://127.0.0.1:17777' },
      ],
    }),
    'utf8',
  );
  const resolvedB = resolveAgyEnvAndBin({
    ctx: { get: () => undefined },
    homeDir: homeB,
    baseEnv: { HOME: '/real/home', USERPROFILE: 'C:\\RealHome' },
    platform: 'win32',
  });
  assert.equal(resolvedB.agyBin, 'agy');
  assert.equal(resolvedB.env.HTTP_PROXY, 'http://127.0.0.1:17777');
  assert.equal(resolvedB.env.HTTPS_PROXY, 'http://127.0.0.1:17777');
  assert.equal(resolvedB.env.ALL_PROXY, 'http://127.0.0.1:17777');
  assert.equal(resolvedB.env.HOME, isoDir);
  assert.equal(resolvedB.env.USERPROFILE, isoDir);
  assert.equal(resolvedB.env.GEMINI_CLI_HOME, path.join(isoDir, '.gemini'));

  // 10c) apply(ctx) passes resolved proxy env + cmd shim handling to spawnImpl and parses stdout
  const { spawnImpl, calls } = createFakeAgySpawn((rec) => {
    rec.child.stderr.write('stderr SECRET_KEY_SHOULD_NOT_LEAK\n');
    rec.child.stdout.write(REAL_23_AGY_CLI_STDOUT);
    rec.child.stdout.end();
    rec.child.stderr.end();
    rec.child.emit('close', 0);
  });
  const ctxC = makeFakeCtx(undefined);
  ctxC.get = (name) => {
    if (name === 'config') {
      return {
        resolveConfigByPackage(pkg) {
          return pkg === 'dsh-agy-link'
            ? { get: () => ({ proxyUrl: 'http://127.0.0.1:16666', agyBin: 'C:\\tools\\agy.cmd' }) }
            : undefined;
        },
      };
    }
    return undefined;
  };
  t.after(() => ctxC.dispose());
  apply(ctxC, {
    homeDir: homeA,
    quotaService: quotaStub,
    agyPlatform: 'win32',
    agyBaseEnv: { PATH: 'C:\\bin' },
    agySpawnImpl: spawnImpl,
    agyModelsWaitMs: 100,
  });

  await withServer(ctxC, async (base) => {
    await new Promise((r) => setTimeout(r, 30));
    const s = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(s.status, 200);
    assert.equal(s.json.options.providers.agy.models.length, 8);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'cmd.exe');
    assert.deepEqual(calls[0].args, ['/d', '/s', '/c', 'C:\\tools\\agy.cmd models']);
    assert.equal(calls[0].options.env.HTTP_PROXY, 'http://127.0.0.1:16666');
    assert.equal(calls[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:16666');
    assert.equal(calls[0].options.env.ALL_PROXY, 'http://127.0.0.1:16666');
    assert.equal(calls[0].options.env.NO_PROXY, 'localhost,127.0.0.1,::1');
  });

  // 10d) spawn error (non-zero exit & timeout kill) falls back safely without leaking stderr
  const { spawnImpl: failSpawn, calls: failCalls } = createFakeAgySpawn((rec) => {
    if (failCalls.length === 1) {
      rec.child.stderr.write('LEAK_CHECK_SECRET');
      rec.child.emit('close', 2);
    }
    // call 2 hangs until timeout kills it
  });
  const boardD = createBoard({
    homeDir: homeA,
    quotaService: quotaStub,
    agySpawnImpl: failSpawn,
    agyModelsTimeoutMs: 40,
    agyModelsWaitMs: 80,
    agyModelsRetryCooldownMs: 0,
  });
  const sErr = await boardD.getState();
  assert.equal(sErr.options.providers.agy.models.length, 8); // static fallback
  const sTimeout = await boardD.getState({ force: true });
  assert.equal(sTimeout.options.providers.agy.models.length, 8);
  assert.ok(failCalls[1].child.killedWith.includes('SIGKILL'));
});

test('11) catalogSource/catalogUpdatedAt/catalogStale metadata for agy CLI live, cache, last-good, static, and force refresh with fixed clock', async (t) => {
  let clock = Date.parse('2026-12-23T08:00:00.000Z');
  let mode = 'ok';

  const board = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    now: () => clock,
    agyModelsCacheTtlMs: 300_000,
    agyModelsRetryCooldownMs: 30_000,
    agyModelsTimeoutMs: 100,
    agyModelsWaitMs: 80,
    runAgyModels: async () => {
      if (mode === 'fail') throw new Error('agy error Bearer secret_xyz');
      return REAL_23_AGY_CLI_STDOUT;
    },
  });
  t.after(() => board.dispose());

  // First load -> live
  const s1 = await board.getState();
  assert.equal(s1.options.providers.agy.catalogSource, 'live');
  assert.equal(s1.options.providers.agy.catalogUpdatedAt, new Date(clock).toISOString());
  assert.equal(s1.options.providers.agy.catalogStale, false);
  assert.equal(s1.options.providers.agy.catalogError, undefined);
  // Providers without llm / opencodeCatalog are honestly labeled static
  for (const pid of ['codex', 'wb', 'opencode']) {
    assert.equal(s1.options.providers[pid].catalogSource, 'static', `${pid} should be static`);
    assert.equal(s1.options.providers[pid].catalogUpdatedAt, null, `${pid} updatedAt should be null`);
    assert.equal(s1.options.providers[pid].catalogStale, true, `${pid} should be stale`);
  }

  // Within TTL -> cache
  clock += 60_000;
  const s2 = await board.getState();
  assert.equal(s2.options.providers.agy.catalogSource, 'cache');
  assert.equal(s2.options.providers.agy.catalogUpdatedAt, s1.options.providers.agy.catalogUpdatedAt);
  assert.equal(s2.options.providers.agy.catalogStale, false);

  // Forced refresh on a non-advancing clock still marks 'live'
  const sForce = await board.getState({ force: true });
  assert.equal(sForce.options.providers.agy.catalogSource, 'live');
  assert.equal(sForce.options.providers.agy.catalogStale, false);

  // Past TTL and failing -> last-good + stale + redacted error
  clock += 300_000;
  mode = 'fail';
  const sFail = await board.getState();
  assert.equal(sFail.options.providers.agy.catalogSource, 'last-good');
  assert.equal(sFail.options.providers.agy.catalogUpdatedAt, sForce.options.providers.agy.catalogUpdatedAt);
  assert.equal(sFail.options.providers.agy.catalogStale, true);
  assert.match(sFail.options.providers.agy.catalogError, /\[redacted\]/);
  assert.doesNotMatch(sFail.options.providers.agy.catalogError, /secret_xyz/);

  // Brand new board with failing CLI and no llm -> static + null updatedAt + stale
  const boardStatic = createBoard({
    homeDir: tempHome(t),
    quotaService: quotaStub,
    agyModelsWaitMs: 80,
    runAgyModels: async () => { throw new Error('cli missing'); },
  });
  t.after(() => boardStatic.dispose());
  const sStatic = await boardStatic.getState();
  assert.equal(sStatic.options.providers.agy.catalogSource, 'static');
  assert.equal(sStatic.options.providers.agy.catalogUpdatedAt, null);
  assert.equal(sStatic.options.providers.agy.catalogStale, true);
  assert.match(sStatic.options.providers.agy.catalogError, /cli missing/);
});
