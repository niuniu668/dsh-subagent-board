import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPrefs, publicCatalog } from '../lib/catalog.js';
import { createPrefsStore, normalizePrefs, PrefsValidationError } from '../lib/prefs.js';
import { readCodexConfig, updateCodexConfig } from '../lib/codex-config.js';

function tempHome(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-board-prefs-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

function fixture(t, contents) {
  const homeDir = tempHome(t);
  const dir = path.join(homeDir, '.codex');
  const file = path.join(dir, 'config.toml');
  if (contents !== undefined) {
    fs.mkdirSync(dir);
    fs.writeFileSync(file, contents);
  }
  return {
    dir, file,
    read: () => readCodexConfig({ homeDir }),
    update: (options = {}) => updateCodexConfig({ model: 'new-1.2_a', effort: 'high', ...options, homeDir }),
    contents: () => fs.readFileSync(file, 'utf8'),
  };
}

test('normalization fills missing fields, discards extras and returns independent objects', () => {
  const expected = defaultPrefs();
  const input = { agy: { effort: 'max', other: true }, wb: { model: 'hy4std' }, other: {} };
  expected.agy.effort = 'max';
  expected.wb.model = 'hy4std';
  const result = normalizePrefs(input);
  assert.deepEqual(result, expected);
  result.codex.effort = 'minimal';
  result.agy.effort = 'low';
  assert.deepEqual(normalizePrefs(input), expected);
  assert.deepEqual(normalizePrefs({}), defaultPrefs());
});

test('only known own properties can contribute to prefs', () => {
  const input = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{}},"wb":{"__proto__":{"effort":"max"},"toString":1}}');
  assert.deepEqual(normalizePrefs(input), defaultPrefs());
  assert.equal(Object.prototype.polluted, undefined);
  const inherited = Object.create({ codex: { effort: 'max' } });
  inherited.agy = Object.create({ model: 'unknown' });
  assert.deepEqual(normalizePrefs(inherited), defaultPrefs());
  assert.deepEqual(normalizePrefs(Object.create(null)), defaultPrefs());
});

test('invalid objects, model IDs, effort levels and field types raise readable validation errors', () => {
  for (const input of [undefined, null, false, [], 'text', 42]) {
    assert.throws(() => normalizePrefs(input), PrefsValidationError);
  }
  for (const [input, field] of [
    [{ agy: null }, 'agy'], [{ agy: [] }, 'agy'], [{ wb: false }, 'wb'],
    [{ codex: { model: 10 } }, 'codex.model'], [{ agy: { model: 'hy4std' } }, 'agy.model'],
    [{ wb: { effort: 'medium' } }, 'wb.effort'], [{ agy: { effort: undefined } }, 'agy.effort'],
    [{ agy: { effort: ['high'] } }, 'agy.effort'], [{ wb: { model: '__proto__' } }, 'wb.model'],
    [{ codex: { effort: null } }, 'codex.effort'], [{ codex: { model: '' } }, 'codex.model'],
  ]) {
    assert.throws(() => normalizePrefs(input), error =>
      error instanceof PrefsValidationError && error.message.includes(field));
  }
});

test('store uses injected catalog defaults and validations', t => {
  const catalog = publicCatalog();
  catalog.providers.wb.models = [{ id: 'custom' }];
  catalog.providers.wb.defaultPrefs.model = 'custom';
  const store = createPrefsStore({ homeDir: tempHome(t), catalog });
  assert.equal(store.get().wb.model, 'custom');
  assert.throws(() => store.save(defaultPrefs()), PrefsValidationError);
  assert.equal(store.save({}).wb.model, 'custom');
});

test('missing, malformed and invalid prefs fall back without rewriting the source', t => {
  const homeDir = tempHome(t);
  const store = createPrefsStore({ homeDir });
  assert.equal(store.filePath, path.join(homeDir, '.dsh', 'subagent-board', 'prefs.json'));
  assert.deepEqual(store.get(), defaultPrefs());
  assert.deepEqual(fs.readdirSync(homeDir), []);
  fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
  for (const data of ['{broken', 'null', '{"agy":{"effort":"low"},"codex":{"model":"bad"}}']) {
    fs.writeFileSync(store.filePath, data);
    assert.deepEqual(store.load(), defaultPrefs());
    assert.equal(fs.readFileSync(store.filePath, 'utf8'), data);
  }
});

