import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, BOARD_ROUTE_PREFIX } from '../index.js';
import { defaultEffortForModel, effortsForModel } from '../lib/catalog.js';

const REFRESH_PATH = `${BOARD_ROUTE_PREFIX}/models/refresh`;
const AUTHORIZE_PATH = `${BOARD_ROUTE_PREFIX}/models/authorize`;
const UPSTREAM_BROWSER_ROUTE = '/plugins/dsh-connect-workbuddy/models/refresh?region=cn';
const SECRET_TOKEN = 'sk-wb-super-secret-987654321';
const MODEL_SELECTION_ENTRY_NAME = '@deepseek-ai/dsh-tool-subagent/model-selection-settings';

function tempHome(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-board-wb-refresh-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: null, items: [] }; },
  async refresh() { return { updatedAt: null, items: [] }; },
};

function makeFakeCtx(llm, subagentModelSelection, configEditor) {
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
      if (name === 'configEditor') return typeof configEditor === 'function' ? configEditor() : configEditor;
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

async function jsonRequest(base, routePath, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + routePath, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

function rawRequest(base, routePath, { method = 'POST', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const url = new URL(base + routePath);
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeFixture(overrides = {}) {
  let wbModels = [
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
  ];
  let allowedIds = ['hy4flash', 'deepseek-v4.1-flash'];
  let listModelsError = null;
  let upstreamCalls = 0;
  let runWbUpstreamRefresh = async () => {
    upstreamCalls += 1;
    return { accepted: true };
  };

  const fakeLlm = {
    listProviders() { return [{ id: 'workbuddy', name: 'WorkBuddy' }]; },
    async listModels(provider) {
      if (provider !== 'workbuddy') return [];
      if (listModelsError) throw listModelsError;
      return wbModels.map((m) => ({ provider: 'workbuddy', id: m.id, name: m.name }));
    },
    async resolveModelInfo(provider, modelId) {
      const hit = wbModels.find((m) => m.id === modelId);
      if (!hit) throw new Error('unknown model');
      return {
        provider: 'workbuddy',
        id: hit.id,
        name: hit.name,
        reasoning: {
          efforts: hit.efforts.map((id) => ({ id, name: id })),
          ...(hit.defaultEffort ? { defaultEffort: hit.defaultEffort } : {}),
        },
      };
    },
  };
  const selection = {
    allowedRoutes() { return allowedIds.map((id) => ({ provider: 'workbuddy', model: id })); },
  };

  return {
    fakeLlm,
    selection,
    setWbModels(next) { wbModels = next; },
    setAllowedIds(next) { allowedIds = next; },
    setListModelsError(err) { listModelsError = err; },
    setRunWbUpstreamRefresh(fn) { runWbUpstreamRefresh = fn; },
    get upstreamCalls() { return upstreamCalls; },
    get runWbUpstreamRefresh() { return (...args) => runWbUpstreamRefresh(...args); },
    ...overrides,
  };
}

function mount(t, fixture, applyOverrides = {}) {
  const homeDir = tempHome(t);
  const ctx = makeFakeCtx(fixture.fakeLlm, fixture.selection, fixture.configEditor);
  t.after(() => ctx.dispose());
  apply(ctx, {
    homeDir,
    quotaService: quotaStub,
    runWbUpstreamRefresh: fixture.runWbUpstreamRefresh,
    ...applyOverrides,
  });
  return ctx;
}

/**
 * Offline stand-in for @deepseek-ai/dsh-config-editor's entries()/configuration()/editRow().
 * Mirrors the real editRow contract: change(current, inherited) returns the complete
 * next raw config, which replaces the row's config and is reflected on entry.options.config.
 */
function makeFakeConfigEditor(options = {}) {
  let config = {
    enabled: options.enabled ?? true,
    allowedModels: structuredClone(options.allowedModels ?? []),
    ...(options.defaultModel !== undefined ? { defaultModel: structuredClone(options.defaultModel) } : {}),
    ...(options.extra ?? {}),
  };
  const inherited = options.inherited ?? { enabled: false, allowedModels: [], defaultModel: undefined };
  const editInherited = options.entriesOnly ? {} : inherited;
  const entry = {
    options: {
      id: 'subagent-model-selection-settings',
      name: options.name ?? MODEL_SELECTION_ENTRY_NAME,
      get config() { return config; },
    },
  };
  const editor = {
    editCalls: 0,
    entry,
    get config() { return config; },
    entries() {
      if (options.entriesThrows) throw new Error(`entries failed: Bearer ${SECRET_TOKEN}`);
      return options.entries ?? [entry];
    },
    async editRow(target, change) {
      editor.editCalls += 1;
      if (target !== entry) throw new Error('Configuration entry is no longer available');
      if (options.failEdit) throw options.failEdit;
      const current = structuredClone(target.options.config ?? {});
      const next = change(current, structuredClone(editInherited));
      config = next;
    },
  };
  if (!options.entriesOnly) {
    editor.configuration = () => {
      if (options.configurationThrows) throw new Error(`configuration failed: Bearer ${SECRET_TOKEN}`);
      return [{ entry, inherited: structuredClone(inherited), override: structuredClone(config), inserted: false }];
    };
  }
  return editor;
}

test('1) POST models/refresh refreshes upstream and returns the latest live wb provider view', async (t) => {
  const fixture = makeFixture();
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const before = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(before.status, 200);
    const updatedBefore = before.json.options.providers.wb.catalogUpdatedAt;

    fixture.setWbModels([
      { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
      { id: 'brand-new-wb', name: 'Brand New WB', efforts: ['medium', 'max'], defaultEffort: 'medium' },
    ]);
    fixture.setAllowedIds(['hy4flash', 'deepseek-v4.1-flash', 'brand-new-wb']);

    const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(fixture.upstreamCalls, 1);
    assert.deepEqual(res.json.upstream, {
      attempted: true,
      accepted: true,
      note: 'Upstream model catalog refreshed',
    });
    assert.equal(res.json.upstream.browserRoute, undefined);

    const wb = res.json.provider;
    assert.deepEqual(wb.models.map((m) => m.id), ['hy4flash', 'deepseek-v4.1-flash', 'brand-new-wb']);
    assert.equal(wb.catalogSource, 'live');
    assert.equal(wb.catalogStale, false);
    assert.ok(typeof wb.catalogUpdatedAt === 'string' && !Number.isNaN(Date.parse(wb.catalogUpdatedAt)));
    assert.ok(!updatedBefore || Date.parse(wb.catalogUpdatedAt) >= Date.parse(updatedBefore));
    assert.deepEqual(effortsForModel('wb', 'brand-new-wb', { providers: { wb } }), ['medium', 'max']);
    assert.equal(defaultEffortForModel('wb', 'brand-new-wb', { providers: { wb } }), 'medium');
    assert.ok(wb.defaultPrefs && typeof wb.defaultPrefs.model === 'string' && typeof wb.defaultPrefs.effort === 'string');

    // Subsequent GET /state sees the same refreshed catalog.
    const after = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(after.status, 200);
    assert.deepEqual(after.json.options.providers.wb.models.map((m) => m.id), wb.models.map((m) => m.id));
  });
});

test('2) default Host path returns the exact same-origin browserRoute when upstream requires browser auth', async (t) => {
  const fixture = makeFixture();
  fixture.setRunWbUpstreamRefresh(null);
  const homeDir = tempHome(t);
  // No runWbUpstreamRefresh injected: Host must not forge cookies or call upstream.
  const ctx = makeFakeCtx(fixture.fakeLlm, fixture.selection);
  t.after(() => ctx.dispose());
  apply(ctx, { homeDir, quotaService: quotaStub });

  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.upstream.attempted, false);
    assert.equal(res.json.upstream.accepted, false);
    assert.equal(res.json.upstream.browserRoute, UPSTREAM_BROWSER_ROUTE);
    assert.equal(res.json.upstream.browserMethod, 'POST');
    assert.match(res.json.upstream.note, /browser authentication/i);
    assert.equal(res.json.provider.catalogSource, 'live');
    assert.deepEqual(res.json.provider.models.map((m) => m.id), ['hy4flash', 'deepseek-v4.1-flash']);

    // Also verify an injected runner that explicitly asks for browser fallback.
    const ctx2 = makeFakeCtx(fixture.fakeLlm, fixture.selection);
    t.after(() => ctx2.dispose());
    apply(ctx2, {
      homeDir: tempHome(t),
      quotaService: quotaStub,
      runWbUpstreamRefresh: async () => ({ accepted: false, needsBrowser: true }),
    });
    await withServer(ctx2, async (base2) => {
      const res2 = await jsonRequest(base2, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res2.status, 200);
      assert.equal(res2.json.upstream.attempted, true);
      assert.equal(res2.json.upstream.accepted, false);
      assert.equal(res2.json.upstream.browserRoute, UPSTREAM_BROWSER_ROUTE);
      assert.equal(res2.json.upstream.browserMethod, 'POST');
    });
  });
});

