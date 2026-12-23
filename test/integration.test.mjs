import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apply,
  buildPreferencePrompt,
  createBoard,
  BOARD_ROUTE_PREFIX,
} from '../index.js';

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'subagent-board-int-'));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '# keep this comment',
    'model = "gpt-6.2-sol"',
    'model_reasoning_effort = "medium"',
    '',
    '[profiles.keep]',
    'model = "table-local-model"',
    'model_reasoning_effort = "table-local-effort"',
    '',
  ].join('\r\n'), 'utf8');
  return home;
}

function fakeQuota(initial) {
  let failures = false;
  const calls = { get: 0, refresh: [] };
  let snapshot = initial ?? {
    updatedAt: '2026-12-18T05:00:00.000Z',
    items: [
      { id: 'opencode-go', label: 'OpenCode Go', ok: true, stale: false, windows: [{ id: 'rolling', name: '5h', usedPercent: 8, remainingPercent: 92, resetsAt: '2026-12-18T07:49:39.000Z' }], credits: null, plan: null, accounts: null, updatedAt: '2026-12-18T05:00:00.000Z', lastSuccessAt: '2026-12-18T05:00:00.000Z', error: null },
      { id: 'agy', label: 'agy', ok: true, stale: false, windows: [], credits: null, plan: null, accounts: [], updatedAt: '2026-12-18T05:00:00.000Z', lastSuccessAt: '2026-12-18T05:00:00.000Z', error: null },
      { id: 'codex', label: 'Codex', ok: true, stale: false, windows: [], credits: null, plan: 'plus', accounts: null, updatedAt: '2026-12-18T05:00:00.000Z', lastSuccessAt: '2026-12-18T05:00:00.000Z', error: null },
      { id: 'workbuddy', label: 'WorkBuddy', ok: true, stale: false, windows: [], credits: { balance: 2972.03, unit: 'credits' }, plan: null, accounts: null, updatedAt: '2026-12-18T05:00:00.000Z', lastSuccessAt: '2026-12-18T05:00:00.000Z', error: null },
    ],
  };
  return {
    calls,
    setFailures(value) { failures = value; },
    setSnapshot(value) { snapshot = value; },
    async getSnapshot({ force = false } = {}) {
      calls.get++;
      if (failures) throw new Error('quota backend exploded with token oc_secret123');
      return { ...snapshot, ...(force ? { forceSeen: true } : {}) };
    },
    async refresh({ provider } = {}) {
      calls.refresh.push(provider ?? null);
      if (failures) throw new Error('refresh failed');
      return { ...snapshot, refreshed: provider ?? 'all' };
    },
  };
}

function fakeCtx() {
  const ctx = {
    routes: [],
    disposers: [],
    promptSection: null,
    get(name) {
      if (name === 'systemPrompt') {
        return { section(def) { ctx.promptSection = def; return () => { ctx.promptSection = null; }; } };
      }
      if (name === 'credentials') return undefined;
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
          const index = ctx.routes.indexOf(route);
          if (index >= 0) ctx.routes.splice(index, 1);
        };
      },
    },
    dispose() {
      for (const disposer of this.disposers.splice(0).reverse()) disposer();
    },
  };
  return ctx;
}

async function withServer(ctx, run) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((candidate) => candidate.path === pathname);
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
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function jsonRequest(base, path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: response.status, headers: response.headers, json, text };
}

test('buildPreferencePrompt names exact agy/wb/codex preferences and the no-prefix wb rule', () => {
  const text = buildPreferencePrompt({
    agy: { model: 'gemini-4-neon', effort: 'xhigh' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'glm-5.4', effort: 'max' },
  });
  assert.match(text, /agy_ask tool, pass model="gemini-4-neon" and effort="xhigh"/);
  assert.match(text, /provider "workbuddy", pass model="glm-5\.4" and reasoning_effort="max"/);
  assert.match(text, /Do not prepend "workbuddy\/"/);
  assert.match(text, /model="gpt-6\.3-astra" and reasoning_effort="high"/);
});

