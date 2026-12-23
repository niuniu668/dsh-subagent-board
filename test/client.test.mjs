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
  assert.doesNotMatch(source, /gemini-4-hydrogen|gpt-6\.3-astra|deepseek-v4\.1-flash|subq-savant-1\.4-free|big-pickle|muse-ember|flint-v1\.1|iceman-free|hy4-flash-free|mimo-v2\.6|nemotron-3\.5|tinsel-alpha|tidepool-alpha/);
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
      opencode: { model: 'opencode/m1', effort: 'default' },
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

test('opencode provider row: PROVIDER_ORDER, i18n keys, dynamic rendering, and disabled effort dropdown', async () => {
  const mod = loadClientModule({
    AbortController,
    setTimeout,
    clearTimeout,
    async fetch() {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          prefs: {
            agy: { model: 'a1', effort: 'high' },
            codex: { model: 'c1', effort: 'high' },
            wb: { model: 'w1', effort: 'low' },
            opencode: { model: 'opencode/dyn-free', effort: 'default' },
          },
          options: {
            providers: {
              agy: { label: 'agy', models: [{ id: 'a1', label: 'A1' }], efforts: ['high'], defaultPrefs: { model: 'a1', effort: 'high' } },
              codex: { label: 'codex', models: [{ id: 'c1', label: 'C1' }], efforts: ['high'], defaultPrefs: { model: 'c1', effort: 'high' } },
              wb: { label: 'wb', models: [{ id: 'w1', label: 'W1' }], efforts: ['low'], defaultPrefs: { model: 'w1', effort: 'low' } },
              opencode: {
                label: 'OpenCode',
                models: [
                  { id: 'opencode/dyn-free', label: 'dyn-free (free)', contextWindow: 4194304, defaultMaxTokens: 131072 },
                  { id: 'opencode/dyn-alt', label: 'dyn-alt' },
                ],
                efforts: ['default'],
                defaultPrefs: { model: 'opencode/dyn-free', effort: 'default' },
                noteKey: 'note.opencode',
              },
            },
          },
          quota: {
            updatedAt: '2026-12-21T12:00:00Z',
            items: [
              { id: 'opencode-go', label: 'OpenCode Go', ok: true, windows: [{ id: 'rolling', name: '5h', usedPercent: 10 }] },
            ],
          },
        }),
      };
    },
  });

  const h = mod.factory(createFakeReact().fakeRequire).__test;
  assert.deepEqual(Array.from(h.PROVIDER_ORDER), ['agy', 'codex', 'wb', 'opencode']);
  assert.equal(h.DICTS.zh['provider.opencode'], 'OpenCode');
  assert.equal(h.DICTS.en['provider.opencode'], 'OpenCode');
  assert.ok(h.DICTS.zh['note.opencode'] && h.DICTS.en['note.opencode']);
  assert.equal(h.DICTS.zh['prefs.effortDefault'], '默认');
  assert.equal(h.DICTS.en['prefs.effortDefault'], 'Default');
  assert.equal(h.DICTS.zh['prefs.effortAcpManaged'], '由 ACP 托管');
  assert.equal(h.DICTS.en['prefs.effortAcpManaged'], 'Managed by ACP');
  assert.ok(h.DICTS.zh['prefs.effortAcpManagedTitle'] && h.DICTS.en['prefs.effortAcpManagedTitle']);
  assert.equal(h.DICTS.zh['opencode.contextUnknown'], '上下文未知');
  assert.equal(h.DICTS.en['opencode.contextUnknown'], 'Context unknown');

  assert.equal(h.shouldDisableEffortSelect('opencode', []), true);
  assert.equal(h.shouldDisableEffortSelect('opencode', ['default']), true);
  assert.equal(h.shouldDisableEffortSelect('opencode', ['low', 'high']), false);
  assert.equal(h.shouldDisableEffortSelect('wb', []), true);
  assert.equal(h.shouldDisableEffortSelect('wb', ['low', 'high', 'max']), false);

  // Token formatting and context metadata helpers
  assert.equal(h.formatTokenCount(4194304), '4M');
  assert.equal(h.formatTokenCount(1048576), '1M');
  assert.equal(h.formatTokenCount(1000000), '1M');
  assert.equal(h.formatTokenCount(1500000), '1.5M');
  assert.equal(h.formatTokenCount(262144), '256K');
  assert.equal(h.formatTokenCount(200000), '200K');
  assert.equal(h.formatTokenCount(131072), '128K');
  assert.equal(h.formatTokenCount(65536), '64K');
  assert.equal(h.formatTokenCount(32000), '32K');
  assert.equal(h.formatTokenCount(512), '512');
  assert.equal(h.formatTokenCount(0), '');
  assert.equal(h.formatTokenCount(-10), '');
  assert.equal(h.formatTokenCount(null), '');

  const trZh = h.createTranslator({ getLocale: () => 'zh-CN' });
  const trEn = h.createTranslator({ getLocale: () => 'en-US' });
  const knownZh = h.getOpencodeContextMeta({ contextWindow: 4194304, defaultMaxTokens: 131072 }, trZh);
  assert.equal(knownZh.text, '上下文 4M');
  assert.match(knownZh.title, /4M.*128K/);
  const knownEn = h.getOpencodeContextMeta({ contextWindow: 200000 }, trEn);
  assert.equal(knownEn.text, 'Context 200K');
  assert.equal(knownEn.known, true);
  const unknownEn = h.getOpencodeContextMeta({}, trEn);
  assert.equal(unknownEn.text, 'Context unknown');
  assert.equal(unknownEn.known, false);

  // Rendered 4th row shows dynamic OpenCode models, read-only context badge, and disabled "Managed by ACP" effort dropdown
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
  const render = () => {
    pos = 0;
    const nodes = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    };
    visit(Board());
    return nodes;
  };
  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  await tick();
  const nodes = render();

  const modelSelect = nodes.find((n) => n.type === 'select' && n.props['aria-label'] === 'OpenCode model');
  const effortSelect = nodes.find((n) => n.type === 'select' && n.props['aria-label'] === 'OpenCode reasoning effort');
  assert.ok(modelSelect, 'expected OpenCode model select');
  assert.ok(effortSelect, 'expected OpenCode reasoning effort select');
  assert.equal(modelSelect.props.value, 'opencode/dyn-free');
  assert.equal(modelSelect.props.disabled, false);
  assert.ok(modelSelect.children.some((opt) => opt && opt.props && opt.props.value === 'opencode/dyn-alt'));
  assert.equal(effortSelect.props.disabled, true);
  assert.equal(effortSelect.props.value, 'default');
  assert.match(effortSelect.props.title, /subagent_opencode/);
  assert.match(effortSelect.props.title, /dsh-opencode-acp/);
  assert.doesNotMatch(effortSelect.props.title, /external_agents|\/external-agents|acp-opencode/);
  assert.ok(effortSelect.children.some((opt) => opt && opt.children && opt.children.includes('Managed by ACP')));

  // Context badge renders formatted capacity with static metadata title
  const ctxBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-context-badge'));
  assert.ok(ctxBadge, 'expected OpenCode context badge');
  assert.ok(ctxBadge.children.includes('Context 4M'));
  assert.match(ctxBadge.props.title, /128K/);

  // OpenCode Go quota card remains intact
  assert.ok(nodes.some((n) => Array.isArray(n.children) && n.children.includes('OpenCode Go')));
  // OpenCode note names the new delegation tool/settings file and does not
  // resurrect the removed external_agents plugin or its acp-opencode route.
  assert.ok(
    nodes.some((n) => Array.isArray(n.children) && n.children.some((x) => typeof x === 'string'
      && x.includes('~/.dsh/opencode-acp/settings.json') && x.includes('subagent_opencode')))
  );
  const flat = [];
  for (const n of nodes) for (const c of (Array.isArray(n.children) ? n.children : [])) if (typeof c === 'string') flat.push(c);
  const flatText = flat.join('\n');
  assert.doesNotMatch(flatText, /external_agents|\/external-agents|acp-opencode/);
  cleanups.forEach((fn) => fn());
});