test('3) upstream failure or timeout still resolves the current wb catalog without leaking error details', async (t) => {
  const fixture = makeFixture();
  fixture.setRunWbUpstreamRefresh(async () => {
    throw new Error(`upstream auth failed with Bearer ${SECRET_TOKEN} and body {"cookie":"session=abc","token":"${SECRET_TOKEN}"}`);
  });
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.upstream.attempted, true);
    assert.equal(res.json.upstream.accepted, false);
    assert.ok(!res.text.includes(SECRET_TOKEN));
    assert.ok(!res.text.includes('session=abc'));
    assert.equal(res.json.provider.catalogSource, 'live');
    assert.deepEqual(res.json.provider.models.map((m) => m.id), ['hy4flash', 'deepseek-v4.1-flash']);

    // A runner that never settles is cut short by the injected timeout.
    fixture.setRunWbUpstreamRefresh(() => new Promise(() => {}));
    const slowCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection);
    t.after(() => slowCtx.dispose());
    apply(slowCtx, {
      homeDir: tempHome(t),
      quotaService: quotaStub,
      runWbUpstreamRefresh: fixture.runWbUpstreamRefresh,
      wbUpstreamRefreshTimeoutMs: 60,
    });
    await withServer(slowCtx, async (base2) => {
      const start = Date.now();
      const res2 = await jsonRequest(base2, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.ok(Date.now() - start < 3000);
      assert.equal(res2.status, 200);
      assert.equal(res2.json.ok, true);
      assert.equal(res2.json.upstream.attempted, true);
      assert.equal(res2.json.upstream.accepted, false);
      assert.equal(res2.json.provider.catalogSource, 'live');
    });
  });
});

