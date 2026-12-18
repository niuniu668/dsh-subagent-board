import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createBoard, BOARD_ROUTE_PREFIX } from '../index.js';
import { readCodexConfig, updateCodexConfig } from '../lib/codex-config.js';
import { createPrefsStore, normalizePrefs } from '../lib/prefs.js';
import { CATALOG, defaultPrefs } from '../lib/catalog.js';

const BASE_TOML = [
  '# keep',
  'model = "gpt-6.2-sol"',
  'model_reasoning_effort = "medium"',
  '',
  '[profiles.keep]',
  'model = "table-local-model"',
  '',
].join('\r\n');

function makeHome(toml = BASE_TOML) {
  const home = mkdtempSync(join(tmpdir(), 'subagent-board-fixes-'));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'config.toml'), toml, 'utf8');
  return home;
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: null, items: [] }; },
  async refresh() { return { updatedAt: null, items: [] }; },
};

function fakeCtx() {
  const ctx = {
    routes: [], promptSection: null,
    get(name) {
      if (name === 'systemPrompt') return { section(def) { ctx.promptSection = def; return () => { ctx.promptSection = null; }; } };
      return undefined;
    },
    effect(cb) { return cb(); },
    webServer: { register(route) { ctx.routes.push(route); return () => {}; } },
  };
  return ctx;
}

async function serve(ctx, run) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((r) => r.path === path);
    if (!route) { res.writeHead(404); res.end(); return; }
    Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  try { await run({ post }); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
}

