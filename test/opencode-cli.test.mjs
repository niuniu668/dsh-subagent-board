import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createOpencodeCatalog,
  makeDefaultRunner,
  mergeEnvCaseInsensitive,
  parseOpencodeModelsOutput,
  parseOpencodeModelsVerboseOutput,
  OPENCODE_PROVIDER_ID,
} from '../lib/opencode.js';

const VERBOSE_SAMPLE = [
  'opencode/big-pickle',
  '{',
  '  "id": "big-pickle",',
  '  "limit": { "context": 200000, "input": 160000, "output": 32000 },',
  '  "cost": { "input": 0, "output": 0 }',
  '}',
  'opencode/subq-savant-1.4-free',
  '{',
  '  "id": "subq-savant-1.4-free",',
  '  "limit": { "context": 4194304, "output": 4194304 }',
  '}',
  'opencode/broken-json-free',
  '{ "limit": { "context": 123,',
  'opencode-go/deepseek-v4.1-flash',
  '{ "limit": { "context": 999999, "output": 8192 } }',
].join('\n');

test('parseOpencodeModelsOutput: real-shape lines, duplicates, noise and ANSI are tolerated', () => {
  const text = [
    '\u001b[32mopencode/subq-savant-1.4-free\u001b[0m',
    'opencode/big-pickle',
    'opencode-go/deepseek-v4.1-flash',
    '',
    'Fetching available models...',
    'opencode/subq-savant-1.4-free',
    '  opencode/hy4-flash-free  ',
    'not a model line',
  ].join('\r\n');
  const parsed = parseOpencodeModelsOutput(text);
  assert.deepEqual(parsed.map((m) => m.id), [
    'opencode/subq-savant-1.4-free',
    'opencode/big-pickle',
    'opencode-go/deepseek-v4.1-flash',
    'opencode/hy4-flash-free',
  ]);
  assert.equal(parsed[0].provider, 'opencode');
  assert.equal(parsed[0].model, 'subq-savant-1.4-free');
  assert.equal(parsed[0].free, true);
  assert.equal(parsed[1].free, false);
  assert.equal(parsed[2].provider, 'opencode-go');
});

test('parseOpencodeModelsOutput: empty / garbage input yields no models', () => {
  for (const input of ['', '   ', 'banner only', Buffer.from('')]) {
    assert.deepEqual(parseOpencodeModelsOutput(input), []);
  }
  assert.equal(OPENCODE_PROVIDER_ID, 'opencode');
});

test('parseOpencodeModelsVerboseOutput: extracts limit.context/output and tolerates malformed JSON blocks', () => {
  const parsed = parseOpencodeModelsVerboseOutput(VERBOSE_SAMPLE);
  assert.deepEqual(parsed.map((m) => m.id), [
    'opencode/big-pickle',
    'opencode/subq-savant-1.4-free',
    'opencode/broken-json-free',
    'opencode-go/deepseek-v4.1-flash',
  ]);
  assert.equal(parsed[0].contextWindow, 200000);
  assert.equal(parsed[0].defaultMaxTokens, 32000);
  assert.equal(parsed[1].contextWindow, 4194304);
  assert.equal(parsed[1].defaultMaxTokens, 4194304);
  assert.equal(Object.hasOwn(parsed[2], 'contextWindow'), false, 'malformed block omits context fields');
  assert.equal(parsed[3].contextWindow, 999999);
  assert.equal(parsed[3].defaultMaxTokens, 8192);
});

test('parseOpencodeModelsVerboseOutput: invalid limit values and empty input are ignored', () => {
  const text = [
    'opencode/bad-limit-free',
    '{ "limit": { "context": 0, "output": -1, "input": 1024 } }',
    'opencode/string-limit-free',
    '{ "limit": { "context": "4194304", "output": null } }',
  ].join('\n');
  const parsed = parseOpencodeModelsVerboseOutput(text);
  assert.equal(parsed.length, 2);
  for (const entry of parsed) {
    assert.equal(Object.hasOwn(entry, 'contextWindow'), false);
    assert.equal(Object.hasOwn(entry, 'defaultMaxTokens'), false);
  }
  assert.deepEqual(parseOpencodeModelsVerboseOutput(''), []);
  assert.deepEqual(parseOpencodeModelsVerboseOutput(Buffer.from('banner only')), []);
});

function fakeRunner(script) {
  const calls = [];
  const runner = async (args, opts) => {
    calls.push({ args: [...args], opts });
    return script(args);
  };
  return { runner, calls };
}