test('4) only provider "wb" is accepted; method, origin and loopback guards match existing routes', async (t) => {
  const fixture = makeFixture();
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    for (const body of [undefined, {}, { provider: 'agy' }, { provider: 'codex' }, { provider: null }, { provider: 'WB' }]) {
      const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body });
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error.code, 'INVALID_PROVIDER');
      assert.equal(fixture.upstreamCalls, 0);
    }
    const badJson = await fetch(base + REFRESH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, 'BAD_REQUEST');

    const getRes = await jsonRequest(base, REFRESH_PATH, { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');
    assert.equal(getRes.json.error.code, 'METHOD_NOT_ALLOWED');

    const crossOrigin = await jsonRequest(base, REFRESH_PATH, {
      method: 'POST',
      body: { provider: 'wb' },
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.error.code, 'FORBIDDEN_ORIGIN');

    const foreignHost = await rawRequest(base, REFRESH_PATH, {
      method: 'POST',
      body: { provider: 'wb' },
      headers: { Host: 'evil.example' },
    });
    assert.equal(foreignHost.status, 403);
    assert.equal(foreignHost.json.error.code, 'FORBIDDEN_CLIENT');
    assert.equal(fixture.upstreamCalls, 0);

    const route = ctx.routes.find((r) => r.path === REFRESH_PATH);
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'anonymous');
  });
});

