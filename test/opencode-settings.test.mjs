import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readOpencodeSettings,
  updateOpencodeSettings,
  OpencodeSettingsConflictError,
} from '../lib/opencode-settings.js';

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'subagent-board-oc-settings-'));
  mkdirSync(join(home, '.dsh', 'opencode-acp'), { recursive: true });
  return home;
}

function settingsFile(home) {
  return join(home, '.dsh', 'opencode-acp', 'settings.json');
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

const SAMPLE = {
  model: 'opencode/subq-savant-1.4-free',
  smallModel: 'opencode/hy4-flash-free',
  permission: 'allow',
  cwdMode: 'fixed',
  cwdFixed: 'D:\\work',
  command: 'C:\\Custom\\opencode.exe',
  args: ['acp', '--verbose'],
  env: { HTTP_PROXY: 'http://127.0.0.1:7890', OPENCODE_CONFIG_CONTENT: '{"autoupdate":false}' },
  graceMs: 9000,
  customFutureField: { keep: true },
};

test('readOpencodeSettings: missing file reports exists:false without creating anything', (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const res = readOpencodeSettings({ homeDir: home });
  assert.equal(res.exists, false);
  assert.equal(res.model, null);
  assert.equal(res.error, null);
  assert.equal(res.path, settingsFile(home));
  assert.equal(existsSync(res.path), false);
});

test('readOpencodeSettings: normal JSON object exposes model, command and env', (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  writeFileSync(settingsFile(home), JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8');
  const res = readOpencodeSettings({ homeDir: home });
  assert.equal(res.exists, true);
  assert.equal(res.error, null);
  assert.equal(res.model, 'opencode/subq-savant-1.4-free');
  assert.equal(res.command, 'C:\\Custom\\opencode.exe');
  assert.deepEqual(res.env, SAMPLE.env);
});

test('readOpencodeSettings: corrupt JSON, non-object roots and invalid UTF-8 yield a readable error', (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  for (const bytes of [
    Buffer.from('{ not json'),
    Buffer.from('[]'),
    Buffer.from('null'),
    Buffer.from('"string"'),
    Buffer.from([0xff, 0xfe, 0x00, 0x01]),
  ]) {
    writeFileSync(settingsFile(home), bytes);
    const res = readOpencodeSettings({ homeDir: home });
    assert.equal(res.exists, true);
    assert.equal(res.model, null);
    assert.match(res.error, /Cannot safely read OpenCode settings\.json/);
  }
});

test('updateOpencodeSettings: updates only model, preserves every other and unknown field, creates backup', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const file = settingsFile(home);
  writeFileSync(file, JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8');
  const now = new Date('2026-12-22T10:20:30.456Z');

  const result = await updateOpencodeSettings({
    homeDir: home,
    model: 'opencode/big-pickle',
    expected: { model: SAMPLE.model },
    now,
  });
  assert.equal(result.changed, true);
  assert.equal(result.model, 'opencode/big-pickle');
  assert.match(result.backupPath, /settings\.json\.bak-before-subagent-board-\d{8}-\d{6}-456$/);
  assert.equal(existsSync(result.backupPath), true);
  assert.deepEqual(JSON.parse(readFileSync(result.backupPath, 'utf8')), SAMPLE);

  const updated = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(updated.model, 'opencode/big-pickle');
  assert.deepEqual(
    Object.fromEntries(Object.entries(updated).filter(([k]) => k !== 'model')),
    Object.fromEntries(Object.entries(SAMPLE).filter(([k]) => k !== 'model')),
  );

  // Repeating the same model is a no-op with no extra backup or rewrite.
  const again = await updateOpencodeSettings({ homeDir: home, model: 'opencode/big-pickle', expected: { model: 'opencode/big-pickle' } });
  assert.equal(again.changed, false);
  assert.equal(again.backupPath, null);
  const backups = readdirSync(join(home, '.dsh', 'opencode-acp'))
    .filter((n) => n.startsWith('settings.json.bak-before-subagent-board-'));
  assert.equal(backups.length, 1);
});

test('updateOpencodeSettings: missing file writes minimal default skeleton without hardcoding a command', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const result = await updateOpencodeSettings({ homeDir: home, model: 'opencode/hy4-flash-free' });
  assert.equal(result.changed, true);
  assert.equal(result.backupPath, null);
  const written = JSON.parse(readFileSync(settingsFile(home), 'utf8'));
  assert.equal(written.model, 'opencode/hy4-flash-free');
  assert.equal(written.permission, 'allow');
  assert.equal(written.cwdMode, 'inherit');
  assert.deepEqual(written.args, ['acp']);
  assert.deepEqual(written.env, {});
  assert.equal(written.graceMs, 6000);
  assert.equal(Object.hasOwn(written, 'command'), false, 'defaultCommand is owned by dsh-opencode-acp');
});

test('updateOpencodeSettings: rejects invalid models and refuses to overwrite corrupt settings', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  for (const model of ['', ' ', 'opencode/with space', 'opencode/nl\n', 42, null]) {
    assert.throws(() => updateOpencodeSettings({ homeDir: home, model }), TypeError);
  }
  const file = settingsFile(home);
  const broken = '{ corrupted';
  writeFileSync(file, broken, 'utf8');
  await assert.rejects(
    () => updateOpencodeSettings({ homeDir: home, model: 'opencode/big-pickle' }),
    (error) => error.code === 'OPENCODE_SETTINGS_UNREADABLE',
  );
  assert.equal(readFileSync(file, 'utf8'), broken, 'corrupt settings must never be silently overwritten');
});

