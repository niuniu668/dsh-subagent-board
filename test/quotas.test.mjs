// Unit tests for lib/quotas.js — all offline: mocks + temp homeDir fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createQuotaService,
  QUOTA_PROVIDER_IDS,
  extractRefsCredential,
  parseAgyPool,
  parseCodexRateLimits,
} from '../lib/quotas.js';

// ---------------------------------------------------------------------------
// Constants & fixtures (all tokens below are fake test markers)
// ---------------------------------------------------------------------------

const BASE_MS = Date.UTC(2026, 11, 18, 6, 0, 0);
const BASE_ISO = new Date(BASE_MS).toISOString();
const iso = (ms) => new Date(ms).toISOString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FAKE_OPENCODE_TOKEN = 'sk-test-opencode-FAKE-token-0001';
const FAKE_YAML_TOKEN = 'yaml-FAKE-secret-token-0002';
const FAKE_AUTH_TOKEN = 'auth-legacy-FAKE-token-0003';
const FAKE_SECRETS = [FAKE_OPENCODE_TOKEN, FAKE_YAML_TOKEN, FAKE_AUTH_TOKEN];

const OPENCODE_BODY = {
  usage: {
    rolling: { status: 'ok', percent: 8, resetsAt: '2026-12-18T07:49:39.000Z' },
    weekly: { status: 'ok', percent: 42, resetsAt: '2026-12-21T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 86, resetsAt: '2026-12-27T07:14:17.000Z' },
  },
};

const CODEX_PRIMARY_RESET = 1797586515;
const CODEX_SECONDARY_RESET = 1798173315;

const DEFAULT_AGY_POOL = {
  version: 1,
  accounts: [
    {
      id: 'acc_primary',
      alias: 'Primary account',
      email: 'primary@example.test',
      quotas: {
        google: {
          remainingFraction: 0.967,
          resetTime: '2026-12-18T09:12:08Z',
          weeklyFraction: 0.946,
          weeklyResetTime: '2026-12-20T04:15:44Z',
          updatedAt: 1797571577450,
        },
      },
    },
    {
      id: 'acc_fallback',
      email: 'fallback@example.test',
      quotas: {
        anthropic: {
          remainingFraction: 0.8,
          resetTime: '2026-12-18T10:00:00Z',
          weeklyFraction: 0.5,
          weeklyResetTime: '2026-12-21T10:00:00Z',
        },
      },
    },
    { id: 'acc_empty', alias: 'No quota', quotas: { openai: { description: 'n/a' } } },
  ],
};

function wbPayload(balance = 2978.64) {
  return {
    status: 'signed-in',
    regions: {
      cn: { status: 'signed-in', credits: balance, accountName: 'Test', extraRegionField: 1 },
      global: { status: 'signed-out' },
    },
    extraTopLevel: { ignored: true },
  };
}

const stubWbSignedOut = async () => ({
  stdout: JSON.stringify({ status: 'signed-out', regions: {} }),
  code: 0,
});

const forbidFetch = async () => {
  throw new Error('unexpected fetch call in test');
};

function makeHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-quotas-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  });
  return dir;
}

function makeClock(start = BASE_MS) {
  const clock = {
    t: start,
    now: () => clock.t,
    advance: (ms) => {
      clock.t += ms;
    },
  };
  return clock;
}

function writeFileEnsured(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function setMtime(filePath, mtimeMs) {
  const d = new Date(mtimeMs);
  fs.utimesSync(filePath, d, d);
}

function seedCredentials(home, yaml, authJson) {
  if (yaml !== undefined) {
    writeFileEnsured(path.join(home, '.dsh', '.credentials.yaml'), yaml);
  }
  if (authJson !== undefined) {
    const raw = typeof authJson === 'string' ? authJson : JSON.stringify(authJson);
    writeFileEnsured(path.join(home, '.local', 'share', 'opencode', 'auth.json'), raw);
  }
}

function seedAgy(home, pool = DEFAULT_AGY_POOL) {
  const raw = typeof pool === 'string' ? pool : JSON.stringify(pool);
  writeFileEnsured(path.join(home, '.dsh', 'agy-accounts', 'pool.json'), raw);
}

function codexEvent(rateLimits, extra = {}) {
  return JSON.stringify({
    timestamp: '2026-12-18T05:16:36.554Z',
    type: 'event_msg',
    ...extra,
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 1234 } },
      rate_limits: rateLimits,
      ...extra.payload,
    },
  });
}

function codexLimits(overrides = {}) {
  return {
    primary: { used_percent: 36, window_minutes: 300, resets_at: CODEX_PRIMARY_RESET },
    secondary: { used_percent: 6, window_minutes: 10080, resets_at: CODEX_SECONDARY_RESET },
    plan_type: 'plus',
    ...overrides,
  };
}

function seedCodex(home, files) {
  const sessions = path.join(home, '.codex', 'sessions');
  for (const f of files) {
    const full = path.join(sessions, f.relPath);
    writeFileEnsured(full, f.content);
    if (typeof f.mtimeMs === 'number') setMtime(full, f.mtimeMs);
  }
}

function jsonResponse(body, { status = 200, onTextRead } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => {
      if (onTextRead) onTextRead();
      return text;
    },
  };
}

function buildService(opts = {}) {
  const {
    home,
    clock,
    fetchImpl,
    getCredential,
    runWorkbuddy,
    runCodexLiveRead,
    codexEnv,
    env,
    cacheTtlMs,
    timeoutMs,
    codexLiveTimeoutMs,
    codexMaxAgeMs,
    useDefaultWorkbuddy = false,
    useDefaultCodexLive = false,
  } = opts;
  return createQuotaService({
    homeDir: home,
    now: clock ? clock.now : undefined,
    fetchImpl: fetchImpl || forbidFetch,
    getCredential,
    runWorkbuddy: useDefaultWorkbuddy ? undefined : (runWorkbuddy || stubWbSignedOut),
    runCodexLiveRead: useDefaultCodexLive ? undefined : (runCodexLiveRead === undefined ? null : runCodexLiveRead),
    codexEnv,
    env: env || {},
    cacheTtlMs: cacheTtlMs === undefined ? 60000 : cacheTtlMs,
    timeoutMs: timeoutMs === undefined ? 2000 : timeoutMs,
    codexLiveTimeoutMs,
    codexMaxAgeMs,
  });
}

function assertNoSecrets(value, extra = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [...FAKE_SECRETS, ...extra]) {
    assert.ok(!text.includes(secret), 'output must not contain a credential/secret marker');
  }
}

function findItem(snapshot, id) {
  return snapshot.items.find((item) => item.id === id);
}

