/**
 * Safe access to `~/.dsh/opencode-acp/settings.json`.
 *
 * `dsh-opencode-acp` stores its live delegation settings in this JSON file.
 * Only the `model` key is managed by the Subagent Board; all other keys
 * (including `command`, `args`, `env`, `cwdMode`, `cwdFixed`, `graceMs` and
 * unknown fields) must be preserved verbatim so a user's custom CLI path or
 * environment is never lost.
 */
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const UNREADABLE_MESSAGE = 'Cannot safely read OpenCode settings.json';

function settingsPath(homeDir) {
  const customHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : null;
  // Match dsh-opencode-acp's own homeDirectory(): DSH_HOME wins over ~/.dsh.
  // Tests that pass an explicit temp homeDir keep their isolation.
  if (customHome !== null && (homeDir === undefined || homeDir === homedir())) {
    return resolve(customHome, 'opencode-acp', 'settings.json');
  }
  return resolve(homeDir, '.dsh', 'opencode-acp', 'settings.json');
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

export class OpencodeSettingsConflictError extends Error {
  constructor(message = 'OpenCode settings changed on disk; reload and try again') {
    super(message);
    this.name = 'OpencodeSettingsConflictError';
    this.code = 'OPENCODE_SETTINGS_CONFLICT';
  }
}

function unreadable() {
  const error = new Error(UNREADABLE_MESSAGE);
  error.name = 'OpencodeSettingsUnreadableError';
  error.code = 'OPENCODE_SETTINGS_UNREADABLE';
  return error;
}

function snapshot(homeDir) {
  const path = settingsPath(homeDir);
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw unreadable();
    return { path, bytes: null, raw: null, model: null, command: null, env: null };
  }
  if (!isUtf8(bytes)) throw unreadable();
  let raw;
  try {
    // Windows PowerShell 5.1 and some editors write UTF-8 with a leading BOM.
    // JSON.parse rejects it, while dsh-opencode-acp itself also cannot read
    // such a file; treat it as valid content but rewrite without a BOM on the
    // next update.
    raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw unreadable();
  }
  if (!isPlainObject(raw)) throw unreadable();
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null;
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : null;
  const env = isPlainObject(raw.env) ? raw.env : null;
  return { path, bytes, raw, model, command, env };
}

export function readOpencodeSettings({ homeDir = homedir() } = {}) {
  try {
    const snap = snapshot(homeDir);
    return {
      path: snap.path,
      exists: snap.bytes !== null,
      model: snap.model,
      command: snap.command,
      env: snap.env,
      error: null,
    };
  } catch (error) {
    return {
      path: settingsPath(homeDir),
      exists: true,
      model: null,
      command: null,
      env: null,
      error: error && typeof error.message === 'string' ? error.message : UNREADABLE_MESSAGE,
    };
  }
}

async function writeExclusive(path, contents) {
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

function timestamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return pad(date.getFullYear(), 4) + pad(date.getMonth() + 1) + pad(date.getDate()) + '-' +
    pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds()) + '-' + pad(date.getMilliseconds(), 3);
}

async function backup(path, bytes, now) {
  for (let ms = now.getTime(); Number.isFinite(ms); ms++) {
    const candidate = path + '.bak-before-subagent-board-' + timestamp(new Date(ms));
    try {
      await writeExclusive(candidate, bytes);
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Invalid OpenCode settings backup date');
}

function targetBytes(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw unreadable();
  }
}

function minimalSettings(model) {
  return {
    model,
    smallModel: '',
    permission: 'allow',
    cwdMode: 'inherit',
    cwdFixed: '',
    args: ['acp'],
    env: {},
    graceMs: 6000,
  };
}

function validateModel(model) {
  if (typeof model !== 'string' || !model || /\s/.test(model) || /[\x00-\x1f\x7f]/.test(model)) {
    throw new TypeError('Invalid OpenCode model (expected a non-empty string without whitespace or control characters)');
  }
}

async function updateAttempt({ homeDir, model, now, expected, _beforeRename }) {
  const snap = snapshot(homeDir);
  const { path, bytes, raw } = snap;
  if (expected !== undefined && (expected?.model ?? null) !== snap.model) {
    throw new OpencodeSettingsConflictError();
  }
  const next = raw ? { ...raw, model } : minimalSettings(model);
  const output = JSON.stringify(next, null, 2) + '\n';
  const currentSerialized = bytes === null ? null : bytes.toString('utf8');
  if (output === currentSerialized) {
    return { retry: false, result: { path, backupPath: null, changed: false, model } };
  }

  await mkdir(dirname(path), { recursive: true });
  const backupPath = bytes === null ? null : await backup(path, bytes, now);
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeExclusive(temp, output);
  try {
    if (typeof _beforeRename === 'function') await _beforeRename({ path, source: snap });
    // Never replace a file that another writer changed after our snapshot.
    const current = targetBytes(path);
    const unchanged = bytes === null ? current === null : current !== null && current.equals(bytes);
    if (!unchanged) {
      await rm(temp, { force: true });
      if (backupPath) await rm(backupPath, { force: true });
      if (expected !== undefined) {
        const fresh = snapshot(homeDir);
        if ((expected?.model ?? null) !== fresh.model) throw new OpencodeSettingsConflictError();
      }
      return { retry: true };
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return { retry: false, result: { path, backupPath, changed: true, model } };
}

async function update(request) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const outcome = await updateAttempt(request);
    if (!outcome.retry) return outcome.result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new OpencodeSettingsConflictError('OpenCode settings changed while it was being updated; please retry');
}

let pending = Promise.resolve();

export function updateOpencodeSettings({
  homeDir = homedir(),
  model,
  expected,
  now = new Date(),
  _beforeRename,
} = {}) {
  validateModel(model);
  // Capture the request before yielding, even when callers reuse their options object.
  const request = {
    homeDir,
    model,
    now: new Date(now.getTime()),
    expected: expected === undefined ? undefined : { model: expected?.model ?? null },
    _beforeRename,
  };
  const result = pending.then(() => update(request));
  pending = result.catch(() => {}); // A failed request must not block later saves.
  return result;
}