test('5) refresh honors the llm ∩ allowedRoutes intersection and degrades safely when catalog discovery fails', async (t) => {
  const fixture = makeFixture();
  fixture.setAllowedIds(['hy4flash']);
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.provider.models.map((m) => m.id), ['hy4flash']);

    // Catalog discovery throws with a secret in the message -> sanitized fallback.
    fixture.setListModelsError(new Error(`listModels failed: Bearer ${SECRET_TOKEN}`));
    const fail = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(fail.status, 200);
    assert.equal(fail.json.ok, true);
    assert.ok(!fail.text.includes(SECRET_TOKEN));
    assert.equal(fail.json.provider.catalogSource, 'last-good');
    assert.equal(fail.json.provider.catalogStale, true);
    assert.deepEqual(fail.json.provider.models.map((m) => m.id), ['hy4flash']);
    assert.equal(fail.json.provider.catalogError, 'WorkBuddy catalog discovery failed');
  });
});

test('6) refresh leaves codex/agy/opencode options, prefs, prompt, quota and /refresh untouched', async (t) => {
  const fixture = makeFixture();
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const before = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(before.status, 200);
    const promptBefore = ctx.promptSection.text();

    fixture.setWbModels([
      { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
      { id: 'extra-wb-model', name: 'Extra', efforts: ['low'], defaultEffort: 'low' },
    ]);
    fixture.setAllowedIds(['hy4flash', 'deepseek-v4.1-flash', 'extra-wb-model']);
    const refreshed = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.provider.models.length, 3);

    const after = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(after.status, 200);
    for (const id of ['agy', 'codex', 'opencode']) {
      assert.deepEqual(after.json.options.providers[id], before.json.options.providers[id], `provider ${id} changed`);
    }
    assert.deepEqual(after.json.prefs, before.json.prefs);
    assert.deepEqual(after.json.quota, before.json.quota);
    assert.equal(ctx.promptSection.text(), promptBefore);

    const quotaRefresh = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/refresh`, { method: 'POST', body: { provider: 'workbuddy' } });
    assert.equal(quotaRefresh.status, 200);
    assert.equal(quotaRefresh.json.ok, true);
    assert.deepEqual(quotaRefresh.json.quota, { updatedAt: null, items: [] });
  });
});

test('7) POST models/authorize appends only missing real upstream wb routes and preserves other config fields', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
    { id: 'brand-new-wb', name: 'Brand New WB', efforts: ['medium', 'max'], defaultEffort: 'medium' },
    { id: 'qwen4-max', name: 'Qwen4 Max', efforts: ['high'], defaultEffort: 'high' },
  ]);
  const editor = makeFakeConfigEditor({
    enabled: true,
    defaultModel: { provider: 'workbuddy', model: 'hy4flash' },
    extra: { customFlag: 'keep-me' },
    allowedModels: [
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      { provider: 'codex', model: 'gpt-6.3-astra' },
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
      { provider: 'workbuddy', model: 'forged-not-upstream' },
    ],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const before = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(before.status, 200);
    const promptBefore = ctx.promptSection.text();

    const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
      ok: true,
      added: [
        { provider: 'workbuddy', model: 'brand-new-wb' },
        { provider: 'workbuddy', model: 'qwen4-max' },
      ],
      upstreamTotal: 4,
      allowedTotal: 5,
      changed: true,
    });
    assert.equal(editor.editCalls, 1);
    assert.equal(editor.config.enabled, true);
    assert.equal(editor.config.customFlag, 'keep-me');
    assert.deepEqual(editor.config.defaultModel, { provider: 'workbuddy', model: 'hy4flash' });
    assert.deepEqual(editor.config.allowedModels, [
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      { provider: 'codex', model: 'gpt-6.3-astra' },
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
      { provider: 'workbuddy', model: 'forged-not-upstream' },
      { provider: 'workbuddy', model: 'brand-new-wb' },
      { provider: 'workbuddy', model: 'qwen4-max' },
    ]);

    // Authorize never mutates provider state, prefs, prompt, or quota.
    const after = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
    assert.equal(after.status, 200);
    for (const id of ['agy', 'codex', 'opencode']) {
      assert.deepEqual(after.json.options.providers[id], before.json.options.providers[id], `provider ${id} changed`);
    }
    assert.deepEqual(after.json.options.providers.wb.models, before.json.options.providers.wb.models);
    assert.deepEqual(after.json.prefs, before.json.prefs);
    assert.deepEqual(after.json.quota, before.json.quota);
    assert.equal(ctx.promptSection.text(), promptBefore);
  });
});

test('8) authorize is idempotent: second call returns added:[] and never invokes editRow', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
    { id: 'brand-new-wb', name: 'Brand New WB', efforts: ['medium', 'max'], defaultEffort: 'medium' },
  ]);
  const editor = makeFakeConfigEditor({
    allowedModels: [
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    ],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const first = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(first.status, 200);
    assert.equal(first.json.changed, true);
    assert.deepEqual(first.json.added, [{ provider: 'workbuddy', model: 'brand-new-wb' }]);
    assert.equal(editor.editCalls, 1);

    const second = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, { ok: true, added: [], upstreamTotal: 3, allowedTotal: 3, changed: false });
    assert.equal(editor.editCalls, 1);
  });
});

test('9) authorize composes inherited/current in editRow and preserves inherited-only fields', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
    { id: 'new-from-inherited', name: 'New', efforts: ['low'], defaultEffort: 'low' },
  ]);
  const editor = makeFakeConfigEditor({
    enabled: true,
    inherited: {
      enabled: false,
      allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
      inheritedOnly: 'keep-inherited',
    },
    allowedModels: [{ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, [
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'new-from-inherited' },
    ]);
    assert.equal(res.json.allowedTotal, 3);
    assert.equal(editor.editCalls, 1);
    assert.equal(editor.config.enabled, true);
    assert.equal(editor.config.inheritedOnly, 'keep-inherited');
    assert.deepEqual(editor.config.allowedModels.map((r) => r.model), [
      'deepseek-v4.1-flash',
      'hy4flash',
      'new-from-inherited',
    ]);
  });
});

test('9b) authorize works with entries()-only configEditor (no configuration() method)', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
    { id: 'new-from-entries', name: 'New', efforts: ['low'], defaultEffort: 'low' },
  ]);
  const editor = makeFakeConfigEditor({
    entriesOnly: true,
    allowedModels: [{ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, [
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'new-from-entries' },
    ]);
    assert.equal(res.json.allowedTotal, 3);
    assert.equal(editor.editCalls, 1);
    assert.deepEqual(editor.config.allowedModels.map((r) => r.model), [
      'deepseek-v4.1-flash',
      'hy4flash',
      'new-from-entries',
    ]);
  });
});

test('10) authorize error paths: missing configEditor/entry -> 501, read/write failures -> 500 sanitized, override -> 409', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
  ]);

  // No configEditor at all.
  {
    const ctx = mount(t, fixture);
    await withServer(ctx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 501);
      assert.equal(res.json.error.code, 'AUTHORIZE_UNAVAILABLE');
    });
  }

  // configEditor present but without editRow, or target entry missing.
  for (const editor of [
    { configuration: () => [], entries: () => [], editRow: async () => {} },
    { configuration: () => [], entries: () => [], editRow: undefined },
  ]) {
    const ctx = makeFakeCtx(fixture.fakeLlm, fixture.selection, editor);
    t.after(() => ctx.dispose());
    apply(ctx, { homeDir: tempHome(t), quotaService: quotaStub });
    await withServer(ctx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 501);
      assert.equal(res.json.error.code, 'AUTHORIZE_UNAVAILABLE');
    });
  }

  // editRow throws with credentials in its message -> fixed short error.
  {
    const editor = makeFakeConfigEditor({
      allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
      failEdit: new Error(`editRow failed: Bearer ${SECRET_TOKEN} session=abc`),
    });
    const localCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection, editor);
    t.after(() => localCtx.dispose());
    apply(localCtx, { homeDir: tempHome(t), quotaService: quotaStub });
    await withServer(localCtx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, 'AUTHORIZE_FAILED');
      assert.ok(!res.text.includes(SECRET_TOKEN));
      assert.ok(!res.text.includes('session=abc'));
      assert.equal(editor.editCalls, 1);
    });
  }

  // configuration() throws -> sanitized 500 and no editRow.
  {
    const editor = makeFakeConfigEditor({
      allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
      configurationThrows: true,
    });
    const localCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection, editor);
    t.after(() => localCtx.dispose());
    apply(localCtx, { homeDir: tempHome(t), quotaService: quotaStub });
    await withServer(localCtx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, 'AUTHORIZE_FAILED');
      assert.ok(!res.text.includes(SECRET_TOKEN));
      assert.equal(editor.editCalls, 0);
    });
  }

  // Overridden by higher layer -> explicit 409.
  {
    const editor = makeFakeConfigEditor({
      allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
      failEdit: new Error('Configuration for "subagent-model-selection-settings" is overridden by a home patch or command-line overlay'),
    });
    const localCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection, editor);
    t.after(() => localCtx.dispose());
    apply(localCtx, { homeDir: tempHome(t), quotaService: quotaStub });
    await withServer(localCtx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 409);
      assert.equal(res.json.error.code, 'AUTHORIZE_OVERRIDDEN');
    });
  }

  // Upstream llm.listModels failure -> 500, no config write.
  {
    const editor = makeFakeConfigEditor({ allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }] });
    fixture.setListModelsError(new Error(`llm failed: Bearer ${SECRET_TOKEN}`));
    const localCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection, editor);
    t.after(() => localCtx.dispose());
    apply(localCtx, { homeDir: tempHome(t), quotaService: quotaStub });
    await withServer(localCtx, async (base) => {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, 'AUTHORIZE_FAILED');
      assert.ok(!res.text.includes(SECRET_TOKEN));
      assert.equal(editor.editCalls, 0);
    });
  }
});

test('11) authorize guards match refresh and GET/state + models/refresh never touch the allowlist', async (t) => {
  const fixture = makeFixture();
  const editor = makeFakeConfigEditor({
    allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    for (const body of [undefined, {}, { provider: 'agy' }, { provider: 'codex' }, { provider: null }, { provider: 'WB' }]) {
      const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body });
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
      assert.equal(res.json.error.code, 'INVALID_PROVIDER');
    }
    const badJson = await fetch(base + AUTHORIZE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, 'BAD_REQUEST');

    const getRes = await jsonRequest(base, AUTHORIZE_PATH, { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');
    assert.equal(getRes.json.error.code, 'METHOD_NOT_ALLOWED');

    const crossOrigin = await jsonRequest(base, AUTHORIZE_PATH, {
      method: 'POST', body: { provider: 'wb' }, headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.error.code, 'FORBIDDEN_ORIGIN');

    const foreignHost = await rawRequest(base, AUTHORIZE_PATH, {
      method: 'POST', body: { provider: 'wb' }, headers: { Host: 'evil.example' },
    });
    assert.equal(foreignHost.status, 403);
    assert.equal(foreignHost.json.error.code, 'FORBIDDEN_CLIENT');

    const route = ctx.routes.find((r) => r.path === AUTHORIZE_PATH);
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'anonymous');

    // GET /state (including forced refresh), polling, and models/refresh must not authorize.
    assert.equal((await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`)).status, 200);
    assert.equal((await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state?refresh=1`)).status, 200);
    assert.equal((await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } })).status, 200);
    fixture.setWbModels([
      { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash', name: 'DS Flash', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
      { id: 'new-after-polling', name: 'New', efforts: ['low'], defaultEffort: 'low' },
    ]);
    assert.equal((await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`)).status, 200);
    assert.equal((await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } })).status, 200);
    assert.equal(editor.editCalls, 0);
    assert.deepEqual(editor.config.allowedModels, [{ provider: 'workbuddy', model: 'hy4flash' }]);

    // Only the explicit authorize route writes the allowlist.
    const authorized = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.json.changed, true);
    assert.equal(editor.editCalls, 1);
  });
});

