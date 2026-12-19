// Offline tests for Codex live quota (app-server JSON-RPC), local freshness, and Host env injection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createQuotaService,
  isCodexDataStale,
  parseCodexLiveRateLimits,
} from '../lib/quotas.js';
import {
  apply,
  BOARD_ROUTE_PREFIX,
  createBoard,
  resolveCodexEnv,
} from '../index.js';

const BASE_MS = Date.UTC(2026, 11, 18, 11, 22, 0); // 2026-12-18T11:22:00Z (19:22 CST)
const iso = (ms) => new Date(ms).toISOString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LIVE_EPOCH_PRIMARY = 1797611070;
const LIVE_EPOCH_SECONDARY = 1798173315;
const PAST_EPOCH_PRIMARY = Math.floor(Date.UTC(2026, 11, 18, 9, 35, 15) / 1000); // 17:35:15 CST

function makeHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-live-'));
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

function seedCodexRollout(home, { timestamp = '2026-12-18T08:10:46.477Z', usedPrimary = 95, usedSecondary = 15, primaryReset = PAST_EPOCH_PRIMARY, secondaryReset = LIVE_EPOCH_SECONDARY, planType = 'plus', mtimeMs } = {}) {
  const rel = path.join('2026', '12', '18', 'rollout-2026-12-18T16-02-06-test.jsonl');
  const full = path.join(home, '.codex', 'sessions', rel);
  const event = {
    ...(timestamp === null ? {} : { timestamp }),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: usedPrimary, window_minutes: 300, resets_at: primaryReset },
        secondary: { used_percent: usedSecondary, window_minutes: 10080, resets_at: secondaryReset },
        plan_type: planType,
      },
    },
  };
  writeFileEnsured(full, `${JSON.stringify(event)}\n`);
  if (typeof mtimeMs === 'number') {
    const d = new Date(mtimeMs);
    fs.utimesSync(full, d, d);
  }
  return full;
}

function liveRpcResult({
  primaryUsed = 0,
  primaryReset = LIVE_EPOCH_PRIMARY,
  secondaryUsed = 16,
  secondaryReset = LIVE_EPOCH_SECONDARY,
  planType = 'plus',
} = {}) {
  return {
    rateLimits: {
      ordinaryUsageAllowed: true,
      limitId: 'codex',
      accountId: 'acct-PRIVATE-SHOULD-NOT-LEAK',
      primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: primaryReset },
      secondary: { usedPercent: secondaryUsed, windowDurationMins: 10080, resetsAt: secondaryReset },
      credits: { hasCredits: false, unlimited: false, balance: '0', secretResetCredit: 'CREDIT_PRIVATE_MARKER' },
      planType,
    },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', accountId: 'acct-PRIVATE-BY-ID' },
    },
  };
}

function createFakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (cmd, args, options) => {
    const child = new EventEmitter();
    child.pid = 42420 + calls.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killedWith = [];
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
    const record = { cmd, args, options, child, messages: [] };
    calls.push(record);

    let inBuf = '';
    child.stdin.on('data', (chunk) => {
      inBuf += chunk.toString('utf8');
      let idx;
      while ((idx = inBuf.indexOf('\n')) >= 0) {
        const line = inBuf.slice(0, idx).trim();
        inBuf = inBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        record.messages.push(msg);
        handler(msg, record);
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

function findItem(snapshot, id) {
  return snapshot.items.find((i) => i.id === id);
}

const stubWb = async () => ({
  stdout: JSON.stringify({ status: 'signed-out', regions: {} }),
  code: 0,
});

// ---------------------------------------------------------------------------
// 1. Live JSON-RPC parsing & privacy stripping
// ---------------------------------------------------------------------------

test('parseCodexLiveRateLimits maps 0%/16%/resetsAt/planType and strips accountId/credits', () => {
  const parsed = parseCodexLiveRateLimits(liveRpcResult());
  assert.equal(parsed.plan, 'plus');
  assert.equal(parsed.dataSource, 'live');
  assert.equal(parsed.credits, null);
  assert.equal(parsed.accounts, null);
  assert.deepEqual(parsed.windows, [
    {
      id: 'primary',
      name: '5h',
      usedPercent: 0,
      remainingPercent: 100,
      resetsAt: new Date(LIVE_EPOCH_PRIMARY * 1000).toISOString(),
    },
    {
      id: 'secondary',
      name: '7d',
      usedPercent: 16,
      remainingPercent: 84,
      resetsAt: new Date(LIVE_EPOCH_SECONDARY * 1000).toISOString(),
    },
  ]);
  const serialized = JSON.stringify(parsed);
  assert.ok(!serialized.includes('accountId'));
  assert.ok(!serialized.includes('acct-PRIVATE'));
  assert.ok(!serialized.includes('CREDIT_PRIVATE_MARKER'));
  assert.ok(!serialized.includes('ordinaryUsageAllowed'));
  assert.ok(!serialized.includes('rateLimitsByLimitId'));

  assert.throws(() => parseCodexLiveRateLimits(null), /no usage data/);
  assert.throws(() => parseCodexLiveRateLimits({ rateLimits: {} }), /no usage windows/);
});

// ---------------------------------------------------------------------------
// 2. app-server JSON-RPC framing, errors, overflow, timeout, cleanup
// ---------------------------------------------------------------------------

test('codex app-server runner handles chunk-split JSONL, noise lines, unknown ids, and clean exit', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const { spawnImpl, calls } = createFakeSpawn((msg, rec) => {
    if (msg.id === 1 && msg.method === 'initialize') {
      // Send a non-JSON line, a notification, and split id=1 response across chunks.
      rec.child.stdout.write('codex app-server starting...\r\n');
      rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'account/updated', params: {} })}\n`);
      const resp1 = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { userAgent: 'codex-test' } });
      rec.child.stdout.write(resp1.slice(0, 12));
      setTimeout(() => {
        rec.child.stdout.write(`${resp1.slice(12)}\r\n`);
      }, 5);
    } else if (msg.id === 2 && msg.method === 'account/rateLimits/read') {
      assert.equal(msg.params.excludeResetCreditDetails, false);
      // Verify `initialized` notification preceded id=2.
      assert.deepEqual(rec.messages.map((m) => [m.id ?? null, m.method]), [
        [1, 'initialize'],
        [null, 'initialized'],
        [2, 'account/rateLimits/read'],
      ]);
      rec.child.stderr.write('stderr SECRET_STDERR_SHOULD_NOT_LEAK\n');
      // Unknown id response + notification before id=2 response split across chunks.
      rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 999, result: { ignore: true } })}\n`);
      const resp2 = JSON.stringify({ jsonrpc: '2.0', id: 2, result: liveRpcResult() });
      rec.child.stdout.write(resp2.slice(0, 20));
      setTimeout(() => {
        rec.child.stdout.write(`${resp2.slice(20)}\n`);
      }, 5);
    }
  });

  const service = createQuotaService({
    homeDir: home,
    now: clock.now,
    fetchImpl: async () => { throw new Error('no fetch'); },
    runWorkbuddy: stubWb,
    spawnImpl,
    codexPlatform: 'win32',
    codexEnv: { HTTP_PROXY: 'http://proxy.test:8888', HTTPS_PROXY: 'http://proxy.test:8888' },
    env: { BASE_VAR: 'kept' },
  });

  const snap = await service.getSnapshot();
  const codex = findItem(snap, 'codex');
  assert.equal(codex.ok, true);
  assert.equal(codex.stale, false);
  assert.equal(codex.dataStale, false);
  assert.equal(codex.dataSource, 'live');
  assert.equal(codex.dataUpdatedAt, iso(BASE_MS));
  assert.equal(codex.plan, 'plus');
  assert.equal(codex.windows[0].usedPercent, 0);
  assert.equal(codex.windows[0].remainingPercent, 100);
  assert.equal(codex.windows[1].usedPercent, 16);
  assert.equal(codex.windows[1].remainingPercent, 84);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.deepEqual(calls[0].args, ['/d', '/s', '/c', 'codex app-server --stdio']);
  assert.equal(calls[0].options.env.BASE_VAR, 'kept');
  assert.equal(calls[0].options.env.HTTP_PROXY, 'http://proxy.test:8888');
  assert.equal(calls[0].options.env.HTTPS_PROXY, 'http://proxy.test:8888');
  assert.ok(!JSON.stringify(snap).includes('SECRET_STDERR'));
  assert.ok(!JSON.stringify(snap).includes('acct-PRIVATE'));
  assert.ok(!JSON.stringify(snap).includes('CREDIT_PRIVATE_MARKER'));
});

