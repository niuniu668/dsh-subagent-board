import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, BOARD_ROUTE_PREFIX, resolveCodexEnv } from '../index.js';

function makeTempDir(t, prefix = 'subagent-board-cfg-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeServer(t, ctx) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ctx.routes.find((r) => r.path === pathname);
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }
    Promise.resolve(route.handler(req, res));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        ctx.disposers.forEach((d) => d());
        server.closeAllConnections?.();
        server.close();
      });
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function createFakeCodexSpawn() {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    const Listeners = () => new Map();
    const child = {
      pid: 43210,
      killed: false,
      stdinListeners: Listeners(),
      stdoutListeners: Listeners(),
      stderrListeners: Listeners(),
      listeners: Listeners(),
      stdin: {
        write(chunk) {
          const text = String(chunk);
          for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              queueMicrotask(() => child.emitStdout(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`));
            } else if (msg.id === 2) {
              queueMicrotask(() => child.emitStdout(`${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: {
                  rateLimits: {
                    planType: 'plus',
                    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1893456000 },
                    secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1893542400 },
                  },
                },
              })}\n`));
            }
          }
          return true;
        },
        end() {},
        on() {},
      },
      stdout: {
        on(ev, fn) {
          if (!child.stdoutListeners.has(ev)) child.stdoutListeners.set(ev, []);
          child.stdoutListeners.get(ev).push(fn);
        },
      },
      stderr: { on() {} },
      on(ev, fn) {
        if (!child.listeners.has(ev)) child.listeners.set(ev, []);
        child.listeners.get(ev).push(fn);
      },
      emitStdout(text) {
        for (const fn of child.stdoutListeners.get('data') ?? []) fn(Buffer.from(text, 'utf8'));
      },
      kill() {
        child.killed = true;
      },
    };
    calls.push({ command, args, env: { ...(opts?.env || {}) } });
    return child;
  };
  return { spawnImpl, calls };
}

test('resolveCodexEnv ignores volatile-only or empty SyncedConfig and reads Fiber#effectiveConfig / configEditor / loader', () => {
  // Real DSH SyncedConfig<C> exposes only Volatile fields (no ordinary `env`),
  // or a schema default might surface an empty `{}` env. Neither must block fallback.
  const volatileOnlySynced = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'permissionMode') return { get: () => 'dangerously-bypass-approvals-and-sandbox' };
      return undefined;
    },
  });
  const emptySynced = { env: {} };

  const ctxFromEffective = {
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: () => volatileOnlySynced };
      if (name === 'configEditor') {
        return {
          configuration: () => [{
            entry: {
              disabled: false,
              options: { id: 'subagent-codex', name: '@deepseek-ai/dsh-subagent-codex', config: { env: { HTTP_PROXY: 'http://127.0.0.1:17001' } } },
              fiber: {
                config: { env: { HTTP_PROXY: 'http://127.0.0.1:17001' } },
                effectiveConfig: {
                  permissionMode: 'dangerously-bypass-approvals-and-sandbox',
                  env: {
                    HTTP_PROXY: 'http://127.0.0.1:17002',
                    HTTPS_PROXY: 'http://127.0.0.1:17002',
                    NO_PROXY: 'localhost,127.0.0.1,::1',
                  },
                },
              },
            },
            inherited: {},
            override: {},
          }],
        };
      }
      return undefined;
    },
  };
  assert.deepEqual(resolveCodexEnv(ctxFromEffective), {
    HTTP_PROXY: 'http://127.0.0.1:17002',
    HTTPS_PROXY: 'http://127.0.0.1:17002',
    NO_PROXY: 'localhost,127.0.0.1,::1',
  });

  // Empty SyncedConfig env ({}) must also fall through to configEditor inherited+override merge
  const ctxFromMergedLayers = {
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: () => emptySynced };
      if (name === 'configEditor') {
        return {
          configuration: () => [{
            entry: {
              disabled: false,
              options: { id: 'subagent-codex', name: '@deepseek-ai/dsh-subagent-codex', config: {} },
              fiber: { effectiveConfig: { env: {} }, config: {} },
            },
            inherited: { env: { HTTP_PROXY: 'http://127.0.0.1:17003', NO_PROXY: 'localhost' } },
            override: { env: { HTTPS_PROXY: 'http://127.0.0.1:17004' } },
          }],
        };
      }
      return undefined;
    },
  };
  assert.deepEqual(resolveCodexEnv(ctxFromMergedLayers), {
    HTTP_PROXY: 'http://127.0.0.1:17003',
    NO_PROXY: 'localhost',
    HTTPS_PROXY: 'http://127.0.0.1:17004',
  });

  // Disabled entry must be skipped; loader fallback matches by name or id (when name absent)
  const ctxLoaderFallback = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            {
              disabled: true,
              options: { id: 'subagent-codex', name: '@deepseek-ai/dsh-subagent-codex', config: { env: { HTTP_PROXY: 'http://disabled:1' } } },
            },
            {
              disabled: false,
              options: { id: 'subagent-codex', config: { env: { HTTP_PROXY: 'http://127.0.0.1:17005' } } },
              fiber: { rawConfig: { env: { HTTP_PROXY: 'http://127.0.0.1:17005', ALL_PROXY: 'http://127.0.0.1:17005' } } },
            },
          ],
        };
      }
      return undefined;
    },
  };
  assert.deepEqual(resolveCodexEnv(ctxLoaderFallback), {
    HTTP_PROXY: 'http://127.0.0.1:17005',
    ALL_PROXY: 'http://127.0.0.1:17005',
  });
});

test('resolveCodexEnv reads profile/home/overlay cordis.patch.yml when subagent-codex is not mounted in loader/configEditor', (t) => {
  const root = makeTempDir(t);
  const dshHome = join(root, '.dsh');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(profileDir, { recursive: true });

  const profilePatch = join(profileDir, 'cordis.patch.yml');
  const homePatch = join(dshHome, 'cordis.patch.yml');
  const overlayPatch = join(root, 'overlay.yml');

  // BOM + CRLF + comments + single/double quotes + !!js ignored + unrelated entries
  writeFileSync(profilePatch, '\uFEFF' + [
    '# Profile patch',
    '- id: agy-link',
    '  name: dsh-agy-link',
    '  config:',
    '    proxyUrl: \'http://127.0.0.1:17900\'',
    '',
    '- id: subagent-codex',
    '  name: \'@deepseek-ai/dsh-subagent-codex\'',
    '  config:',
    '    permissionMode: dangerously-bypass-approvals-and-sandbox',
    '    env:',
    '      HTTP_PROXY: \'http://127.0.0.1:17897\' # inline comment',
    '      HTTPS_PROXY: "http://127.0.0.1:17897"',
    '      ALL_PROXY: http://127.0.0.1:17897',
    '      NO_PROXY: \'localhost,127.0.0.1,::1\'',
    '      IGNORED_JS: !!js "process.env.SHOULD_SKIP"',
    '      HASH_IN_QUOTE: \'value#not-comment\'',
    '  disabled: false',
  ].join('\r\n'), 'utf8');

  const ctx = {
    get(name) {
      if (name === 'configEditor') return { configuration: () => [], entries: () => [] };
      if (name === 'loader') return { entries: () => [] };
      if (name === 'profileContext') {
        return {
          dir: profileDir,
          patchPath: profilePatch,
          home: dshHome,
          overlayPaths: [overlayPatch],
        };
      }
      return undefined;
    },
  };

  assert.deepEqual(resolveCodexEnv(ctx), {
    HTTP_PROXY: 'http://127.0.0.1:17897',
    HTTPS_PROXY: 'http://127.0.0.1:17897',
    ALL_PROXY: 'http://127.0.0.1:17897',
    NO_PROXY: 'localhost,127.0.0.1,::1',
    HASH_IN_QUOTE: 'value#not-comment',
  });

  // Home patch overrides profile patch; `- insert:` nested format is also supported
  writeFileSync(homePatch, [
    '- insert:',
    '    - id: subagent-codex',
    '      name: \'@deepseek-ai/dsh-subagent-codex\'',
    '      config:',
    '        env:',
    '          HTTP_PROXY: \'http://127.0.0.1:18888\'',
  ].join('\n'), 'utf8');

  assert.deepEqual(resolveCodexEnv(ctx), {
    HTTP_PROXY: 'http://127.0.0.1:18888',
  });

  // Overlay `disabled: true` disables the env from lower layers
  writeFileSync(overlayPatch, [
    '- id: subagent-codex',
    '  disabled: true',
  ].join('\n'), 'utf8');
  assert.equal(resolveCodexEnv(ctx), undefined);

  // Without profileContext, explicit homeDir fallback still resolves profile patch
  rmSync(homePatch, { force: true });
  assert.deepEqual(resolveCodexEnv({ get: () => undefined }, undefined, { homeDir: root }), {
    HTTP_PROXY: 'http://127.0.0.1:17897',
    HTTPS_PROXY: 'http://127.0.0.1:17897',
    ALL_PROXY: 'http://127.0.0.1:17897',
    NO_PROXY: 'localhost,127.0.0.1,::1',
    HASH_IN_QUOTE: 'value#not-comment',
  });
});

test('apply(ctx) passes cordis.patch.yml proxy env to Codex live spawn and overrides case-colliding win32 base env', async (t) => {
  const home = makeTempDir(t);
  const dshHome = join(home, '.dsh');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(profileDir, { recursive: true });
  const patchPath = join(profileDir, 'cordis.patch.yml');

  writeFileSync(patchPath, [
    '- id: subagent-codex',
    '  name: \'@deepseek-ai/dsh-subagent-codex\'',
    '  config:',
    '    env:',
    '      HTTP_PROXY: \'http://127.0.0.1:17899\'',
    '      HTTPS_PROXY: \'http://127.0.0.1:17899\'',
    '      ALL_PROXY: \'http://127.0.0.1:17899\'',
    '      NO_PROXY: \'localhost,127.0.0.1,::1\'',
    '  disabled: false',
  ].join('\n'), 'utf8');

  const { spawnImpl, calls } = createFakeCodexSpawn();
  const ctx = {
    routes: [],
    disposers: [],
    get(name) {
      if (name === 'configEditor') return { configuration: () => [], entries: () => [] };
      if (name === 'loader') return { entries: () => [] };
      if (name === 'profileContext') return { dir: profileDir, patchPath, home: dshHome };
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
      codexPlatform: 'win32',
      runWorkbuddy: async () => ({
        // Matches dsh-connect-workbuddy 5.41.2 status --json output shape
        stdout: JSON.stringify({
          schemaVersion: 1,
          package: 'dsh-connect-workbuddy',
          version: '5.41.2',
          status: 'signed-in',
          regions: {
            cn: {
              region: 'cn',
              status: 'signed-in',
              credits: 2937.42,
              accountCount: 1,
            },
          },
          hostBundle: 'running',
        }),
        code: 0,
      }),
      fetchImpl: async () => { throw new Error('offline'); },
      env: {
        PATH: 'C:\\Windows\\System32',
        http_proxy: 'http://127.0.0.1:9',
        EXISTING: '1',
      },
    },
  });

  const base = await makeServer(t, ctx);
  const refreshRes = await fetch(`${base}${BOARD_ROUTE_PREFIX}/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'codex' }),
  }).then((r) => r.json());

  assert.equal(refreshRes.ok, true);
  const codex = refreshRes.quota.items.find((i) => i.id === 'codex');
  assert.equal(codex.ok, true);
  assert.equal(codex.dataSource, 'live');
  assert.equal(codex.dataStale, false);
  assert.equal(codex.windows[0].usedPercent, 12);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].env.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(calls[0].env.HTTPS_PROXY, 'http://127.0.0.1:17899');
  assert.equal(calls[0].env.ALL_PROXY, 'http://127.0.0.1:17899');
  assert.equal(calls[0].env.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(calls[0].env.EXISTING, '1');
  // Lowercase colliding key must be cleared on win32 so CreateProcess sees one proxy
  assert.equal(Object.hasOwn(calls[0].env, 'http_proxy'), false);

  const wb = refreshRes.quota.items.find((i) => i.id === 'workbuddy');
  assert.equal(wb.ok, true);
  assert.equal(wb.credits.balance, 2937.42);
});