test('createBoard seeds first-run Codex prefs from config.toml and reports quota safely', async () => {
  const home = makeHome();
  try {
    const quota = fakeQuota();
    const board = createBoard({ homeDir: home, quotaService: quota });
    const state = await board.getState();
    assert.equal(state.ok, true);
    assert.equal(state.prefs.codex.model, 'gpt-6.2-sol');
    assert.equal(state.prefs.codex.effort, 'medium');
    assert.equal(state.prefs.agy.model, 'gemini-4-hydrogen');
  assert.deepEqual(Object.keys(state.options.providers), ['agy', 'codex', 'wb', 'opencode']);
    assert.equal(state.quota.items.length, 4);
    assert.equal(state.codex.model, 'gpt-6.2-sol');
    assert.equal(existsSync(join(home, '.dsh', 'subagent-board', 'prefs.json')), true);

    quota.setFailures(true);
    const degraded = await board.getState();
    assert.equal(degraded.ok, true);
    assert.deepEqual(degraded.quota.items, []);
    assert.doesNotMatch(JSON.stringify(degraded), /oc_secret123/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Host routes: state, prefs persistence, codex atomic update, refresh, validation and errors', async () => {
  const home = makeHome();
  const quota = fakeQuota();
  const ctx = fakeCtx();
  apply(ctx, { homeDir: home, quotaService: quota });

  assert.equal(ctx.routes.length, 5);
  assert.deepEqual(ctx.routes.map((r) => r.path).sort(), [
    `${BOARD_ROUTE_PREFIX}/models/authorize`,
    `${BOARD_ROUTE_PREFIX}/models/refresh`,
    `${BOARD_ROUTE_PREFIX}/prefs`,
    `${BOARD_ROUTE_PREFIX}/refresh`,
    `${BOARD_ROUTE_PREFIX}/state`,
  ]);
  // DSH plugin routes opt out of cookie admission and enforce loopback + same-origin checks themselves.
  assert.ok(ctx.routes.every((r) => r.kind === 'exact' && r.auth === 'anonymous'));
  assert.ok(ctx.promptSection);
  assert.equal(ctx.promptSection.name, 'subagent-board');
  assert.equal(typeof ctx.promptSection.text, 'function');
  assert.match(ctx.promptSection.text(), /gpt-6\.2-sol/);

  const configPath = join(home, '.codex', 'config.toml');
  const originalConfig = readFileSync(configPath);

  try {
    await withServer(ctx, async (base) => {
      // GET state
      let response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.json.ok, true);
      assert.equal(response.json.prefs.codex.model, 'gpt-6.2-sol');
      assert.equal(response.json.options.providers.wb.defaultPrefs.model, 'deepseek-v4.1-flash');
      assert.equal(response.json.quota.updatedAt, '2026-12-18T05:00:00.000Z');
      assert.equal(response.json.codex.model, 'gpt-6.2-sol');
      assert.equal(quota.calls.get >= 1, true);

      // GET state?refresh=1 forces quota refresh on the adapter
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state?refresh=1`);
      assert.equal(response.status, 200);
      assert.equal(response.json.quota.forceSeen, true);

      // Method guard
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/state`, { method: 'POST', body: {} });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'GET');
      assert.equal(response.json.error.code, 'METHOD_NOT_ALLOWED');

      // Cross-origin POST is refused before doing anything
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: { prefs: { agy: { model: 'gemini-4-neon', effort: 'low' } } },
      });
      assert.equal(response.status, 403);
      assert.equal(response.json.error.code, 'FORBIDDEN_ORIGIN');
      assert.deepEqual(readFileSync(configPath), originalConfig);

      // Invalid JSON / invalid prefs
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, { method: 'POST', body: '{nope' });
      assert.equal(response.status, 400);
      assert.equal(response.json.error.code, 'BAD_REQUEST');

      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
        method: 'POST',
        body: { prefs: { agy: { model: 'not-a-model', effort: 'low' }, codex: { model: 'gpt-6.2-sol', effort: 'medium' }, wb: { model: 'glm-5.4', effort: 'high' } } },
      });
      assert.equal(response.status, 400);
      assert.equal(response.json.error.code, 'INVALID_PREFS');
      assert.deepEqual(readFileSync(configPath), originalConfig);

      // Save agy + wb only: config.toml is not rewritten, prefs persist, prompt reflects new values
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
        method: 'POST',
        body: {
          prefs: {
            agy: { model: 'gemini-4-neon', effort: 'xhigh' },
            codex: { model: 'gpt-6.2-sol', effort: 'medium' },
            wb: { model: 'glm-5.4', effort: 'max' },
          },
        },
      });
      assert.equal(response.status, 200);
      assert.equal(response.json.ok, true);
      assert.equal(response.json.prefs.agy.model, 'gemini-4-neon');
      assert.equal(response.json.prefs.wb.effort, 'max');
      assert.equal(response.json.codex.changed, false);
      assert.deepEqual(readFileSync(configPath), originalConfig);
      assert.match(ctx.promptSection.text(), /model="gemini-4-neon" and effort="xhigh"/);
      assert.match(ctx.promptSection.text(), /model="glm-5\.4" and reasoning_effort="max"/);
      const savedOnDisk = JSON.parse(readFileSync(join(home, '.dsh', 'subagent-board', 'prefs.json'), 'utf8'));
      assert.equal(savedOnDisk.agy.model, 'gemini-4-neon');
      assert.equal(savedOnDisk.wb.effort, 'max');

      // Save with a Codex change: only two top-level keys change, backup is made, table keys stay untouched
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/prefs`, {
        method: 'POST',
        body: {
          prefs: {
            agy: { model: 'gemini-4-neon', effort: 'xhigh' },
            codex: { model: 'gpt-6.3-astra', effort: 'high' },
            wb: { model: 'glm-5.4', effort: 'max' },
          },
        },
      });
      assert.equal(response.status, 200);
      assert.equal(response.json.codex.changed, true);
      assert.equal(response.json.codex.backupCreated, true);
      assert.equal(typeof response.json.codex.backupPath, 'string');
      assert.equal(existsSync(response.json.codex.backupPath), true);
      assert.deepEqual(readFileSync(response.json.codex.backupPath), originalConfig);
      const updated = readFileSync(configPath, 'utf8');
      assert.match(updated, /^# keep this comment\r\nmodel = "gpt-6\.3-astra"\r\nmodel_reasoning_effort = "high"\r\n/);
      assert.match(updated, /\[profiles\.keep\]\r\nmodel = "table-local-model"\r\nmodel_reasoning_effort = "table-local-effort"/);
      assert.match(ctx.promptSection.text(), /gpt-6\.3-astra/);
      assert.equal(ctx.promptSection.text().includes('table-local-model'), false);

      // Refresh endpoint: valid + invalid provider
      const before = quota.calls.refresh.length;
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/refresh`, { method: 'POST', body: { provider: 'codex' } });
      assert.equal(response.status, 200);
      assert.equal(response.json.ok, true);
      assert.equal(response.json.quota.refreshed, 'codex');
      assert.deepEqual(quota.calls.refresh.slice(before), ['codex']);
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/refresh`, { method: 'POST', body: { provider: 'bogus' } });
      assert.equal(response.status, 400);
      assert.equal(response.json.error.code, 'INVALID_PROVIDER');
      assert.deepEqual(quota.calls.refresh.slice(before + 1), []);
      response = await jsonRequest(base, `${BOARD_ROUTE_PREFIX}/refresh`, { method: 'GET' });
      assert.equal(response.status, 405);
    });

    // A fresh board (simulating plugin restart) reads the persisted values and the updated config.
    const restarted = createBoard({ homeDir: home, quotaService: fakeQuota() });
    const stateAfter = await restarted.getState();
    assert.equal(stateAfter.prefs.agy.effort, 'xhigh');
    assert.equal(stateAfter.prefs.codex.model, 'gpt-6.3-astra');
    assert.equal(stateAfter.codex.model, 'gpt-6.3-astra');
    assert.match(restarted.promptText(), /gemini-4-neon/);
  } finally {
    ctx.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