/** Full happy-path fixtures with call counters and mutable state. */
function setupAllSuccess(t, { startMs = BASE_MS, wbBalance = 2978.64 } = {}) {
  const home = makeHome(t);
  const clock = makeClock(startMs);
  seedCredentials(
    home,
    `version: 1\nrefs:\n  OPENCODE_GO_API_KEY: ${FAKE_YAML_TOKEN}\n`,
    { 'opencode-go': { type: 'api', key: FAKE_AUTH_TOKEN } },
  );
  seedAgy(home);
  seedCodex(home, [
    {
      relPath: path.join('2026', '12', '18', 'rollout-main.jsonl'),
      content: [
        JSON.stringify({ type: 'session_meta', payload: { id: 'fixture' } }),
        codexEvent(codexLimits()),
      ].join('\n') + '\n',
      mtimeMs: startMs - 1000,
    },
  ]);

  const counts = { fetch: 0, wb: 0 };
  const state = {
    wbBalance,
    wbSignedOut: false,
    fetchOverride: null,
    fetchCalls: [],
  };

  const fetchImpl = async (url, init) => {
    counts.fetch += 1;
    state.fetchCalls.push({ url, init });
    if (state.fetchOverride) return state.fetchOverride(url, init, counts.fetch);
    return jsonResponse(OPENCODE_BODY);
  };
  const runWorkbuddy = async () => {
    counts.wb += 1;
    if (state.wbSignedOut) return stubWbSignedOut();
    return { stdout: JSON.stringify(wbPayload(state.wbBalance)), code: 0 };
  };
  const service = buildService({
    home,
    clock,
    fetchImpl,
    getCredential: async (name) => (name === 'OPENCODE_GO_API_KEY' ? FAKE_OPENCODE_TOKEN : undefined),
    runWorkbuddy,
  });
  return { home, clock, counts, state, service };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// 1. Four providers happy path
// ---------------------------------------------------------------------------

test('四家成功解析：固定顺序、标签、数值、ISO 时间与字段形状', async (t) => {
  const f = setupAllSuccess(t);
  const snapshot = await f.service.getSnapshot();

  assert.deepEqual(Object.keys(snapshot).sort(), ['items', 'updatedAt']);
  assert.equal(snapshot.updatedAt, BASE_ISO);
  assert.deepEqual(snapshot.items.map((i) => i.id), ['opencode-go', 'agy', 'codex', 'workbuddy']);
  assert.deepEqual(snapshot.items.map((i) => i.id), [...QUOTA_PROVIDER_IDS]);
  assert.deepEqual(snapshot.items.map((i) => i.label), ['OpenCode Go', 'agy', 'Codex', 'WorkBuddy']);
  for (const item of snapshot.items) {
    assert.equal(item.ok, true);
    assert.equal(item.stale, false);
    assert.equal(item.error, null);
    assert.equal(item.updatedAt, BASE_ISO);
    assert.equal(item.lastSuccessAt, BASE_ISO);
    assert.deepEqual(
      Object.keys(item).sort(),
      ['accounts', 'credits', 'error', 'id', 'label', 'lastSuccessAt', 'ok', 'plan', 'stale', 'updatedAt', 'windows',
        ...(item.id === 'agy' ? ['dataUpdatedAt', 'dataStale'] : []),
        ...(item.id === 'codex' ? ['dataUpdatedAt', 'dataStale', 'dataSource'] : [])].sort(),
    );
  }
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 1);
  // Credential resolver (function) wins over yaml/auth files.
  assert.equal(f.state.fetchCalls[0].url, 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(f.state.fetchCalls[0].init.method, 'GET');
  assert.equal(f.state.fetchCalls[0].init.headers.Authorization, `Bearer ${FAKE_OPENCODE_TOKEN}`);
  assert.ok(f.state.fetchCalls[0].init.signal instanceof AbortSignal);

  // --- OpenCode Go ---
  const open = snapshot.items[0];
  assert.equal(open.credits, null);
  assert.equal(open.plan, null);
  assert.equal(open.accounts, null);
  assert.deepEqual(open.windows, [
    { id: 'rolling', name: '5h', usedPercent: 8, remainingPercent: 92, resetsAt: '2026-12-18T07:49:39.000Z' },
    { id: 'weekly', name: 'week', usedPercent: 42, remainingPercent: 58, resetsAt: '2026-12-21T00:00:00.000Z' },
    { id: 'monthly', name: 'month', usedPercent: 86, remainingPercent: 14, resetsAt: '2026-12-27T07:14:17.000Z' },
  ]);

  // --- agy: 2 usable accounts (third has no usable quota -> skipped) ---
  const agy = snapshot.items[1];
  assert.equal(agy.credits, null);
  assert.equal(agy.plan, null);
  assert.equal(agy.accounts.length, 2);
  assert.deepEqual(agy.accounts.map((a) => a.id), ['acc_primary', 'acc_fallback']);
  assert.deepEqual(agy.accounts.map((a) => a.name), ['Primary account', 'fallback@example.test']);
  assert.deepEqual(agy.accounts[0].windows, [
    { id: 'rolling', name: '5h', usedPercent: 3, remainingPercent: 97, resetsAt: '2026-12-18T09:12:08Z' },
    { id: 'weekly', name: 'week', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-12-20T04:15:44Z' },
  ]);
  // Fallback group (anthropic) when google is absent.
  assert.deepEqual(agy.accounts[1].windows, [
    { id: 'rolling', name: '5h', usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-18T10:00:00Z' },
    { id: 'weekly', name: 'week', usedPercent: 50, remainingPercent: 50, resetsAt: '2026-12-21T10:00:00Z' },
  ]);
  // Top-level windows mirror the first usable account for the compact strip.
  assert.deepEqual(agy.windows, agy.accounts[0].windows);

  // --- Codex ---
  const codex = snapshot.items[2];
  assert.equal(codex.plan, 'plus');
  assert.equal(codex.credits, null);
  assert.equal(codex.accounts, null);
  assert.deepEqual(codex.windows, [
    {
      id: 'primary',
      name: '5h',
      usedPercent: 36,
      remainingPercent: 64,
      resetsAt: iso(CODEX_PRIMARY_RESET * 1000),
    },
    {
      id: 'secondary',
      name: '7d',
      usedPercent: 6,
      remainingPercent: 94,
      resetsAt: iso(CODEX_SECONDARY_RESET * 1000),
    },
  ]);

  // --- WorkBuddy ---
  const wb = snapshot.items[3];
  assert.deepEqual(wb.credits, { balance: 2978.64, unit: 'credits' });
  assert.deepEqual(wb.windows, []);
  assert.equal(wb.plan, null);
  assert.equal(wb.accounts, null);

  // No credential material anywhere in the returned snapshot.
  assertNoSecrets(snapshot);
});

// ---------------------------------------------------------------------------
// 2. OpenCode credential priority & failures
// ---------------------------------------------------------------------------

async function opencodeSnapshot(t, opts = {}) {
  const home = opts.home || makeHome(t);
  const clock = makeClock(opts.startMs);
  if (opts.yaml !== undefined) seedCredentials(home, opts.yaml, undefined);
  if (opts.auth !== undefined) seedCredentials(home, undefined, opts.auth);
  const calls = [];
  const service = buildService({
    home,
    clock,
    getCredential: opts.getCredential,
    timeoutMs: opts.timeoutMs,
    runWorkbuddy: stubWbSignedOut,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (opts.responder) return opts.responder(url, init, calls.length);
      return jsonResponse(OPENCODE_BODY);
    },
  });
  const snapshot = await service.getSnapshot();
  return { home, clock, service, snapshot, item: snapshot.items[0], calls };
}

test('OpenCode 凭据优先级：getCredential > refs yaml > auth.json；缺失时不发请求', async (t) => {
  const yaml = `version: 1\nrefs:\n  OPENCODE_GO_API_KEY: ${FAKE_YAML_TOKEN}\nother:\n  OPENCODE_GO_API_KEY: wrong-section-token\n`;
  const auth = { 'opencode-go': { type: 'api', key: FAKE_AUTH_TOKEN } };

  // 1) function resolver wins.
  {
    let askedName = null;
    const r = await opencodeSnapshot(t, {
      yaml,
      auth,
      getCredential: async (name) => {
        askedName = name;
        return FAKE_OPENCODE_TOKEN;
      },
    });
    assert.equal(askedName, 'OPENCODE_GO_API_KEY');
    assert.equal(r.item.ok, true);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${FAKE_OPENCODE_TOKEN}`);
    assertNoSecrets(r.snapshot);
  }

  // 2) resolver returns undefined -> yaml refs used (not the other section's key).
  {
    const r = await opencodeSnapshot(t, { yaml, auth, getCredential: async () => undefined });
    assert.equal(r.item.ok, true);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${FAKE_YAML_TOKEN}`);
    assertNoSecrets(r.snapshot);
  }

  // 3) resolver throws -> falls back to yaml; its raw message never surfaces.
  {
    const r = await opencodeSnapshot(t, {
      yaml,
      auth,
      getCredential: async () => {
        throw new Error(`vault locked ${FAKE_OPENCODE_TOKEN}`);
      },
    });
    assert.equal(r.item.ok, true);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${FAKE_YAML_TOKEN}`);
    assertNoSecrets(r.snapshot, ['vault locked']);
  }

  // 4) yaml missing -> legacy auth.json key used.
  {
    const r = await opencodeSnapshot(t, { auth });
    assert.equal(r.item.ok, true);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${FAKE_AUTH_TOKEN}`);
    assertNoSecrets(r.snapshot);
  }

  // 5) yaml present but without the ref -> auth.json used.
  {
    const r = await opencodeSnapshot(t, {
      yaml: 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: other\n',
      auth,
    });
    assert.equal(r.item.ok, true);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${FAKE_AUTH_TOKEN}`);
  }

  // 6) no credential anywhere -> no HTTP request, readable failure, empty data.
  {
    const r = await opencodeSnapshot(t, {});
    assert.equal(r.calls.length, 0);
    assert.equal(r.item.ok, false);
    assert.equal(r.item.stale, false);
    assert.equal(r.item.error, 'OpenCode Go API key is not configured');
    assert.equal(r.item.lastSuccessAt, null);
    assert.deepEqual(r.item.windows, []);
    assert.equal(r.item.credits, null);
    assert.equal(r.item.plan, null);
    assert.equal(r.item.accounts, null);
  }

  // 7) malformed auth.json and yaml without refs -> still missing, no throw.
  {
    const r = await opencodeSnapshot(t, { yaml: 'version: 1\n', auth: '{not-json ' + FAKE_AUTH_TOKEN });
    assert.equal(r.calls.length, 0);
    assert.equal(r.item.ok, false);
    assert.equal(r.item.error, 'OpenCode Go API key is not configured');
    assertNoSecrets(r.snapshot);
  }

  // 8) plain yaml scalar with trailing comment: the comment is stripped before
  // being placed in the Authorization header (and quoted hashes are preserved).
  {
    const r = await opencodeSnapshot(t, {
      yaml: 'refs:\n  OPENCODE_GO_API_KEY: yaml-comment-token # local note do not send\n',
      auth,
    });
    assert.equal(r.item.ok, true);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].init.headers.Authorization, 'Bearer yaml-comment-token');
    assert.ok(!r.calls[0].init.headers.Authorization.includes('#'));
    assert.ok(!r.calls[0].init.headers.Authorization.includes('local note'));
  }
});

test('extractRefsCredential：仅解析 refs 直接子键（plain / quoted / CRLF / BOM / 注释）', () => {
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: plain-token\n`, 'OPENCODE_GO_API_KEY'), 'plain-token');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: "double-token"\n`, 'OPENCODE_GO_API_KEY'), 'double-token');
  assert.equal(extractRefsCredential(`refs:\r\n  OPENCODE_GO_API_KEY: 'single-token'\r\n`, 'OPENCODE_GO_API_KEY'), 'single-token');
  assert.equal(extractRefsCredential(`\uFEFF# comment\nrefs:\n  # comment\n  OTHER: x\n  OPENCODE_GO_API_KEY: value-1\nnext:\n  OPENCODE_GO_API_KEY: wrong\n`, 'OPENCODE_GO_API_KEY'), 'value-1');
  assert.equal(extractRefsCredential(`refs:\n  nested:\n    OPENCODE_GO_API_KEY: wrong\n`, 'OPENCODE_GO_API_KEY'), null);
  assert.equal(extractRefsCredential(`other:\n  OPENCODE_GO_API_KEY: wrong\n`, 'OPENCODE_GO_API_KEY'), null);
  assert.equal(extractRefsCredential(`refs: {}\n`, 'OPENCODE_GO_API_KEY'), null);
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY:\n`, 'OPENCODE_GO_API_KEY'), null);

  // Trailing YAML comments on plain scalars are stripped (whitespace-delimited `#`).
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: fake # comment\n`, 'OPENCODE_GO_API_KEY'), 'fake');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: fake   \t# comment with spaces\n`, 'OPENCODE_GO_API_KEY'), 'fake');
  // `#` not preceded by whitespace (plain) or inside quotes is literal data.
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: fake#literal\n`, 'OPENCODE_GO_API_KEY'), 'fake#literal');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: fake#literal # trailing note\n`, 'OPENCODE_GO_API_KEY'), 'fake#literal');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: "# leading hash"\n`, 'OPENCODE_GO_API_KEY'), '# leading hash');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: "quoted # literal" # trailing note\n`, 'OPENCODE_GO_API_KEY'), 'quoted # literal');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: 'single # literal' # trailing note\n`, 'OPENCODE_GO_API_KEY'), 'single # literal');
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: 'it''s # ok' # note\n`, 'OPENCODE_GO_API_KEY'), "it's # ok");
  assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: "escaped \\" # still literal"\n`, 'OPENCODE_GO_API_KEY'), 'escaped " # still literal');
  // Unsupported / malformed scalar forms are rejected instead of being sent upstream.
  for (const raw of [
    '| # block scalar',
    '> # folded scalar',
    '|2-',
    '"unterminated',
    "'unterminated",
    '"ok" junk',
    "'ok' junk",
    '[a, b]',
    '{a: b}',
    '&anchor tok',
    '*alias',
    '!tag tok',
    '~',
    'null',
  ]) {
    assert.equal(extractRefsCredential(`refs:\n  OPENCODE_GO_API_KEY: ${raw}\n`, 'OPENCODE_GO_API_KEY'), null, raw);
  }
});