test('12) concurrent authorize requests are serialized and report only the additions each actually wrote', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'new-a', name: 'New A', efforts: ['low'], defaultEffort: 'low' },
    { id: 'new-b', name: 'New B', efforts: ['low'], defaultEffort: 'low' },
  ]);
  const editor = makeFakeConfigEditor({
    allowedModels: [{ provider: 'workbuddy', model: 'hy4flash' }],
  });
  // Delay editRow completion so both HTTP requests are in flight together if not serialized.
  const baseEditRow = editor.editRow;
  let releaseFirst;
  let firstEntered = false;
  editor.editRow = async (target, change) => {
    if (!firstEntered) {
      firstEntered = true;
      await new Promise((resolve) => { releaseFirst = resolve; });
    }
    return baseEditRow(target, change);
  };
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const p1 = jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const p2 = jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(editor.editCalls, 0, 'second authorize must wait for the first editRow to finish');
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.json.changed, true);
    assert.deepEqual(r1.json.added.map((r) => r.model), ['new-a', 'new-b']);
    assert.equal(r2.json.changed, false);
    assert.deepEqual(r2.json.added, []);
    assert.equal(editor.editCalls, 1, 'idempotent second run must not call editRow');
  });
});

test('13) authorize deduplicates existing routes and sanitizes entries() read failures', async (t) => {
  const fixture = makeFixture();
  fixture.setWbModels([
    { id: 'hy4flash', name: 'Hy4 Flash', efforts: ['high'], defaultEffort: 'high' },
    { id: 'new-wb', name: 'New WB', efforts: ['low'], defaultEffort: 'low' },
  ]);
  const editor = makeFakeConfigEditor({
    allowedModels: [
      { provider: 'codex', model: 'gpt-6.3-astra' },
      { provider: 'codex', model: 'gpt-6.3-astra' },
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'hy4flash' },
    ],
  });
  fixture.configEditor = editor;
  const ctx = mount(t, fixture);
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, [{ provider: 'workbuddy', model: 'new-wb' }]);
    assert.deepEqual(editor.config.allowedModels, [
      { provider: 'codex', model: 'gpt-6.3-astra' },
      { provider: 'workbuddy', model: 'hy4flash' },
      { provider: 'workbuddy', model: 'new-wb' },
    ]);
  });

  // entriesOnly editor whose entries() throws -> sanitized 500 AUTHORIZE_FAILED.
  const entriesFailEditor = makeFakeConfigEditor({
    entriesOnly: true,
    entriesThrows: true,
    allowedModels: [],
  });
  const localCtx = makeFakeCtx(fixture.fakeLlm, fixture.selection, entriesFailEditor);
  t.after(() => localCtx.dispose());
  apply(localCtx, { homeDir: tempHome(t), quotaService: quotaStub });
  await withServer(localCtx, async (base) => {
    const res = await jsonRequest(base, AUTHORIZE_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'AUTHORIZE_FAILED');
    assert.ok(!res.text.includes(SECRET_TOKEN));
    assert.equal(entriesFailEditor.editCalls, 0);
  });
});

