import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(__dirname, '..', 'client.js');
const source = fs.readFileSync(CLIENT_PATH, 'utf8');

test('static checks: module loader wrapper, id, slot registration, and endpoints', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\s*\(/);
  assert.match(source, /id:\s*['"]@local\/dsh-subagent-board['"]/);
  assert.match(source, /conversation\.view/);
  assert.doesNotMatch(source, /conversation\.composer\.dock/);
  assert.doesNotMatch(source, /renderCompactStrip/);
  assert.match(source, /ctx\.slots\.inject\s*\(/);
  assert.match(source, /ctx\.slots\.register\s*\(/);
  assert.match(source, /subagent-board/);
  assert.match(source, /SLOT_ORDER\s*=\s*30/);
  assert.match(source, /\/plugins\/subagent-board\/state/);
  assert.match(source, /\/plugins\/subagent-board\/prefs/);
  assert.match(source, /\/plugins\/subagent-board\/refresh/);
  assert.match(source, /credentials:\s*['"]same-origin['"]/);
});

test('static checks: no @deepseek-ai imports, no portals/fixed overlays, no hardcoded model lists', () => {
  assert.doesNotMatch(source, /@deepseek-ai\//);
  assert.doesNotMatch(source, /createPortal/);
  assert.doesNotMatch(source, /position:\s*fixed/i);
  assert.doesNotMatch(source, /document\.body\.append/);
  assert.doesNotMatch(source, /gemini-4-hydrogen|gpt-6\.3-astra|deepseek-v4\.1-flash/);
});

test('static checks: theme tokens only, no hardcoded colors, accessibility attributes present', () => {
  const styleMatch = source.match(/const STYLES = `([\s\S]*?)`;/);
  assert.ok(styleMatch, 'expected STYLES template literal');
  const css = styleMatch[1];

  assert.match(css, /--dsw-alias-bg-base/);
  assert.match(css, /--dsw-alias-bg-layer-1/);
  assert.match(css, /--dsw-alias-bg-layer-2/);
  assert.match(css, /--dsw-alias-border-l1/);
  assert.match(css, /--dsw-alias-brand-primary/);
  assert.match(css, /--dsw-alias-label-primary/);
  assert.match(css, /--dsw-alias-state-error-primary/);
  assert.match(css, /--dsw-alias-state-warn-primary/);
  assert.match(css, /--dsw-alias-state-success-primary/);

  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(source, /\brgba?\s*\(/i);
  assert.doesNotMatch(source, /\bhsla?\s*\(/i);

  assert.match(source, /role:\s*['"]region['"]/);
  assert.match(source, /['"]aria-label['"]\s*:/);
  assert.match(source, /role:\s*['"]progressbar['"]/);

  // Every CSS selector block in STYLES must be scoped under .sb- or @media
  const unwrapped = css.replace(/@media\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/g, '$1');
  const selectorsOnly = unwrapped.replace(/\{[^{}]*\}/g, '\n');
  const selectorHeaders = selectorsOnly
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(selectorHeaders.length > 0, 'expected CSS rule selectors');
  // Rejoin multi-line comma-separated selector lists (lines ending in ',')
  const joinedHeaders = [];
  let buf = '';
  for (const line of selectorHeaders) {
    buf = buf ? `${buf} ${line}` : line;
    if (!line.endsWith(',')) {
      joinedHeaders.push(buf);
      buf = '';
    }
  }
  if (buf) joinedHeaders.push(buf);
  for (const header of joinedHeaders) {
    for (const part of header.split(',')) {
      assert.match(part.trim(), /^\.sb-/, `unexpected unscoped CSS selector: ${part}`);
    }
  }
});

function loadClientModule(extraSandbox = {}) {
  const loaded = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded.push(entry);
        },
      },
    },
    console,
    setInterval,
    clearInterval,
    ...extraSandbox,
  };
  vm.runInNewContext(source, sandbox, { filename: CLIENT_PATH });
  assert.equal(loaded.length, 1, 'expected exactly one __ModuleLoader__.load call');
  return loaded[0];
}

function createFakeReact() {
  const requested = [];
  const fakeReact = {
    createElement: () => ({}),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  const fakeRequire = (id) => {
    requested.push(id);
    if (id === 'react') return fakeReact;
    throw new Error('Unexpected require: ' + id);
  };
  return { fakeRequire, requested };
}

test('runtime stub: factory exports inject/apply and registers conversation.view page tab', () => {
  const mod = loadClientModule();
  assert.equal(mod.id, '@local/dsh-subagent-board');
  assert.equal(typeof mod.factory, 'function');

  const { fakeRequire, requested } = createFakeReact();
  const plugin = mod.factory(fakeRequire);

  assert.deepEqual(Array.from(requested), ['react']);
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale']);
  assert.equal(typeof plugin.apply, 'function');

  const injectCalls = [];
  const registerCalls = [];
  const localeRegistrations = [];
  const effectLabels = [];

  const ctx = {
    effect(fn, label) {
      effectLabels.push(label);
      return fn();
    },
    locale: {
      register(ns, dicts) {
        localeRegistrations.push({ ns, dicts });
        return () => {};
      },
      bind(ns) {
        return (key) => `${ns}.${key}`;
      },
      subscribe() {
        return () => {};
      },
      getLocale() {
        return 'zh-CN';
      },
    },
    slots: {
      inject(slotName, factoryFn) {
        injectCalls.push(slotName);
        return factoryFn();
      },
      register(descriptor, component) {
        registerCalls.push({ descriptor, component });
        return () => {};
      },
    },
  };

  plugin.apply(ctx);

  assert.equal(localeRegistrations.length, 1);
  assert.equal(localeRegistrations[0].ns, 'subagent-board');
  assert.ok(localeRegistrations[0].dicts.zh && localeRegistrations[0].dicts.en);
  assert.equal(effectLabels.length, 1);

  assert.deepEqual(Array.from(injectCalls), ['conversation.view']);
  assert.equal(registerCalls.length, 1);
  assert.equal(registerCalls[0].descriptor.name, 'conversation.view');
  assert.equal(registerCalls[0].descriptor.id, 'subagent-board');
  assert.equal(registerCalls[0].descriptor.order, 30);
  assert.equal(typeof registerCalls[0].descriptor.label, 'function');
  assert.equal(registerCalls[0].descriptor.label(), '子代理');
  assert.equal(typeof registerCalls[0].component, 'function');
});

test('runtime stub: apply degrades gracefully when ctx.locale is missing or throws', () => {
  const mod = loadClientModule();
  const { fakeRequire } = createFakeReact();
  const plugin = mod.factory(fakeRequire);

  const registerCalls = [];
  const brokenLocaleCtx = {
    locale: {
      register() {
        throw new Error('locale broken');
      },
      bind() {
        throw new Error('bind broken');
      },
    },
    slots: {
      inject(slotName, factoryFn) {
        return factoryFn();
      },
      register(descriptor, component) {
        registerCalls.push({ descriptor, component });
        return () => {};
      },
    },
  };

  assert.doesNotThrow(() => plugin.apply(brokenLocaleCtx));
  assert.doesNotThrow(() =>
    plugin.apply({
      slots: {
        inject(_name, fn) {
          return fn();
        },
        register(descriptor, component) {
          registerCalls.push({ descriptor, component });
        },
      },
    })
  );
  assert.equal(registerCalls.length, 2);
});

test('static checks: baseline base payload, strict response validation, 409 conflict, visibility & abort Set', () => {
  // Base payload and conflict handling
  assert.match(source, /buildSaveRequestPayload/);
  assert.match(source, /PREFS_CONFLICT/);
  assert.match(source, /CODEX_CONFIG_CONFLICT/);
  assert.match(source, /err\.status\s*===\s*409/);

  // Strict JSON & response validation (never fallback to {} or draft)
  assert.doesNotMatch(source, /return\s+json\s*\|\|\s*\{\s*\}/);
  assert.doesNotMatch(source, /payload\.prefs\s*\|\|\s*draft/);
  assert.match(source, /INVALID_JSON/);
  assert.match(source, /isValidPrefsPayload/);
  assert.match(source, /isValidQuotaSnapshot/);
  assert.match(source, /hasCompleteCatalogState/);

  // Visibility pause/resume and AbortController Set cleanup
  assert.match(source, /visibilitychange/);
  assert.match(source, /visibilityState\s*===\s*['"]hidden['"]/);
  assert.match(source, /removeEventListener\s*\(\s*['"]visibilitychange['"]/);
  assert.match(source, /new Set\s*\(\s*\)/);
  assert.match(source, /activeControllersRef/);
  assert.match(source, /abortGetRequest/);
  assert.match(source, /abortAllRequests/);

  // Localized window keys, compact directions, stale marker, codex error banner, aria-label summary
  for (const key of [
    'quota.window.5h',
    'quota.window.rolling',
    'quota.window.primary',
    'quota.window.week',
    'quota.window.weekly',
    'quota.window.month',
    'quota.window.monthly',
    'quota.window.7d',
    'quota.window.secondary',
    'quota.compact.used',
    'quota.compact.remaining',
    'quota.compact.staleTag',
    'prefs.codexReadError',
  ]) {
    assert.match(source, new RegExp(`['"]${key.replace(/\./g, '\\.')}['"]\\s*:`));
  }
  assert.match(source, /buildCompactAriaLabel/);
});

test('pure helpers: draft rebase, editBase tracking, codex disk sync, and reset', () => {
  const mod = loadClientModule();
  const { fakeRequire } = createFakeReact();
  const plugin = mod.factory(fakeRequire);
  const h = plugin.__test;
  assert.ok(h, 'expected non-enumerable __test helpers');

  const options = {
    providers: {
      agy: {
        models: [{ id: 'a1', label: 'A1' }, { id: 'a2', label: 'A2' }],
        efforts: ['low', 'high'],
        defaultPrefs: { model: 'a1', effort: 'high' },
      },
      codex: {
        models: [{ id: 'c1', label: 'C1' }, { id: 'c2', label: 'C2' }],
        efforts: ['medium', 'high', 'xhigh'],
        defaultPrefs: { model: 'c1', effort: 'high' },
      },
      wb: {
        models: [{ id: 'w1', label: 'W1' }, { id: 'w2', label: 'W2' }],
        efforts: ['low', 'max'],
        defaultPrefs: { model: 'w1', effort: 'low' },
      },
    },
  };

  const plain = (v) => JSON.parse(JSON.stringify(v));

  // Initial load with codex disk override (valid model/effort, no error)
  const initialPrefs = {
    agy: { model: 'a1', effort: 'high' },
    codex: { model: 'c1', effort: 'high' },
    wb: { model: 'w1', effort: 'low' },
  };
  let state = h.reconcilePrefsOnServerState(
    h.createEmptyPrefsState(),
    initialPrefs,
    { model: 'c2', effort: 'xhigh', error: null },
    options
  );
  assert.deepEqual(plain(state.savedPrefs.codex), { model: 'c2', effort: 'xhigh' });
  assert.deepEqual(plain(state.draft), plain(state.savedPrefs));

  // If codex has error or uncatalogued value, do NOT override serverSaved.codex
  const fallbackState = h.reconcilePrefsOnServerState(
    h.createEmptyPrefsState(),
    initialPrefs,
    { model: 'c2', effort: 'xhigh', error: 'parse failed' },
    options
  );
  assert.deepEqual(plain(fallbackState.savedPrefs.codex), { model: 'c1', effort: 'high' });

  const uncataloguedState = h.reconcilePrefsOnServerState(
    h.createEmptyPrefsState(),
    initialPrefs,
    { model: 'unknown-c', effort: 'minimal', error: null },
    options
  );
  assert.deepEqual(plain(uncataloguedState.savedPrefs.codex), { model: 'c1', effort: 'high' });

  // Local edit on agy records editBase.agy = { model: 'a1', effort: 'high' }
  state = h.applyLocalFieldEdit(state, 'agy', 'model', 'a2');
  assert.equal(state.localEdits.agy, true);
  assert.deepEqual(plain(state.editBase.agy), { model: 'a1', effort: 'high' });
  assert.equal(state.draft.agy.model, 'a2');

  // Another session updates codex & wb on server; poll arrives while user is dirty on agy
  const updatedServerPrefs = {
    agy: { model: 'a1', effort: 'high' },
    codex: { model: 'c1', effort: 'medium' },
    wb: { model: 'w2', effort: 'max' },
  };
  state = h.reconcilePrefsOnServerState(
    state,
    updatedServerPrefs,
    { model: 'c1', effort: 'medium', error: null },
    options
  );
  // Untouched providers adopt server values; locally edited agy keeps local draft & original editBase
  assert.deepEqual(plain(state.draft.codex), { model: 'c1', effort: 'medium' });
  assert.deepEqual(plain(state.draft.wb), { model: 'w2', effort: 'max' });
  assert.deepEqual(plain(state.draft.agy), { model: 'a2', effort: 'high' });
  assert.deepEqual(plain(state.editBase.agy), { model: 'a1', effort: 'high' });
  assert.equal(state.localEdits.agy, true);

  // Save payload sends { prefs, base } with original editBase for agy and current saved for untouched
  const reqBody = h.buildSaveRequestPayload(state, ['agy', 'codex', 'wb']);
  assert.deepEqual(plain(reqBody.prefs), {
    agy: { model: 'a2', effort: 'high' },
    codex: { model: 'c1', effort: 'medium' },
    wb: { model: 'w2', effort: 'max' },
  });
  assert.deepEqual(plain(reqBody.base), {
    agy: { model: 'a1', effort: 'high' },
    codex: { model: 'c1', effort: 'medium' },
    wb: { model: 'w2', effort: 'max' },
  });

  // If server catches up to agy=a2 too, agy leaves localEdits
  const caughtUp = h.reconcilePrefsOnServerState(
    state,
    { ...updatedServerPrefs, agy: { model: 'a2', effort: 'high' } },
    null,
    options
  );
  assert.equal(Boolean(caughtUp.localEdits.agy), false);

  // Reset restores draft to savedPrefs and clears localEdits/editBase
  const reset = h.resetDraftToSaved(state);
  assert.deepEqual(plain(reset.draft), plain(state.savedPrefs));
  assert.deepEqual(plain(reset.localEdits), {});
  assert.deepEqual(plain(reset.editBase), {});

  // Conflict detection helper
  assert.equal(h.isConflictError({ status: 409 }), true);
  assert.equal(h.isConflictError({ code: 'PREFS_CONFLICT' }), true);
  assert.equal(h.isConflictError({ code: 'CODEX_CONFIG_CONFLICT' }), true);
  assert.equal(h.isConflictError({ status: 500, code: 'INTERNAL_ERROR' }), false);
});

test('pure helpers: fetchJson strictness and payload validation', async () => {
  let nextResponse = null;
  const mod = loadClientModule({
    fetch: async () => nextResponse,
  });
  const { fakeRequire } = createFakeReact();
  const h = mod.factory(fakeRequire).__test;

  // 2xx with invalid JSON must reject (not return {})
  nextResponse = { ok: true, status: 200, text: async () => '<html>not json</html>' };
  await assert.rejects(() => h.fetchJson('/plugins/subagent-board/prefs'), /Invalid JSON/);

  // 2xx with empty body must reject
  nextResponse = { ok: true, status: 200, text: async () => '   ' };
  await assert.rejects(() => h.fetchJson('/plugins/subagent-board/prefs'), /Invalid JSON/);

  // 409 conflict carries status and error code
  nextResponse = {
    ok: false,
    status: 409,
    text: async () =>
      JSON.stringify({ ok: false, error: { code: 'CODEX_CONFIG_CONFLICT', message: 'Codex changed' } }),
  };
  await assert.rejects(
    () => h.fetchJson('/plugins/subagent-board/prefs'),
    (err) => err.status === 409 && err.code === 'CODEX_CONFIG_CONFLICT' && err.message === 'Codex changed'
  );

  // Validations
  assert.equal(
    h.isValidPrefsPayload({
      agy: { model: 'a1', effort: 'high' },
      codex: { model: 'c1', effort: 'high' },
      wb: { model: 'w1', effort: 'low' },
    }),
    true
  );
  assert.equal(
    h.isValidPrefsPayload({ agy: { model: 'a1', effort: 'high' } }),
    false
  );
  assert.equal(h.isValidQuotaSnapshot({ items: [] }), true);
  assert.equal(h.isValidQuotaSnapshot({}), false);
  assert.equal(
    h.hasCompleteCatalogState({ options: { providers: {} }, prefs: {} }),
    true
  );
  assert.equal(h.hasCompleteCatalogState({ options: null, prefs: {} }), false);
});

test('pure helpers: window localization, compact summary directions/stale, and aria-label', () => {
  const mod = loadClientModule();
  const { fakeRequire } = createFakeReact();
  const h = mod.factory(fakeRequire).__test;

  const trZh = h.createTranslator({ getLocale: () => 'zh-CN' });
  const trEn = h.createTranslator({ getLocale: () => 'en-US' });

  // Window localization (zh & en + fallback)
  assert.equal(h.localizeWindowName({ id: 'rolling', name: '5h' }, trZh), '5 小时');
  assert.equal(h.localizeWindowName({ id: 'weekly', name: 'week' }, trZh), '本周');
  assert.equal(h.localizeWindowName({ id: 'monthly', name: 'month' }, trZh), '本月');
  assert.equal(h.localizeWindowName({ id: 'secondary', name: '7d' }, trZh), '7 天');
  assert.equal(h.localizeWindowName({ id: 'weekly', name: 'week' }, trEn), 'week');
  assert.equal(h.localizeWindowName({ id: 'custom-w', name: 'Custom' }, trZh), 'Custom');

  // Compact summary directions + stale/error markers
  const agyOk = h.buildQuotaSummaryText(
    { id: 'agy', ok: true, stale: false, windows: [{ id: 'rolling', name: '5h', remainingPercent: 97 }] },
    trZh
  );
  assert.equal(agyOk.text, 'agy 剩余 97%');

  const agyOkEn = h.buildQuotaSummaryText(
    { id: 'agy', ok: true, stale: false, windows: [{ id: 'rolling', name: '5h', remainingPercent: 97 }] },
    trEn
  );
  assert.equal(agyOkEn.text, 'agy 97% left');

  const codexStale = h.buildQuotaSummaryText(
    { id: 'codex', ok: false, stale: true, windows: [{ id: 'primary', name: '5h', usedPercent: 41 }] },
    trZh
  );
  assert.equal(codexStale.text, 'Codex 已用 41% (陈旧!)');

  const wbErrWithCached = h.buildQuotaSummaryText(
    { id: 'workbuddy', ok: false, stale: false, credits: { balance: 12.5 } },
    trEn
  );
  assert.equal(wbErrWithCached.text, 'WB 12.50 !');

  const aria = h.buildCompactAriaLabel({
    expanded: false,
    summaries: [agyOk, codexStale],
    loading: false,
    loadError: 'boom',
    tr: trZh,
  });
  assert.match(aria, /^展开子代理面板 — agy 剩余 97%, Codex 已用 41% \(陈旧!\), 额度读取失败$/);
});

test('agy source labels show local date, age and unknown samples in both languages', () => {
  const h = loadClientModule().factory(createFakeReact().fakeRequire).__test;
  const zh = h.createTranslator({ current: 'zh' });
  const en = h.createTranslator({ current: 'en' });
  const time = new Date(2026, 11, 18, 14, 26);
  const now = time.getTime() + 85 * 60000;
  const sample = { dataUpdatedAt: time.toISOString(), dataStale: true };
  assert.equal(h.agySourceText(sample, zh, now).label, '数据截至 14:26');
  assert.equal(h.agySourceText(sample, zh, now).warning, '数据可能已过期 · 约 85 分钟前');
  assert.equal(h.agySourceText(sample, en, now).warning, 'Stale · 85 min old');
  assert.equal(h.agySourceText(sample, en, now + 86400000).label, 'Data as of 12-18 14:26');
  assert.equal(h.agySourceText({ ...sample, dataStale: false }, en, time.getTime()).warning, '');
  assert.equal(h.agySourceText({}, zh).label, '采样时间未知');
  assert.equal(h.agySourceText({ dataUpdatedAt: null }, en).warning, 'Stale');
  assert.match(h.buildQuotaSummaryText({ ...sample, id: 'agy', ok: true }, en).cls, /warn/);
});

const agyTarget = { id: 'primary', quotaGroup: 'google', dataUpdatedAt: '2026-12-18T06:26:00Z' };
const accepted = { ok: true, pending: true, pool: { accounts: [] } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function agySandbox(respond) {
  const calls = [];
  const timers = new Map();
  const sandbox = {
    AbortController,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch(url, options) {
      calls.push({ url, ...options });
      const body = await respond(calls.length, options.signal);
      const status = typeof body === 'number' ? body : 200;
      return { ok: status === 200, status, text: async () => JSON.stringify(body) };
    },
  };
  async function fire(ms) {
    await tick();
    const fn = [...timers.keys()].find((key) => timers.get(key) === ms);
    assert.ok(fn, 'expected timer for ' + ms);
    timers.delete(fn);
    fn();
    await tick();
  }
  const h = loadClientModule(sandbox).factory(createFakeReact().fakeRequire).__test;
  return { calls, timers, fire, sandbox, sync: h.syncAgyQuota };
}

test('agy sync posts once with browser credentials and waits for the requested account and group', async () => {
  const newer = '2026-12-18T07:51:00Z';
  const responses = [
    { ...agyTarget, dataUpdatedAt: '2026-12-18T06:25:00Z' },
    agyTarget,
    { ...agyTarget, quotaGroup: 'anthropic', dataUpdatedAt: newer },
    { ...agyTarget, dataUpdatedAt: newer },
  ];
  const f = agySandbox((n) => n === 1 ? accepted : {
    ok: true,
    quota: { items: [{ id: 'agy', ok: true, updatedAt: newer, dataUpdatedAt: newer,
      accounts: [{ ...agyTarget, id: 'other', dataUpdatedAt: newer }, responses[n - 2]] }] },
  });
  const controller = new AbortController();
  const task = f.sync(agyTarget, controller);
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/plugins/agy-link/pool/refresh-quota');
  assert.deepEqual(JSON.parse(f.calls[0].body), { id: 'primary' });
  for (const _ of responses) await f.fire(1750);
  const result = await task;
  assert.equal(result.status, 'updated');
  assert.equal(result.quota.items[0].accounts[1].dataUpdatedAt, newer);
  assert.equal(f.calls.length, 5);
  for (const call of f.calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.signal, controller.signal);
    if (call !== f.calls[0]) {
      assert.equal(call.url, '/plugins/subagent-board/refresh');
      assert.deepEqual(JSON.parse(call.body), { provider: 'agy' });
    }
  }
  assert.equal(f.timers.size, 0);
});

test('agy sync handles HTTP errors, missing acceptance, network failure and failed board reads', async () => {
  for (const [response, status] of [[401, 'auth'], [403, 'auth'], [404, 'unavailable'],
    [500, 'failed'], [{ ok: true }, 'failed'], [null, 'failed']]) {
    const f = agySandbox(() => {
      if (!response) throw new Error('private network details');
      return response;
    });
    const result = await f.sync(agyTarget, new AbortController());
    assert.equal(result.status, status);
    assert.equal(result.quota, undefined);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  }
  const f = agySandbox((n) => n === 1 ? accepted : {
    ok: true, quota: { items: [{ id: 'agy', ok: false, stale: true, dataUpdatedAt: agyTarget.dataUpdatedAt }] },
  });
  const task = f.sync({}, new AbortController());
  await f.fire(1750);
  assert.deepEqual(JSON.parse(f.calls[0].body), {});
  assert.equal((await task).status, 'failed');
  assert.equal(f.timers.size, 0);
});

test('agy deadline aborts an in-flight poll and cancellation clears the inter-poll delay', async () => {
  const f = agySandbox((n, signal) => n === 1 ? accepted : new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const task = f.sync(agyTarget, new AbortController());
  await f.fire(1750);
  await f.fire(33000);
  const result = await task;
  assert.equal(result.status, 'timeout');
  assert.equal(result.quota, undefined);
  assert.equal(f.calls[1].signal.aborted, true);
  assert.equal(f.timers.size, 0);

  const second = agySandbox(() => accepted);
  const controller = new AbortController();
  const cancelled = second.sync(agyTarget, controller);
  await tick();
  controller.abort();
  assert.equal((await cancelled).status, null);
  assert.equal(second.timers.size, 0);
  assert.equal(second.calls.length, 1);
});

test('agy sync with unknown baseline ignores historical data rediscovered after a read failure', async () => {
  const f = agySandbox((n) => n === 1 ? accepted : {
    ok: true, quota: { items: [{ id: 'agy', ok: true, dataUpdatedAt: new Date(n === 2 ? 0 : Date.now()).toISOString() }] },
  });
  const task = f.sync({ dataUpdatedAt: null }, new AbortController());
  await f.fire(1750);
  await f.fire(1750);
  assert.equal((await task).status, 'updated');
  assert.equal(f.timers.size, 0);
});

test('rendered agy card serializes manual actions, ignores late GETs and aborts on hide/unmount', async () => {
  const { publicCatalog, defaultPrefs } = await import('../lib/catalog.js');
  const sample = { ...agyTarget, dataStale: true };
  const item = { ...sample, id: 'agy', ok: true, accounts: [sample] };
  const state = { ok: true, prefs: defaultPrefs(), options: publicCatalog(), quota: { items: [item] } };
  const updated = { ...sample, dataUpdatedAt: '2026-12-18T07:51:00Z', dataStale: false };
  const fresh = { ...state, quota: { items: [{ ...updated, id: 'agy', ok: true, accounts: [updated] }] } };
  let releaseOld;
  const f = agySandbox((n) => {
    if (n === 1) return state;
    if (n === 2) return new Promise((resolve) => { releaseOld = resolve; });
    if (n === 4 || n === 6) return fresh;
    return accepted;
  });
  let onVisibility, onInterval, Board;
  const document = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (name === 'visibilitychange') onVisibility = fn; },
    removeEventListener(name, fn) { if (fn === onVisibility) onVisibility = null; },
  };
  const mod = loadClientModule({ ...f.sandbox, document,
    setInterval(fn) { onInterval = fn; return 1; }, clearInterval() { onInterval = null; },
  });
  const hooks = [], effects = [];
  let pos;
  const react = {
    ...createFakeReact().fakeRequire('react'),
    createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    useState(init) {
      const i = pos++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [hooks[i], (next) => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(init) { return hooks[pos++] ??= { current: init }; },
    useEffect(fn) { effects.push(fn); },
  };
  mod.factory(() => react).apply({ locale: { current: 'en' }, slots: {
    inject(_slot, fn) { fn(); }, register(_meta, component) { Board = component; },
  } });
  function render() {
    pos = 0;
    const nodes = [];
    function visit(node) {
      if (node && typeof node === 'object') { nodes.push(node); node.children.forEach(visit); }
    }
    visit(Board());
    return {
      button: (text) => nodes.find((n) => n.type === 'button' && n.children.includes(text)).props,
      has: (text) => nodes.some((n) => n.children.some((x) => typeof x === 'string' && x.startsWith(text))),
    };
  }
  render();
  const cleanup = effects.map((fn) => fn()).filter(Boolean);
  await tick();
  const ui = render();
  assert.ok(ui.has('agy · Gemini') && ui.has('Data as of') && ui.has('Stale ·'));
  onInterval(); // an older GET that ignores its AbortSignal
  ui.button('Sync agy quota').onClick();
  ui.button('Sync agy quota').onClick();
  ui.button('Refresh').onClick();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[1].signal.aborted, true);
  assert.equal(render().button('Syncing…').disabled, true);
  assert.equal(render().button('Refresh').disabled, true);
  await f.fire(1750);
  releaseOld(state);
  await tick();
  assert.ok(render().has('New sample received'));
  assert.equal(render().has('Stale ·'), false);
  render().button('Sync agy quota').onClick();
  await tick();
  document.visibilityState = 'hidden';
  onVisibility();
  await tick();
  assert.equal(f.calls[4].signal.aborted, true);
  assert.equal(f.timers.size, 0);
  assert.equal(onInterval, null);
  document.visibilityState = 'visible';
  onVisibility();
  await tick();
  render().button('Sync agy quota').onClick();
  await tick();
  cleanup.forEach((fn) => fn());
  await tick();
  assert.equal(f.calls[6].signal.aborted, true);
  assert.equal(f.timers.size, 0);
  assert.equal(onVisibility, null);
});

test('model-level efforts: hy4flash restricts efforts to high, auto-adjusts on switch, and rejects hy4flash+max', async () => {
  const { publicCatalog } = await import('../lib/catalog.js');
  const mod = loadClientModule();
  const { fakeRequire } = createFakeReact();
  const h = mod.factory(fakeRequire).__test;
  const options = publicCatalog();
  const hyModel = options.providers.wb.models.find((m) => m.id === 'hy4flash');
  hyModel.efforts = ['high'];
  hyModel.defaultEffort = 'high';
  const plain = (v) => JSON.parse(JSON.stringify(v));

  // 1) Model-level efforts lookup
  assert.deepEqual(plain(h.getEffortsForModel(options, 'wb', 'hy4flash')), ['high']);
  assert.equal(h.getDefaultEffortForModel(options, 'wb', 'hy4flash'), 'high');
  assert.deepEqual(plain(h.getEffortsForModel(options, 'wb', 'deepseek-v4.1-flash')), ['low', 'high', 'max']);
  assert.equal(h.getDefaultEffortForModel(options, 'wb', 'deepseek-v4.1-flash'), 'low');

  // 2) isValidPrefsPayload rejects hy4flash + max/low when options supplied, accepts hy4flash + high
  const basePrefs = {
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'hy4flash', effort: 'high' },
  };
  assert.equal(h.isValidPrefsPayload(basePrefs, ['agy', 'codex', 'wb'], options), true);
  assert.equal(
    h.isValidPrefsPayload({ ...basePrefs, wb: { model: 'hy4flash', effort: 'max' } }, ['agy', 'codex', 'wb'], options),
    false
  );
  assert.equal(
    h.isValidPrefsPayload({ ...basePrefs, wb: { model: 'hy4flash', effort: 'low' } }, ['agy', 'codex', 'wb'], options),
    false
  );
  assert.equal(
    h.isValidPrefsPayload({ ...basePrefs, wb: { model: 'deepseek-v4.1-flash', effort: 'low' } }, ['agy', 'codex', 'wb'], options),
    true
  );

  // 3) normalizeDraftPrefs / reconcilePrefsOnServerState / applySaveSuccess coerce invalid hy4flash effort to high
  const normalized = h.normalizeDraftPrefs(
    { ...basePrefs, wb: { model: 'hy4flash', effort: 'max' } },
    options
  );
  assert.deepEqual(plain(normalized.wb), { model: 'hy4flash', effort: 'high' });

  let state = h.reconcilePrefsOnServerState(
    h.createEmptyPrefsState(),
    { ...basePrefs, wb: { model: 'deepseek-v4.1-flash', effort: 'low' } },
    null,
    options
  );
  assert.deepEqual(plain(state.draft.wb), { model: 'deepseek-v4.1-flash', effort: 'low' });

  // 4) Switching wb model from deepseek-v4.1-flash/low (or max) to hy4flash auto-adjusts effort to high
  state = h.applyLocalFieldEdit(state, 'wb', 'model', 'hy4flash', options);
  assert.deepEqual(plain(state.draft.wb), { model: 'hy4flash', effort: 'high' });
  assert.equal(state.localEdits.wb, true);

  // Attempting to force wb.effort to 'max' while on hy4flash keeps 'high'
  const blocked = h.applyLocalFieldEdit(state, 'wb', 'effort', 'max', options);
  assert.deepEqual(plain(blocked.draft.wb), { model: 'hy4flash', effort: 'high' });

  // Switching from deepseek-v4.1-flash/max to hy4flash also adjusts to high
  let maxState = h.applyLocalFieldEdit(
    h.reconcilePrefsOnServerState(
      h.createEmptyPrefsState(),
      { ...basePrefs, wb: { model: 'deepseek-v4.1-flash', effort: 'max' } },
      null,
      options
    ),
    'wb',
    'model',
    'hy4flash',
    options
  );
  assert.deepEqual(plain(maxState.draft.wb), { model: 'hy4flash', effort: 'high' });

  // Switching back from hy4flash (high) to deepseek-v4.1-flash preserves 'high' (valid in ['low','high','max'])
  state = h.applyLocalFieldEdit(state, 'wb', 'model', 'deepseek-v4.1-flash', options);
  assert.deepEqual(plain(state.draft.wb), { model: 'deepseek-v4.1-flash', effort: 'high' });

  // Switching to a model whose allowed list excludes 'high' falls back to model default / provider default / first allowed
  const customOptions = {
    providers: {
      ...options.providers,
      wb: {
        ...options.providers.wb,
        models: [
          ...options.providers.wb.models,
          { id: 'low-only', label: 'Low Only', efforts: ['low', 'medium'], defaultEffort: 'medium' },
          { id: 'prov-def-fallback', label: 'Prov Def', efforts: ['low', 'medium'] },
        ],
      },
    },
  };
  let fromHy = h.reconcilePrefsOnServerState(h.createEmptyPrefsState(), basePrefs, null, customOptions);
  fromHy = h.applyLocalFieldEdit(fromHy, 'wb', 'model', 'low-only', customOptions);
  assert.deepEqual(plain(fromHy.draft.wb), { model: 'low-only', effort: 'medium' });
  fromHy = h.applyLocalFieldEdit(fromHy, 'wb', 'model', 'hy4flash', customOptions);
  assert.deepEqual(plain(fromHy.draft.wb), { model: 'hy4flash', effort: 'high' });
  fromHy = h.applyLocalFieldEdit(fromHy, 'wb', 'model', 'prov-def-fallback', customOptions);
  assert.deepEqual(plain(fromHy.draft.wb), { model: 'prov-def-fallback', effort: 'low' });

  // Poll rebase and reset keep hy4flash effort at 'high'
  const rebased = h.reconcilePrefsOnServerState(
    h.applyLocalFieldEdit(
      h.reconcilePrefsOnServerState(h.createEmptyPrefsState(), basePrefs, null, options),
      'agy',
      'effort',
      'max',
      options
    ),
    { ...basePrefs, wb: { model: 'hy4flash', effort: 'max' } },
    null,
    options
  );
  assert.deepEqual(plain(rebased.draft.wb), { model: 'hy4flash', effort: 'high' });
  assert.deepEqual(plain(h.resetDraftToSaved(rebased).draft.wb), { model: 'hy4flash', effort: 'high' });
  assert.deepEqual(
    plain(h.applySaveSuccess({ ...basePrefs, wb: { model: 'hy4flash', effort: 'max' } }, null, options).savedPrefs.wb),
    { model: 'hy4flash', effort: 'high' }
  );
});

test('rendered UI: wb effort select only renders [high] for hy4flash and [low, high, max] for other wb models', async () => {
  const { publicCatalog } = await import('../lib/catalog.js');
  const options = publicCatalog();
  const hyModel = options.providers.wb.models.find((m) => m.id === 'hy4flash');
  hyModel.efforts = ['high'];
  hyModel.defaultEffort = 'high';
  const mod = loadClientModule();

  function renderWithState(prefs) {
    let hookIdx = 0;
    const stateSlots = [
      0, // localeRev
      false, // loading
      false, // refreshing
      false, // saving
      null, // loadError
      null, // saveFeedback
      { prefs, options, quota: { updatedAt: null, items: [] }, codex: null }, // stateData
      { savedPrefs: prefs, draft: prefs, localEdits: {}, editBase: {} }, // prefsState
      null, // lastFetchedAt
    ];
    const vdomReact = {
      createElement(type, props, ...children) {
        const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
        return { type, props: props || {}, children: flat };
      },
      useState(init) {
        const idx = hookIdx++;
        const val = idx < stateSlots.length ? stateSlots[idx] : (typeof init === 'function' ? init() : init);
        return [val, () => {}];
      },
      useEffect() {},
      useRef(init) {
        return { current: init };
      },
      useCallback(fn) {
        return fn;
      },
      useMemo(fn) {
        return fn();
      },
    };
    const plugin = mod.factory((id) => {
      if (id === 'react') return vdomReact;
      throw new Error('Unexpected require: ' + id);
    });
    let BoardComp = null;
    plugin.apply({
      locale: { register() { return () => {}; }, bind() { return (k) => k; }, subscribe() { return () => {}; }, getLocale() { return 'en-US'; } },
      slots: {
        inject(_n, fn) { return fn(); },
        register(_d, comp) { BoardComp = comp; return () => {}; },
      },
    });
    hookIdx = 0;
    const tree = BoardComp();
    const selects = [];
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'select') selects.push(node);
      if (Array.isArray(node.children)) node.children.forEach(walk);
    }
    walk(tree);
    return selects;
  }

  const hySelects = renderWithState({
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'hy4flash', effort: 'high' },
  });
  const wbEffortForHy = hySelects.find((s) => s.props['aria-label'] === 'wb reasoning effort');
  assert.ok(wbEffortForHy, 'expected wb reasoning effort select');
  assert.deepEqual(
    wbEffortForHy.children.map((opt) => opt.props.value),
    ['high']
  );

  const dsSelects = renderWithState({
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'deepseek-v4.1-flash', effort: 'low' },
  });
  const wbEffortForDs = dsSelects.find((s) => s.props['aria-label'] === 'wb reasoning effort');
  assert.ok(wbEffortForDs, 'expected wb reasoning effort select');
  assert.deepEqual(
    wbEffortForDs.children.map((opt) => opt.props.value),
    ['low', 'high', 'max']
  );
});

test('codexSourceText formats source time, past-reset warning, age warning, and unknown sample safely', () => {
  const h = loadClientModule().factory(createFakeReact().fakeRequire).__test;
  const zh = h.createTranslator({ current: 'zh' });
  const en = h.createTranslator({ current: 'en' });

  const sampleTime = new Date(2026, 11, 18, 16, 10);
  const now = sampleTime.getTime() + 192 * 60000; // 19:22
  const pastReset = new Date(sampleTime.getTime() + 85 * 60000).toISOString(); // 17:35
  const futureReset = new Date(now + 3 * 3600_000).toISOString();

  // Past reset -> clear past-reset stale warning
  const stalePastReset = {
    id: 'codex',
    dataUpdatedAt: sampleTime.toISOString(),
    dataStale: true,
    windows: [{ id: 'primary', name: '5h', usedPercent: 95, resetsAt: pastReset }],
  };
  assert.equal(h.codexSourceText(stalePastReset, zh, now).label, '数据截至 16:10');
  assert.equal(h.codexSourceText(stalePastReset, zh, now).warning, '数据可能已过期 · 已过重置时间');
  assert.equal(h.codexSourceText(stalePastReset, en, now).warning, 'Stale · Past reset');

  // Stale by age without past reset
  const staleAge = {
    id: 'codex',
    dataUpdatedAt: sampleTime.toISOString(),
    dataStale: true,
    windows: [{ id: 'primary', name: '5h', usedPercent: 20, resetsAt: futureReset }],
  };
  assert.equal(h.codexSourceText(staleAge, zh, now).warning, '数据可能已过期 · 约 192 分钟前');
  assert.equal(h.codexSourceText(staleAge, en, now).warning, 'Stale · 192 min old');

  // Fresh live sample -> no warning
  const freshLive = {
    id: 'codex',
    dataUpdatedAt: new Date(now).toISOString(),
    dataStale: false,
    windows: [{ id: 'primary', name: '5h', usedPercent: 0, resetsAt: futureReset }],
  };
  assert.equal(h.codexSourceText(freshLive, zh, now).warning, '');
  assert.equal(h.codexSourceText(freshLive, en, now).warning, '');

  // Unknown timestamp never crashes; stale flag still surfaces warning
  assert.equal(h.codexSourceText({}, zh, now).label, '采样时间未知');
  assert.equal(h.codexSourceText({}, zh, now).warning, '');
  assert.equal(h.codexSourceText({ dataUpdatedAt: null, dataStale: true }, en, now).warning, 'Stale');
});

test('rendered codex card shows stale warning for expired snapshot and updates via Refresh (including live fallback error)', async () => {
  const { publicCatalog, defaultPrefs } = await import('../lib/catalog.js');
  const staleSampleTime = new Date(Date.now() - 3 * 3600_000).toISOString();
  const pastReset = new Date(Date.now() - 60_000).toISOString();
  const futureReset = new Date(Date.now() + 4 * 3600_000).toISOString();

  const staleCodexItem = {
    id: 'codex',
    label: 'Codex',
    ok: true,
    stale: false,
    plan: 'plus',
    dataSource: 'local',
    dataUpdatedAt: staleSampleTime,
    dataStale: true,
    windows: [
      { id: 'primary', name: '5h', usedPercent: 95, remainingPercent: 5, resetsAt: pastReset },
      { id: 'secondary', name: '7d', usedPercent: 15, remainingPercent: 85, resetsAt: futureReset },
    ],
    credits: null,
    accounts: null,
    error: null,
  };
  const liveCodexItem = {
    ...staleCodexItem,
    dataSource: 'live',
    dataUpdatedAt: new Date().toISOString(),
    dataStale: false,
    windows: [
      { id: 'primary', name: '5h', usedPercent: 0, remainingPercent: 100, resetsAt: futureReset },
      { id: 'secondary', name: '7d', usedPercent: 16, remainingPercent: 84, resetsAt: futureReset },
    ],
  };
  const fallbackErrItem = {
    ...staleCodexItem,
    ok: false,
    stale: true,
    dataStale: true,
    error: 'Codex live quota check timed out',
  };

  const baseState = { ok: true, prefs: defaultPrefs(), options: publicCatalog(), quota: { items: [staleCodexItem] } };
  let callNum = 0;
  const sandbox = {
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    async fetch(url) {
      callNum += 1;
      const body = callNum === 1
        ? baseState
        : callNum === 2
        ? { ok: true, quota: { items: [liveCodexItem] } }
        : { ok: true, quota: { items: [fallbackErrItem] } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
  };
  const mod = loadClientModule(sandbox);
  const hooks = [], effects = [];
  let pos;
  const react = {
    ...createFakeReact().fakeRequire('react'),
    createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    useState(init) {
      const i = pos++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [hooks[i], (next) => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(init) { return hooks[pos++] ??= { current: init }; },
    useEffect(fn) { effects.push(fn); },
  };
  let Board;
  mod.factory(() => react).apply({
    locale: { current: 'en' },
    slots: { inject(_s, fn) { fn(); }, register(_m, c) { Board = c; } },
  });
  function render() {
    pos = 0;
    const nodes = [];
    function visit(node) {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    }
    visit(Board());
    return {
      button: (text) => nodes.find((n) => n.type === 'button' && n.children.includes(text)).props,
      has: (text) => nodes.some((n) => n.children.some((x) => typeof x === 'string' && x.includes(text))),
    };
  }

  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  await tick();

  // Initial render shows stale local snapshot warning
  const ui1 = render();
  assert.ok(ui1.has('Data as of'));
  assert.ok(ui1.has('Local'));
  assert.ok(ui1.has('Stale · Past reset'));
  assert.ok(ui1.has('95% used'));

  // Clicking Refresh invokes POST /refresh and updates to fresh live 0%/16%
  ui1.button('Refresh').onClick();
  await tick();
  const ui2 = render();
  assert.ok(ui2.has('Live'));
  assert.ok(ui2.has('0% used'));
  assert.ok(ui2.has('16% used'));
  assert.equal(ui2.has('Stale · Past reset'), false);

  // If live refresh fails with local fallback, error + Stale badge + fallback windows show cleanly
  ui2.button('Refresh').onClick();
  await tick();
  const ui3 = render();
  assert.ok(ui3.has('Codex live quota check timed out'));
  assert.ok(ui3.has('Stale'));
  assert.ok(ui3.has('95% used'));

  cleanups.forEach((fn) => fn());
});