test('OpenCode 401/5xx/网络/超时/坏 JSON：短错误、不读取错误 body、不回显 token', async (t) => {
  const yaml = `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_OPENCODE_TOKEN}\n`;
  const secretBody = `{"error":"invalid api key ${FAKE_OPENCODE_TOKEN}","echo":"Bearer ${FAKE_OPENCODE_TOKEN}"}`;

  // 401: body must not even be read, error only carries HTTP status.
  {
    let bodyReads = 0;
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => jsonResponse(secretBody, { status: 401, onTextRead: () => { bodyReads += 1; } }),
    });
    assert.equal(r.item.ok, false);
    assert.equal(r.item.stale, false);
    assert.equal(r.item.error, 'OpenCode Go request failed (HTTP 401)');
    assert.equal(bodyReads, 0, 'error responses must not be read');
    assert.deepEqual(r.item.windows, []);
    assert.equal(r.item.lastSuccessAt, null);
    assertNoSecrets(r.snapshot, ['invalid api key', 'Bearer ']);
  }

  // 500 with a custom body: status only.
  {
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => jsonResponse(`server exploded SECRET_BODY_MARKER ${FAKE_OPENCODE_TOKEN}`, { status: 500 }),
    });
    assert.equal(r.item.error, 'OpenCode Go request failed (HTTP 500)');
    assertNoSecrets(r.snapshot, ['SECRET_BODY_MARKER', 'server exploded']);
  }

  // Network error whose message embeds the token.
  {
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => {
        const err = new TypeError(`fetch failed for Bearer ${FAKE_OPENCODE_TOKEN}`);
        throw err;
      },
    });
    assert.equal(r.item.error, 'OpenCode Go request failed (network error)');
    assertNoSecrets(r.snapshot, ['fetch failed']);
  }

  // Timeout / abort error names.
  for (const name of ['TimeoutError', 'AbortError']) {
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => {
        const err = new Error(`aborted ${FAKE_OPENCODE_TOKEN}`);
        err.name = name;
        throw err;
      },
    });
    assert.equal(r.item.error, 'OpenCode Go request timed out');
    assertNoSecrets(r.snapshot, ['aborted']);
  }

  // 200 with invalid JSON containing the token.
  {
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => ({ ok: true, status: 200, text: async () => `not-json ${FAKE_OPENCODE_TOKEN}` }),
    });
    assert.equal(r.item.error, 'OpenCode Go returned an invalid JSON response');
    assertNoSecrets(r.snapshot, ['not-json']);
  }

  // 200 with JSON but no usage / no windows.
  {
    const r = await opencodeSnapshot(t, { yaml, responder: () => jsonResponse({ ok: true, unrelated: FAKE_OPENCODE_TOKEN }) });
    assert.equal(r.item.error, 'OpenCode Go returned no usage data');
    const r2 = await opencodeSnapshot(t, { yaml, responder: () => jsonResponse({ usage: { rolling: { status: 'ok' } } }) });
    assert.equal(r2.item.error, 'OpenCode Go returned no usage windows');
    assertNoSecrets(r.snapshot);
  }

  // Response whose text() rejects with a non-abort error -> invalid JSON text, no raw message.
  {
    const r = await opencodeSnapshot(t, {
      yaml,
      responder: () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error(`stream broke ${FAKE_OPENCODE_TOKEN}`);
        },
      }),
    });
    assert.equal(r.item.error, 'OpenCode Go returned an invalid JSON response');
    assertNoSecrets(r.snapshot, ['stream broke']);
  }
});

// ---------------------------------------------------------------------------
// 3. agy
// ---------------------------------------------------------------------------

test('agy 多账号、fallback group、跳过缺 quota 账号与禁用账号、空值生成', () => {
  const parsed = parseAgyPool(
    JSON.stringify({
      version: 3,
      accounts: [
        {
          id: 'a1',
          alias: '  ',
          email: 'only-email@example.test',
          quotas: {
            google: { remainingFraction: 1, resetTime: '2026-12-18T09:00:00Z', weeklyFraction: 0, weeklyResetTime: '2026-12-20T09:00:00Z' },
            anthropic: { remainingFraction: 0.1 },
          },
        },
        {
          // no google -> first usable group (openai)
          alias: 'OpenAI-only',
          quotas: { openai: { remainingFraction: 0.5, resetTime: '2026-12-18T11:00:00Z' } },
        },
        {
          // google present but unusable, anthropic valid -> fallback
          id: 'a3',
          quotas: { google: { description: 'empty' }, anthropic: { remainingFraction: 1.7, weeklyFraction: -0.2 } },
        },
        { id: 'no-quota', email: 'x@example.test', quotas: {} },
        { id: 'missing-quotas' },
        {
          // disabled pool account (real-world case): valid-looking but stale quota -> skip
          id: 'a-disabled',
          alias: 'Disabled old account',
          enabled: false,
          quotas: {
            google: {
              remainingFraction: 0.99626285,
              resetTime: '2026-12-03T07:25:19Z',
              weeklyFraction: 0.99626285,
              weeklyResetTime: '2026-12-09T12:30:19Z',
            },
          },
        },
        {
          // enabled must be omitted or exactly true; null/other values are skipped
          id: 'a-null-enabled',
          enabled: null,
          quotas: { google: { remainingFraction: 0.9 } },
        },
        {
          id: 'a-enabled-true',
          alias: 'Enabled true',
          enabled: true,
          quotas: { google: { remainingFraction: 0.25, resetTime: '2026-12-18T12:00:00Z' } },
        },
        null,
      ],
    }),
  );
  assert.equal(parsed.accounts.length, 4);
  assert.deepEqual(parsed.accounts.map((a) => a.id), ['a1', 'account-2', 'a3', 'a-enabled-true']);
  // Account 1: clamps 1 -> 0/100 and 0 -> 100/0.
  assert.deepEqual(parsed.accounts[0].windows, [
    { id: 'rolling', name: '5h', usedPercent: 0, remainingPercent: 100, resetsAt: '2026-12-18T09:00:00Z' },
    { id: 'weekly', name: 'week', usedPercent: 100, remainingPercent: 0, resetsAt: '2026-12-20T09:00:00Z' },
  ]);
  assert.equal(parsed.accounts[0].name, 'only-email@example.test');
  // Account 2: generated id, weekly missing -> only rolling window.
  assert.equal(parsed.accounts[1].id, 'account-2');
  assert.equal(parsed.accounts[1].name, 'OpenAI-only');
  assert.deepEqual(parsed.accounts[1].windows, [
    { id: 'rolling', name: '5h', usedPercent: 50, remainingPercent: 50, resetsAt: '2026-12-18T11:00:00Z' },
  ]);
  // Account 3: clamped fallback group values.
  assert.deepEqual(parsed.accounts[2].windows, [
    { id: 'rolling', name: '5h', usedPercent: 0, remainingPercent: 100, resetsAt: null },
    { id: 'weekly', name: 'week', usedPercent: 100, remainingPercent: 0, resetsAt: null },
  ]);
  assert.equal(parsed.accounts[2].name, 'a3');
  // Account 4: enabled:true kept; weekly absent -> only rolling window.
  assert.deepEqual(parsed.accounts[3].windows, [
    { id: 'rolling', name: '5h', usedPercent: 75, remainingPercent: 25, resetsAt: '2026-12-18T12:00:00Z' },
  ]);
  assert.ok(!JSON.stringify(parsed).includes('a-disabled'), 'enabled:false account must be skipped');
  assert.ok(!JSON.stringify(parsed).includes('a-null-enabled'), 'non-true enabled account must be skipped');
  assert.deepEqual(parsed.windows, parsed.accounts[0].windows);
  assert.equal(parsed.plan, null);
  assert.equal(parsed.credits, null);

  // No usable accounts -> controlled error.
  assert.throws(() => parseAgyPool(JSON.stringify({ accounts: [{ id: 'x' }] })), /no account quota data/);
  assert.throws(
    () => parseAgyPool(JSON.stringify({ accounts: [{ id: 'only-disabled', enabled: false, quotas: { google: { remainingFraction: 1 } } }] })),
    /no account quota data/,
  );
  assert.throws(() => parseAgyPool('not json SECRET_AGY_BODY'), (err) => {
    assert.ok(!String(err.message).includes('SECRET_AGY_BODY'));
    return /invalid/.test(err.message);
  });
});

test('agy source time follows the chosen group and oldest visible account', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const group = (updatedAt) => ({ remainingFraction: 0.9, updatedAt });
  const accounts = [
    { id: 'disabled', enabled: false, quotas: { google: group(null) } },
    { id: 'primary', quotas: { anthropic: group(0), google: group(BASE_MS - 1000) } },
    { id: 'fallback', enabled: true, quotas: {
      google: { updatedAt: BASE_MS }, openai: group(iso(BASE_MS - 5000)),
    } },
  ];
  seedAgy(home, { accounts });
  const service = buildService({ home, clock });
  const item = findItem(await service.getSnapshot(), 'agy');
  assert.deepEqual(item.accounts.map((a) => [a.id, a.quotaGroup, a.dataUpdatedAt, a.dataStale]), [
    ['primary', 'google', iso(BASE_MS - 1000), false],
    ['fallback', 'openai', iso(BASE_MS - 5000), false],
  ]);
  assert.equal(item.dataUpdatedAt, iso(BASE_MS - 5000));
  assert.equal(item.dataStale, false);
  assert.equal(item.updatedAt, BASE_ISO);
  assert.equal(item.lastSuccessAt, BASE_ISO);
  for (const invalid of [undefined, null, 'not a timestamp']) {
    accounts[2].quotas.openai.updatedAt = invalid;
    seedAgy(home, { accounts });
    const unknown = findItem(await service.refresh({ provider: 'agy' }), 'agy');
    assert.equal(unknown.dataUpdatedAt, null);
    assert.equal(unknown.dataStale, true);
    assert.equal(unknown.accounts[0].dataStale, false);
    assert.equal(unknown.accounts[1].dataUpdatedAt, null);
    assert.equal(unknown.accounts[1].dataStale, true);
    assert.equal(unknown.stale, false);
  }
});

test('agy source ages past 75 min even on a cache hit and survives a failed reread', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const updatedAt = BASE_MS - 75 * 60_000;
  seedAgy(home, { accounts: [{ id: 'a', quotas: { google: { remainingFraction: 0.91, updatedAt } } }] });
  const service = buildService({ home, clock });
  const read = async () => findItem(await service.getSnapshot(), 'agy');
  const first = await read();
  assert.equal(first.dataStale, false);
  clock.advance(1);
  const cached = await read();
  assert.equal(cached.dataStale, true);
  assert.equal(cached.updatedAt, BASE_ISO);
  assert.equal(first.accounts[0].dataStale, false);
  clock.advance(10 * 60_000);
  const old = await read();
  assert.equal(old.ok, true);
  assert.equal(old.stale, false);
  assert.equal(old.dataStale, true);
  assert.equal(old.dataUpdatedAt, iso(updatedAt));
  assert.equal(old.lastSuccessAt, iso(clock.now()));
  seedAgy(home, 'bad json');
  clock.advance(1000);
  const failed = findItem(await service.refresh({ provider: 'agy' }), 'agy');
  assert.equal(failed.ok, false);
  assert.equal(failed.stale, true);
  assert.equal(failed.dataStale, true);
  assert.equal(failed.dataUpdatedAt, old.dataUpdatedAt);
  assert.equal(failed.lastSuccessAt, old.lastSuccessAt);
  assert.deepEqual(failed.windows, old.windows);
});