test('opencode empty efforts array disables dropdown and renders Managed by ACP + unknown context in zh', async () => {
  const mod = loadClientModule({
    AbortController,
    setTimeout,
    clearTimeout,
    async fetch() {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          prefs: {
            agy: { model: 'a1', effort: 'high' },
            codex: { model: 'c1', effort: 'high' },
            wb: { model: 'w1', effort: 'low' },
            opencode: { model: 'opencode/no-eff', effort: 'default' },
          },
          options: {
            providers: {
              agy: { label: 'agy', models: [{ id: 'a1', label: 'A1' }], efforts: ['high'], defaultPrefs: { model: 'a1', effort: 'high' } },
              codex: { label: 'codex', models: [{ id: 'c1', label: 'C1' }], efforts: ['high'], defaultPrefs: { model: 'c1', effort: 'high' } },
              wb: { label: 'wb', models: [{ id: 'w1', label: 'W1' }], efforts: ['low'], defaultPrefs: { model: 'w1', effort: 'low' } },
              opencode: {
                label: 'OpenCode',
                models: [{ id: 'opencode/no-eff', label: 'no-eff' }],
                efforts: [],
                defaultPrefs: { model: 'opencode/no-eff', effort: 'default' },
              },
            },
          },
          quota: { updatedAt: null, items: [] },
        }),
      };
    },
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
  let Board;
  mod.factory(() => react).apply({
    locale: { current: 'zh-CN' },
    slots: { inject(_s, fn) { fn(); }, register(_m, c) { Board = c; } },
  });
  const render = () => {
    pos = 0;
    const nodes = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    };
    visit(Board());
    return nodes;
  };
  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  await tick();
  const nodes = render();
  const effortSelect = nodes.find((n) => n.type === 'select' && n.props['aria-label'] === 'OpenCode 思考档位');
  assert.ok(effortSelect);
  assert.equal(effortSelect.props.disabled, true);
  assert.ok(effortSelect.children.some((opt) => opt && opt.children && opt.children.includes('由 ACP 托管')));
  const ctxBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-context-badge'));
  assert.ok(ctxBadge);
  assert.ok(ctxBadge.children.includes('上下文未知'));
  const regionBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-region-badge'));
  assert.ok(regionBadge);
  assert.ok(regionBadge.children.includes('地区未知'));
  const dataBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-data-badge'));
  assert.ok(dataBadge);
  assert.ok(dataBadge.children.includes('数据政策未知'));
  cleanups.forEach((fn) => fn());
});

