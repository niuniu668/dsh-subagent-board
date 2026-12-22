/**
 * OpenCode CLI model discovery for the Subagent Board.
 *
 * OpenCode delegation is provided by `dsh-opencode-acp` (`subagent_opencode`);
 * this module only discovers which models the locally installed CLI exposes,
 * with a bounded, cached child process and a last-good fallback. It never
 * invokes a model and never reads credentials.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

export const OPENCODE_PROVIDER_ID = 'opencode';

const DEFAULT_CACHE_TTL_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 1024 * 1024;

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function isModelLine(line) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(line);
}

function windowsQuote(arg) {
  if (!/[ \t\n\v"]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\+)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped.replace(/"/g, '\\"')}"`;
}

/**
 * Merge extra environment entries over a base object.
 *
 * Windows environment names are case-insensitive, so a base `HTTP_PROXY`
 * would silently shadow an extra `http_proxy` (or vice versa). On win32 the
 * shadowed spelling is dropped first; on other platforms both are kept.
 *
 * @param {Record<string, string>|undefined} base
 * @param {Record<string, string>|undefined} extra
 * @param {NodeJS.Platform} [platform]
 * @returns {Record<string, string>}
 */
export function mergeEnvCaseInsensitive(base, extra, platform = process.platform) {
  const merged = { ...(base ?? {}) };
  if (!extra || typeof extra !== 'object') return merged;
  if (platform === 'win32') {
    const wanted = new Set(Object.keys(extra).map((key) => key.toLowerCase()));
    for (const key of Object.keys(merged)) {
      if (wanted.has(key.toLowerCase()) && !Object.hasOwn(extra, key)) delete merged[key];
    }
  }
  return { ...merged, ...extra };
}

function positiveInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const n = Math.floor(value);
  return n > 0 ? n : null;
}

/**
 * Parse `opencode models` stdout.
 *
 * Real output is one `<provider>/<model>` per line (e.g.
 * `opencode-go/deepseek-v4.1-flash`, `opencode/subq-savant-1.4-free`).
 * Status/banner lines, ANSI codes, blanks and duplicates are tolerated.
 *
 * @param {string|Buffer} text
 * @returns {{ id: string, provider: string, model: string, label: string, free: boolean }[]}
 */
export function parseOpencodeModelsOutput(text) {
  const clean = stripAnsi(Buffer.isBuffer(text) ? text.toString('utf8') : String(text ?? ''));
  const seen = new Set();
  const out = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || seen.has(line) || !isModelLine(line)) continue;
    seen.add(line);
    const slash = line.indexOf('/');
    const provider = line.slice(0, slash);
    const model = line.slice(slash + 1);
    out.push({
      id: line,
      provider,
      model,
      label: model,
      // The CLI's free tier ids carry a `-free` suffix; no price data is
      // assumed beyond that observable naming rule.
      free: model.endsWith('-free'),
    });
  }
  return out;
}

function extractJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Parse `opencode models opencode --verbose` stdout: a `<provider>/<model>`
 * line followed by a JSON metadata block containing `limit.context` and
 * `limit.output`. Malformed blocks are tolerated and simply omit context
 * fields so the caller can fall back to plain `opencode models`.
 *
 * @param {string|Buffer} text
 * @returns {{ id: string, provider: string, model: string, label: string, free: boolean, contextWindow?: number, defaultMaxTokens?: number }[]}
 */
export function parseOpencodeModelsVerboseOutput(text) {
  const clean = stripAnsi(Buffer.isBuffer(text) ? text.toString('utf8') : String(text ?? ''));
  const lines = clean.split(/\r?\n/);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || !isModelLine(line) || seen.has(line)) continue;
    seen.add(line);
    const slash = line.indexOf('/');
    const provider = line.slice(0, slash);
    const model = line.slice(slash + 1);
    const entry = { id: line, provider, model, label: model, free: model.endsWith('-free') };

    let block = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (isModelLine(lines[j].trim())) break;
      block += (block ? '\n' : '') + lines[j];
    }
    const meta = extractJsonObject(block);
    if (meta) {
      const limit = meta.limit && typeof meta.limit === 'object' ? meta.limit : null;
      const contextWindow = positiveInt(limit?.context);
      const defaultMaxTokens = positiveInt(limit?.output);
      if (contextWindow !== null) entry.contextWindow = contextWindow;
      if (defaultMaxTokens !== null) entry.defaultMaxTokens = defaultMaxTokens;
    }
    out.push(entry);
  }
  return out;
}

function sanitizeError(error) {
  const message = error && typeof error.message === 'string' ? error.message : String(error ?? 'unknown error');
  return message.replace(/\b(?:sk|oc|ghp|github_pat)[-_][A-Za-z0-9_-]{6,}/g, '[redacted]').slice(0, 200);
}

/**
 * Default runner: `opencode models` (optionally `--refresh` or `--verbose`).
 * `command` and `env` may be values or zero-argument functions, so a caller can
 * re-read live settings before every probe instead of freezing them at load.
 * On Windows only `.cmd`/`.bat` shims (and bare names) go through `cmd.exe`;
 * `.exe` paths are spawned directly so paths with spaces and quotes survive.
 *
 * @returns {Promise<{stdout: string, stderr?: string, code?: number}>}
 */