test('agy marks either displayed reset on a secondary account at the reset instant', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const service = buildService({ home, clock });
  for (const key of ['resetTime', 'weeklyResetTime']) {
    const fresh = { remainingFraction: 0.8, weeklyFraction: 0.7, updatedAt: clock.now() };
    seedAgy(home, { accounts: [
      { id: 'a', quotas: { google: fresh } },
      { id: 'b', quotas: { google: { ...fresh, [key]: iso(clock.now() + 1000) } } },
    ] });
    const before = findItem(await service.refresh({ provider: 'agy' }), 'agy');
    assert.equal(before.dataStale, false);
    clock.advance(1000);
    const after = findItem(await service.getSnapshot(), 'agy');
    assert.equal(after.dataStale, true);
    assert.deepEqual(after.accounts.map((a) => a.dataStale), [false, true]);
    assert.equal(after.stale, false);
  }
});

test('agy 服务过滤 enabled:false 的真实形态 pool：只展示启用账号', async (t) => {
  const home = makeHome(t);
  seedAgy(home, {
    version: 1,
    accounts: [
      {
        id: 'acc_primary',
        alias: 'Primary account',
        email: 'primary@example.test',
        enabled: true,
        quotas: {
          google: {
            remainingFraction: 0.9674814939498901,
            resetTime: '2026-12-18T09:12:08Z',
            weeklyFraction: 0.9460508227348328,
            weeklyResetTime: '2026-12-20T04:15:44Z',
            updatedAt: 1797571577450,
          },
        },
      },
      {
        id: 'acc_disabled_old',
        alias: 'agy-jp05',
        email: 'old@example.test',
        enabled: false,
        quotas: {
          google: {
            remainingFraction: 0.9956498,
            resetTime: '2026-12-03T07:25:19Z',
            weeklyFraction: 0.99626285,
            weeklyResetTime: '2026-12-09T12:30:19Z',
            updatedAt: 1796272153781,
          },
        },
      },
    ],
  });
  const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
  const snap = await service.getSnapshot();
  const agy = findItem(snap, 'agy');
  assert.equal(agy.ok, true);
  assert.equal(agy.stale, false);
  assert.equal(agy.accounts.length, 1);
  assert.equal(agy.accounts[0].id, 'acc_primary');
  assert.equal(agy.accounts[0].name, 'Primary account');
  assert.deepEqual(agy.accounts[0].windows, [
    { id: 'rolling', name: '5h', usedPercent: 3, remainingPercent: 97, resetsAt: '2026-12-18T09:12:08Z' },
    { id: 'weekly', name: 'week', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-12-20T04:15:44Z' },
  ]);
  assert.deepEqual(agy.windows, agy.accounts[0].windows);
  const raw = JSON.stringify(snap);
  assert.ok(!raw.includes('acc_disabled_old'));
  assert.ok(!raw.includes('agy-jp05'));
  assert.ok(!raw.includes('2026-12-03T07:25:19Z'));
});

test('agy 服务失败态：文件缺失、坏 JSON、无可选账号（不泄露文件内容）', async (t) => {
  // 1) missing pool.
  {
    const home = makeHome(t);
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    const agy = findItem(snap, 'agy');
    assert.equal(agy.ok, false);
    assert.equal(agy.stale, false);
    assert.equal(agy.error, 'agy pool file not found');
    assert.deepEqual(agy.windows, []);
    assert.equal(agy.accounts, null);
    assert.equal(agy.lastSuccessAt, null);
  }
  // 2) corrupt JSON with a secret marker.
  {
    const home = makeHome(t);
    seedAgy(home, `{"accounts":[{"token":"SECRET_AGY_BODY_MARKER"`);
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    const agy = findItem(snap, 'agy');
    assert.equal(agy.ok, false);
    assert.equal(agy.error, 'agy pool file is invalid');
    assertNoSecrets(snap, ['SECRET_AGY_BODY_MARKER']);
  }
  // 3) pool valid JSON but no usable accounts.
  {
    const home = makeHome(t);
    seedAgy(home, { accounts: [{ id: 'x', quotas: { google: { description: 'none' } } }] });
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    const agy = findItem(snap, 'agy');
    assert.equal(agy.ok, false);
    assert.equal(agy.error, 'agy has no account quota data');
  }
});

// ---------------------------------------------------------------------------
// 4. Codex
// ---------------------------------------------------------------------------

test('Codex 选择最新 rollout：mtime 降序、跳过无 rate_limits 的新/旧文件、文件内取最后事件', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const sessions = path.join(home, '.codex', 'sessions');
  const EPOCH_A = 1800000000;
  const EPOCH_B = 1800100000;
  const mk = (rel, lines, mtimeMs) => {
    const p = path.join(sessions, rel);
    writeFileEnsured(p, `${lines.join('\n')}\n`);
    setMtime(p, mtimeMs);
  };

  // Oldest valid file (must lose to the newer valid file).
  mk(path.join('2026', '12', '17', 'rollout-oldest.jsonl'), [
    codexEvent(codexLimits({ primary: { used_percent: 10, resets_at: EPOCH_A }, secondary: null, plan_type: 'free' })),
  ], BASE_MS - 500000);

  // Middle file is the newest one with a usable event:
  //  - corrupt JSON line containing "token_count" is skipped
  //  - earlier valid event with 21% is superseded by the last valid event with 33% / 7%
  //  - a later token_count without rate_limits is ignored
  //  - a later token_count with empty rate_limits is ignored
  mk(path.join('2026', '12', '18', 'rollout-middle.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'x', secret: 'ROLLOUT_BODY_MARKER' } }),
    '{"payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":',
    codexEvent(codexLimits({ primary: { used_percent: 21, resets_at: EPOCH_A }, secondary: { used_percent: 2, resets_at: EPOCH_B }, plan_type: 'plus' })),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total: 10 } } } }),
    codexEvent(codexLimits({ primary: { used_percent: 33, resets_at: EPOCH_A }, secondary: { used_percent: 7, resets_at: EPOCH_B }, plan_type: 'plus', credits: { x: 1 }, limit_id: 'ignored' })),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: {} } }),
  ], BASE_MS - 400000);

  // Newest .jsonl has NO usable rate_limits -> ignored, fall back to middle file.
  mk(path.join('2026', '12', '18', 'rollout-newest.jsonl'), [
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total: 1 } } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', content: 'token_count mentioned in text' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: null } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 'oops' }, secondary: null } } }),
  ], BASE_MS - 100000);

  // Even newer non-jsonl file must be ignored.
  const logPath = path.join(sessions, '2026', '12', '18', 'rollout-newest.log');
  writeFileEnsured(logPath, codexEvent(codexLimits({ primary: { used_percent: 99, resets_at: EPOCH_A }, plan_type: 'log' })));
  setMtime(logPath, BASE_MS - 50000);

  const service = buildService({ home, clock, runWorkbuddy: stubWbSignedOut });
  const snap = await service.getSnapshot();
  const codex = findItem(snap, 'codex');
  assert.equal(codex.ok, true);
  assert.equal(codex.stale, false);
  assert.equal(codex.error, null);
  assert.equal(codex.plan, 'plus');
  assert.deepEqual(codex.windows, [
    { id: 'primary', name: '5h', usedPercent: 33, remainingPercent: 67, resetsAt: iso(EPOCH_A * 1000) },
    { id: 'secondary', name: '7d', usedPercent: 7, remainingPercent: 93, resetsAt: iso(EPOCH_B * 1000) },
  ]);
  assertNoSecrets(snap, ['ROLLOUT_BODY_MARKER']);

  // Update the previously unusable newest file to contain a valid event (secondary null).
  clock.advance(1000);
  const newestPath = path.join(sessions, '2026', '12', '18', 'rollout-newest.jsonl');
  writeFileEnsured(newestPath, `${codexEvent({ primary: { used_percent: 55, resets_at: EPOCH_B }, secondary: null, plan_type: 'team' })}\n`);
  setMtime(newestPath, BASE_MS - 10000);

  const snap2 = await service.refresh({ provider: 'codex' });
  const codex2 = findItem(snap2, 'codex');
  assert.equal(codex2.ok, true);
  assert.equal(codex2.plan, 'team');
  assert.equal(codex2.updatedAt, iso(clock.t));
  assert.equal(codex2.lastSuccessAt, iso(clock.t));
  assert.deepEqual(codex2.windows, [
    { id: 'primary', name: '5h', usedPercent: 55, remainingPercent: 45, resetsAt: iso(EPOCH_B * 1000) },
  ]);
});

test('Codex 失败态与解析边界：目录/文件缺失、无可用事件、跳过坏行、未知字段容忍', async (t) => {
  // 1) sessions directory missing.
  {
    const home = makeHome(t);
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    const codex = findItem(snap, 'codex');
    assert.equal(codex.ok, false);
    assert.equal(codex.stale, false);
    assert.equal(codex.error, 'Codex sessions directory not found');
    assert.deepEqual(codex.windows, []);
    assert.equal(codex.plan, null);
    assert.equal(codex.lastSuccessAt, null);
  }
  // 2) directory exists but has no .jsonl files.
  {
    const home = makeHome(t);
    fs.mkdirSync(path.join(home, '.codex', 'sessions', '2026', '12'), { recursive: true });
    writeFileEnsured(path.join(home, '.codex', 'sessions', '2026', '12', 'readme.txt'), 'nothing here');
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    assert.equal(findItem(snap, 'codex').error, 'Codex rollout files not found');
  }
  // 3) files exist but contain no usable rate_limits event; content is never echoed.
  {
    const home = makeHome(t);
    seedCodex(home, [
      {
        relPath: path.join('2026', '12', '18', 'rollout-empty.jsonl'),
        content: [
          JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: null, secondary: null, plan_type: 'plus' } } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'SECRET_ROLLOUT_MARKER' } } }),
          '{"payload":{"type":"token_count","rate_limits": SECRET_CORRUPT_LINE',
        ].join('\n') + '\n',
        mtimeMs: BASE_MS - 1000,
      },
    ]);
    const service = buildService({ home, clock: makeClock(), runWorkbuddy: stubWbSignedOut });
    const snap = await service.getSnapshot();
    const codex = findItem(snap, 'codex');
    assert.equal(codex.ok, false);
    assert.equal(codex.error, 'Codex rate limits not found in recent rollouts');
    assertNoSecrets(snap, ['SECRET_ROLLOUT_MARKER', 'SECRET_CORRUPT_LINE']);
  }
  // 4) parser tolerates extra fields / numeric strings / missing optional fields.
  assert.equal(parseCodexRateLimits(null), null);
  assert.equal(parseCodexRateLimits({ primary: null, secondary: null, plan_type: 'x' }), null);
  const parsed = parseCodexRateLimits({
    primary: { used_percent: '36.5', resets_at: null, extra: 'ignored' },
    secondary: { used_percent: 120, resets_at: 1800000000 },
    plan_type: '  plus  ',
    extraField: { nested: true },
  });
  assert.equal(parsed.plan, 'plus');
  assert.equal(parsed.windows.length, 2);
  assert.equal(parsed.windows[0].usedPercent, 36.5);
  assert.equal(parsed.windows[0].remainingPercent, 63.5);
  assert.equal(parsed.windows[0].resetsAt, null);
  assert.equal(parsed.windows[1].usedPercent, 120);
  assert.equal(parsed.windows[1].remainingPercent, 0);
  assert.equal(parsed.windows[1].resetsAt, iso(1800000000 * 1000));
  // Only secondary valid -> single window; absent plan_type -> null.
  const onlySecondary = parseCodexRateLimits({ secondary: { used_percent: 5, resets_at: 1800000000 } });
  assert.deepEqual(onlySecondary.windows.map((w) => w.id), ['secondary']);
  assert.equal(onlySecondary.plan, null);
});

