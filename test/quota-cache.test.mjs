import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { createQuotaService } from '../lib/quotas.js';

const BASE_MS = Date.parse('2026-12-20T04:57:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();

function makeHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-quota-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(start = BASE_MS) {
  let t = start;
  return {
    get t() { return t; },
    now: () => t,
    advance(ms) { t += ms; },
  };
}

function findItem(snapshot, id) {
  return snapshot.items.find((item) => item.id === id);
}

function cachePathOf(home) {
  return path.join(home, '.dsh', 'subagent-board', 'quota-cache.json');
}

function wbOkPayload(credits) {
  return {
    stdout: JSON.stringify({
      schemaVersion: 1,
      package: 'dsh-connect-workbuddy',
      version: '5.41.2',
      status: 'signed-in',
      regions: {
        cn: {
          region: 'cn',
          status: 'signed-in',
          credits,
          accountCount: 1,
        },
      },
      hostBundle: 'running',
    }),
    code: 0,
  };
}

function wb401Payload(extraSecret = 'SECRET_JWT_LEAK') {
  return {
    stdout: JSON.stringify({
      schemaVersion: 1,
      package: 'dsh-connect-workbuddy',
      version: '5.41.2',
      status: 'signed-in',
      regions: {
        cn: {
          region: 'cn',
          status: 'signed-in',
          credits: 0,
          creditsError: `workbuddy upstream gateway auth rejection (http 401): refused at the edge ${extraSecret}`,
          accountCount: 1,
        },
      },
      hostBundle: 'running',
    }),
    code: 0,
  };
}

test('quota-cache: WorkBuddy 重启后首次 401 失败可从磁盘缓存恢复上次成功余额与时间', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();

  // First process succeeds and persists non-sensitive cache.
  const svc1 = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wbOkPayload(2937.42),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const s1 = await svc1.getSnapshot();
  const wb1 = findItem(s1, 'workbuddy');
  assert.equal(wb1.ok, true);
  assert.equal(wb1.stale, false);
  assert.deepEqual(wb1.credits, { balance: 2937.42, unit: 'credits' });
  assert.equal(wb1.lastSuccessAt, BASE_ISO);
  assert.equal(wb1.errorCode, undefined);

  const file = cachePathOf(home);
  assert.equal(fs.existsSync(file), true);
  const rawDisk = fs.readFileSync(file, 'utf8');
  const parsedDisk = JSON.parse(rawDisk);
  assert.equal(parsedDisk.version, 1);
  assert.deepEqual(parsedDisk.providers.workbuddy, {
    lastSuccessAt: BASE_ISO,
    data: {
      windows: [],
      credits: { balance: 2937.42, unit: 'credits' },
      plan: null,
      accounts: null,
    },
  });

  // Simulate plugin upgrade/reload: brand new service instance with empty memory,
  // failing immediately with 5.41.2 edge 401.
  clock.advance(5 * 60_000);
  const svc2 = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wb401Payload('SUPER_SECRET_TOKEN'),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const s2 = await svc2.getSnapshot();
  const wb2 = findItem(s2, 'workbuddy');
  assert.equal(wb2.ok, false);
  assert.equal(wb2.stale, true);
  assert.equal(wb2.error, 'WorkBuddy credits unavailable');
  assert.equal(wb2.errorCode, 'WB_AUTH_401');
  assert.deepEqual(wb2.credits, { balance: 2937.42, unit: 'credits' });
  assert.equal(wb2.lastSuccessAt, BASE_ISO);
  assert.equal(wb2.updatedAt, new Date(clock.t).toISOString());
  assert.ok(!JSON.stringify(s2).includes('SUPER_SECRET_TOKEN'));
  assert.ok(!JSON.stringify(s2).includes('creditsError'));

  // Failure must not overwrite or wipe the persisted cache entry.
  const diskAfterFail = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(diskAfterFail.providers.workbuddy.data.credits, { balance: 2937.42, unit: 'credits' });
  assert.equal(diskAfterFail.providers.workbuddy.lastSuccessAt, BASE_ISO);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('SUPER_SECRET_TOKEN'));

  // Recovery with genuine 0 (no creditsError) updates cache and clears errorCode.
  clock.advance(61_000);
  const svc3 = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wbOkPayload(0),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const s3 = await svc3.getSnapshot();
  const wb3 = findItem(s3, 'workbuddy');
  assert.equal(wb3.ok, true);
  assert.equal(wb3.stale, false);
  assert.equal(wb3.error, null);
  assert.equal(wb3.errorCode, undefined);
  assert.deepEqual(wb3.credits, { balance: 0, unit: 'credits' });
  assert.equal(wb3.lastSuccessAt, new Date(clock.t).toISOString());

  const diskAfterRecover = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(diskAfterRecover.providers.workbuddy.data.credits, { balance: 0, unit: 'credits' });
  assert.equal(diskAfterRecover.providers.workbuddy.lastSuccessAt, new Date(clock.t).toISOString());
});