test('codex app-server runner handles initialize error, RPC error, stdout overflow, timeout & non-win32 spawn', async (t) => {
  // 1) initialize error + non-win32 argv
  {
    const home = makeHome(t);
    const { spawnImpl, calls } = createFakeSpawn((msg, rec) => {
      if (msg.id === 1) {
        rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'SECRET_INIT_ERR' } })}\n`);
      }
    });
    const service = createQuotaService({
      homeDir: home,
      now: makeClock().now,
      runWorkbuddy: stubWb,
      spawnImpl,
      codexPlatform: 'linux',
      env: {},
    });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(codex.ok, false);
    assert.equal(codex.error, 'Codex app-server initialize failed');
    assert.equal(calls[0].cmd, 'codex');
    assert.deepEqual(calls[0].args, ['app-server', '--stdio']);
    assert.deepEqual(calls[0].child.killedWith, ['SIGKILL']);
    assert.ok(!JSON.stringify(codex).includes('SECRET_INIT_ERR'));
  }

  // 2) account/rateLimits/read RPC error
  {
    const home = makeHome(t);
    const { spawnImpl, calls } = createFakeSpawn((msg, rec) => {
      if (msg.id === 1) rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
      if (msg.id === 2) rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'SECRET_RPC_BODY' } })}\n`);
    });
    const service = createQuotaService({ homeDir: home, now: makeClock().now, runWorkbuddy: stubWb, spawnImpl, env: {} });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(codex.ok, false);
    assert.equal(codex.error, 'Codex live quota request failed');
    assert.deepEqual(calls[0].child.killedWith, ['SIGKILL']);
    assert.ok(!JSON.stringify(codex).includes('SECRET_RPC_BODY'));
  }

  // 3) stdout overflow kills child and rejects safely
  {
    const home = makeHome(t);
    const { spawnImpl, calls } = createFakeSpawn((msg, rec) => {
      if (msg.id === 1) rec.child.stdout.write('A'.repeat(300 * 1024));
    });
    const service = createQuotaService({ homeDir: home, now: makeClock().now, runWorkbuddy: stubWb, spawnImpl, env: {} });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(codex.ok, false);
    assert.equal(codex.error, 'Codex live quota output too large');
    assert.deepEqual(calls[0].child.killedWith, ['SIGKILL']);
    assert.ok(!JSON.stringify(codex).includes('AAAA'));
  }

  // 4) timeout kills child and resolves snapshot promptly without unhandled rejection
  {
    const home = makeHome(t);
    const { spawnImpl, calls } = createFakeSpawn(() => {}); // hangs forever
    const started = Date.now();
    const service = createQuotaService({
      homeDir: home,
      now: makeClock().now,
      runWorkbuddy: stubWb,
      spawnImpl,
      codexLiveTimeoutMs: 60,
      timeoutMs: 2000,
      env: {},
    });
    const codex = findItem(await service.getSnapshot(), 'codex');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `expected prompt timeout, got ${elapsed}ms`);
    assert.equal(codex.ok, false);
    assert.equal(codex.error, 'Codex live quota check timed out');
    assert.deepEqual(calls[0].child.killedWith, ['SIGKILL']);
  }
});

// ---------------------------------------------------------------------------
// 3. Local freshness (dataUpdatedAt / dataStale) & adapter strategy
// ---------------------------------------------------------------------------