// ---------------------------------------------------------------------------
// 5. WorkBuddy — injected runner
// ---------------------------------------------------------------------------

async function wbSnapshot(t, runWorkbuddy, opts = {}) {
  const home = opts.home || makeHome(t);
  const clock = makeClock(opts.startMs);
  const service = buildService({
    home,
    clock,
    runWorkbuddy,
    timeoutMs: opts.timeoutMs === undefined ? 1000 : opts.timeoutMs,
    env: opts.env,
    cacheTtlMs: opts.cacheTtlMs,
  });
  const snapshot = await service.getSnapshot();
  return { home, clock, service, snapshot, item: snapshot.items[3] };
}

test('WorkBuddy 注入 runner：成功解析（BOM/空白/Buffer/未知字段）与各种失败短消息', async (t) => {
  // Success: BOM + surrounding whitespace + unknown fields + numeric code 0.
  {
    const raw = `\uFEFF  ${JSON.stringify(wbPayload(2978.64))}\n`;
    const r = await wbSnapshot(t, async () => ({ stdout: raw, stderr: 'ignored stderr', code: 0 }));
    assert.equal(r.item.ok, true);
    assert.equal(r.item.stale, false);
    assert.equal(r.item.error, null);
    assert.deepEqual(r.item.credits, { balance: 2978.64, unit: 'credits' });
    assert.deepEqual(r.item.windows, []);
    assert.equal(r.item.plan, null);
    assert.equal(r.item.accounts, null);
    assert.equal(r.item.lastSuccessAt, BASE_ISO);
  }
  // Buffer stdout, omitted code.
  {
    const r = await wbSnapshot(t, async () => ({ stdout: Buffer.from(JSON.stringify(wbPayload(100.5))) }));
    assert.equal(r.item.ok, true);
    assert.deepEqual(r.item.credits, { balance: 100.5, unit: 'credits' });
  }

  const failures = [
    {
      name: 'root signed out',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-out', regions: { cn: { status: 'signed-out' } } }), code: 0 }),
      error: 'WorkBuddy is not signed in',
    },
    {
      name: 'cn region signed out despite root',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-out' }, global: { status: 'signed-in', credits: 5 } } }), code: 0 }),
      error: 'WorkBuddy CN region is not signed in',
    },
    {
      name: 'credits missing',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in' } } }), code: 0 }),
      error: 'WorkBuddy credits unavailable',
    },
    {
      name: 'credits non-numeric string',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: '2978.64' } } }), code: 0 }),
      error: 'WorkBuddy credits unavailable',
    },
    {
      name: 'credits NaN-like null',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: null } } }), code: 0 }),
      error: 'WorkBuddy credits unavailable',
    },
    {
      name: 'signed-in with creditsError and credits 0 is a quota failure, not a zero balance',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 0, creditsError: 'token xyz SECRET_CREDITS_ERROR' } } }), code: 0 }),
      error: 'WorkBuddy credits unavailable',
    },
    {
      name: 'empty-string creditsError is still present -> failure (valid-looking credits rejected)',
      runner: async () => ({ stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 9, creditsError: '' } } }), code: 0 }),
      error: 'WorkBuddy credits unavailable',
    },
    {
      name: 'invalid JSON with secret',
      runner: async () => ({ stdout: `<html>SECRET_WB_BODY_MARKER ${FAKE_OPENCODE_TOKEN}</html>`, stderr: 'SECRET_STDERR_MARKER', code: 0 }),
      error: 'WorkBuddy status returned invalid JSON',
    },
    {
      name: 'empty stdout',
      runner: async () => ({ stdout: '   \n', code: 0 }),
      error: 'WorkBuddy status returned no output',
    },
    {
      name: 'non-zero exit with secret output',
      runner: async () => ({ stdout: JSON.stringify({ secret: 'SECRET_WB_STDOUT_MARKER', status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 1 } } }), stderr: 'SECRET_STDERR_MARKER', code: 3 }),
      error: 'WorkBuddy status exited with code 3',
    },
    {
      name: 'runner throws with secret message',
      runner: async () => {
        throw new Error('boom SECRET_RUNNER_ERR');
      },
      error: 'WorkBuddy status command failed',
    },
    {
      name: 'runner throws synchronously',
      runner: () => {
        throw new Error('sync SECRET_SYNC_ERR');
      },
      error: 'WorkBuddy status command failed',
    },
    {
      name: 'runner rejects with timeout code',
      runner: async () => {
        const err = new Error('SECRET_TIMEOUT_DETAIL');
        err.code = 'ETIMEDOUT';
        throw err;
      },
      error: 'WorkBuddy status timed out',
    },
    {
      name: 'runner rejects with TimeoutError name',
      runner: async () => {
        const err = new Error('SECRET_TIMEOUT_DETAIL');
        err.name = 'TimeoutError';
        throw err;
      },
      error: 'WorkBuddy status timed out',
    },
    {
      name: 'runner resolves null',
      runner: async () => null,
      error: 'WorkBuddy status command failed',
    },
    {
      name: 'stdout too large',
      runner: async () => ({ stdout: `{"pad":"${'x'.repeat(70000)}"}`, code: 0 }),
      error: 'WorkBuddy status output too large',
    },
  ];

  for (const c of failures) {
    const r = await wbSnapshot(t, c.runner);
    assert.equal(r.item.ok, false, c.name);
    assert.equal(r.item.stale, false, c.name);
    assert.equal(r.item.lastSuccessAt, null, c.name);
    assert.equal(r.item.error, c.error, c.name);
    assert.deepEqual(r.item.windows, [], c.name);
    assert.equal(r.item.credits, null, c.name);
    assert.equal(r.item.plan, null, c.name);
    assert.equal(r.item.accounts, null, c.name);
    assert.ok(r.item.error.length < 120, `${c.name}: error should be short`);
    assertNoSecrets(r.snapshot, ['SECRET_WB_BODY_MARKER', 'SECRET_WB_STDOUT_MARKER', 'SECRET_STDERR_MARKER', 'SECRET_RUNNER_ERR', 'SECRET_SYNC_ERR', 'SECRET_TIMEOUT_DETAIL', 'SECRET_CREDITS_ERROR', 'token xyz', 'x'.repeat(100)]);
  }
});

test('WorkBuddy 注入 runner 超时：到点返回短超时错误，不挂起', async (t) => {
  const started = Date.now();
  const r = await wbSnapshot(t, () => new Promise(() => {}), { timeoutMs: 80 });
  const elapsed = Date.now() - started;
  assert.equal(r.item.ok, false);
  assert.equal(r.item.error, 'WorkBuddy status timed out');
  assert.ok(elapsed >= 50, `expected to wait for timeout, elapsed=${elapsed}`);
  assert.ok(elapsed < 3000, `should settle promptly, elapsed=${elapsed}`);
  assert.equal(r.snapshot.items[0].ok, false);
  assert.equal(r.snapshot.items[1].ok, false);
  assert.equal(r.snapshot.items[2].ok, false);
});

// ---------------------------------------------------------------------------
// 6. WorkBuddy — real spawn through the default runner (fake bin in temp dir)
// ---------------------------------------------------------------------------

function installFakeWorkbuddyBin(t, script, { profileRoot } = {}) {
  const root = profileRoot ? null : makeHome(t);
  const profileDir = profileRoot || path.join(root, 'fake-profile');
  const binPath = path.join(profileDir, 'node_modules', 'dsh-connect-workbuddy', 'lib', 'bin.js');
  writeFileEnsured(binPath, script);
  return { root, profileDir, binPath };
}

test('WorkBuddy 默认 spawn：成功解析真实子进程 stdout', async (t) => {
  const script = [
    "const payload = { status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 2978.64000008, accountName: 'Test' }, global: { status: 'signed-out' } }, extra: { ignored: true } };",
    'process.stdout.write(JSON.stringify(payload));',
    "process.stderr.write('debug stderr that must never surface');",
  ].join('\n');
  const { root, profileDir } = installFakeWorkbuddyBin(t, script);
  const home = makeHome(t);
  const clock = makeClock();
  const service = buildService({
    home,
    clock,
    runWorkbuddy: undefined,
    useDefaultWorkbuddy: true,
    env: { ...process.env, DSH_PROFILE_DIR: profileDir },
    timeoutMs: 8000,
  });
  const snapshot = await service.getSnapshot();
  const wb = snapshot.items[3];
  assert.equal(wb.ok, true, `workbuddy failed: ${wb.error}`);
  assert.deepEqual(wb.credits, { balance: 2978.64000008, unit: 'credits' });
  assert.deepEqual(wb.windows, []);
  assert.equal(wb.error, null);
  assert.ok(root);
});

test('WorkBuddy 默认 spawn：env 无 DSH_PROFILE_DIR 时回退 <homeDir>/.dsh/profiles/desktop', async (t) => {
  const home = makeHome(t);
  const fallbackProfile = path.join(home, '.dsh', 'profiles', 'desktop');
  installFakeWorkbuddyBin(
    t,
    `process.stdout.write(JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 42.5 } } }));`,
    { profileRoot: fallbackProfile },
  );
  const env = { ...process.env };
  delete env.DSH_PROFILE_DIR;
  const service = buildService({
    home,
    clock: makeClock(),
    useDefaultWorkbuddy: true,
    env,
    timeoutMs: 8000,
  });
  const snapshot = await service.getSnapshot();
  const wb = snapshot.items[3];
  assert.equal(wb.ok, true, `workbuddy failed: ${wb.error}`);
  assert.deepEqual(wb.credits, { balance: 42.5, unit: 'credits' });
});

test('WorkBuddy 默认 spawn：非零退出只报退出码，不泄露 stdout/stderr', async (t) => {
  const script = [
    `process.stdout.write(JSON.stringify({ secret: 'SECRET_STDOUT_MARKER', status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 1 } } }));`,
    "process.stderr.write('SECRET_STDERR_MARKER');",
    'process.exitCode = 7;',
  ].join('\n');
  const { root, profileDir } = installFakeWorkbuddyBin(t, script);
  const service = buildService({
    home: root,
    clock: makeClock(),
    useDefaultWorkbuddy: true,
    env: { ...process.env, DSH_PROFILE_DIR: profileDir },
    timeoutMs: 8000,
  });
  const snapshot = await service.getSnapshot();
  const wb = snapshot.items[3];
  assert.equal(wb.ok, false);
  assert.equal(wb.error, 'WorkBuddy status exited with code 7');
  assert.deepEqual(wb.credits, null);
  assertNoSecrets(snapshot, ['SECRET_STDOUT_MARKER', 'SECRET_STDERR_MARKER']);
});