test('save round-trips normalized UTF-8 JSON and does not expose the cache', t => {
  const homeDir = tempHome(t);
  const store = createPrefsStore({ homeDir });
  const expected = defaultPrefs();
  expected.codex.effort = 'xhigh';
  const saved = store.save({ codex: { effort: 'xhigh', extra: 42 }, unknown: 123 });
  assert.deepEqual(saved, expected);
  assert.deepEqual(fs.readFileSync(store.filePath), Buffer.from(JSON.stringify(expected, null, 2) + '\n'));
  assert.deepEqual(createPrefsStore({ homeDir }).get(), expected);
  saved.codex.effort = 'max';
  store.get().codex.effort = 'low';
  fs.writeFileSync(store.filePath, '{}');
  assert.deepEqual(store.get(), expected);
  assert.deepEqual(store.load(), defaultPrefs());
  assert.deepEqual(store.get(), defaultPrefs());
});

test('validation or rename failure leaves the previous file and cache intact, without temp files', t => {
  const homeDir = tempHome(t);
  const initial = createPrefsStore({ homeDir }).save({ agy: { effort: 'low' } });
  const store = createPrefsStore({ homeDir, fs: { ...fs, renameSync(from, to) {
    assert.equal(path.dirname(from), path.dirname(to));
    assert.notEqual(from, to);
    throw new Error('rename failed');
  } } });
  assert.deepEqual(store.get(), initial);
  assert.throws(() => store.save({ agy: { model: 'invalid' } }), PrefsValidationError);
  assert.throws(() => store.save({}), /rename failed/);
  assert.deepEqual(store.get(), initial);
  assert.deepEqual(createPrefsStore({ homeDir }).load(), initial);
  assert.deepEqual(fs.readdirSync(path.dirname(store.filePath)), ['prefs.json']);
});

test('missing Codex config reads as absent and is created without a backup', async t => {
  const config = fixture(t);
  assert.deepEqual(config.read(), { path: config.file, exists: false, model: null, effort: null });
  assert.equal(fs.existsSync(config.dir), false);
  assert.deepEqual(await config.update(), {
    path: config.file, backupPath: null, changed: true, model: 'new-1.2_a', effort: 'high',
  });
  assert.equal(config.contents(), 'model = "new-1.2_a"\nmodel_reasoning_effort = "high"\n');
  assert.deepEqual(fs.readdirSync(config.dir), ['config.toml']);
});

test('only root string values change, preserving BOM, CRLF, spacing, comments and tables byte for byte', async t => {
  const original = [
    '\uFEFF# 配置 🎯', '# model = "comment"', '  model\t= "old"  # keep "old"',
    'model_provider = "custom"', "model_reasoning_effort='low'\t# effort", '',
    ' [profiles.dev] # [another]', 'model = "nested"', 'model_reasoning_effort = "max"',
    '[[servers]]', 'model = "another"', '# no trailing newline',
  ].join('\r\n');
  const config = fixture(t, original);
  assert.deepEqual(config.read(), { path: config.file, exists: true, model: 'old', effort: 'low' });
  const result = await config.update();
  assert.equal(result.changed, true);
  assert.deepEqual(fs.readFileSync(result.backupPath), Buffer.from(original));
  const expected = original.replace('= "old"', '= "new-1.2_a"').replace("='low'", '="high"');
  assert.deepEqual(fs.readFileSync(config.file), Buffer.from(expected));
  assert.deepEqual(config.read(), { path: config.file, exists: true, model: 'new-1.2_a', effort: 'high' });
});

test('missing root keys go before the first array table, ignoring table-local keys', async t => {
  const tables = '\t[[items]]\r\nmodel = "nested"\r\n[other]\r\nmodel_reasoning_effort = "low"';
  const config = fixture(t, '\uFEFF' + tables);
  assert.deepEqual(config.read(), { path: config.file, exists: true, model: null, effort: null });
  await config.update();
  assert.equal(config.contents(), '\uFEFFmodel = "new-1.2_a"\r\nmodel_reasoning_effort = "high"\r\n' + tables);
});