test('local rollout dataUpdatedAt and dataStale: event timestamp, mtime fallback, past reset, fresh skip vs stale auto-live', async (t) => {
  // A) Stale local (past 5h reset) auto-triggers live RPC on non-force getSnapshot
  {
    const home = makeHome(t);
    const clock = makeClock(BASE_MS); // 11:22Z
    seedCodexRollout(home, {
      timestamp: '2026-12-18T08:10:46.477Z', // 16:10:46 CST
      usedPrimary: 95,
      usedSecondary: 15,
      primaryReset: PAST_EPOCH_PRIMARY, // 09:35:15Z (17:35:15 CST < 19:22 CST)
    });
    let liveCalls = 0;
    const service = createQuotaService({
      homeDir: home,
      now: clock.now,
      runWorkbuddy: stubWb,
      runCodexLiveRead: async () => {
        liveCalls += 1;
        return liveRpcResult({ primaryUsed: 0, secondaryUsed: 16 });
      },
    });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(liveCalls, 1, 'stale local snapshot must trigger live RPC on getSnapshot');
    assert.equal(codex.ok, true);
    assert.equal(codex.stale, false);
    assert.equal(codex.dataStale, false);
    assert.equal(codex.dataSource, 'live');
    assert.equal(codex.dataUpdatedAt, iso(BASE_MS));
    assert.equal(codex.windows[0].usedPercent, 0);
    assert.equal(codex.windows[1].usedPercent, 16);
  }

  // B) Fresh local rollout skips live RPC on non-force getSnapshot, flips dataStale after reset passes, and force always runs live
  {
    const home = makeHome(t);
    const clock = makeClock(BASE_MS);
    const futureReset = Math.floor((BASE_MS + 30 * 60_000) / 1000);
    seedCodexRollout(home, {
      timestamp: iso(BASE_MS - 10 * 60_000),
      usedPrimary: 40,
      usedSecondary: 10,
      primaryReset: futureReset,
    });
    let liveCalls = 0;
    const service = createQuotaService({
      homeDir: home,
      now: clock.now,
      runWorkbuddy: stubWb,
      cacheTtlMs: 60_000,
      runCodexLiveRead: async () => {
        liveCalls += 1;
        return liveRpcResult({ primaryUsed: 42, secondaryUsed: 11 });
      },
    });

    const first = findItem(await service.getSnapshot(), 'codex');
    assert.equal(liveCalls, 0, 'fresh local snapshot must skip live RPC');
    assert.equal(first.ok, true);
    assert.equal(first.dataSource, 'local');
    assert.equal(first.dataUpdatedAt, iso(BASE_MS - 10 * 60_000));
    assert.equal(first.dataStale, false);
    assert.equal(first.windows[0].usedPercent, 40);

    // Even on a cache hit inside TTL, advancing past primary resetsAt flips dataStale to true.
    clock.advance(30 * 60_000);
    // Test itemFor re-evaluation inside TTL using a shorter advance from fresh read:
    clock.t = BASE_MS;
    await service.invalidate();
    await service.getSnapshot(); // fresh cache at BASE_MS
    assert.equal(liveCalls, 0);
    clock.advance(30 * 60_000); // now === futureReset * 1000 -> wait, TTL expired too; check helper + in-TTL
    assert.equal(isCodexDataStale(first, futureReset * 1000), true);

    // Reset clock inside TTL (20s later) and force refresh via refresh({ provider: 'codex' })
    clock.t = BASE_MS + 20_000;
    const forced = findItem(await service.refresh({ provider: 'codex' }), 'codex');
    assert.equal(liveCalls, 1, 'force refresh must invoke live RPC even when local is fresh');
    assert.equal(forced.ok, true);
    assert.equal(forced.dataSource, 'live');
    assert.equal(forced.dataUpdatedAt, iso(BASE_MS + 20_000));
    assert.equal(forced.windows[0].usedPercent, 42);
  }

  // C) Missing event timestamp falls back to file mtime
  {
    const home = makeHome(t);
    const clock = makeClock(BASE_MS);
    const mtime = BASE_MS - 15 * 60_000;
    seedCodexRollout(home, {
      timestamp: null,
      primaryReset: Math.floor((BASE_MS + 3600_000) / 1000),
      mtimeMs: mtime,
    });
    const service = createQuotaService({
      homeDir: home,
      now: clock.now,
      runWorkbuddy: stubWb,
      runCodexLiveRead: null,
    });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(codex.dataUpdatedAt, iso(mtime));
    assert.equal(codex.dataStale, false);
  }

  // D) Old dataUpdatedAt (> codexMaxAgeMs) marks dataStale=true even if reset is in future
  {
    const home = makeHome(t);
    const clock = makeClock(BASE_MS);
    seedCodexRollout(home, {
      timestamp: iso(BASE_MS - 6 * 60 * 60_000),
      primaryReset: Math.floor((BASE_MS + 3600_000) / 1000),
    });
    const service = createQuotaService({
      homeDir: home,
      now: clock.now,
      runWorkbuddy: stubWb,
      runCodexLiveRead: null,
    });
    const codex = findItem(await service.getSnapshot(), 'codex');
    assert.equal(codex.dataStale, true);
  }
});