test('WorkBuddy 默认 spawn：超时会 kill 子进程并返回短错误', async (t) => {
  const pidFile = path.join(makeHome(t), 'child.pid');
  const script = [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const { root, profileDir } = installFakeWorkbuddyBin(t, script);
  const started = Date.now();
  const service = buildService({
    home: root,
    clock: makeClock(),
    useDefaultWorkbuddy: true,
    env: { ...process.env, DSH_PROFILE_DIR: profileDir },
    timeoutMs: 300,
  });
  const snapshot = await service.getSnapshot();
  const elapsed = Date.now() - started;
  const wb = snapshot.items[3];
  assert.equal(wb.ok, false);
  assert.equal(wb.error, 'WorkBuddy status timed out');
  assert.ok(elapsed >= 250, `should wait for timeout, elapsed=${elapsed}`);
  assert.ok(elapsed < 6000, `should settle promptly after timeout, elapsed=${elapsed}`);

  // The child must have been killed (poll briefly to allow the OS to reap it).
  assert.ok(fs.existsSync(pidFile), 'fake bin should have started and written its pid');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  let alive = true;
  try {
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(pid, 0);
        await delay(50);
      } catch {
        alive = false;
        break;
      }
    }
  } finally {
    if (alive) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore cleanup failure
      }
    }
  }
  assert.equal(alive, false, 'timed-out child process should be terminated');
});

test('WorkBuddy 默认 spawn：stdout 超过 64KB 上限即报错且不回显内容', async (t) => {
  const script = `process.stdout.write('{"pad":"' + 'A'.repeat(70000) + '","secret":"SECRET_BIG_STDOUT"}');`;
  const { root, profileDir } = installFakeWorkbuddyBin(t, script);
  const service = buildService({
    home: root,
    clock: makeClock(),
    useDefaultWorkbuddy: true,
    env: { ...process.env, DSH_PROFILE_DIR: profileDir },
    timeoutMs: 8000,
  });
  const snapshot = await service.getSnapshot();
  const wb = snapshot.items[3];
  assert.equal(wb.ok, false);
  assert.equal(wb.error, 'WorkBuddy status output too large');
  assert.deepEqual(wb.credits, null);
  assertNoSecrets(snapshot, ['SECRET_BIG_STDOUT', 'A'.repeat(80)]);
});

// ---------------------------------------------------------------------------
// 7. Caching, force, per-provider refresh, invalidate, in-flight sharing
// ---------------------------------------------------------------------------

test('缓存命中与过期：TTL 内不重复刷新，到期自动重取，updatedAt 不因缓存命中前进', async (t) => {
  const f = setupAllSuccess(t);

  const s1 = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 1);
  assert.equal(s1.updatedAt, BASE_ISO);

  // Cache hits within TTL.
  const s1b = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 1);
  assert.equal(s1b.updatedAt, BASE_ISO);
  assert.deepEqual(s1b, s1);

  // Still within TTL at 59.999s.
  f.clock.advance(59_999);
  const s2 = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 1);
  assert.equal(s2.updatedAt, BASE_ISO);

  // TTL elapsed (60.001s) -> every provider is re-attempted.
  f.clock.advance(2);
  const s3 = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 2);
  assert.equal(f.counts.wb, 2);
  assert.equal(s3.updatedAt, iso(BASE_MS + 60_001));
  for (const item of s3.items) {
    assert.equal(item.ok, true);
    assert.equal(item.updatedAt, iso(BASE_MS + 60_001));
    assert.equal(item.lastSuccessAt, iso(BASE_MS + 60_001));
  }
  assertNoSecrets(s3);
});

test('force、指定 provider 刷新、refresh() 全量、invalidate 与未知 provider', async (t) => {
  const f = setupAllSuccess(t);
  const s1 = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 1);

  // Only WorkBuddy is forced; OpenCode must not be re-fetched.
  f.clock.advance(500);
  f.state.wbBalance = 888.88;
  seedAgy(f.home, {
    accounts: [
      { id: 'acc_primary', alias: 'Changed', quotas: { google: { remainingFraction: 0.5, resetTime: '2026-12-19T00:00:00Z', weeklyFraction: 0.5, weeklyResetTime: '2026-12-22T00:00:00Z' } } },
    ],
  });
  const s2 = await f.service.refresh({ provider: 'workbuddy' });
  assert.equal(f.counts.fetch, 1, 'opencode-go must stay cached');
  assert.equal(f.counts.wb, 2);
  assert.equal(s2.updatedAt, iso(f.clock.t));
  assert.deepEqual(s2.items[3].credits, { balance: 888.88, unit: 'credits' });
  assert.equal(s2.items[3].updatedAt, iso(f.clock.t));
  assert.equal(s2.items[0].updatedAt, BASE_ISO);
  assert.deepEqual(s2.items[1].accounts, s1.items[1].accounts, 'agy was not refreshed yet');

  // Only agy is forced; picks up the rewritten pool file.
  f.clock.advance(500);
  const s3 = await f.service.refresh({ provider: 'agy' });
  assert.equal(f.counts.fetch, 1);
  assert.equal(f.counts.wb, 2);
  assert.equal(s3.items[1].accounts.length, 1);
  assert.equal(s3.items[1].accounts[0].name, 'Changed');
  assert.equal(s3.items[1].windows[0].usedPercent, 50);
  assert.equal(s3.items[1].windows[0].remainingPercent, 50);
  assert.equal(s3.items[1].updatedAt, iso(f.clock.t));
  assert.equal(s3.items[3].updatedAt, iso(BASE_MS + 500));
  assert.deepEqual(s3.items[3].credits, { balance: 888.88, unit: 'credits' });

  // refresh() with no provider forces everyone.
  f.clock.advance(500);
  const s4 = await f.service.refresh();
  assert.equal(f.counts.fetch, 2);
  assert.equal(f.counts.wb, 3);
  for (const item of s4.items) {
    assert.equal(item.ok, true);
    assert.equal(item.updatedAt, iso(f.clock.t));
  }

  // getSnapshot({force:true}) also forces everyone even inside TTL.
  f.clock.advance(100);
  const s5 = await f.service.getSnapshot({ force: true });
  assert.equal(f.counts.fetch, 3);
  assert.equal(f.counts.wb, 4);
  assert.equal(s5.updatedAt, iso(f.clock.t));

  // invalidate() clears cache timestamps -> next getSnapshot refetches all.
  f.service.invalidate();
  const s6 = await f.service.getSnapshot();
  assert.equal(f.counts.fetch, 4);
  assert.equal(f.counts.wb, 5);
  assert.equal(s6.updatedAt, iso(f.clock.t));

  // Unknown provider ids reject with a clean error and do not refresh anything.
  for (const bad of ['bogus', 'toString', '__proto__', '', 42]) {
    await assert.rejects(f.service.refresh({ provider: bad }), (err) => {
      assert.equal(err.code, 'UNKNOWN_PROVIDER');
      assert.equal(err.message, 'Unknown quota provider');
      return true;
    });
  }
  assert.equal(f.counts.fetch, 4);
  assert.equal(f.counts.wb, 5);
});

test('cacheTtlMs=0 时每次 getSnapshot 都重新请求', async (t) => {
  const f = setupAllSuccess(t);
  let fetches = 0;
  let wbs = 0;
  const service = buildService({
    home: f.home,
    clock: f.clock,
    cacheTtlMs: 0,
    getCredential: async () => FAKE_OPENCODE_TOKEN,
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse(OPENCODE_BODY);
    },
    runWorkbuddy: async () => {
      wbs += 1;
      return { stdout: JSON.stringify(wbPayload(5)), code: 0 };
    },
  });
  await service.getSnapshot();
  await service.getSnapshot();
  assert.equal(fetches, 2);
  assert.equal(wbs, 2);
});

test('并发调用复用同一 in-flight promise（包括 force/指定 provider）', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  seedCredentials(home, `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_TOKEN_SAFE()}\n`, undefined);
  seedAgy(home);
  seedCodex(home, [
    { relPath: 'rollout.jsonl', content: `${codexEvent(codexLimits())}\n`, mtimeMs: BASE_MS - 1000 },
  ]);

  const fetchDeferred = deferred();
  const wbDeferred = deferred();
  let fetchCalls = 0;
  let wbCalls = 0;
  const service = buildService({
    home,
    clock,
    getCredential: async () => FAKE_OPENCODE_TOKEN,
    fetchImpl: async () => {
      fetchCalls += 1;
      return fetchDeferred.promise;
    },
    runWorkbuddy: async () => {
      wbCalls += 1;
      return wbDeferred.promise;
    },
  });

  const p1 = service.getSnapshot();
  const p2 = service.getSnapshot({ force: true });
  const p3 = service.refresh({ provider: 'opencode-go' });
  await delay(20);
  assert.equal(fetchCalls, 1, 'concurrent callers must share the opencode request');
  assert.equal(wbCalls, 1, 'concurrent callers must share the workbuddy run');

  fetchDeferred.resolve(jsonResponse(OPENCODE_BODY));
  wbDeferred.resolve({ stdout: JSON.stringify(wbPayload(2978.64)), code: 0 });
  const results = await Promise.all([p1, p2, p3]);
  for (const snap of results) {
    assert.equal(findItem(snap, 'opencode-go').ok, true);
    assert.equal(findItem(snap, 'opencode-go').windows[0].usedPercent, 8);
    assert.equal(findItem(snap, 'workbuddy').ok, true);
    assert.deepEqual(findItem(snap, 'workbuddy').credits, { balance: 2978.64, unit: 'credits' });
    assert.equal(findItem(snap, 'agy').ok, true);
    assert.equal(findItem(snap, 'codex').ok, true);
  }
  assert.equal(fetchCalls, 1);
  assert.equal(wbCalls, 1);

  // Fresh cache now serves without new calls.
  await service.getSnapshot();
  assert.equal(fetchCalls, 1);
  assert.equal(wbCalls, 1);
});

// Tiny helper kept local so the fixture token does not collide with FAKE_YAML_TOKEN.
function FAKE_TOKEN_SAFE() {
  return 'yaml-token-for-inflight-test';
}

// ---------------------------------------------------------------------------
// 8. Failure after success -> stale fallback; first failure -> safe empty shape
// ---------------------------------------------------------------------------