export function makeDefaultRunner({
  env,
  platform = process.platform,
  command = 'opencode',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnImpl = spawn,
}) {
  const resolveValue = (value) => (typeof value === 'function' ? value() : value);
  return function runOpencode(args) {
    return new Promise((resolve, reject) => {
      const isWin = platform === 'win32';
      const commandNow = String(resolveValue(command) ?? 'opencode');
      const envNow = resolveValue(env);
      // On Windows a bare `opencode` (or a .cmd/.bat shim) must go through the
      // shell; only an explicit .exe path can be spawned directly. This keeps
      // the fallback name working when settings.json omits `command`.
      const useShell = isWin && !/\.exe$/i.test(commandNow.trim());
      const cmd = useShell ? 'cmd.exe' : commandNow;
      const cmdArgs = useShell
        ? ['/d', '/s', '/c', `${windowsQuote(commandNow)} ${args.map(windowsQuote).join(' ')}`]
        : args;
      let child;
      try {
        child = spawnImpl(cmd, cmdArgs, { env: envNow ?? process.env, windowsHide: true });
      } catch (error) {
        reject(error);
        return;
      }
      let stdout = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish(reject, new Error(`opencode models timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_STDOUT_BYTES) {
          try { child.kill(); } catch { /* already gone */ }
          finish(reject, new Error('opencode models output exceeded the size limit'));
        }
      });
      child.stderr?.on?.('data', () => { /* discard: never echo stderr */ });
      child.on('error', (error) => finish(reject, error));
      child.on('close', (code) => {
        // `opencode models` may print the list and exit non-zero on the status
        // line; accept any non-empty stdout and only fail when it is empty.
        if (stdout.trim()) finish(resolve, { stdout, code: code ?? 0 });
        else finish(reject, new Error(`opencode models exited with code ${code ?? 'unknown'}`));
      });
    });
  };
}

/**
 * Create the cached OpenCode model catalog.
 *
 * @param {object} [options]
 * @param {string} [options.homeDir] default os.homedir()
 * @param {(args: string[], opts?: object) => Promise<{stdout: string}>} [options.runOpencode]
 * @param {Record<string, string>} [options.env]
 * @param {number} [options.cacheTtlMs] default 300000
 * @param {number} [options.timeoutMs] default 20000
 * @param {() => number} [options.now]
 * @param {string|(() => string|undefined)} [options.command] CLI name/path or a
 *   resolver re-read on every probe, default 'opencode'
 * @param {string} [options.platform]
 * @param {Function} [options.spawnImpl]
 */
export function createOpencodeCatalog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : homedir();
  const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const runner = typeof opts.runOpencode === 'function'
    ? opts.runOpencode
    : makeDefaultRunner({
      env: opts.env,
      platform: opts.platform,
      command: typeof opts.command === 'function'
        ? opts.command
        : (typeof opts.command === 'string' && opts.command ? opts.command : 'opencode'),
      timeoutMs,
      ...(opts.spawnImpl !== undefined ? { spawnImpl: opts.spawnImpl } : {}),
    });

  let models = [];
  let updatedAt = 0;
  let lastAttemptAt = 0;
  let lastError = null;
  let inFlight = null;
  // Only the models served by `dsh-opencode-acp` belong in this row; other
  // routes (opencode-go) are priced subagent/main-session models.
  const providerFilter = Array.isArray(opts.providers) && opts.providers.length > 0
    ? new Set(opts.providers)
    : new Set([OPENCODE_PROVIDER_ID]);

  async function fetchFresh(force) {
    const startedAt = now();
    lastAttemptAt = startedAt;
    try {
      // `--refresh` rewrites the CLI's local model cache, so only an explicit
      // manual refresh asks for it. `--verbose` adds limit.context/output and
      // reads the local models.json cache without an API request; if a CLI
      // version does not support it, degrade to the plain `models` list.
      const verboseArgs = force
        ? ['models', 'opencode', '--verbose', '--refresh']
        : ['models', 'opencode', '--verbose'];
      let parsed = [];
      try {
        const verboseResult = await runner(verboseArgs, { timeoutMs, homeDir });
        parsed = parseOpencodeModelsVerboseOutput(verboseResult && verboseResult.stdout);
      } catch {
        parsed = [];
      }
      if (parsed.length === 0) {
        const args = force ? ['models', '--refresh'] : ['models'];
        const result = await runner(args, { timeoutMs, homeDir });
        parsed = parseOpencodeModelsOutput(result && result.stdout);
      }
      const filtered = parsed.filter((entry) => providerFilter.has(entry.provider));
      const selected = filtered.length > 0 ? filtered : parsed;
      if (selected.length === 0) throw new Error('opencode models returned no models');
      models = selected.map((entry) => ({
        id: entry.id,
        label: entry.label,
        ...(typeof entry.contextWindow === 'number' ? { contextWindow: entry.contextWindow } : {}),
        ...(typeof entry.defaultMaxTokens === 'number' ? { defaultMaxTokens: entry.defaultMaxTokens } : {}),
      }));
      updatedAt = now();
      lastError = null;
      return { models: models.map((m) => ({ ...m })), updatedAt: new Date(updatedAt).toISOString(), source: 'cli' };
    } catch (error) {
      lastError = sanitizeError(error);
      return {
        models: models.map((m) => ({ ...m })),
        updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
        error: lastError,
        source: models.length > 0 ? 'fallback' : 'cli',
      };
    }
  }

  async function getCatalog({ force = false } = {}) {
    const fresh = models.length > 0 && (now() - updatedAt) < cacheTtlMs;
    if (!force && fresh) {
      return {
        models: models.map((m) => ({ ...m })),
        updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
        source: 'cache',
      };
    }
    if (inFlight) return inFlight;
    inFlight = fetchFresh(Boolean(force)).finally(() => { inFlight = null; });
    return inFlight;
  }

  return {
    getCatalog,
    invalidate() {
      updatedAt = 0;
      lastAttemptAt = 0;
    },
    lastAttemptAt: () => lastAttemptAt,
    lastError: () => lastError,
  };
}
