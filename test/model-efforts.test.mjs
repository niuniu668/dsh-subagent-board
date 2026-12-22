import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CATALOG,
  defaultEffortForModel,
  defaultPrefs,
  effortsForModel,
  publicCatalog,
} from '../lib/catalog.js';
import { createPrefsStore, normalizePrefs, PrefsValidationError } from '../lib/prefs.js';
import { createBoard } from '../index.js';

function tempHome(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-board-model-efforts-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

const quotaStub = {
  async getSnapshot() { return { updatedAt: null, items: [] }; },
  async refresh() { return { updatedAt: null, items: [] }; },
};

function makeLiveCatalog() {
  const cat = publicCatalog();
  const hy = cat.providers.wb.models.find((m) => m.id === 'hy4flash');
  hy.efforts = ['high'];
  hy.defaultEffort = 'high';
  return cat;
}

test('1) static CATALOG and publicCatalog do not hardcode hy4flash model-level efforts; helpers support dynamic model efforts', () => {
  const wbModels = CATALOG.providers.wb.models;
  assert.equal(wbModels.length, 17);

  for (const m of wbModels) {
    assert.equal(m.efforts, undefined);
    assert.equal(m.defaultEffort, undefined);
    assert.deepEqual(Array.from(effortsForModel('wb', m.id)), ['low', 'high', 'max']);
    assert.equal(defaultEffortForModel('wb', m.id), 'low');
  }
  assert.deepEqual(Array.from(CATALOG.providers.wb.efforts), ['low', 'high', 'max']);
  assert.deepEqual(CATALOG.providers.wb.defaultPrefs, { model: 'deepseek-v4.1-flash', effort: 'low' });

  const live = makeLiveCatalog();
  const liveHy = live.providers.wb.models.find((m) => m.id === 'hy4flash');
  assert.deepEqual(liveHy.efforts, ['high']);
  assert.equal(liveHy.defaultEffort, 'high');
  assert.deepEqual(effortsForModel('wb', 'hy4flash', live), ['high']);
  assert.equal(defaultEffortForModel('wb', 'hy4flash', live), 'high');
  assert.deepEqual(effortsForModel('wb', 'deepseek-v4.1-flash', live), ['low', 'high', 'max']);
  assert.equal(defaultEffortForModel('wb', 'deepseek-v4.1-flash', live), 'low');
});

test('2) normalizePrefs with live catalog accepts hy4flash/high, rejects hy4flash/max and hy4flash/low with readable wb.effort errors, keeps other wb models working', () => {
  const live = makeLiveCatalog();
  const valid = normalizePrefs({ wb: { model: 'hy4flash', effort: 'high' } }, live);
  assert.deepEqual(valid.wb, { model: 'hy4flash', effort: 'high' });

  for (const badEffort of ['max', 'low', 'medium', 'xhigh', '']) {
    assert.throws(
      () => normalizePrefs({ wb: { model: 'hy4flash', effort: badEffort } }, live),
      (err) => err instanceof PrefsValidationError && err.message.includes('wb.effort')
    );
  }

  // Other wb models keep provider-level efforts
  assert.deepEqual(
    normalizePrefs({ wb: { model: 'deepseek-v4.1-flash', effort: 'low' } }, live).wb,
    { model: 'deepseek-v4.1-flash', effort: 'low' }
  );
  assert.deepEqual(
    normalizePrefs({ wb: { model: 'glm-5.4', effort: 'max' } }, live).wb,
    { model: 'glm-5.4', effort: 'max' }
  );
});

test('3) normalizePrefs with live catalog defaults effort to high when model=hy4flash and effort is omitted', () => {
  const live = makeLiveCatalog();
  const result = normalizePrefs({ wb: { model: 'hy4flash' } }, live);
  assert.deepEqual(result.wb, { model: 'hy4flash', effort: 'high' });

  // Omitted effort for other wb models still falls back to provider default 'low'
  const otherResult = normalizePrefs({ wb: { model: 'hy4std' } }, live);
  assert.deepEqual(otherResult.wb, { model: 'hy4std', effort: 'low' });
});

test('4) store.load with live catalog migrates stored wb hy4flash/max or low to high while preserving agy/codex and leaving valid/missing entries intact', (t) => {
  const homeDir = tempHome(t);
  const live = makeLiveCatalog();
  const store = createPrefsStore({ homeDir, catalog: live });
  fs.mkdirSync(path.dirname(store.filePath), { recursive: true });

  // Non-default agy & codex + legacy wb hy4flash/max
  fs.writeFileSync(
    store.filePath,
    JSON.stringify({
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      codex: { model: 'gpt-6.2-sol', effort: 'medium' },
      wb: { model: 'hy4flash', effort: 'max' },
    }),
    'utf8'
  );

  const loaded = store.load();
  assert.deepEqual(loaded, {
    agy: { model: 'gemini-4-neon', effort: 'xhigh' },
    codex: { model: 'gpt-6.2-sol', effort: 'medium' },
    wb: { model: 'hy4flash', effort: 'high' },
    opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
  });
  assert.deepEqual(store.get(), loaded);
  const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
  assert.deepEqual(onDisk, loaded);

  // Also handles stored hy4flash/low
  fs.writeFileSync(
    store.filePath,
    JSON.stringify({
      agy: { model: 'claude-opus-5-5', effort: 'max' },
      codex: { model: 'gpt-6.3-astra', effort: 'low' },
      wb: { model: 'hy4flash', effort: 'low' },
    }),
    'utf8'
  );
  const loadedLow = store.load();
  assert.equal(loadedLow.wb.effort, 'high');
  assert.deepEqual(loadedLow.agy, { model: 'claude-opus-5-5', effort: 'max' });
  assert.deepEqual(loadedLow.codex, { model: 'gpt-6.3-astra', effort: 'low' });

  // Missing wb.effort with hy4flash resolves to high without error
  const missingEffortRaw = JSON.stringify({
    agy: { model: 'gemini-4-carbon', effort: 'low' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'hy4flash' },
  });
  fs.writeFileSync(store.filePath, missingEffortRaw, 'utf8');
  const loadedMissing = store.load();
  assert.deepEqual(loadedMissing.wb, { model: 'hy4flash', effort: 'high' });
  assert.deepEqual(loadedMissing.agy, { model: 'gemini-4-carbon', effort: 'low' });

  // Valid effort on another wb model is never altered
  const otherModelRaw = JSON.stringify({
    agy: { model: 'gemini-4-neon', effort: 'low' },
    codex: { model: 'gpt-6.3-astra', effort: 'max' },
    wb: { model: 'glm-5.4', effort: 'max' },
  });
  fs.writeFileSync(store.filePath, otherModelRaw, 'utf8');
  const loadedOther = store.load();
  assert.deepEqual(loadedOther.wb, { model: 'glm-5.4', effort: 'max' });

  // Unrecoverable invalid model or invalid effort on unrestricted model still falls back to default without rewriting
  const badOtherRaw = JSON.stringify({
    agy: { model: 'gemini-4-neon', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'glm-5.4', effort: 'bogus' },
  });
  fs.writeFileSync(store.filePath, badOtherRaw, 'utf8');
  assert.deepEqual(store.load(), defaultPrefs(live));
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), badOtherRaw);
});