test('opencode region & data policy helpers: zh/en labels, tones, source tooltips, and unknown fallbacks', () => {
  const h = loadClientModule().factory(createFakeReact().fakeRequire).__test;
  const zh = h.createTranslator({ getLocale: () => 'zh-CN' });
  const en = h.createTranslator({ getLocale: () => 'en-US' });

  // Direct + US/EU hosting: badge reflects reachability only; hosting moves to title
  const rDirectUsEuZh = h.getOpencodeRegionMeta({
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Mainland direct OK (2026-12-21)',
    metaSource: 'https://opencode.ai/docs/console/models/',
    metaUpdatedAt: '2026-12-21',
  }, zh);
  assert.equal(rDirectUsEuZh.text, '大陆直连');
  assert.equal(rDirectUsEuZh.tone, 'ok');
  assert.match(rDirectUsEuZh.title, /美国与欧盟/);
  assert.match(rDirectUsEuZh.title, /Mainland direct OK/);
  assert.match(rDirectUsEuZh.title, /来源：https:\/\/opencode\.ai\/docs\/console\/models\//);
  assert.match(rDirectUsEuZh.title, /核对日期：2026-12-21/);

  const rDirectUsEuEn = h.getOpencodeRegionMeta({
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Mainland direct OK (2026-12-21)',
  }, en);
  assert.equal(rDirectUsEuEn.text, 'Direct');
  assert.equal(rDirectUsEuEn.tone, 'ok');
  assert.match(rDirectUsEuEn.title, /US and EU/);

  // Deduplicate hosting sentence when regionNote already mentions "Hosted in US/EU"
  const rDirectDedupEn = h.getOpencodeRegionMeta({
    region: 'direct',
    hosting: 'us-eu',
    regionNote: 'Hosted in US/EU (official docs). Mainland China direct CLI OK.',
  }, en);
  assert.equal(rDirectDedupEn.text, 'Direct');
  assert.match(rDirectDedupEn.title, /Hosted in US\/EU/);
  assert.doesNotMatch(rDirectDedupEn.title, /Official docs: models are hosted in the US and EU\./);

  // Direct without confirmed hosting
  const rDirectNoHostEn = h.getOpencodeRegionMeta({ region: 'direct' }, en);
  assert.equal(rDirectNoHostEn.text, 'Direct');
  assert.equal(rDirectNoHostEn.tone, 'ok');

  // Overseas proxy required
  const rOverseasZh = h.getOpencodeRegionMeta({ region: 'overseas', regionNote: 'Proxy required' }, zh);
  assert.equal(rOverseasZh.text, '需海外网络');
  assert.equal(rOverseasZh.tone, 'warn');
  assert.equal(h.getOpencodeRegionMeta({ region: 'overseas' }, en).text, 'Proxy needed');

  // Restricted
  const rRestrictedZh = h.getOpencodeRegionMeta({ region: 'restricted' }, zh);
  assert.equal(rRestrictedZh.text, '地区受限');
  assert.equal(rRestrictedZh.tone, 'err');
  assert.equal(h.getOpencodeRegionMeta({ region: 'restricted' }, en).text, 'Region-limited');

  // Unknown
  const rUnknownZh = h.getOpencodeRegionMeta({}, zh);
  assert.equal(rUnknownZh.text, '地区未知');
  assert.equal(rUnknownZh.tone, 'idle');
  assert.match(rUnknownZh.title, /opencode\.ai\/docs\/console\/models\//);
  assert.equal(h.getOpencodeRegionMeta({ region: 'unexpected' }, en).text, 'Region unknown');

  // Data policy variants
  assert.deepEqual(
    { text: h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-zdr' }, zh).text, tone: h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-zdr' }, zh).tone },
    { text: '不训练 · 零保留', tone: 'ok' },
  );
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-zdr' }, en).text, 'No train · ZDR');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-retained' }, zh).text, '不训练 · 有保留');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-retained' }, zh).tone, 'idle');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'no-train-retained' }, en).text, 'No train · Retained');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'feedback' }, zh).text, '收集反馈');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'feedback' }, zh).tone, 'warn');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'feedback' }, en).text, 'Feedback collected');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'may-train' }, zh).text, '可能用于训练');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'may-train' }, zh).tone, 'warn');
  assert.equal(h.getOpencodeDataPolicyMeta({ dataPolicy: 'may-train' }, en).text, 'May train');
  const dUnknownEn = h.getOpencodeDataPolicyMeta({ dataPolicy: 'unknown', metaSource: 'https://opencode.ai/docs/console/models/' }, en);
  assert.equal(dUnknownEn.text, 'Data policy unknown');
  assert.equal(dUnknownEn.tone, 'idle');
  assert.match(dUnknownEn.title, /Source: https:\/\/opencode\.ai\/docs\/console\/models\//);
  assert.equal(h.getOpencodeDataPolicyMeta({}, zh).text, '数据政策未知');
});