test('updateOpencodeSettings: expected.model mismatch returns a conflict error', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  writeFileSync(settingsFile(home), JSON.stringify(SAMPLE), 'utf8');
  await assert.rejects(
    () => updateOpencodeSettings({
      homeDir: home,
      model: 'opencode/big-pickle',
      expected: { model: 'opencode/deepseek-v4.1-flash-free' },
    }),
    (error) => error instanceof OpencodeSettingsConflictError && error.code === 'OPENCODE_SETTINGS_CONFLICT',
  );
  assert.equal(JSON.parse(readFileSync(settingsFile(home), 'utf8')).model, SAMPLE.model);
});

test('updateOpencodeSettings: _beforeRename non-model external edit retries and preserves both changes', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const file = settingsFile(home);
  writeFileSync(file, JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8');
  let injected = false;
  const result = await updateOpencodeSettings({
    homeDir: home,
    model: 'opencode/big-pickle',
    expected: { model: SAMPLE.model },
    _beforeRename: async ({ path }) => {
      if (!injected) {
        injected = true;
        const disk = JSON.parse(readFileSync(path, 'utf8'));
        disk.graceMs = 12345;
        disk.externalNote = 'added by another writer';
        writeFileSync(path, JSON.stringify(disk, null, 2) + '\n', 'utf8');
      }
    },
  });
  assert.equal(result.changed, true);
  const final = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(final.model, 'opencode/big-pickle');
  assert.equal(final.graceMs, 12345);
  assert.equal(final.externalNote, 'added by another writer');
  const backups = readdirSync(join(home, '.dsh', 'opencode-acp'))
    .filter((n) => n.startsWith('settings.json.bak-before-subagent-board-'));
  assert.equal(backups.length, 1, 'discarded attempt backup must be removed');
});