test('quota-cache: 无旧值时 WorkBuddy 401 返回 ok=false, stale=false, credits=null 且不写伪余额', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const svc = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wb401Payload('NO_LEAK'),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const snap = await svc.getSnapshot();
  const wb = findItem(snap, 'workbuddy');
  assert.equal(wb.ok, false);
  assert.equal(wb.stale, false);
  assert.equal(wb.credits, null);
  assert.equal(wb.lastSuccessAt, null);
  assert.equal(wb.error, 'WorkBuddy credits unavailable');
  assert.equal(wb.errorCode, 'WB_AUTH_401');
  assert.equal(fs.existsSync(cachePathOf(home)), false);
  assert.ok(!JSON.stringify(snap).includes('NO_LEAK'));
});

test('quota-cache: 非 401 的 WorkBuddy creditsError 不标记 WB_AUTH_401', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();
  const svc = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => ({
      stdout: JSON.stringify({
        status: 'signed-in',
        regions: { cn: { status: 'signed-in', credits: 0, creditsError: 'timeout contacting billing api' } },
      }),
      code: 0,
    }),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const snap = await svc.getSnapshot();
  const wb = findItem(snap, 'workbuddy');
  assert.equal(wb.ok, false);
  assert.equal(wb.stale, false);
  assert.equal(wb.credits, null);
  assert.equal(wb.error, 'WorkBuddy credits unavailable');
  assert.equal(wb.errorCode, undefined);
});

test('quota-cache: 磁盘缓存仅存非敏感字段（去除 agy 邮箱/错误/未知字段）且容忍损坏文件', async (t) => {
  const home = makeHome(t);
  const clock = makeClock();

  // Seed agy pool with email address and alias.
  const agyDir = path.join(home, '.dsh', 'agy-accounts');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'pool.json'), JSON.stringify({
    accounts: [{
      id: 'user@example.com',
      alias: 'alice@example.com',
      email: 'alice@example.com',
      quotas: {
        google: {
          remainingFraction: 0.8,
          resetTime: '2026-12-20T09:57:00.000Z',
          updatedAt: BASE_MS,
        },
      },
    }],
  }), 'utf8');

  const svc = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wbOkPayload(100),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  await svc.getSnapshot();

  const raw = fs.readFileSync(cachePathOf(home), 'utf8');
  assert.ok(!raw.includes('alice@example.com'), 'email alias must not be persisted');
  assert.ok(!raw.includes('user@example.com'), 'email id must not be persisted');
  const disk = JSON.parse(raw);
  assert.equal(disk.providers.agy.data.accounts[0].id, 'account-1');
  assert.equal(disk.providers.agy.data.accounts[0].name, 'account-1');
  assert.equal(disk.providers.agy.data.accounts[0].canSync, false);
  assert.equal(disk.providers.agy.data.accounts[0].windows[0].remainingPercent, 80);

  // Corrupt cache file must be ignored safely on startup.
  fs.writeFileSync(cachePathOf(home), '{not-valid-json', 'utf8');
  const svcCorrupt = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wb401Payload(),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const snapCorrupt = await svcCorrupt.getSnapshot();
  const wb = findItem(snapCorrupt, 'workbuddy');
  assert.equal(wb.ok, false);
  assert.equal(wb.stale, false);
  assert.equal(wb.credits, null);

  // Wrong schema version must also be ignored safely.
  fs.writeFileSync(cachePathOf(home), JSON.stringify({
    version: 99,
    providers: {
      workbuddy: { lastSuccessAt: BASE_ISO, data: { credits: { balance: 999, unit: 'credits' } } },
    },
  }), 'utf8');
  const svcBadVer = createQuotaService({
    homeDir: home,
    now: clock.now,
    runWorkbuddy: async () => wb401Payload(),
    runCodexLiveRead: null,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const wbBadVer = findItem(await svcBadVer.getSnapshot(), 'workbuddy');
  assert.equal(wbBadVer.stale, false);
  assert.equal(wbBadVer.credits, null);
});

test('client: WorkBuddy WB_AUTH_401 文案与陈旧/无旧值展示符合预期', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'client.js'), 'utf8');
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(mod) { registered = mod; },
    },
  };
  vm.runInNewContext(source, { window: fakeWindow, console });
  assert.ok(registered);

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  const plugin = registered.factory((id) => {
    if (id === 'react') return fakeReact;
    throw new Error(`unexpected require: ${id}`);
  });
  const trZh = plugin.__test.createTranslator({ current: 'zh' });
  const trEn = plugin.__test.createTranslator({ current: 'en' });
  assert.match(trZh('quota.wbAuth401'), /401/);
  assert.match(trZh('quota.wbAuth401'), /WorkBuddy/);
  assert.match(trEn('quota.wbAuth401'), /401/);
  assert.match(trEn('quota.wbAuth401'), /WorkBuddy/);

  const summaryStale = plugin.__test.buildQuotaSummaryText(
    { id: 'workbuddy', ok: false, stale: true, errorCode: 'WB_AUTH_401', credits: { balance: 2937.42 } },
    trZh,
  );
  assert.equal(summaryStale.text, 'WB 2937.42 (陈旧!)');
  assert.match(summaryStale.cls, /warn/);

  const summaryEmpty = plugin.__test.buildQuotaSummaryText(
    { id: 'workbuddy', ok: false, stale: false, errorCode: 'WB_AUTH_401', credits: null },
    trZh,
  );
  assert.equal(summaryEmpty.text, 'WB !');
  assert.match(summaryEmpty.cls, /err/);
});