test('rendered UI: opencode row displays region and data policy badges with hover source details', async () => {
  const mod = loadClientModule({
    AbortController,
    setTimeout,
    clearTimeout,
    async fetch() {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          prefs: {
            agy: { model: 'a1', effort: 'high' },
            codex: { model: 'c1', effort: 'high' },
            wb: { model: 'w1', effort: 'low' },
            opencode: { model: 'opencode/m-proxy', effort: 'default' },
          },
          options: {
            providers: {
              agy: { label: 'agy', models: [{ id: 'a1', label: 'A1' }], efforts: ['high'], defaultPrefs: { model: 'a1', effort: 'high' } },
              codex: { label: 'codex', models: [{ id: 'c1', label: 'C1' }], efforts: ['high'], defaultPrefs: { model: 'c1', effort: 'high' } },
              wb: { label: 'wb', models: [{ id: 'w1', label: 'W1' }], efforts: ['low'], defaultPrefs: { model: 'w1', effort: 'low' } },
              opencode: {
                label: 'OpenCode',
                models: [
                  {
                    id: 'opencode/m-proxy',
                    label: 'Proxy Model',
                    region: 'overseas',
                    hosting: 'us-eu',
                    regionNote: 'Requires proxy',
                    dataPolicy: 'no-train-retained',
                    dataNote: 'Retained 30 days',
                    metaSource: 'https://opencode.ai/docs/console/models/',
                    metaUpdatedAt: '2026-12-21',
                  },
                ],
                efforts: ['default'],
                defaultPrefs: { model: 'opencode/m-proxy', effort: 'default' },
              },
            },
          },
          quota: { updatedAt: null, items: [] },
        }),
      };
    },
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
  let Board;
  mod.factory(() => react).apply({
    locale: { current: 'zh-CN' },
    slots: { inject(_s, fn) { fn(); }, register(_m, c) { Board = c; } },
  });
  const render = () => {
    pos = 0;
    const nodes = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    };
    visit(Board());
    return nodes;
  };
  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  await tick();
  const nodes = render();

  const regionBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-region-badge'));
  const dataBadge = nodes.find((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-data-badge'));
  assert.ok(regionBadge, 'expected region badge');
  assert.ok(dataBadge, 'expected data policy badge');
  assert.ok(regionBadge.children.includes('需海外网络'));
  assert.match(regionBadge.props.className, /sb-badge-warn/);
  assert.match(regionBadge.props.title, /Requires proxy/);
  assert.match(regionBadge.props.title, /来源：https:\/\/opencode\.ai\/docs\/console\/models\//);
  assert.ok(dataBadge.children.includes('不训练 · 有保留'));
  assert.match(dataBadge.props.title, /Retained 30 days/);
  assert.match(dataBadge.props.title, /核对日期：2026-12-21/);

  // Only opencode row renders region/data badges (1 each across all 4 rows)
  assert.equal(nodes.filter((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-region-badge')).length, 1);
  assert.equal(nodes.filter((n) => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('sb-data-badge')).length, 1);
  cleanups.forEach((fn) => fn());
});

test('opencode disk align: validates settings model, normalizes effort on adopt, and hot-syncs model to dsh-opencode-acp', async () => {
  const calls = [];
  let response = { ok: true, status: 200 };
  let failNetwork = false;
  const mod = loadClientModule({
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (failNetwork) throw new Error('network down');
      return response;
    },
  });
  const h = mod.factory(createFakeReact().fakeRequire).__test;

  const options = {
    providers: {
      agy: { label: 'agy', models: [{ id: 'gemini-4-neon', efforts: ['high'], defaultEffort: 'high' }], defaultPrefs: { model: 'gemini-4-neon', effort: 'high' } },
      codex: { label: 'codex', models: [{ id: 'gpt-6.3-astra', efforts: ['low', 'high'], defaultEffort: 'high' }], defaultPrefs: { model: 'gpt-6.3-astra', effort: 'high' } },
      wb: { label: 'wb', models: [{ id: 'hy4flash', efforts: ['high'], defaultEffort: 'high' }], defaultPrefs: { model: 'hy4flash', effort: 'high' } },
      opencode: {
        label: 'opencode',
        models: [
          { id: 'opencode/free-only', efforts: ['default'], defaultEffort: 'default' },
          { id: 'opencode/effort-model', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        defaultPrefs: { model: 'opencode/free-only', effort: 'default' },
      },
    },
  };
  const rawPrefs = {
    agy: { model: 'gemini-4-neon', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'hy4flash', effort: 'high' },
    opencode: { model: 'opencode/effort-model', effort: 'high' },
  };

  assert.equal(h.isValidOpencodeDiskValue({ exists: true, model: 'opencode/free-only', error: null }, options), true);
  assert.equal(h.isValidOpencodeDiskValue({ exists: true, model: 'opencode/unknown', error: null }, options), false);
  assert.equal(h.isValidOpencodeDiskValue({ exists: true, model: 'opencode/free-only', error: 'bad json' }, options), false);
  assert.equal(h.isValidOpencodeDiskValue({ exists: false, model: null, error: null }, options), false);

  // Adopting a disk model that no longer supports the old effort must reduce
  // effort to a legal value for the new model (here: default).
  const aligned = h.resolveEffectiveServerSaved(rawPrefs, null, options, { exists: true, model: 'opencode/free-only', error: null });
  assert.equal(aligned.opencode.model, 'opencode/free-only');
  assert.equal(aligned.opencode.effort, 'default');
  // A valid effort for the adopted model is preserved.
  const kept = h.resolveEffectiveServerSaved(rawPrefs, null, options, { exists: true, model: 'opencode/effort-model', error: null });
  assert.equal(kept.opencode.model, 'opencode/effort-model');
  assert.equal(kept.opencode.effort, 'high');

  assert.equal(await h.syncOpencodeHotSettings('opencode/free-only'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/.dsh-opencode-acp/settings');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'opencode/free-only' });

  response = { ok: false, status: 404 };
  assert.equal(await h.syncOpencodeHotSettings('opencode/free-only'), true, '404 (plugin absent) is ignored');
  response = { ok: false, status: 401 };
  assert.equal(await h.syncOpencodeHotSettings('opencode/free-only'), false, '401 must surface the disk-only hint');
  failNetwork = true;
  assert.equal(await h.syncOpencodeHotSettings('opencode/free-only'), false, 'network failure must surface the disk-only hint');
});

test('catalogSourceMeta formats all 5 sources in zh/en with stale markers, tooltips, and safe fallbacks', () => {
  const mod = loadClientModule();
  const h = mod.factory(createFakeReact().fakeRequire).__test;
  const now = new Date(2026, 11, 23, 16, 0, 0).getTime();
  const sampled = new Date(2026, 11, 23, 15, 55, 0).toISOString();
  const trZh = h.createTranslator({ getLocale: () => 'zh-CN' });
  const trEn = h.createTranslator({ getLocale: () => 'en-US' });

  // Missing / unknown source returns null (backward compatible with older Hosts)
  assert.equal(h.catalogSourceMeta(null, trZh, now), null);
  assert.equal(h.catalogSourceMeta({}, trZh, now), null);
  assert.equal(h.catalogSourceMeta({ catalogSource: 'mystery' }, trZh, now), null);

  // Fresh live
  const liveZh = h.catalogSourceMeta({ catalogSource: 'live', catalogUpdatedAt: sampled, catalogStale: false }, trZh, now);
  assert.equal(liveZh.stale, false);
  assert.equal(liveZh.tone, 'ok');
  assert.equal(liveZh.text, '实时 · 15:55');
  assert.match(liveZh.title, /15:55/);
  assert.doesNotMatch(liveZh.text, /^!/);

  // Fresh cache
  const cacheEn = h.catalogSourceMeta({ catalogSource: 'cache', catalogUpdatedAt: sampled, catalogStale: false }, trEn, now);
  assert.equal(cacheEn.stale, false);
  assert.equal(cacheEn.tone, 'idle');
  assert.equal(cacheEn.text, 'Cached · 15:55');
  assert.match(cacheEn.title, /TTL cache/);

  // Stale live/cache (missing timestamp or catalogStale:true) gets warn + '!'
  const staleCacheZh = h.catalogSourceMeta({ catalogSource: 'cache', catalogUpdatedAt: sampled, catalogStale: true }, trZh, now);
  assert.equal(staleCacheZh.stale, true);
  assert.equal(staleCacheZh.tone, 'warn');
  assert.equal(staleCacheZh.text, '! 缓存 · 15:55');
  assert.match(staleCacheZh.title, /过期/);

  const liveNoTimeEn = h.catalogSourceMeta({ catalogSource: 'live', catalogUpdatedAt: null, catalogStale: false }, trEn, now);
  assert.equal(liveNoTimeEn.stale, true);
  assert.equal(liveNoTimeEn.tone, 'warn');
  assert.equal(liveNoTimeEn.text, '! Live');

  // last-good / static / fallback always warn + '!'
  const lastGoodZh = h.catalogSourceMeta({
    catalogSource: 'last-good',
    catalogUpdatedAt: sampled,
    catalogStale: true,
    catalogError: 'cli exit 1',
  }, trZh, now);
  assert.equal(lastGoodZh.stale, true);
  assert.equal(lastGoodZh.tone, 'warn');
  assert.equal(lastGoodZh.text, '! 上次结果 · 15:55');
  assert.match(lastGoodZh.title, /上次成功/);
  assert.match(lastGoodZh.title, /cli exit 1/);

  const staticZh = h.catalogSourceMeta({ catalogSource: 'static', catalogUpdatedAt: null, catalogStale: true }, trZh, now);
  assert.equal(staticZh.stale, true);
  assert.equal(staticZh.tone, 'warn');
  assert.equal(staticZh.text, '! 静态目录');
  assert.match(staticZh.title, /静态兜底/);

  const fallbackEn = h.catalogSourceMeta({ catalogSource: 'fallback', catalogUpdatedAt: sampled, catalogStale: true }, trEn, now);
  assert.equal(fallbackEn.stale, true);
  assert.equal(fallbackEn.tone, 'warn');
  assert.equal(fallbackEn.text, '! Fallback · 15:55');
  assert.match(fallbackEn.title, /Static catalog merged/);
});

test('rendered UI: all 4 provider rows show catalog source badges separate from quota card timestamp', async () => {
  const sampleTime = new Date(2026, 11, 23, 15, 55, 0).toISOString();
  const quotaTime = new Date(2026, 11, 23, 15, 58, 42).toISOString();
  const mod = loadClientModule({
    AbortController,
    setTimeout,
    clearTimeout,
    async fetch() {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          prefs: {
            agy: { model: 'm-agy', effort: 'high' },
            codex: { model: 'm-codex', effort: 'high' },
            wb: { model: 'm-wb', effort: 'low' },
            opencode: { model: 'opencode/m-oc', effort: 'default' },
          },
          options: {
            providers: {
              agy: {
                label: 'agy',
                models: [{ id: 'm-agy', label: 'Model A' }],
                efforts: ['high'],
                defaultPrefs: { model: 'm-agy', effort: 'high' },
                catalogSource: 'last-good',
                catalogUpdatedAt: sampleTime,
                catalogStale: true,
                catalogError: 'agy timeout',
              },
              codex: {
                label: 'codex',
                models: [{ id: 'm-codex', label: 'Model C' }],
                efforts: ['high'],
                defaultPrefs: { model: 'm-codex', effort: 'high' },
                catalogSource: 'static',
                catalogUpdatedAt: null,
                catalogStale: true,
              },
              wb: {
                label: 'wb',
                models: [{ id: 'm-wb', label: 'Model W' }],
                efforts: ['low'],
                defaultPrefs: { model: 'm-wb', effort: 'low' },
                catalogSource: 'live',
                catalogUpdatedAt: sampleTime,
                catalogStale: false,
              },
              opencode: {
                label: 'OpenCode',
                models: [{ id: 'opencode/m-oc', label: 'Model O' }],
                efforts: ['default'],
                defaultPrefs: { model: 'opencode/m-oc', effort: 'default' },
                catalogSource: 'cache',
                catalogUpdatedAt: sampleTime,
                catalogStale: false,
              },
            },
          },
          quota: {
            updatedAt: quotaTime,
            items: [
              { id: 'codex', label: 'Codex', ok: true, dataSource: 'local', dataUpdatedAt: quotaTime, windows: [{ id: 'primary', name: '5h', usedPercent: 12 }] },
            ],
          },
        }),
      };
    },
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
  let Board;
  mod.factory(() => react).apply({
    locale: { current: 'zh-CN' },
    slots: { inject(_s, fn) { fn(); }, register(_m, c) { Board = c; } },
  });
  const render = () => {
    pos = 0;
    const nodes = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    };
    visit(Board());
    return nodes;
  };
  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  try {
    await tick();
    const nodes = render();

    const badges = nodes.filter(
      (n) => n.type === 'span' && n.props && typeof n.props.className === 'string' && n.props.className.includes('sb-catalog-badge'),
    );
    assert.equal(badges.length, 4, 'expected 4 catalog badges (one per provider row)');

    const bySource = new Map(badges.map((b) => [b.props['data-catalog-source'], b]));
    assert.equal(bySource.get('last-good').props['data-catalog-stale'], 'true');
    assert.match(bySource.get('last-good').props.className, /sb-badge-warn/);
    assert.match(bySource.get('last-good').children.join(''), /^! 上次结果 · 15:55$/);
    assert.match(bySource.get('last-good').props.title, /agy timeout/);

    assert.equal(bySource.get('static').props['data-catalog-stale'], 'true');
    assert.match(bySource.get('static').props.className, /sb-badge-warn/);
    assert.equal(bySource.get('static').children.join(''), '! 静态目录');

    assert.equal(bySource.get('live').props['data-catalog-stale'], 'false');
    assert.match(bySource.get('live').props.className, /sb-badge-ok/);
    assert.equal(bySource.get('live').children.join(''), '实时 · 15:55');

    assert.equal(bySource.get('cache').props['data-catalog-stale'], 'false');
    assert.match(bySource.get('cache').props.className, /sb-badge-idle/);
    assert.equal(bySource.get('cache').children.join(''), '缓存 · 15:55');

    // Header time still displays quota.updatedAt (15:58:42), separate from catalog sample time (15:55)
    const headerTime = nodes.find((n) => n.type === 'span' && n.props && n.props.className === 'sb-header-time');
    assert.ok(headerTime);
    assert.match(headerTime.children.join(''), /15:58:42/);
  } finally {
    cleanups.forEach((fn) => fn());
  }
});

// ---------------------------------------------------------------------------
// wb model catalog refresh
// ---------------------------------------------------------------------------

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function makeWbProvider(overrides = {}) {
  return {
    label: 'wb',
    models: [{ id: 'w1', label: 'W1' }, { id: 'w2', label: 'W2' }],
    efforts: ['low', 'high'],
    defaultPrefs: { model: 'w1', effort: 'low' },
    catalogSource: 'live',
    catalogUpdatedAt: new Date().toISOString(),
    catalogStale: false,
    ...overrides,
  };
}

function makeBoardState(wbOverrides = {}, prefsWb = { model: 'w1', effort: 'low' }) {
  return {
    ok: true,
    prefs: {
      agy: { model: 'a1', effort: 'high' },
      codex: { model: 'c1', effort: 'high' },
      wb: prefsWb,
      opencode: { model: 'oc1', effort: 'default' },
    },
    options: {
      providers: {
        agy: { label: 'agy', models: [{ id: 'a1', label: 'A1' }], efforts: ['high'], defaultPrefs: { model: 'a1', effort: 'high' } },
        codex: { label: 'codex', models: [{ id: 'c1', label: 'C1' }], efforts: ['high'], defaultPrefs: { model: 'c1', effort: 'high' } },
        wb: makeWbProvider(wbOverrides),
        opencode: { label: 'OpenCode', models: [{ id: 'oc1', label: 'OC1' }], efforts: ['default'], defaultPrefs: { model: 'oc1', effort: 'default' } },
      },
    },
    quota: { updatedAt: null, items: [] },
  };
}

function mountBoard({ fetchImpl, document: doc, setInterval: setIntervalImpl, clearInterval: clearIntervalImpl, setTimeout: setTimeoutImpl, clearTimeout: clearTimeoutImpl } = {}) {
  const calls = [];
  const sandbox = {
    AbortController,
    setTimeout: setTimeoutImpl || setTimeout,
    clearTimeout: clearTimeoutImpl || clearTimeout,
    setInterval: setIntervalImpl || (() => 1),
    clearInterval: clearIntervalImpl || (() => {}),
    async fetch(url, init) {
      calls.push({ url, ...(init || {}) });
      return fetchImpl(url, init, calls.length);
    },
  };
  if (doc) sandbox.document = doc;
  const mod = loadClientModule(sandbox);
  const hooks = [];
  const effects = [];
  let pos = 0;
  const react = {
    ...createFakeReact().fakeRequire('react'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(init) {
      const i = pos++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [hooks[i], (next) => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(init) { return (hooks[pos++] ??= { current: init }); },
    useEffect(fn) { effects.push(fn); },
  };
  let Board;
  mod.factory(() => react).apply({
    locale: { current: 'en' },
    slots: { inject(_s, fn) { fn(); }, register(_m, c) { Board = c; } },
  });
  const render = () => {
    pos = 0;
    const nodes = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        nodes.push(node);
        if (Array.isArray(node.children)) node.children.forEach(visit);
      }
    };
    visit(Board());
    return {
      nodes,
      button: (text) => {
        const found = nodes.find((n) => n.type === 'button' && n.children.includes(text));
        return found ? found.props : null;
      },
      has: (text) => nodes.some((n) => n.children.some((x) => typeof x === 'string' && x.includes(text))),
      select: (ariaLabel) => nodes.find((n) => n.type === 'select' && n.props['aria-label'] === ariaLabel),
    };
  };
  render();
  const cleanups = effects.map((fn) => fn()).filter(Boolean);
  return { render, cleanups, calls, hooks };
}

test('wb models refresh helper throttles on stale catalog, visibility, in-flight and interval', () => {
  const h = loadClientModule().factory(createFakeReact().fakeRequire).__test;
  const interval = h.WB_MODELS_AUTO_REFRESH_MS;
  assert.equal(interval, 15 * 60 * 1000);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: true, now: 1000 }), true);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: false, now: 1000 }), false);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: true, visible: false, now: 1000 }), false);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: true, inFlight: true, now: 1000 }), false);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: true, lastAutoAt: 1000, now: 1000 + interval - 1 }), false);
  assert.equal(h.shouldAutoRefreshWbModels({ catalogStale: true, lastAutoAt: 1000, now: 1000 + interval }), true);
  assert.equal(
    h.shouldAutoRefreshWbModels({ catalogStale: true, lastAutoAt: 1000, now: 1500, intervalMs: 400 }),
    true
  );
});