test('updateOpencodeSettings: _beforeRename external model change raises conflict and keeps the external value', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const file = settingsFile(home);
  writeFileSync(file, JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8');
  let injected = false;
  await assert.rejects(
    () => updateOpencodeSettings({
      homeDir: home,
      model: 'opencode/big-pickle',
      expected: { model: SAMPLE.model },
      _beforeRename: async ({ path }) => {
        if (!injected) {
          injected = true;
          const disk = JSON.parse(readFileSync(path, 'utf8'));
          disk.model = 'opencode/mimo-v2.6-flash-free';
          writeFileSync(path, JSON.stringify(disk, null, 2) + '\n', 'utf8');
        }
      },
    }),
    (error) => error.code === 'OPENCODE_SETTINGS_CONFLICT',
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'opencode/mimo-v2.6-flash-free');
  const backups = readdirSync(join(home, '.dsh', 'opencode-acp'))
    .filter((n) => n.startsWith('settings.json.bak-before-subagent-board-'));
  assert.equal(backups.length, 0, 'discarded attempt backup must be removed');
});

test('updateOpencodeSettings: serialized queue preserves distinct saves and releases after a failure', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const file = settingsFile(home);
  writeFileSync(file, JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8');
  const results = await Promise.all([
    updateOpencodeSettings({ homeDir: home, model: 'opencode/big-pickle', expected: { model: SAMPLE.model } }),
    updateOpencodeSettings({ homeDir: home, model: 'opencode/mimo-v2.6-flash-free' }),
  ]);
  assert.equal(results[0].changed, true);
  assert.equal(results[1].changed, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'opencode/mimo-v2.6-flash-free');
  assert.equal(readOpencodeSettings({ homeDir: home }).model, 'opencode/mimo-v2.6-flash-free');

  assert.throws(() => updateOpencodeSettings({ homeDir: home, model: 'bad model' }), TypeError);
  const afterFailure = await updateOpencodeSettings({ homeDir: home, model: 'opencode/iceman-free' });
  assert.equal(afterFailure.changed, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'opencode/iceman-free');
});

test('opencode settings: a UTF-8 BOM is readable and the next update rewrites without a BOM', async (t) => {
  const home = makeHome();
  t.after(() => cleanup(home));
  const file = settingsFile(home);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  writeFileSync(file, Buffer.concat([bom, Buffer.from(JSON.stringify(SAMPLE, null, 2) + '\n', 'utf8')]));

  const read = readOpencodeSettings({ homeDir: home });
  assert.equal(read.error, null);
  assert.equal(read.model, SAMPLE.model);

  const res = await updateOpencodeSettings({ homeDir: home, model: 'opencode/big-pickle' });
  assert.equal(res.changed, true);
  const bytes = readFileSync(file);
  assert.notDeepEqual(Array.from(bytes.subarray(0, 3)), [0xef, 0xbb, 0xbf], 'updated file must not keep a BOM');
  const parsed = JSON.parse(bytes.toString('utf8'));
  assert.equal(parsed.model, 'opencode/big-pickle');
  assert.equal(parsed.command, SAMPLE.command);
  assert.deepEqual(parsed.customFutureField, { keep: true });
  assert.deepEqual(readOpencodeSettings({ homeDir: home }).env, SAMPLE.env);
});

test('opencode settings: DSH_HOME overrides the default ~/.dsh location only for default-home calls', (t) => {
  const previous = process.env.DSH_HOME;
  const home = makeHome();
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    cleanup(home);
  });
  process.env.DSH_HOME = join(home, '.dsh');
  writeFileSync(join(home, '.dsh', 'opencode-acp', 'settings.json'), JSON.stringify(SAMPLE), 'utf8');
  const viaEnv = readOpencodeSettings();
  assert.equal(viaEnv.path, join(home, '.dsh', 'opencode-acp', 'settings.json'));
  assert.equal(viaEnv.model, SAMPLE.model);
  // An explicit isolated homeDir keeps its own .dsh path.
  const other = makeHome();
  t.after(() => cleanup(other));
  writeFileSync(join(other, '.dsh', 'opencode-acp', 'settings.json'), JSON.stringify({ model: 'opencode/other-free' }), 'utf8');
  assert.equal(readOpencodeSettings({ homeDir: other }).model, 'opencode/other-free');
});