test('单家失败保留上次成功数据：stale:true、lastSuccessAt 保留、其它 provider 照常更新', async (t) => {
  const f = setupAllSuccess(t);
  const s1 = await f.service.getSnapshot();
  const oldOpen = s1.items[0];

  f.clock.advance(61_000);
  f.state.fetchOverride = async () =>
    jsonResponse({ error: `invalid token ${FAKE_OPENCODE_TOKEN}`, secret: 'BODY_SECRET_MARKER' }, { status: 500 });
  f.state.wbBalance = 1234.56;
  const s2 = await f.service.getSnapshot();
  const newOpen = s2.items[0];

  assert.equal(newOpen.ok, false);
  assert.equal(newOpen.stale, true);
  assert.match(newOpen.error, /500/);
  assert.deepEqual(newOpen.windows, oldOpen.windows, 'old windows must be retained');
  assert.equal(newOpen.lastSuccessAt, oldOpen.lastSuccessAt);
  assert.equal(newOpen.updatedAt, iso(f.clock.t));
  assert.notEqual(newOpen.updatedAt, oldOpen.updatedAt);
  assert.equal(newOpen.credits, null);
  assert.equal(newOpen.plan, null);
  assert.equal(newOpen.accounts, null);
  assert.equal(s2.updatedAt, iso(f.clock.t));
  assertNoSecrets(s2, ['BODY_SECRET_MARKER', 'invalid token']);

  // Healthy providers refresh normally in the same round.
  for (const idx of [1, 2, 3]) {
    const item = s2.items[idx];
    assert.equal(item.ok, true);
    assert.equal(item.stale, false);
    assert.equal(item.error, null);
    assert.equal(item.updatedAt, iso(f.clock.t));
    assert.equal(item.lastSuccessAt, iso(f.clock.t));
  }
  assert.deepEqual(s2.items[3].credits, { balance: 1234.56, unit: 'credits' });

  // Recovery clears stale and replaces data.
  f.state.fetchOverride = null;
  f.clock.advance(1000);
  const s3 = await f.service.refresh({ provider: 'opencode-go' });
  const recovered = s3.items[0];
  assert.equal(recovered.ok, true);
  assert.equal(recovered.stale, false);
  assert.equal(recovered.error, null);
  assert.equal(recovered.updatedAt, iso(f.clock.t));
  assert.equal(recovered.lastSuccessAt, iso(f.clock.t));
  assert.equal(recovered.windows[0].usedPercent, 8);

  // Multiple providers failing at once: each keeps its own previous payload.
  // (Advance past TTL so agy/workbuddy are actually re-attempted, not served from cache.)
  f.clock.advance(61_000);
  seedAgy(f.home, { accounts: [] });
  f.state.wbSignedOut = true;
  const s4 = await f.service.getSnapshot();
  const agy4 = s4.items[1];
  const wb4 = s4.items[3];
  assert.equal(agy4.ok, false);
  assert.equal(agy4.stale, true);
  assert.equal(agy4.error, 'agy has no account quota data');
  assert.deepEqual(agy4.accounts, s3.items[1].accounts);
  assert.deepEqual(agy4.windows, s3.items[1].windows);
  assert.equal(agy4.lastSuccessAt, s3.items[1].lastSuccessAt);

  assert.equal(wb4.ok, false);
  assert.equal(wb4.stale, true);
  assert.equal(wb4.error, 'WorkBuddy is not signed in');
  assert.deepEqual(wb4.credits, { balance: 1234.56, unit: 'credits' });
  assert.equal(wb4.lastSuccessAt, s3.items[3].lastSuccessAt);

  // OpenCode and Codex stayed healthy in the same snapshot.
  assert.equal(s4.items[0].ok, true);
  assert.equal(s4.items[0].stale, false);
  assert.equal(s4.items[2].ok, true);
  assert.equal(s4.items[2].stale, false);
});

test('首次失败格式与安全空值：四家全失败也不抛，缓存失败结果到 TTL', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  let fetchCalls = 0;
  let wbCalls = 0;
  const service = buildService({
    home,
    clock,
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse(OPENCODE_BODY);
    },
    runWorkbuddy: async () => {
      wbCalls += 1;
      return stubWbSignedOut();
    },
  });

  const s1 = await service.getSnapshot();
  assert.equal(s1.updatedAt, BASE_ISO);
  assert.equal(fetchCalls, 0, 'no credential -> no HTTP request');
  assert.equal(wbCalls, 1);
  assert.deepEqual(s1.items.map((i) => i.id), [...QUOTA_PROVIDER_IDS]);
  const expectedErrors = [
    'OpenCode Go API key is not configured',
    'agy pool file not found',
    'Codex sessions directory not found',
    'WorkBuddy is not signed in',
  ];
  s1.items.forEach((item, idx) => {
    assert.equal(item.ok, false, item.id);
    assert.equal(item.stale, false, item.id);
    assert.equal(item.updatedAt, BASE_ISO, item.id);
    assert.equal(item.lastSuccessAt, null, item.id);
    assert.equal(item.error, expectedErrors[idx], item.id);
    assert.ok(typeof item.error === 'string' && item.error.length > 0 && item.error.length < 200);
    assert.deepEqual(item.windows, [], item.id);
    assert.equal(item.credits, null, item.id);
    assert.equal(item.plan, null, item.id);
    assert.equal(item.accounts, null, item.id);
  });

  // Failures are cached for TTL too (no re-run inside TTL).
  await service.getSnapshot();
  assert.equal(wbCalls, 1);
  assert.equal(fetchCalls, 0);

  // After TTL they are retried.
  clock.advance(60_001);
  await service.getSnapshot();
  assert.equal(wbCalls, 2);
});

// ---------------------------------------------------------------------------
// 9. Unknown fields, optional fields, snapshot isolation
// ---------------------------------------------------------------------------

test('未知字段与可选字段容忍：OpenCode 部分窗口/数值字符串/缺失 resetsAt', async (t) => {
  const body = {
    usage: {
      rolling: { status: 'ok', percent: '8', resetsAt: '2026-12-18T07:49:39.000Z', futureField: 1 },
      weekly: { status: 'throttled', note: 'no percent here' },
      monthly: { status: 'ok', percent: 105, extra: { a: 1 } },
      yearly: { percent: 1 },
    },
    meta: { requestId: 'ignored' },
  };
  const r = await opencodeSnapshot(t, { yaml: `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_OPENCODE_TOKEN}\n`, responder: () => jsonResponse(body) });
  assert.equal(r.item.ok, true);
  assert.deepEqual(r.item.windows, [
    { id: 'rolling', name: '5h', usedPercent: 8, remainingPercent: 92, resetsAt: '2026-12-18T07:49:39.000Z' },
    { id: 'monthly', name: 'month', usedPercent: 105, remainingPercent: 0, resetsAt: null },
  ]);

  // Negative percent clamps remaining to 100.
  const r2 = await opencodeSnapshot(t, {
    yaml: `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_OPENCODE_TOKEN}\n`,
    responder: () => jsonResponse({ usage: { rolling: { percent: -5 }, extra: true } }),
  });
  assert.deepEqual(r2.item.windows, [
    { id: 'rolling', name: '5h', usedPercent: -5, remainingPercent: 100, resetsAt: null },
  ]);
});

test('快照是深拷贝：修改返回对象不会污染缓存', async (t) => {
  const f = setupAllSuccess(t);
  const s1 = await f.service.getSnapshot();
  s1.items[0].windows[0].usedPercent = 999;
  s1.items[0].windows.push({ fake: true });
  s1.items[1].accounts[0].windows[0].remainingPercent = -1;
  s1.items[1].windows.length = 0;
  s1.items[3].credits.balance = -12345;
  s1.items[2].windows[1] = null;

  const s2 = await f.service.getSnapshot();
  assert.equal(s2.items[0].windows.length, 3);
  assert.equal(s2.items[0].windows[0].usedPercent, 8);
  assert.equal(s2.items[1].accounts[0].windows[0].remainingPercent, 97);
  assert.equal(s2.items[1].windows.length, 2);
  assert.equal(s2.items[1].windows[0].remainingPercent, 97);
  assert.equal(s2.items[3].credits.balance, 2978.64);
  assert.equal(s2.items[2].windows[1].usedPercent, 6);
  assert.equal(f.counts.fetch, 1, 'mutation must not invalidate the cache');
});

test('getSnapshot 永不因单个 provider 的异常实现而抛错（意外异常统一转短错误）', async (t) => {
  const home = makeHome(t);
  const service = buildService({
    home,
    clock: makeClock(),
    runWorkbuddy: async () => {
      throw new TypeError(`unexpected ${FAKE_OPENCODE_TOKEN}`);
    },
  });
  const snap = await service.getSnapshot();
  assert.equal(snap.items.length, 4);
  assert.equal(snap.items[3].ok, false);
  assert.equal(snap.items[3].error, 'WorkBuddy status command failed');
  assertNoSecrets(snap, ['unexpected']);
});

// ---------------------------------------------------------------------------
// 10. Final-review regressions: WorkBuddy creditsError, whole-attempt timeout
// ---------------------------------------------------------------------------

test('WorkBuddy creditsError：签到但取积分失败视为额度失败并保留旧余额；真实 0 无该字段仍成功', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const state = { mode: 'ok' };
  let runs = 0;
  const runWorkbuddy = async () => {
    runs += 1;
    if (state.mode === 'ok') {
      return { stdout: JSON.stringify({ status: 'signed-in', regions: { cn: { status: 'signed-in', credits: 12 } } }), code: 0 };
    }
    if (state.mode === 'error') {
      return {
        stdout: JSON.stringify({
          status: 'signed-in',
          regions: { cn: { status: 'signed-in', credits: 0, creditsError: 'token xyz SECRET_CREDITS_ERROR' } },
        }),
        code: 0,
      };
    }
    if (state.mode === 'emptyError') {
      return {
        stdout: JSON.stringify({
          status: 'signed-in',
          regions: { cn: { status: 'signed-in', credits: 12, creditsError: '' } },
        }),
        code: 0,
      };
    }
    // Genuine zero: creditsError absent or explicitly null.
    return {
      stdout: JSON.stringify({
        status: 'signed-in',
        regions: { cn: { status: 'signed-in', credits: 0, creditsError: null } },
      }),
      code: 0,
    };
  };
  const service = buildService({ home, clock, runWorkbuddy, timeoutMs: 500 });

  const s1 = await service.getSnapshot();
  const wb1 = findItem(s1, 'workbuddy');
  assert.equal(wb1.ok, true);
  assert.deepEqual(wb1.credits, { balance: 12, unit: 'credits' });
  assert.equal(wb1.lastSuccessAt, BASE_ISO);

  // Signed-in but credit lookup failed -> ok:false/stale:true, old balance 12 kept.
  clock.advance(61_000);
  state.mode = 'error';
  const s2 = await service.getSnapshot();
  const wb2 = findItem(s2, 'workbuddy');
  assert.equal(wb2.ok, false);
  assert.equal(wb2.stale, true);
  assert.equal(wb2.error, 'WorkBuddy credits unavailable');
  assert.deepEqual(wb2.credits, { balance: 12, unit: 'credits' }, 'zero from a failed lookup must not replace the old balance');
  assert.equal(wb2.lastSuccessAt, BASE_ISO, 'lastSuccessAt must not advance on creditsError');
  assert.equal(wb2.updatedAt, iso(clock.t));
  assert.ok(!JSON.stringify(s2).includes('token xyz'));
  assert.ok(!JSON.stringify(s2).includes('SECRET_CREDITS_ERROR'));
  assert.ok(!JSON.stringify(s2).includes('creditsError'));
  assert.equal(runs, 2);

  // Empty-string creditsError is still a present creditsError -> failure.
  clock.advance(61_000);
  state.mode = 'emptyError';
  const s3 = await service.getSnapshot();
  const wb3 = findItem(s3, 'workbuddy');
  assert.equal(wb3.ok, false);
  assert.equal(wb3.stale, true);
  assert.equal(wb3.error, 'WorkBuddy credits unavailable');
  assert.deepEqual(wb3.credits, { balance: 12, unit: 'credits' });
  assert.equal(wb3.lastSuccessAt, BASE_ISO);

  // Genuine zero (creditsError null/absent) is accepted and advances success time.
  clock.advance(61_000);
  state.mode = 'zero';
  const s4 = await service.getSnapshot();
  const wb4 = findItem(s4, 'workbuddy');
  assert.equal(wb4.ok, true);
  assert.equal(wb4.stale, false);
  assert.equal(wb4.error, null);
  assert.deepEqual(wb4.credits, { balance: 0, unit: 'credits' });
  assert.equal(wb4.lastSuccessAt, iso(clock.t));
  assert.equal(wb4.updatedAt, iso(clock.t));
});