test('rendered wb row: Update models refreshes, authorizes new models, then reloads state', async () => {
  const initial = makeBoardState();
  const updated = makeBoardState(
    { models: [{ id: 'w2', label: 'W2' }, { id: 'w1', label: 'W1' }] },
    { model: 'w1', effort: 'low' }
  );
  let stateCalls = 0;
  const m = mountBoard({
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) {
        stateCalls += 1;
        return jsonResponse(stateCalls === 1 ? initial : updated);
      }
      if (url === '/plugins/subagent-board/models/refresh') {
        return jsonResponse({
          ok: true,
          provider: makeWbProvider({ models: [{ id: 'w2', label: 'W2' }, { id: 'w1', label: 'W1' }] }),
        });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse({ ok: true, added: [{ provider: 'workbuddy', model: 'w2' }], changed: true });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  const before = m.render();
  assert.ok(before.button('Update models'), 'expected wb Update models button');

  before.button('Update models').onClick();
  await tick();
  await tick();
  await tick();

  const refreshIdx = m.calls.findIndex((c) => c.url === '/plugins/subagent-board/models/refresh');
  const authIdx = m.calls.findIndex((c) => c.url === '/plugins/subagent-board/models/authorize');
  const stateAfterIdx = m.calls.findIndex(
    (c, i) => i > authIdx && String(c.url).startsWith('/plugins/subagent-board/state')
  );
  assert.ok(refreshIdx >= 0, 'expected POST to models/refresh');
  assert.ok(authIdx > refreshIdx, 'authorize must follow refresh');
  assert.ok(stateAfterIdx > authIdx, 'state reload must follow authorize');

  const post = m.calls[refreshIdx];
  assert.equal(post.method, 'POST');
  assert.equal(post.credentials, 'same-origin');
  assert.equal(post.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(post.body), { provider: 'wb' });

  const auth = m.calls[authIdx];
  assert.equal(auth.method, 'POST');
  assert.equal(auth.credentials, 'same-origin');
  assert.equal(auth.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(auth.body), { provider: 'wb' });

  const after = m.render();
  assert.ok(after.has('Updated · authorized 1 new model'), 'expected authorized count feedback');
  const wbModel = after.select('wb model');
  assert.ok(wbModel.children.some((opt) => opt && opt.props && opt.props.value === 'w2'));
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: browserRoute is called same-origin before authorize, then state is re-fetched', async () => {
  const initial = makeBoardState();
  const updatedState = makeBoardState(
    { models: [{ id: 'w3', label: 'W3' }], defaultPrefs: { model: 'w3', effort: 'low' } },
    { model: 'w3', effort: 'low' }
  );
  let stateCalls = 0;
  const browserRoute = '/plugins/dsh-connect-workbuddy/models/refresh?region=cn';
  const m = mountBoard({
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) {
        stateCalls += 1;
        return jsonResponse(stateCalls === 1 ? initial : updatedState);
      }
      if (url === '/plugins/subagent-board/models/refresh') {
        return jsonResponse({
          ok: true,
          provider: makeWbProvider(),
          upstream: { attempted: true, accepted: false, browserRoute, browserMethod: 'POST', browserBody: { region: 'cn' } },
        });
      }
      if (url === browserRoute) return jsonResponse({ ok: true });
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse({ ok: true, added: [], changed: false });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  await tick();
  await tick();
  await tick();

  const refreshIdx = m.calls.findIndex((c) => c.url === '/plugins/subagent-board/models/refresh');
  const browserIdx = m.calls.findIndex((c) => c.url === browserRoute);
  const authIdx = m.calls.findIndex((c) => c.url === '/plugins/subagent-board/models/authorize');
  const stateAfterIdx = m.calls.findIndex(
    (c, i) => i > authIdx && String(c.url).startsWith('/plugins/subagent-board/state')
  );
  assert.ok(browserIdx > refreshIdx, 'browser route must follow refresh');
  assert.ok(authIdx > browserIdx, 'authorize must follow the browser route');
  assert.ok(stateAfterIdx > authIdx, 'expected a state re-fetch after authorize');

  const browserCall = m.calls[browserIdx];
  assert.equal(browserCall.method, 'POST');
  assert.equal(browserCall.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(browserCall.body), { region: 'cn' });

  const ui = m.render();
  assert.ok(ui.has('Updated · no new models'), 'expected N=0 feedback');
  assert.ok(ui.select('wb model').children.some((opt) => opt && opt.props && opt.props.value === 'w3'));
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: refresh failures keep the old list, show a readable error, and allow retry', async () => {
  const initial = makeBoardState();
  const updated = makeBoardState(
    { models: [{ id: 'w9', label: 'W9' }], defaultPrefs: { model: 'w9', effort: 'low' } },
    { model: 'w9', effort: 'low' }
  );
  let fail = true;
  let stateCalls = 0;
  const freshWb = makeWbProvider({ models: [{ id: 'w9', label: 'W9' }] });
  const m = mountBoard({
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) {
        stateCalls += 1;
        return jsonResponse(stateCalls === 1 ? initial : updated);
      }
      if (url === '/plugins/subagent-board/models/refresh') {
        return fail
          ? jsonResponse({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'boom' } }, 500)
          : jsonResponse({ ok: true, provider: freshWb });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse({ ok: true, added: [{ provider: 'workbuddy', model: 'w9' }], changed: true });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  await tick();
  let ui = m.render();
  assert.ok(ui.has('Update failed: boom'));
  assert.ok(ui.select('wb model').children.some((opt) => opt && opt.props && opt.props.value === 'w1'));
  assert.equal(ui.button('Update models').disabled, false, 'retry allowed after failure');

  fail = false;
  ui.button('Update models').onClick();
  await tick();
  await tick();
  await tick();
  ui = m.render();
  assert.ok(ui.has('Updated · authorized 1 new model'));
  assert.ok(ui.select('wb model').children.some((opt) => opt && opt.props && opt.props.value === 'w9'));
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: authorize failure keeps the old list and shows a readable error', async () => {
  const initial = makeBoardState();
  let stateCalls = 0;
  const m = mountBoard({
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) {
        stateCalls += 1;
        return jsonResponse(initial);
      }
      if (url === '/plugins/subagent-board/models/refresh') {
        return jsonResponse({ ok: true, provider: makeWbProvider() });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse(
          { ok: false, error: { code: 'AUTHORIZE_FAILED', message: 'authorize boom' } },
          500
        );
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  await tick();

  const ui = m.render();
  assert.ok(ui.has('Update failed: authorize boom'));
  assert.ok(ui.select('wb model').children.some((opt) => opt && opt.props && opt.props.value === 'w1'));
  assert.equal(ui.button('Update models').disabled, false, 'retry allowed after authorize failure');
  assert.equal(stateCalls, 1, 'no state reload after authorize failure');
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: repeated clicks do not run concurrent refreshes', async () => {
  const initial = makeBoardState();
  let release;
  let posts = 0;
  const m = mountBoard({
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (url === '/plugins/subagent-board/models/refresh') {
        posts += 1;
        return new Promise((resolve) => { release = () => resolve(jsonResponse({ ok: true, provider: makeWbProvider() })); });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse({ ok: true, added: [], changed: false });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  const ui = m.render();
  ui.button('Update models').onClick();
  ui.button('Update models').onClick();
  await tick();
  assert.equal(posts, 1, 'second click must be ignored while in flight');
  release();
  await tick();
  await tick();
  await tick();
  assert.ok(m.render().has('Updated · no new models'), 'manual retry completes cleanly after in-flight click');
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: auto refresh runs once when stale, and hide/unmount abort in-flight requests', async () => {
  const initial = makeBoardState({ catalogStale: true });
  let onInterval = null;
  let onVisibility = null;
  const doc = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (name === 'visibilitychange') onVisibility = fn; },
    removeEventListener(name, fn) { if (name === 'visibilitychange' && fn === onVisibility) onVisibility = null; },
  };
  const pending = [];
  let posts = 0;
  const m = mountBoard({
    document: doc,
    setInterval: (fn) => { onInterval = fn; return 1; },
    clearInterval: () => { onInterval = null; },
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (url === '/plugins/subagent-board/models/refresh') {
        posts += 1;
        return new Promise((_resolve, reject) => {
          pending.push(reject);
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render();
  assert.ok(onInterval, 'expected polling interval');
  onInterval();
  await tick();
  await tick();
  assert.equal(posts, 1, 'stale catalog triggers one automatic refresh');
  onInterval();
  await tick();
  await tick();
  assert.equal(posts, 1, 'throttle prevents a second automatic refresh');

  doc.visibilityState = 'hidden';
  onVisibility();
  await tick();
  const postCall = m.calls.find((c) => c.url === '/plugins/subagent-board/models/refresh');
  assert.equal(postCall.signal.aborted, true, 'hide aborts the in-flight wb refresh');

  doc.visibilityState = 'visible';
  onVisibility();
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  m.cleanups.forEach((fn) => fn());
  await tick();
  const lastPost = m.calls.filter((c) => c.url === '/plugins/subagent-board/models/refresh').pop();
  assert.equal(lastPost.signal.aborted, true, 'unmount aborts the in-flight wb refresh');
});

test('rendered wb row: automatic refresh never calls the authorize route', async () => {
  const initial = makeBoardState({ catalogStale: true });
  let onInterval = null;
  let refreshCalls = 0;
  let authorizeCalls = 0;
  const doc = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  const m = mountBoard({
    document: doc,
    setInterval: (fn) => { onInterval = fn; return 1; },
    clearInterval: () => { onInterval = null; },
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (url === '/plugins/subagent-board/models/refresh') {
        refreshCalls += 1;
        return jsonResponse({ ok: true, provider: makeWbProvider() });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        authorizeCalls += 1;
        return jsonResponse({ ok: true, added: [{ provider: 'workbuddy', model: 'w2' }] });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render();
  assert.ok(onInterval, 'expected polling interval');
  onInterval();
  await tick();
  await tick();
  assert.equal(refreshCalls, 1, 'stale catalog triggers one automatic refresh');
  assert.equal(authorizeCalls, 0, 'automatic refresh must never authorize models');
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: manual click during an in-flight silent auto-refresh is queued, not dropped', async () => {
  const initial = makeBoardState({ catalogStale: true });
  let onInterval = null;
  let releaseSilent = null;
  let markSilentStarted;
  const silentStartedPromise = new Promise((resolve) => { markSilentStarted = resolve; });
  const doc = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  let refreshCalls = 0;
  let authorizeCalls = 0;
  const m = mountBoard({
    document: doc,
    setInterval: (fn) => { onInterval = fn; return 1; },
    clearInterval: () => { onInterval = null; },
    fetchImpl: (url) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (url === '/plugins/subagent-board/models/refresh') {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          markSilentStarted();
          return new Promise((resolve) => {
            releaseSilent = () => resolve(jsonResponse({ ok: true, provider: makeWbProvider() }));
          });
        }
        return jsonResponse({ ok: true, provider: makeWbProvider() });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        authorizeCalls += 1;
        return jsonResponse({ ok: true, added: [{ provider: 'workbuddy', model: 'w2' }], changed: true });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render();
  onInterval();
  await silentStartedPromise;
  await tick();
  assert.equal(refreshCalls, 1, 'silent refresh is running');
  assert.equal(authorizeCalls, 0, 'silent refresh has not authorized');

  // Click manual Update models while silent refresh is still pending.
  m.render().button('Update models').onClick();
  await tick();
  assert.equal(refreshCalls, 1, 'queued manual run waits for silent run to finish');
  assert.ok(m.render().button('Updating…'), 'button shows loading state for queued manual run');
  assert.equal(m.render().button('Updating…').disabled, true);

  releaseSilent();
  await tick();
  await tick();
  await tick();
  await tick();
  m.render();
  assert.equal(refreshCalls, 2, 'queued manual run performs its own refresh after silent finishes');
  assert.equal(authorizeCalls, 1, 'authorize runs once (manual only), never for the silent part');
  const authIdx = m.calls.findIndex((c) => c.url === '/plugins/subagent-board/models/authorize');
  const refreshIdxs = m.calls.map((c, i) => (c.url === '/plugins/subagent-board/models/refresh' ? i : -1)).filter((i) => i >= 0);
  assert.ok(refreshIdxs[1] > refreshIdxs[0] && authIdx > refreshIdxs[1], 'order: silent refresh -> manual refresh -> authorize');
  assert.ok(m.render().has('Updated · authorized 1 new model'), 'manual feedback is displayed after queued run');
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: timeout timer abort reports a readable timeout error and allows retry', async () => {
  const initial = makeBoardState();
  const timers = [];
  let refreshCalls = 0;
  const m = mountBoard({
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (url === '/plugins/subagent-board/models/refresh') {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              // Match real fetch: rejects with a standard AbortError on abort().
              reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
            }, { once: true });
          });
        }
        return jsonResponse({ ok: true, provider: makeWbProvider() });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        return jsonResponse({ ok: true, added: [], changed: false });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  assert.ok(timers.length >= 1, 'expected a refresh timeout timer');

  timers[0]();
  await tick();
  await tick();
  assert.ok(m.render().has('Update failed: Request timed out'), 'timeout abort reports a readable timeout message, not generic network error');
  assert.equal(m.render().button('Update models').disabled, false, 'button is retryable after timeout');

  m.render().button('Update models').onClick();
  await tick();
  await tick();
  await tick();
  await tick();
  assert.equal(refreshCalls, 2);
  assert.ok(m.render().has('Updated · no new models'), 'retry after timeout succeeds');
  m.cleanups.forEach((fn) => fn());
});

test('rendered wb row: late settlement after hide-abort cannot clear a newer run in-flight lock', async () => {
  const initial = makeBoardState();
  let onVisibility = null;
  const doc = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (name === 'visibilitychange') onVisibility = fn; },
    removeEventListener(name, fn) { if (name === 'visibilitychange' && fn === onVisibility) onVisibility = null; },
  };
  let releaseRunA;
  let markRunAStarted;
  const runAStarted = new Promise((resolve) => { markRunAStarted = resolve; });
  let refreshCalls = 0;
  let authorizeCalls = 0;
  const m = mountBoard({
    document: doc,
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/plugins/subagent-board/state')) return jsonResponse(initial);
      if (init && init.signal && init.signal.aborted) {
        return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }
      if (url === '/plugins/subagent-board/models/refresh') {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          markRunAStarted();
          // Transport ignores abort: run A stays pending across hide + show + run B start.
          return new Promise((resolve) => {
            releaseRunA = () => resolve(jsonResponse({ ok: true, provider: makeWbProvider() }));
          });
        }
        // Run B stays pending until aborted on unmount cleanup.
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      if (url === '/plugins/subagent-board/models/authorize') {
        authorizeCalls += 1;
        return jsonResponse({ ok: true, added: [], changed: false });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await tick();
  m.render().button('Update models').onClick();
  await runAStarted;

  // Hide aborts run A (transport ignores it), then show and start run B.
  doc.visibilityState = 'hidden';
  onVisibility();
  await tick();
  doc.visibilityState = 'visible';
  onVisibility();
  await tick();
  m.render().button('Update models').onClick();
  await tick();
  assert.equal(refreshCalls, 2, 'run B started after run A was hidden-aborted');

  // Run A settles late with an aborted controller: it must neither authorize nor unlock run B.
  releaseRunA();
  await tick();
  await tick();
  await tick();
  assert.equal(authorizeCalls, 0, 'aborted run A must not continue into authorize with an aborted signal');
  const pendingBtn = m.render().button('Updating…');
  assert.ok(pendingBtn, 'run B is still shown as in-flight');
  pendingBtn.onClick();
  await tick();
  assert.equal(refreshCalls, 2, 'late settlement of run A must not clear run B in-flight lock');
  m.cleanups.forEach((fn) => fn());
});