// ---------------------------------------------------------------------------
// 4. Fallback on live failure + concurrent in-flight dedupe
// ---------------------------------------------------------------------------

test('live failure falls back to local rollout with dataStale=true and readable error; concurrent force shares in-flight', async (t) => {
  const home = makeHome(t);
  const clock = makeClock(BASE_MS);
  const futureReset = Math.floor((BASE_MS + 3600_000) / 1000);
  seedCodexRollout(home, {
    timestamp: iso(BASE_MS - 5 * 60_000),
    usedPrimary: 95,
    usedSecondary: 15,
    primaryReset: PAST_EPOCH_PRIMARY,
  });

  let liveCalls = 0;
  let shouldFail = true;
  let resolver = null;
  const service = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: stubWb,
    runCodexLiveRead: async () => {
      liveCalls += 1;
      if (resolver) {
        return new Promise((res, rej) => {
          resolver = { res, rej };
        });
      }
      if (shouldFail) throw new Error('private socket error details');
      return liveRpcResult({ primaryUsed: 0, secondaryUsed: 16 });
    },
  });

  // Live fails on stale local -> retains local windows, sets ok:false, stale:true, dataStale:true, short safe error
  const s1 = await service.getSnapshot();
  const c1 = findItem(s1, 'codex');
  assert.equal(liveCalls, 1);
  assert.equal(c1.ok, false);
  assert.equal(c1.stale, true);
  assert.equal(c1.dataStale, true);
  assert.equal(c1.dataSource, 'local');
  assert.equal(c1.dataUpdatedAt, iso(BASE_MS - 5 * 60_000));
  assert.equal(c1.error, 'Codex live quota check failed');
  assert.equal(c1.windows[0].usedPercent, 95);
  assert.ok(!JSON.stringify(c1).includes('private socket'));

  // Even with fresh local rollout, a forced refresh whose live fails marks dataStale=true
  seedCodexRollout(home, {
    timestamp: iso(BASE_MS - 60_000),
    usedPrimary: 12,
    usedSecondary: 4,
    primaryReset: futureReset,
  });
  clock.advance(1000);
  const s2 = await service.refresh({ provider: 'codex' });
  const c2 = findItem(s2, 'codex');
  assert.equal(liveCalls, 2);
  assert.equal(c2.ok, false);
  assert.equal(c2.stale, true);
  assert.equal(c2.dataStale, true);
  assert.equal(c2.windows[0].usedPercent, 12);

  // Concurrent force refreshes share one in-flight live spawn
  shouldFail = false;
  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  resolver = true;
  const service2 = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: stubWb,
    runCodexLiveRead: async () => {
      liveCalls += 1;
      await gate;
      return liveRpcResult({ primaryUsed: 0, secondaryUsed: 16 });
    },
  });
  const before = liveCalls;
  const [r1, r2, r3] = await (() => {
    const p1 = service2.getSnapshot({ force: true });
    const p2 = service2.refresh({ provider: 'codex' });
    const p3 = service2.refresh();
    gateResolve();
    return Promise.all([p1, p2, p3]);
  })();
  assert.equal(liveCalls - before, 1, 'concurrent force calls must share a single live RPC');
  for (const snap of [r1, r2, r3]) {
    const c = findItem(snap, 'codex');
    assert.equal(c.ok, true);
    assert.equal(c.dataSource, 'live');
    assert.equal(c.windows[0].usedPercent, 0);
  }
});

// ---------------------------------------------------------------------------
// 5. Host config service & SyncedConfig env injection (index.js)
// ---------------------------------------------------------------------------