test('createOpencodeCatalog: verbose first, cache hit, force refresh and invalidate', async () => {
  let version = 1;
  const { runner, calls } = fakeRunner((args) => ({
    stdout: version === 1
      ? 'opencode/big-pickle\nopencode/hy4-flash-free\n'
      : 'opencode/big-pickle\nopencode/hy4-flash-free\nopencode/new-model-free\n',
  }));
  const catalog = createOpencodeCatalog({ runOpencode: runner, cacheTtlMs: 1000, now: () => 1000 });
  const first = await catalog.getCatalog();
  assert.equal(first.source, 'cli');
  assert.deepEqual(first.models.map((m) => m.id), ['opencode/big-pickle', 'opencode/hy4-flash-free']);
  assert.deepEqual(calls[0].args, ['models', 'opencode', '--verbose'], 'verbose probe runs first');

  const cached = await catalog.getCatalog();
  assert.equal(cached.source, 'cache');
  assert.equal(calls.length, 1, 'cache hit must not spawn again');

  version = 2;
  const forced = await catalog.getCatalog({ force: true });
  assert.equal(forced.source, 'cli');
  assert.deepEqual(forced.models.map((m) => m.id), ['opencode/big-pickle', 'opencode/hy4-flash-free', 'opencode/new-model-free']);
  assert.deepEqual(calls[1].args, ['models', 'opencode', '--verbose', '--refresh'], 'force refreshes the CLI cache');

  catalog.invalidate();
  const afterInvalidate = await catalog.getCatalog();
  assert.equal(afterInvalidate.source, 'cli');
  assert.equal(calls.length, 3);
});

test('createOpencodeCatalog: verbose context metadata is preserved and falls back to plain models', async () => {
  const verbose = fakeRunner((args) => ({
    stdout: args.includes('--verbose')
      ? VERBOSE_SAMPLE
      : 'opencode/big-pickle\nopencode/subq-savant-1.4-free\n',
  }));
  const catVerbose = createOpencodeCatalog({ runOpencode: verbose.runner });
  const state = await catVerbose.getCatalog();
  assert.equal(state.source, 'cli');
  assert.deepEqual(state.models.map((m) => m.id), [
    'opencode/big-pickle',
    'opencode/subq-savant-1.4-free',
    'opencode/broken-json-free',
  ]);
  assert.equal(state.models[0].contextWindow, 200000);
  assert.equal(state.models[0].defaultMaxTokens, 32000);
  assert.equal(verbose.calls.length, 1, 'plain models is only a fallback');

  const plainOnly = fakeRunner((args) => {
    if (args.includes('--verbose')) throw new Error('unknown option --verbose');
    return { stdout: 'opencode/big-pickle\nopencode/hy4-flash-free\n' };
  });
  const catPlain = createOpencodeCatalog({ runOpencode: plainOnly.runner });
  const plainState = await catPlain.getCatalog();
  assert.equal(plainState.source, 'cli');
  assert.deepEqual(plainState.models.map((m) => m.id), ['opencode/big-pickle', 'opencode/hy4-flash-free']);
  assert.equal(Object.hasOwn(plainState.models[0], 'contextWindow'), false);
  assert.deepEqual(plainOnly.calls[1].args, ['models'], 'falls back to plain models list');
});

test('createOpencodeCatalog: only the ACP-served opencode route is listed by default, all routes when asked', async () => {
  const stdout = 'opencode/subq-savant-1.4-free\nopencode-go/deepseek-v4.1-flash\nopencode/big-pickle\n';
  const catalog = createOpencodeCatalog({ runOpencode: async () => ({ stdout }) });
  assert.deepEqual((await catalog.getCatalog()).models.map((m) => m.id), [
    'opencode/subq-savant-1.4-free',
    'opencode/big-pickle',
  ]);
  const allRoutes = createOpencodeCatalog({
    runOpencode: async () => ({ stdout }),
    providers: ['opencode', 'opencode-go'],
  });
  assert.equal((await allRoutes.getCatalog()).models.length, 3);
});

test('createOpencodeCatalog: TTL expiry refetches and failures keep the last good list', async () => {
  let clock = 0;
  let fail = false;
  const { runner, calls } = fakeRunner(() => {
    if (fail) throw new Error('boom: sk-secret1234567890');
    return { stdout: 'opencode/big-pickle\n' };
  });
  const catalog = createOpencodeCatalog({ runOpencode: runner, cacheTtlMs: 100, now: () => clock });
  assert.equal((await catalog.getCatalog()).models.length, 1);
  clock = 101;
  fail = true;
  const degraded = await catalog.getCatalog();
  assert.equal(degraded.source, 'fallback');
  assert.equal(degraded.models.length, 1, 'last good models survive a failure');
  assert.equal(degraded.error.includes('sk-secret'), false, 'errors are sanitized');
  assert.equal(calls.length, 3, 'verbose + plain fallback on the second attempt');
});