test('5) real-shape user fixture (agy=gemini-4-hydrogen/high, codex=gpt-6.3-astra/high, wb=hy4flash/max) migrates cleanly in store and board with injected discover', async (t) => {
  const homeDir = tempHome(t);
  const prefsPath = path.join(homeDir, '.dsh', 'subagent-board', 'prefs.json');
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(
    prefsPath,
    JSON.stringify(
      {
        agy: { model: 'gemini-4-hydrogen', effort: 'high' },
        codex: { model: 'gpt-6.3-astra', effort: 'high' },
        wb: { model: 'hy4flash', effort: 'max' },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  const board = createBoard({
    homeDir,
    quotaService: quotaStub,
    discoverCatalog: async () => makeLiveCatalog(),
  });
  const state = await board.getState();

  assert.deepEqual(state.prefs, {
    agy: { model: 'gemini-4-hydrogen', effort: 'high' },
    codex: { model: 'gpt-6.3-astra', effort: 'high' },
    wb: { model: 'hy4flash', effort: 'high' },
    opencode: { model: 'opencode/subq-savant-1.4-free', effort: 'default' },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsPath, 'utf8')), state.prefs);
  assert.match(board.promptText(), /model="hy4flash" and reasoning_effort="high"/);

  // Strict validation on save still rejects hy4flash + max
  await assert.rejects(
    () =>
      board.savePrefs({
        agy: { model: 'gemini-4-hydrogen', effort: 'high' },
        codex: { model: 'gpt-6.3-astra', effort: 'high' },
        wb: { model: 'hy4flash', effort: 'max' },
      }),
    (err) => err instanceof PrefsValidationError && err.message.includes('wb.effort')
  );
});