test('resolveCodexEnv and apply(ctx) read @deepseek-ai/dsh-subagent-codex SyncedConfig env and pass to live spawn', async (t) => {
  const home = makeHome(t);
  seedCodexRollout(home, {
    timestamp: '2026-12-18T08:10:46.477Z',
    usedPrimary: 95,
    primaryReset: PAST_EPOCH_PRIMARY,
  });

  // Fake SyncedConfig Proxy (matches dsh-client-modules SyncedConfigReference shape)
  const ref = {
    get: () => ({
      HTTP_PROXY: 'http://127.0.0.1:18888',
      HTTPS_PROXY: 'http://127.0.0.1:18888',
      ALL_PROXY: 'http://127.0.0.1:18888',
      NO_PROXY: 'localhost,127.0.0.1',
    }),
    getSnapshot() { return this.get(); },
  };
  const syncedProxy = new Proxy({}, {
    get(_target, prop) {
      return prop === 'env' ? ref : undefined;
    },
  });

  const configCalls = [];
  const fakeConfigSvc = {
    resolveConfigByPackage(pkg) {
      configCalls.push(pkg);
      return pkg === '@deepseek-ai/dsh-subagent-codex' ? syncedProxy : undefined;
    },
  };

  // Also verify plain { env }, { value: { env } }, and throwing config fallback
  assert.deepEqual(resolveCodexEnv({ get: () => ({ resolveConfigByPackage: () => ({ env: { HTTP_PROXY: 'http://p:1' } }) }) }), { HTTP_PROXY: 'http://p:1' });
  assert.deepEqual(resolveCodexEnv({ get: () => ({ resolveConfigByPackage: () => ({ value: { env: { HTTPS_PROXY: 'http://p:2' } } }) }) }), { HTTPS_PROXY: 'http://p:2' });
  assert.equal(resolveCodexEnv({ get: () => { throw new Error('boom'); } }), undefined);

  const { spawnImpl, calls } = createFakeSpawn((msg, rec) => {
    if (msg.id === 1) rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
    if (msg.id === 2) rec.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: liveRpcResult() })}\n`);
  });

  const ctx = {
    routes: [],
    disposers: [],
    get(name) {
      if (name === 'config') return fakeConfigSvc;
      return undefined;
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') ctx.disposers.push(d);
      return d;
    },
    webServer: {
      register(route) {
        ctx.routes.push(route);
        return () => {};
      },
    },
  };

  apply(ctx, {
    homeDir: home,
    quotaOptions: {
      spawnImpl,
      runWorkbuddy: stubWb,
      fetchImpl: async () => { throw new Error('offline'); },
      env: { PATH: '/usr/bin', EXISTING: '1' },
    },
  });

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((r) => r.path === pathname);
    if (!route) { res.writeHead(404); res.end(); return; }
    Promise.resolve(route.handler(req, res));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    ctx.disposers.forEach((d) => d());
    server.closeAllConnections?.();
    server.close();
  });

  // GET /state detects stale local rollout -> runs live RPC with env from config service
  const stateRes = await fetch(`${base}${BOARD_ROUTE_PREFIX}/state`).then((r) => r.json());
  assert.equal(stateRes.ok, true);
  const codex1 = findItem(stateRes.quota, 'codex');
  assert.equal(codex1.ok, true);
  assert.equal(codex1.dataSource, 'live');
  assert.equal(codex1.windows[0].usedPercent, 0);
  assert.equal(codex1.windows[1].usedPercent, 16);
  assert.ok(configCalls.includes('@deepseek-ai/dsh-subagent-codex'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.EXISTING, '1');
  assert.equal(calls[0].options.env.HTTP_PROXY, 'http://127.0.0.1:18888');
  assert.equal(calls[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:18888');
  assert.equal(calls[0].options.env.ALL_PROXY, 'http://127.0.0.1:18888');
  assert.equal(calls[0].options.env.NO_PROXY, 'localhost,127.0.0.1');

  // POST /refresh forces live RPC again
  const refreshRes = await fetch(`${base}${BOARD_ROUTE_PREFIX}/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'codex' }),
  }).then((r) => r.json());
  assert.equal(refreshRes.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(findItem(refreshRes.quota, 'codex').dataSource, 'live');

  // Direct createBoard injection with codexEnv & runCodexLiveRead
  const board = createBoard({
    homeDir: home,
    codexEnv: { HTTP_PROXY: 'http://injected.test:9999' },
    runCodexLiveRead: async () => liveRpcResult({ primaryUsed: 5, secondaryUsed: 20 }),
    quotaOptions: { runWorkbuddy: stubWb, fetchImpl: async () => { throw new Error('offline'); } },
  });
  const direct = await board.refreshQuota('codex');
  assert.equal(findItem(direct, 'codex').windows[0].usedPercent, 5);
  assert.equal(findItem(direct, 'codex').windows[1].usedPercent, 20);
});