test('one missing key is inserted before the first table or appended after an unterminated line', async t => {
  const config = fixture(t, "model = 'new-1.2_a'\n# note\n[profile]\nmodel_reasoning_effort = 'low'\n");
  await config.update();
  assert.equal(config.contents(), "model = 'new-1.2_a'\n# note\nmodel_reasoning_effort = \"high\"\n[profile]\nmodel_reasoning_effort = 'low'\n");
  const tail = fixture(t, 'model_reasoning_effort = "low"\r\n# end');
  await tail.update();
  assert.equal(tail.contents(), 'model_reasoning_effort = "high"\r\n# end\r\nmodel = "new-1.2_a"\r\n');
});

test('multiline strings, comments, arrays and inline tables cannot impersonate root fields', async t => {
  const prefix = [
    'instructions = """', '[fake]', 'model = "fake"', '"""',
    "literal = '''", "model_reasoning_effort = 'fake'", "'''",
    'items = [ # ]', '  ["#]", "["],', '  { model = "nested" },', ']', '',
  ].join('\n');
  const config = fixture(t, prefix + '"model" = "old"\n[real]\nmodel = "nested"\n');
  assert.equal(config.read().model, 'old');
  assert.equal(config.read().effort, null);
  await config.update();
  assert.equal(config.contents(), prefix + '"model" = "new-1.2_a"\nmodel_reasoning_effort = "high"\n[real]\nmodel = "nested"\n');
});

test('semantically equal values skip both write and backup, including escaped basic strings', async t => {
  const original = "model='new-1.2_a'\nmodel_reasoning_effort = \"h\\u0069gh\" # keep";
  const config = fixture(t, original);
  fs.utimesSync(config.file, new Date(2000, 0, 1), new Date(2000, 0, 1));
  const before = fs.statSync(config.file).mtimeMs;
  assert.deepEqual(await config.update(), {
    path: config.file, backupPath: null, changed: false, model: 'new-1.2_a', effort: 'high',
  });
  assert.equal(fs.statSync(config.file).mtimeMs, before);
  assert.equal(config.contents(), original);
  assert.deepEqual(fs.readdirSync(config.dir), ['config.toml']);
});

test('queued changes in the same millisecond back up each previous version separately', async t => {
  const original = '# original\n';
  const config = fixture(t, original);
  const now = new Date(2026, 0, 2, 3, 4, 5, 6);
  const [first, second, last] = await Promise.all([
    config.update({ now }), config.update({ now, effort: 'low' }), config.update({ now, effort: 'low' }),
  ]);
  assert.equal(first.backupPath, config.file + '.bak-before-subagent-board-20260102-030405-006');
  assert.equal(second.backupPath, config.file + '.bak-before-subagent-board-20260102-030405-007');
  assert.equal(fs.readFileSync(first.backupPath, 'utf8'), original);
  assert.equal(fs.readFileSync(second.backupPath, 'utf8'), original + 'model = "new-1.2_a"\nmodel_reasoning_effort = "high"\n');
  assert.equal(last.changed, false);
  assert.equal(config.read().effort, 'low');
  assert.equal(fs.readdirSync(config.dir).length, 3);
});

test('queued saves capture each request even when the caller reuses options', async t => {
  const homeDir = tempHome(t);
  const options = { homeDir, model: 'first', effort: 'low' };
  const first = updateCodexConfig(options);
  options.model = 'second';
  const second = updateCodexConfig(options);
  assert.equal((await first).model, 'first');
  assert.equal(fs.readFileSync((await second).backupPath, 'utf8'), 'model = "first"\nmodel_reasoning_effort = "low"\n');
  assert.equal(readCodexConfig({ homeDir }).model, 'second');
});

test('invalid Codex inputs fail before filesystem changes and leave the queue usable', async t => {
  const config = fixture(t);
  for (const value of ['', 'a/b', 'x\n', 'x" #', 'a b', null, 123, ['high']]) {
    await assert.rejects(config.update({ model: value }), /Invalid Codex model/);
    await assert.rejects(config.update({ effort: value }), /Invalid Codex effort/);
  }
  assert.equal(fs.existsSync(config.dir), false);
  assert.equal((await config.update()).changed, true);
});

test('ambiguous or non-UTF-8 config is left untouched', async t => {
  for (const original of ['model = 1', 'model = "a"\nmodel = "b"', 'note = """unclosed', Buffer.from([0xff])]) {
    const config = fixture(t, original);
    await assert.rejects(config.update(), /Cannot safely edit/);
    assert.deepEqual(fs.readFileSync(config.file), Buffer.from(original));
    assert.deepEqual(fs.readdirSync(config.dir), ['config.toml']);
  }
});