test('单 provider 整体超时：getCredential 永不 resolve 时 snapshot 迅速 settle、in-flight 清理后 force 可恢复', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  seedCredentials(home, `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_YAML_TOKEN}\n`, { 'opencode-go': { key: FAKE_AUTH_TOKEN } });
  seedAgy(home, {
    accounts: [{ id: 'acc', alias: 'A', enabled: true, quotas: { google: { remainingFraction: 0.8 } } }],
  });
  const codexFile = path.join(home, '.codex', 'sessions', '2026', '12', '18', 'r.jsonl');
  seedCodex(home, [
    { relPath: path.join('2026', '12', '18', 'r.jsonl'), content: `${codexEvent(codexLimits())}\n`, mtimeMs: BASE_MS - 1000 },
  ]);
  // Warm the filesystem cache for the tiny fixtures so the 10ms budget is deterministic.
  fs.readFileSync(path.join(home, '.dsh', 'agy-accounts', 'pool.json'));
  fs.readFileSync(codexFile);

  let mode = 'hang'; // 'hang' -> never-settling resolver; 'ok' -> resolves
  let fetchCalls = 0;
  let lastAuth = null;
  const service = buildService({
    home,
    clock,
    // 100ms (not 10ms) so the non-hanging providers can finish their tiny
    // fixture reads even when the whole suite runs in parallel; the hanging
    // credential promise still must not block the snapshot.
    timeoutMs: 100,
    getCredential: (name) => {
      if (name !== 'OPENCODE_GO_API_KEY') return Promise.resolve(undefined);
      if (mode === 'hang') return new Promise(() => {});
      return Promise.resolve('recovered-token');
    },
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      lastAuth = init.headers.Authorization;
      return jsonResponse(OPENCODE_BODY);
    },
    runWorkbuddy: async () => ({ stdout: JSON.stringify(wbPayload(12)), code: 0 }),
  });

  const started = Date.now();
  const s1 = await service.getSnapshot();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `snapshot should settle quickly with a hanging credential resolver, elapsed=${elapsed}ms`);

  const open1 = findItem(s1, 'opencode-go');
  assert.equal(open1.ok, false);
  assert.equal(open1.stale, false);
  assert.equal(open1.error, 'OpenCode Go request timed out');
  assert.deepEqual(open1.windows, []);
  assert.equal(open1.lastSuccessAt, null);
  assert.equal(fetchCalls, 0, 'fetch must not start for a credential resolution that timed out');
  // The other providers complete normally within the same (tiny) per-provider budget.
  assert.equal(findItem(s1, 'agy').ok, true, `agy: ${findItem(s1, 'agy').error}`);
  assert.equal(findItem(s1, 'codex').ok, true, `codex: ${findItem(s1, 'codex').error}`);
  assert.equal(findItem(s1, 'workbuddy').ok, true, `workbuddy: ${findItem(s1, 'workbuddy').error}`);

  // in-flight was cleared on timeout: a force refresh immediately retries and recovers.
  mode = 'ok';
  clock.advance(1000);
  const s2 = await service.refresh({ provider: 'opencode-go' });
  const open2 = findItem(s2, 'opencode-go');
  assert.equal(open2.ok, true);
  assert.equal(open2.stale, false);
  assert.equal(open2.error, null);
  assert.equal(open2.windows[0].usedPercent, 8);
  assert.equal(open2.lastSuccessAt, iso(clock.t));
  assert.equal(open2.updatedAt, iso(clock.t));
  assert.equal(fetchCalls, 1);
  assert.equal(lastAuth, 'Bearer recovered-token');

  // Fresh cache now serves without another fetch.
  await service.getSnapshot();
  assert.equal(fetchCalls, 1);
});

test('超时后迟到结果不覆盖缓存（迟到 fetch / 迟到 credential 均被丢弃，无 unhandled rejection）', async (t) => {
  // --- late fetch resolution after timeout ---
  {
    const home = makeHome(t);
    const clock = makeClock();
    seedCredentials(home, `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_YAML_TOKEN}\n`, undefined);
    const slow = deferred();
    let calls = 0;
    let firstSignal = null;
    const service = buildService({
      home,
      clock,
      timeoutMs: 30,
      fetchImpl: async (url, init) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = init.signal;
          return slow.promise;
        }
        return jsonResponse({ usage: { rolling: { status: 'ok', percent: 55, resetsAt: '2026-12-18T08:00:00Z' } } });
      },
      runWorkbuddy: async () => ({ stdout: JSON.stringify(wbPayload(1)), code: 0 }),
    });

    const first = await service.refresh({ provider: 'opencode-go' });
    const timedOut = findItem(first, 'opencode-go');
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error, 'OpenCode Go request timed out');
    assert.equal(calls, 1);
    assert.ok(firstSignal instanceof AbortSignal);
    assert.equal(firstSignal.aborted, true, 'timeout should abort the fetch signal');

    clock.advance(1000);
    const second = await service.refresh({ provider: 'opencode-go' });
    const goodItem = findItem(second, 'opencode-go');
    assert.equal(goodItem.ok, true);
    assert.equal(goodItem.windows[0].usedPercent, 55);
    assert.equal(calls, 2);
    const goodUpdatedAt = goodItem.updatedAt;
    const goodLastSuccessAt = goodItem.lastSuccessAt;
    assert.equal(goodLastSuccessAt, iso(clock.t));

    // The abandoned first response arrives late with different data: must be ignored.
    slow.resolve(jsonResponse({ usage: { rolling: { status: 'ok', percent: 99, resetsAt: '2026-12-18T09:00:00Z' } } }));
    await delay(30);
    const after = await service.getSnapshot();
    const afterItem = findItem(after, 'opencode-go');
    assert.equal(afterItem.ok, true);
    assert.equal(afterItem.windows[0].usedPercent, 55, 'late response must not overwrite the newer result');
    assert.equal(afterItem.updatedAt, goodUpdatedAt);
    assert.equal(afterItem.lastSuccessAt, goodLastSuccessAt);
    assert.equal(calls, 2);
  }

  // --- late fetch rejection after timeout (must be handled, never overwrite) ---
  {
    const home = makeHome(t);
    const clock = makeClock();
    seedCredentials(home, `refs:\n  OPENCODE_GO_API_KEY: ${FAKE_YAML_TOKEN}\n`, undefined);
    const slow = deferred();
    let calls = 0;
    const service = buildService({
      home,
      clock,
      timeoutMs: 25,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? slow.promise : jsonResponse(OPENCODE_BODY);
      },
      runWorkbuddy: async () => ({ stdout: JSON.stringify(wbPayload(1)), code: 0 }),
    });
    const first = await service.refresh({ provider: 'opencode-go' });
    assert.equal(findItem(first, 'opencode-go').ok, false);
    assert.equal(findItem(first, 'opencode-go').error, 'OpenCode Go request timed out');
    const second = await service.refresh({ provider: 'opencode-go' });
    assert.equal(findItem(second, 'opencode-go').ok, true);
    slow.reject(new Error('late network failure SECRET_LATE_MARKER'));
    await delay(30);
    const after = await service.getSnapshot();
    assert.equal(findItem(after, 'opencode-go').ok, true);
    assert.equal(findItem(after, 'opencode-go').windows[0].usedPercent, 8);
    assertNoSecrets(after, ['SECRET_LATE_MARKER']);
  }

  // --- late credential resolution after timeout: aborted attempt never fetches ---
  {
    const home = makeHome(t);
    const clock = makeClock();
    const lateCred = deferred();
    let credCalls = 0;
    let fetchCalls = 0;
    let lastAuth = null;
    const service = buildService({
      home,
      clock,
      timeoutMs: 25,
      getCredential: async () => {
        credCalls += 1;
        if (credCalls === 1) return lateCred.promise;
        return 'second-attempt-token';
      },
      fetchImpl: async (url, init) => {
        fetchCalls += 1;
        lastAuth = init.headers.Authorization;
        return jsonResponse(OPENCODE_BODY);
      },
      runWorkbuddy: async () => ({ stdout: JSON.stringify(wbPayload(1)), code: 0 }),
    });
    const started = Date.now();
    const first = await service.getSnapshot();
    assert.ok(Date.now() - started < 300);
    assert.equal(findItem(first, 'opencode-go').ok, false);
    assert.equal(findItem(first, 'opencode-go').error, 'OpenCode Go request timed out');
    assert.equal(fetchCalls, 0);

    clock.advance(1000);
    const second = await service.refresh({ provider: 'opencode-go' });
    assert.equal(findItem(second, 'opencode-go').ok, true);
    assert.equal(fetchCalls, 1);
    assert.equal(lastAuth, 'Bearer second-attempt-token');
    assert.equal(findItem(second, 'opencode-go').lastSuccessAt, iso(clock.t));

    // Now the old credential resolves with a different token: must not trigger a fetch or overwrite.
    lateCred.resolve('late-first-token');
    await delay(30);
    assert.equal(fetchCalls, 1, 'late credential must not trigger a fetch');
    const after = await service.getSnapshot();
    assert.equal(findItem(after, 'opencode-go').ok, true);
    assert.equal(findItem(after, 'opencode-go').windows[0].usedPercent, 8);
    assert.equal(findItem(after, 'opencode-go').lastSuccessAt, iso(clock.t));
  }
});