test('codex config retries from fresh bytes when another writer edits the file after the snapshot', async () => {
  const home = makeHome();
  try {
    let injected = false;
    const result = await updateCodexConfig({
      homeDir: home, model: 'gpt-6.3-astra', effort: 'high',
      expected: { model: 'gpt-6.2-sol', effort: 'medium' },
      _beforeRename: async ({ path }) => {
        if (!injected) { injected = true; appendFileSync(path, '\r\n# concurrent edit\r\n'); }
      },
    });
    assert.equal(result.changed, true);
    const final = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.match(final, /model = "gpt-6\.3-astra"/);
    assert.match(final, /# concurrent edit/);
    assert.match(final, /model = "table-local-model"/);
    assert.ok(existsSync(result.backupPath));
    const backup = readFileSync(result.backupPath, 'utf8');
    assert.match(backup, /# concurrent edit/);
    assert.match(backup, /model = "gpt-6\.2-sol"/);
    const backups = readdirSync(join(home, '.codex')).filter((n) => n.startsWith('config.toml.bak-before-subagent-board-'));
    assert.equal(backups.length, 1, 'conflicting first backup must be removed');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('codex config refuses to overwrite a target value that changed during the update', async () => {
  const home = makeHome();
  try {
    let injected = false;
    await assert.rejects(
      () => updateCodexConfig({
        homeDir: home, model: 'gpt-6.2-astra', effort: 'low',
        expected: { model: 'gpt-6.2-sol', effort: 'medium' },
        _beforeRename: async ({ path }) => {
          if (!injected) {
            injected = true;
            const text = readFileSync(path, 'utf8')
              .replace('model = "gpt-6.2-sol"', 'model = "gpt-6.3-astra"')
              .replace('model_reasoning_effort = "medium"', 'model_reasoning_effort = "high"');
            writeFileSync(path, text, 'utf8');
          }
        },
      }),
      (error) => error.code === 'CODEX_CONFIG_CONFLICT',
    );
    const cfg = readCodexConfig({ homeDir: home });
    assert.equal(cfg.model, 'gpt-6.3-astra');
    assert.equal(cfg.effort, 'high');
    const backups = readdirSync(join(home, '.codex')).filter((n) => n.startsWith('config.toml.bak-before-subagent-board-'));
    assert.equal(backups.length, 0, 'the conflicting attempt backup must be removed and no overwrite backup exists');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('codex config refuses a target-key table header and leaves the file untouched', async () => {
  for (const toml of [
    '# test\r\n[model.extra]\r\nx = true\r\n',
    'model = "gpt-6.2-sol"\n\n[other]\nx = 1\n\n[model."a]b"]\ny = 2\n',
    'model = "gpt-6.2-sol"\n\n[other]\nx = 1\n\n[["model".extra]]\ny = 2\n',
  ]) {
    const home = makeHome(toml);
    try {
      const before = readFileSync(join(home, '.codex', 'config.toml'));
      await assert.rejects(() => updateCodexConfig({ homeDir: home, model: 'gpt-6.3-astra', effort: 'high' }), /Cannot safely edit/);
      assert.deepEqual(readFileSync(join(home, '.codex', 'config.toml')), before);
      assert.throws(() => readCodexConfig({ homeDir: home }), /Cannot safely edit/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

test('stored legacy Codex minimal effort migrates to low on load while other prefs survive; validation stays strict', async () => {
  const home = makeHome();
  try {
    const store = createPrefsStore({ homeDir: home });
    mkdirSync(join(home, '.dsh', 'subagent-board'), { recursive: true });
    writeFileSync(store.filePath, JSON.stringify({
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.3-astra', effort: 'minimal' },
      wb: { model: 'glm-5.4', effort: 'high' },
    }), 'utf8');
    const loaded = store.load();
    assert.equal(loaded.codex.effort, 'low');
    assert.equal(loaded.agy.model, 'gemini-4-neon');
    assert.equal(loaded.wb.model, 'glm-5.4');
    assert.equal(CATALOG.providers.codex.efforts.includes('minimal'), false);
    assert.throws(() => normalizePrefs({ codex: { model: 'gpt-6.3-astra', effort: 'minimal' } }), /supported effort/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('POST /prefs rejects empty or incomplete bodies before any write', async () => {
  const home = makeHome();
  const ctx = fakeCtx();
  apply(ctx, { homeDir: home, quotaService: quotaStub });
  try {
    await serve(ctx, async ({ post }) => {
      const configBefore = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
      const prefsPath = join(home, '.dsh', 'subagent-board', 'prefs.json');
      const prefsBefore = existsSync(prefsPath) ? readFileSync(prefsPath, 'utf8') : null;
      let r = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {});
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'INVALID_PREFS');
      r = await post(`${BOARD_ROUTE_PREFIX}/prefs`, { prefs: { agy: { model: 'gemini-4-hydrogen', effort: 'high' } } });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'INVALID_PREFS');
      r = await post(`${BOARD_ROUTE_PREFIX}/prefs`, { prefs: defaultPrefs(), base: 'nope' });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'INVALID_BASE');
      r = await post(`${BOARD_ROUTE_PREFIX}/prefs`, {
        prefs: defaultPrefs(),
        base: { agy: defaultPrefs().agy, wb: defaultPrefs().wb },
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'INVALID_BASE');
      assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), configBefore);
      assert.equal(existsSync(prefsPath) ? readFileSync(prefsPath, 'utf8') : null, prefsBefore);
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('overlapping saves are serialized: one Codex change wins and the other gets a conflict', async () => {
  const home = makeHome();
  try {
    const board = createBoard({ homeDir: home, quotaService: quotaStub });
    const base = board.store.get();
    const results = await Promise.allSettled([
      board.savePrefs({ ...base, codex: { model: 'gpt-6.2-astra', effort: 'low' } }, { base }),
      board.savePrefs({ ...base, codex: { model: 'gpt-6.3-astra', effort: 'max' } }, { base }),
    ]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.equal(results[1].reason.status, 409);
    assert.equal(results[1].reason.code, 'CODEX_CONFIG_CONFLICT');
    const cfg = readCodexConfig({ homeDir: home });
    assert.deepEqual({ model: cfg.model, effort: cfg.effort }, { model: 'gpt-6.2-astra', effort: 'low' });
    assert.deepEqual(board.store.get().codex, { model: 'gpt-6.2-astra', effort: 'low' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('first-time and unsupported Codex configs can be set intentionally from the selector', async () => {
  // No config.toml at all.
  const empty = mkdtempSync(join(tmpdir(), 'subagent-board-first-'));
  try {
    const board = createBoard({ homeDir: empty, quotaService: quotaStub });
    const state = await board.getState();
    assert.equal(state.codex.exists, false);
    assert.equal(state.codex.model, null);
    const base = board.store.get();
    const result = await board.savePrefs(
      { ...base, codex: { model: 'gpt-6.2-sol', effort: 'medium' } },
      { base },
    );
    assert.equal(result.codex.changed, true);
    assert.equal(result.codex.exists, true);
    assert.equal(result.codex.model, 'gpt-6.2-sol');
    assert.equal(result.codex.effort, 'medium');
    assert.equal(readCodexConfig({ homeDir: empty }).model, 'gpt-6.2-sol');
    assert.equal(JSON.parse(readFileSync(join(empty, '.dsh', 'subagent-board', 'prefs.json'), 'utf8')).codex.effort, 'medium');
  } finally { rmSync(empty, { recursive: true, force: true }); }

  // Unsupported existing effort on disk (`minimal` is no longer in the catalog).
  const unsupported = makeHome('model = "gpt-6.3-astra"\nmodel_reasoning_effort = "minimal"\n');
  try {
    const board = createBoard({ homeDir: unsupported, quotaService: quotaStub });
    const state = await board.getState();
    assert.equal(state.codex.model, 'gpt-6.3-astra');
    assert.equal(state.codex.effort, 'minimal');
    const base = board.store.get();
    const result = await board.savePrefs(
      { ...base, codex: { model: 'gpt-6.3-astra', effort: 'low' } },
      { base },
    );
    assert.equal(result.codex.changed, true);
    assert.equal(result.codex.effort, 'low');
    assert.equal(readCodexConfig({ homeDir: unsupported }).effort, 'low');
  } finally { rmSync(unsupported, { recursive: true, force: true }); }
});

test('prefs failure restores the actual pre-write disk Codex pair and hides the failed choice while compensating', async () => {
  const home = makeHome();
  try {
    // First board seeds prefs from the original config (gpt-6.2-sol/medium).
    createBoard({ homeDir: home, quotaService: quotaStub });
    // Later external edit changes the valid disk pair to astra/max; the existing prefs file lags behind.
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "max"\n', 'utf8');
    const board = createBoard({ homeDir: home, quotaService: quotaStub });
    assert.equal(board.store.get().codex.model, 'gpt-6.2-sol', 'store still holds the previously seeded value');
    const base = { ...board.store.get(), codex: { model: 'gpt-6.3-astra', effort: 'max' } };
    let promptDuringCompensation = '';
    let codexDuringCompensation = null;
    const realSave = board.store.save;
    board.store.save = () => {
      promptDuringCompensation = board.promptText();
      codexDuringCompensation = board.store.get().codex;
      throw new Error('simulated prefs disk full');
    };
    await assert.rejects(
      () => board.savePrefs({ ...base, codex: { model: 'gpt-6.3-astra', effort: 'low' } }, { base }),
      (error) => error.status === 500 && error.code === 'PREFS_SAVE_FAILED',
    );
    board.store.save = realSave;
    // Rollback restores max (the value actually on disk before the save), not high (the stale prefs store).
    assert.equal(readCodexConfig({ homeDir: home }).effort, 'max');
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.3-astra');
    assert.equal(board.store.get().codex.effort, 'medium');
    // Readers during the failed commit saw the pre-save effective disk value (max), never the failed low.
    assert.match(promptDuringCompensation, /Codex: model="gpt-6\.3-astra" and reasoning_effort="max"/);
    assert.doesNotMatch(promptDuringCompensation, /Codex: model="gpt-6\.3-astra" and reasoning_effort="low"/);
    assert.deepEqual(codexDuringCompensation, { model: 'gpt-6.2-sol', effort: 'medium' });
    assert.match(board.promptText(), /Codex: model="gpt-6\.3-astra" and reasoning_effort="max"/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('prefs failure after creating a previously absent Codex config reports the un-restorable state explicitly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-board-noconfig-'));
  try {
    const board = createBoard({ homeDir: home, quotaService: quotaStub });
    const base = board.store.get();
    const realSave = board.store.save;
    board.store.save = () => { throw new Error('simulated prefs disk full'); };
    await assert.rejects(
      () => board.savePrefs({ ...base, codex: { model: 'gpt-6.2-sol', effort: 'medium' } }, { base }),
      (error) => error.status === 500 && error.code === 'CODEX_CONFIG_ROLLBACK_FAILED' && /no Codex config file existed/.test(error.message),
    );
    board.store.save = realSave;
    // The new file cannot be removed via the TOML updater; the error tells the truth rather than clobbering.
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.2-sol');
    assert.equal(board.store.get().codex.model, 'gpt-6.3-astra');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('baseline protocol rebases untouched providers, rejects stale edits, and respects Codex drift', async () => {
  const home = makeHome();
  try {
    const board = createBoard({ homeDir: home, quotaService: quotaStub });
    const base = defaultPrefs();
    base.codex = { model: 'gpt-6.2-sol', effort: 'medium' };
    assert.deepEqual(board.store.get(), base);

    // Another session changes agy; our client still holds the old baseline.
    board.store.save({ ...board.store.get(), agy: { model: 'gemini-4-neon', effort: 'high' } });
    let r = await board.savePrefs(
      { ...base, wb: { model: 'glm-5.4', effort: 'high' } },
      { base },
    );
    assert.equal(r.prefs.agy.model, 'gemini-4-neon', 'untouched agy must adopt the newer shared value');
    assert.equal(r.prefs.wb.model, 'glm-5.4');
    assert.equal(r.prefs.codex.model, 'gpt-6.2-sol');

    // A locally edited provider whose baseline moved is a conflict, not an overwrite.
    await assert.rejects(
      () => board.savePrefs(
        { ...base, agy: { model: 'gemini-4-carbon', effort: 'low' }, wb: { model: 'glm-5.4', effort: 'high' } },
        { base },
      ),
      (error) => error.status === 409 && error.code === 'PREFS_CONFLICT',
    );
    assert.equal(board.store.get().agy.model, 'gemini-4-neon');
    assert.equal(board.store.get().wb.model, 'glm-5.4');

    // External Codex edit after the page loaded: prompt follows actual disk, not stale prefs.
    const configPath = join(home, '.codex', 'config.toml');
    let configText = readFileSync(configPath, 'utf8');
    configText = configText.replace('model = "gpt-6.2-sol"', 'model = "gpt-6.3-astra"').replace('model_reasoning_effort = "medium"', 'model_reasoning_effort = "high"');
    writeFileSync(configPath, configText, 'utf8');
    assert.match(board.promptText(), /gpt-6\.3-astra/);
    assert.doesNotMatch(board.promptText(), /model="gpt-6\.2-sol"/);

    // Client did not touch Codex: saving wb must not overwrite disk; saved prefs adopt disk.
    const baseStale = {
      agy: { ...board.store.get().agy },
      codex: { model: 'gpt-6.2-sol', effort: 'medium' },
      wb: { ...board.store.get().wb },
    };
    r = await board.savePrefs(
      { ...baseStale, wb: { model: 'glm-5.4', effort: 'high' } },
      { base: baseStale },
    );
    assert.equal(r.prefs.codex.model, 'gpt-6.3-astra');
    assert.equal(r.prefs.codex.effort, 'high');
    assert.equal(r.codex.changed, false);
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.3-astra');
    assert.equal(readCodexConfig({ homeDir: home }).effort, 'high');

    // Client explicitly edits Codex against a baseline that no longer matches disk -> conflict.
    await assert.rejects(
      () => board.savePrefs(
        { ...r.prefs, codex: { model: 'gpt-6.2-astra', effort: 'low' } },
        { base: baseStale },
      ),
      (error) => error.status === 409 && error.code === 'CODEX_CONFIG_CONFLICT',
    );
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.3-astra');

    // With a current baseline, an intentional Codex change applies with backup and preservation.
    const currentPrefs = { ...r.prefs };
    const applied = await board.savePrefs(
      { ...currentPrefs, codex: { model: 'gpt-6.2-astra', effort: 'low' } },
      { base: currentPrefs },
    );
    assert.equal(applied.codex.changed, true);
    assert.equal(applied.codex.backupCreated, true);
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.2-astra');
    assert.equal(readCodexConfig({ homeDir: home }).effort, 'low');
    assert.match(readFileSync(configPath, 'utf8'), /model = "table-local-model"/);
    assert.equal(board.promptText().includes('model="gpt-6.2-astra" and reasoning_effort="low"'), true);

    // A prefs staging failure happens before any Codex write and leaves both sides old.
    const realSave = board.store.save;
    board.store.save = () => { throw new Error('simulated disk full'); };
    await assert.rejects(
      () => board.savePrefs(
        { ...board.store.get(), codex: { model: 'gpt-6.2-sol', effort: 'medium' } },
        { base: board.store.get() },
      ),
      (error) => error.status === 500 && error.code === 'PREFS_SAVE_FAILED',
    );
    board.store.save = realSave;
    assert.equal(readCodexConfig({ homeDir: home }).model, 'gpt-6.2-astra');
    assert.equal(readCodexConfig({ homeDir: home }).effort, 'low');
    assert.equal(board.store.get().codex.model, 'gpt-6.2-astra');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