test('14) models/refresh discoverCatalog fallback supports flat provider shape and replaceModels:false metadata', async (t) => {
  const ctx = makeFakeCtx(undefined, { allowedRoutes: () => [{ provider: 'workbuddy', model: 'hy4flash' }] }, undefined);
  t.after(() => ctx.dispose());
  apply(ctx, {
    homeDir: tempHome(t),
    quotaService: quotaStub,
    runWbUpstreamRefresh: async () => ({ accepted: false, needsBrowser: true }),
    discoverCatalog: async () => ({
      wb: {
        replaceModels: false,
        models: [{ id: 'hy4flash', label: 'Hy4 Flash Live Label', efforts: ['high'], defaultEffort: 'high' }],
      },
    }),
  });
  await withServer(ctx, async (base) => {
    const res = await jsonRequest(base, REFRESH_PATH, { method: 'POST', body: { provider: 'wb' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.upstream.browserRoute, UPSTREAM_BROWSER_ROUTE);
    const wb = res.json.provider;
    assert.equal(wb.catalogSource, 'fallback');
    assert.equal(wb.catalogStale, true);
    assert.ok(wb.models.some((m) => m.id === 'hy4flash'));
    assert.ok(wb.models.every((m) => m.id !== 'brand-new-not-allowed'));
  });
});