test('createOpencodeCatalog: first failure is a short error and concurrent calls share one run', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let runs = 0;
  const catalog = createOpencodeCatalog({
    runOpencode: async () => {
      runs++;
      await gate;
      throw new Error('cli unavailable');
    },
    now: () => 0,
  });
  const pending = [catalog.getCatalog(), catalog.getCatalog()];
  release();
  const settled = await Promise.all(pending);
  assert.equal(runs, 2, 'one verbose attempt plus one plain fallback, shared by both callers');
  for (const result of settled) {
    assert.deepEqual(result.models, []);
    assert.equal(result.updatedAt, null);
    assert.equal(result.error, 'cli unavailable');
  }
});

function fakeSpawn(records) {
  return (cmd, args, opts) => {
    records.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('opencode/big-pickle\n'));
      child.emit('close', 0);
    });
    return child;
  };
}

test('makeDefaultRunner: Windows .exe spawns directly; .cmd/.bat goes through cmd.exe with quoting', async () => {
  const exeCalls = [];
  const exeRunner = makeDefaultRunner({
    platform: 'win32',
    command: 'C:\\Program Files\\opencode\\opencode.exe',
    spawnImpl: fakeSpawn(exeCalls),
    env: { FOO: 'bar' },
  });
  assert.equal((await exeRunner(['models', 'opencode', '--verbose'])).stdout.trim(), 'opencode/big-pickle');
  assert.equal(exeCalls[0].cmd, 'C:\\Program Files\\opencode\\opencode.exe');
  assert.deepEqual(exeCalls[0].args, ['models', 'opencode', '--verbose']);
  assert.deepEqual(exeCalls[0].opts.env, { FOO: 'bar' });

  const cmdCalls = [];
  const cmdRunner = makeDefaultRunner({
    platform: 'win32',
    command: 'C:\\My Tools\\opencode.cmd',
    spawnImpl: fakeSpawn(cmdCalls),
  });
  await cmdRunner(['models', 'opencode', '--verbose']);
  assert.equal(cmdCalls[0].cmd, 'cmd.exe');
  assert.deepEqual(cmdCalls[0].args, [
    '/d', '/s', '/c', '"C:\\My Tools\\opencode.cmd" models opencode --verbose',
  ]);

  const batCalls = [];
  const batRunner = makeDefaultRunner({
    platform: 'win32',
    command: 'C:\\My Tools\\opencode.bat',
    spawnImpl: fakeSpawn(batCalls),
  });
  await batRunner(['models']);
  assert.equal(batCalls[0].cmd, 'cmd.exe');
  assert.match(batCalls[0].args[3], /^"C:\\My Tools\\opencode\.bat" models$/);

  // No `command` configured in settings.json falls back to the bare name,
  // which is a .cmd shim on Windows and must use the shell.
  const bareCalls = [];
  const bareRunner = makeDefaultRunner({
    platform: 'win32',
    command: 'opencode',
    spawnImpl: fakeSpawn(bareCalls),
  });
  await bareRunner(['models']);
  assert.equal(bareCalls[0].cmd, 'cmd.exe');
  assert.equal(bareCalls[0].args[3], 'opencode models');

  const unixCalls = [];
  const unixRunner = makeDefaultRunner({ platform: 'linux', command: 'opencode', spawnImpl: fakeSpawn(unixCalls) });
  await unixRunner(['models']);
  assert.equal(unixCalls[0].cmd, 'opencode');
  assert.deepEqual(unixCalls[0].args, ['models']);
});

test('makeDefaultRunner: function-valued command/env are re-read on every call', async () => {
  const calls = [];
  let command = 'C:\\Tools\\one.exe';
  let env = { FOO: 'one' };
  const runner = makeDefaultRunner({
    platform: 'win32',
    command: () => command,
    env: () => env,
    spawnImpl: fakeSpawn(calls),
  });
  await runner(['models']);
  assert.equal(calls[0].cmd, 'C:\\Tools\\one.exe');
  assert.deepEqual(calls[0].opts.env, { FOO: 'one' });

  command = 'C:\\Tools\\two.exe';
  env = { FOO: 'two' };
  await runner(['models']);
  assert.equal(calls[1].cmd, 'C:\\Tools\\two.exe');
  assert.deepEqual(calls[1].opts.env, { FOO: 'two' });
});

test('mergeEnvCaseInsensitive: Windows drops the shadowed spelling, other platforms keep both', () => {
  const base = { Path: 'x', HTTP_PROXY: 'http://old', KEEP: 'k' };
  const extra = { http_proxy: 'http://new' };
  assert.deepEqual(mergeEnvCaseInsensitive(base, extra, 'win32'), {
    Path: 'x', KEEP: 'k', http_proxy: 'http://new',
  });
  assert.deepEqual(mergeEnvCaseInsensitive(base, extra, 'linux'), {
    Path: 'x', HTTP_PROXY: 'http://old', KEEP: 'k', http_proxy: 'http://new',
  });
  assert.deepEqual(mergeEnvCaseInsensitive(undefined, undefined, 'win32'), {});
});
