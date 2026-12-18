/**
 * Quota service for the Subagent Board plugin.
 *
 * Aggregates four independent providers:
 *   - opencode-go : HTTPS usage API (Bearer credential)
 *   - agy         : ~/.dsh/agy-accounts/pool.json
 *   - codex       : newest ~/.codex/sessions/**.jsonl rollout with a rate-limit snapshot
 *   - workbuddy   : `bin.js status --json` child process (stdout parsed as JSON)
 *
 * Design rules:
 *   - Each provider is cached independently for `cacheTtlMs` (default 60s).
 *   - Concurrent refreshes of the same provider share one in-flight promise.
 *   - A failure never rejects `getSnapshot`; the previous successful payload is kept
 *     and marked `stale: true` with `lastSuccessAt` preserved.
 *   - Error strings are short and controlled: never include credentials, response
 *     bodies, raw child-process stdout/stderr, or unexpected exception messages.
 *   - No logging / console output at all (nothing sensitive can leak via logs).
 *
 * Only Node built-in modules are used.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const QUOTA_PROVIDER_IDS = Object.freeze(['opencode-go', 'agy', 'codex', 'workbuddy']);

const LABELS = Object.freeze({
  'opencode-go': 'OpenCode Go',
  agy: 'agy',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
});

/** Controlled per-provider error text when the whole adapter attempt exceeds its budget. */
const TIMEOUT_MESSAGES = Object.freeze({
  'opencode-go': 'OpenCode Go request timed out',
  agy: 'agy quota check timed out',
  codex: 'Codex quota check timed out',
  workbuddy: 'WorkBuddy status timed out',
});

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const OPENCODE_CREDENTIAL_NAME = 'OPENCODE_GO_API_KEY';
/** [upstream key, display name] — order is fixed for the UI. */
const OPENCODE_WINDOWS = Object.freeze([
  ['rolling', '5h'],
  ['weekly', 'week'],
  ['monthly', 'month'],
]);

// agy-link polls hourly by default. Allow 15 minutes for scheduling and retries.
const AGY_MAX_AGE_MS = 75 * 60_000;
const AGY_WINDOW_SPECS = Object.freeze([
  ['remainingFraction', 'resetTime', 'rolling', '5h'],
  ['weeklyFraction', 'weeklyResetTime', 'weekly', 'week'],
]);

const CODEX_WINDOW_SPECS = Object.freeze([
  ['primary', '5h'],
  ['secondary', '7d'],
]);
const CODEX_MAX_FILES = 20;
const CODEX_TAIL_BYTES = 4 * 1024 * 1024; // read at most the last 4 MiB of each rollout

const WB_STDOUT_LIMIT_BYTES = 64 * 1024;
const WB_MAX_ERROR_LENGTH = 200;

/** Controlled, user-presentable adapter error. Message must never carry secrets. */
class QuotaError extends Error {
  constructor(message, code = 'QUOTA_ERROR') {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clamp01(value) {
  return clamp(value, 0, 1);
}

function isoFromMs(ms) {
  try {
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a reset timestamp from upstream data.
 * Strings (ISO from OpenCode/agy) are passed through trimmed; numbers are treated
 * as epoch seconds when below 1e12, otherwise as epoch milliseconds.
 */
function resetToIso(value) {
  if (typeof value === 'string') {
    const s = value.trim();
    return s === '' ? null : s;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
    return isoFromMs(ms);
  }
  return null;
}

function isAbortLike(err) {
  const name = err && typeof err === 'object' ? err.name : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

function oneLine(text, maxLength) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function firstNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === 'string') {
      const s = v.trim();
      if (s !== '') return s;
    }
  }
  return '';
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Cooperative deadline check for local filesystem work (uses real wall time). */
function throwIfExpired(deadline, message) {
  if (typeof deadline === 'number' && Date.now() >= deadline) {
    throw new QuotaError(message);
  }
}

// ---------------------------------------------------------------------------
// OpenCode Go
// ---------------------------------------------------------------------------

/**
 * Minimal single-line YAML scalar unquoting for `.credentials.yaml` refs values.
 * Supports plain scalars and single/double-quoted scalars. Comments outside quotes
 * (whitespace-delimited `#`) are stripped; `#` inside quotes or inside a plain
 * value (not preceded by whitespace) is preserved. Unsupported forms -> null.
 */
function parseYamlScalar(raw) {
  const s = String(raw).trim();
  if (s === '') return null;

  // Trailing content after a closing quote may only be whitespace or a comment.
  const trailingIsCommentOnly = (rest) => /^\s*(#.*)?$/.test(rest);

  if (s.startsWith('"')) {
    const innerStart = 1;
    let closedAt = -1;
    let out = '';
    for (let i = innerStart; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') {
        if (i + 1 >= s.length) return null; // dangling escape -> malformed
        const next = s[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else out += next;
        continue;
      }
      if (c === '"') {
        closedAt = i;
        break;
      }
      out += c;
    }
    if (closedAt === -1) return null; // unterminated quote
    if (!trailingIsCommentOnly(s.slice(closedAt + 1))) return null;
    return out;
  }

  if (s.startsWith("'")) {
    let closedAt = -1;
    let out = '';
    for (let i = 1; i < s.length; i++) {
      const c = s[i];
      if (c === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        closedAt = i;
        break;
      }
      out += c;
    }
    if (closedAt === -1) return null; // unterminated quote
    if (!trailingIsCommentOnly(s.slice(closedAt + 1))) return null;
    return out;
  }

  // Unsupported YAML scalar forms: block scalars, flow collections, anchors,
  // aliases, tags, reserved indicators, and explicit null.
  if (/^[|>{[&*!@`%]/.test(s)) return null;
  if (/^(?:~|null|Null|NULL)(?:\s|$)/.test(s)) return null;

  // Plain scalar: a `#` starts a comment only at start-of-value or after whitespace.
  let end = s.length;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      end = i;
      break;
    }
  }
  const value = s.slice(0, end).trim();
  return value === '' ? null : value;
}

/**
 * Line-based extraction of `refs.<name>` from a credentials YAML file.
 * Only direct children of the top-level `refs:` mapping are considered.
 */
export function extractRefsCredential(yamlText, name = OPENCODE_CREDENTIAL_NAME) {
  const lines = stripBom(String(yamlText)).split(/\r?\n/);
  let inRefs = false;
  let childIndent = -1;
  for (const raw of lines) {
    if (!inRefs) {
      if (/^refs\s*:\s*(#.*)?$/.test(raw)) {
        inRefs = true;
        childIndent = -1;
      }
      continue;
    }
    if (raw.trim() === '' || /^\s*#/.test(raw)) continue;
    const indent = (raw.match(/^(\s*)/)?.[1] || '').length;
    if (indent === 0) break; // next top-level key ends the refs block
    const m = raw.match(/^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    if (childIndent === -1) childIndent = indent;
    if (indent !== childIndent) continue;
    if (m[1] !== name) continue;
    const scalar = parseYamlScalar(m[2]);
    return scalar && scalar.trim() !== '' ? scalar.trim() : null;
  }
  return null;
}

async function resolveOpencodeCredential(getCredential, homeDir, signal) {
  const aborted = () => Boolean(signal && signal.aborted);
  // 1) Injected resolver (Host credentials service) has highest priority.
  if (typeof getCredential === 'function') {
    try {
      const value = await getCredential(OPENCODE_CREDENTIAL_NAME);
      if (aborted()) throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    } catch (err) {
      if (err instanceof QuotaError) throw err;
      // Resolver failure falls through to the on-disk fallbacks.
    }
  }
  if (aborted()) throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
  // 2) DSH credentials file, refs.OPENCODE_GO_API_KEY (line parsing only).
  try {
    const yamlText = await fs.readFile(path.join(homeDir, '.dsh', '.credentials.yaml'), 'utf8');
    if (aborted()) throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
    const value = extractRefsCredential(yamlText, OPENCODE_CREDENTIAL_NAME);
    if (value) return value;
  } catch (err) {
    if (err instanceof QuotaError) throw err;
    // Missing/unreadable file -> next fallback.
  }
  if (aborted()) throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
  // 3) Legacy OpenCode auth.json (key may be expired; last resort).
  try {
    const authText = stripBom(await fs.readFile(path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'), 'utf8'));
    if (aborted()) throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
    const parsed = JSON.parse(authText);
    const value = parsed && typeof parsed === 'object' ? parsed['opencode-go']?.key : undefined;
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  } catch (err) {
    if (err instanceof QuotaError) throw err;
    // Missing/unreadable/invalid -> no credential.
  }
  return null;
}

async function readJsonResponse(res, label) {
  let raw;
  if (typeof res.text === 'function') {
    raw = await res.text();
  } else if (typeof res.json === 'function') {
    try {
      return await res.json();
    } catch (err) {
      if (err instanceof QuotaError || isAbortLike(err)) throw err;
      throw new QuotaError(`${label} returned an invalid JSON response`);
    }
  } else {
    throw new QuotaError(`${label} returned an invalid JSON response`);
  }
  try {
    return JSON.parse(stripBom(String(raw)));
  } catch {
    throw new QuotaError(`${label} returned an invalid JSON response`);
  }
}

function parseOpencodeUsage(body) {
  const usage = body && typeof body === 'object' ? body.usage : null;
  if (!usage || typeof usage !== 'object') {
    throw new QuotaError('OpenCode Go returned no usage data');
  }
  const windows = [];
  for (const [key, name] of OPENCODE_WINDOWS) {
    const w = usage[key];
    if (!w || typeof w !== 'object') continue;
    const percent = toFiniteNumber(w.percent);
    if (percent === null) continue;
    windows.push({
      id: key,
      name,
      usedPercent: percent,
      remainingPercent: clamp(100 - percent, 0, 100),
      resetsAt: resetToIso(w.resetsAt),
    });
  }
  if (windows.length === 0) {
    throw new QuotaError('OpenCode Go returned no usage windows');
  }
  return { windows, credits: null, plan: null, accounts: null };
}

function timeoutSignal(timeoutMs) {
  // AbortSignal.timeout accepts a non-negative integer up to 2^31-1 ms.
  const ms = Math.min(Math.max(1, Math.floor(timeoutMs)), 2_147_483_647);
  return AbortSignal.timeout(ms);
}

async function fetchOpencodeGo({ fetchImpl, getCredential, homeDir, timeoutMs, signal }) {
  const token = await resolveOpencodeCredential(getCredential, homeDir, signal);
  if (!token) {
    throw new QuotaError('OpenCode Go API key is not configured');
  }
  if (signal && signal.aborted) {
    throw new QuotaError(TIMEOUT_MESSAGES['opencode-go']);
  }

  let res;
  try {
    res = await fetchImpl(OPENCODE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: signal || timeoutSignal(timeoutMs),
    });
  } catch (err) {
    if (isAbortLike(err)) throw new QuotaError('OpenCode Go request timed out');
    throw new QuotaError('OpenCode Go request failed (network error)');
  }
  if (!res || typeof res !== 'object') {
    throw new QuotaError('OpenCode Go request failed (network error)');
  }
  if (!res.ok) {
    // Never read or echo the response body on failure (it may contain sensitive data).
    const statusNum = toFiniteNumber(res.status);
    const status = statusNum === null ? 0 : Math.trunc(statusNum);
    throw new QuotaError(`OpenCode Go request failed (HTTP ${status})`);
  }

  let body;
  try {
    body = await readJsonResponse(res, 'OpenCode Go');
  } catch (err) {
    if (err instanceof QuotaError) throw err;
    if (isAbortLike(err)) throw new QuotaError('OpenCode Go request timed out');
    throw new QuotaError('OpenCode Go returned an invalid JSON response');
  }
  return parseOpencodeUsage(body);
}

// ---------------------------------------------------------------------------
// agy
// ---------------------------------------------------------------------------

/** google group preferred; otherwise the first group with a usable remainingFraction. */
function pickAgyQuotaGroup(quotas) {
  if (!quotas || typeof quotas !== 'object') return null;
  const google = quotas.google;
  if (google && typeof google === 'object' && toFiniteNumber(google.remainingFraction) !== null) {
    return 'google';
  }
  for (const key of Object.keys(quotas)) {
    if (key === 'google') continue;
    const group = quotas[key];
    if (group && typeof group === 'object' && toFiniteNumber(group.remainingFraction) !== null) {
      return key;
    }
  }
  return null;
}

export function parseAgyPool(poolText) {
  let pool;
  try {
    pool = JSON.parse(stripBom(String(poolText)));
  } catch {
    throw new QuotaError('agy pool file is invalid');
  }
  const list = pool && typeof pool === 'object' && Array.isArray(pool.accounts) ? pool.accounts : [];
  const accounts = [];
  for (let index = 0; index < list.length; index++) {
    const acct = list[index];
    if (!acct || typeof acct !== 'object') continue;
    // Disabled pool accounts keep stale historical quotas; only accounts with
    // `enabled` omitted or explicitly true are shown in the board.
    if (acct.enabled !== undefined && acct.enabled !== true) continue;
    const quotaGroup = pickAgyQuotaGroup(acct.quotas);
    if (quotaGroup === null) continue;
    const group = acct.quotas[quotaGroup];

    const windows = [];
    for (const [fractionKey, resetKey, id, name] of AGY_WINDOW_SPECS) {
      const rawFraction = toFiniteNumber(group[fractionKey]);
      if (rawFraction === null) continue;
      const fraction = clamp01(rawFraction);
      windows.push({
        id,
        name,
        usedPercent: Math.round((1 - fraction) * 100),
        remainingPercent: Math.round(fraction * 100),
        resetsAt: resetToIso(group[resetKey]),
      });
    }
    if (windows.length === 0) continue; // account without usable quota -> skip

    const rawId = acct.id == null ? '' : String(acct.id).trim();
    const id = rawId || `account-${index + 1}`;
    const name = firstNonEmptyString(acct.alias, acct.email, rawId) || id;
    // The bridge writes epoch ms. Also accept ISO timestamps and epoch seconds.
    const source = resetToIso(toFiniteNumber(group.updatedAt) ?? group.updatedAt);
    const dataUpdatedAt = isoFromMs(Date.parse(source));
    accounts.push({ id, name, windows, quotaGroup, dataUpdatedAt, canSync: Boolean(rawId) });
  }
  if (accounts.length === 0) {
    throw new QuotaError('agy has no account quota data');
  }
  // The card is only as recent as its oldest displayed account. Unknown wins.
  const dataUpdatedAt = accounts.reduce((oldest, account) => {
    if (!oldest || !account.dataUpdatedAt) return null;
    return account.dataUpdatedAt < oldest ? account.dataUpdatedAt : oldest;
  }, accounts[0].dataUpdatedAt);
  return { windows: accounts[0].windows, accounts, credits: null, plan: null, dataUpdatedAt };
}

async function readAgyQuota({ homeDir, deadline }) {
  throwIfExpired(deadline, TIMEOUT_MESSAGES.agy);
  const filePath = path.join(homeDir, '.dsh', 'agy-accounts', 'pool.json');
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new QuotaError('agy pool file not found');
    throw new QuotaError('agy pool file could not be read');
  }
  throwIfExpired(deadline, TIMEOUT_MESSAGES.agy);
  return parseAgyPool(text);
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

async function listCodexRolloutFiles(sessionsDir, deadline) {
  const timeoutMessage = TIMEOUT_MESSAGES.codex;
  const files = [];
  throwIfExpired(deadline, timeoutMessage);
  let entries;
  try {
    // One native recursive traversal is much faster (and easier to bound) than
    // awaiting readdir once per directory level.
    entries = await fs.readdir(sessionsDir, { withFileTypes: true, recursive: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new QuotaError('Codex sessions directory not found');
    throw new QuotaError('Codex sessions directory could not be read');
  }
  for (const entry of entries) {
    throwIfExpired(deadline, timeoutMessage);
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
    const parent = entry.parentPath || entry.path || sessionsDir;
    files.push(path.join(parent, entry.name));
  }

  const statResults = await Promise.all(files.map(async (file) => {
    try {
      throwIfExpired(deadline, timeoutMessage);
      const st = await fs.stat(file);
      return { file, mtimeMs: st.mtimeMs, size: st.size };
    } catch (err) {
      if (err instanceof QuotaError) throw err;
      return null; // file vanished / unreadable -> skip
    }
  }));
  throwIfExpired(deadline, timeoutMessage);
  const withStats = statResults.filter(Boolean);
  withStats.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
  return withStats.slice(0, CODEX_MAX_FILES).map((x) => ({ file: x.file, size: x.size }));
}

async function readTextFileTail(filePath, maxBytes, knownSize) {
  const size = typeof knownSize === 'number' ? knownSize : null;
  if (size !== null && size <= maxBytes) {
    // Small rollout: a single readFile is cheaper than open+fstat+read+close.
    return stripBom(await fs.readFile(filePath, 'utf8'));
  }
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const actualSize = st.size;
    const start = actualSize > maxBytes ? actualSize - maxBytes : 0;
    const length = actualSize - start;
    if (length <= 0) return '';
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      // Drop the leading partial line; only whole lines are parsed.
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return stripBom(text);
  } finally {
    await fh.close().catch(() => {});
  }
}

export function parseCodexRateLimits(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const windows = [];
  for (const [key, name] of CODEX_WINDOW_SPECS) {
    const w = rateLimits[key];
    if (!w || typeof w !== 'object') continue;
    const used = toFiniteNumber(w.used_percent);
    if (used === null) continue;
    windows.push({
      id: key,
      name,
      usedPercent: used,
      remainingPercent: clamp(100 - used, 0, 100),
      // resets_at is epoch seconds upstream; resetToIso converts accordingly.
      resetsAt: resetToIso(w.resets_at),
    });
  }
  if (windows.length === 0) return null;
  const planType = typeof rateLimits.plan_type === 'string' ? rateLimits.plan_type.trim() : '';
  return { windows, plan: planType || null };
}

/** Return the last usable token_count rate-limit snapshot within a rollout text. */
export function findCodexRateLimitsInText(text) {
  let found = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || !line.includes('token_count')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // tolerate partial/corrupt lines
    }
    const payload = event && typeof event === 'object' ? event.payload : null;
    if (!payload || typeof payload !== 'object' || payload.type !== 'token_count') continue;
    const parsed = parseCodexRateLimits(payload.rate_limits);
    if (parsed) found = parsed;
  }
  return found;
}

async function readCodexQuota({ homeDir, deadline }) {
  const timeoutMessage = TIMEOUT_MESSAGES.codex;
  throwIfExpired(deadline, timeoutMessage);
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');
  const files = await listCodexRolloutFiles(sessionsDir, deadline);
  if (files.length === 0) throw new QuotaError('Codex rollout files not found');
  // Newest file first; files without any usable rate_limits event are ignored and
  // we continue to the next newer rollout. Within a file the last event wins.
  for (const { file, size } of files) {
    throwIfExpired(deadline, timeoutMessage);
    let text;
    try {
      text = await readTextFileTail(file, CODEX_TAIL_BYTES, size);
    } catch (err) {
      if (err instanceof QuotaError) throw err;
      continue;
    }
    throwIfExpired(deadline, timeoutMessage);
    const parsed = findCodexRateLimitsInText(text);
    if (parsed) {
      return { windows: parsed.windows, plan: parsed.plan, credits: null, accounts: null };
    }
  }
  throw new QuotaError('Codex rate limits not found in recent rollouts');
}

// ---------------------------------------------------------------------------
// WorkBuddy
// ---------------------------------------------------------------------------

function makeDefaultWorkbuddyRunner({ env, homeDir, timeoutMs }) {
  return function defaultRunWorkbuddy(signal) {
    const profileDir = typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.trim() !== ''
      ? env.DSH_PROFILE_DIR
      : path.join(homeDir, '.dsh', 'profiles', 'desktop');
    const binPath = path.join(profileDir, 'node_modules', 'dsh-connect-workbuddy', 'lib', 'bin.js');

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let child = null;
      let onAbort = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // ignore
          }
          onAbort = null;
        }
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const fail = (message, code) => finish(reject, new QuotaError(message, code));

      if (signal && signal.aborted) {
        fail(TIMEOUT_MESSAGES.workbuddy, 'WB_TIMEOUT');
        return;
      }
      try {
        child = spawn(process.execPath, [binPath, 'status', '--json'], {
          env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        fail('WorkBuddy status command failed', 'WB_SPAWN');
        return;
      }

      const killChild = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore: process may already have exited
        }
      };

      if (signal) {
        onAbort = () => {
          killChild();
          fail(TIMEOUT_MESSAGES.workbuddy, 'WB_TIMEOUT');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        killChild();
        fail(TIMEOUT_MESSAGES.workbuddy, 'WB_TIMEOUT');
      }, timeoutMs);

      const chunks = [];
      let stdoutBytes = 0;
      let overflowed = false;

      child.stdout?.on('data', (chunk) => {
        if (settled || overflowed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buf.length;
        if (stdoutBytes > WB_STDOUT_LIMIT_BYTES) {
          overflowed = true;
          killChild();
          fail('WorkBuddy status output too large', 'WB_OVERFLOW');
          return;
        }
        chunks.push(buf);
      });
      // Drain stderr without storing or surfacing it: it can contain arbitrary output.
      child.stderr?.on('data', () => {});
      child.on('error', () => {
        fail('WorkBuddy status command failed', 'WB_SPAWN');
      });
      child.on('close', (code) => {
        const out = Buffer.concat(chunks).toString('utf8');
        finish(resolve, {
          stdout: out,
          stderr: '',
          code: typeof code === 'number' ? code : 1,
        });
      });
    });
  };
}

async function readWorkbuddyQuota({ customRunner, defaultRunner, signal }) {
  let result;
  try {
    if (typeof customRunner === 'function') {
      let task;
      try {
        task = customRunner();
      } catch (err) {
        task = Promise.reject(err);
      }
      result = await task;
    } else {
      result = await defaultRunner(signal);
    }
  } catch (err) {
    if (err instanceof QuotaError) throw err;
    const name = err && typeof err === 'object' ? err.name : '';
    const code = err && typeof err === 'object' ? err.code : '';
    if (code === 'WB_TIMEOUT' || code === 'ETIMEDOUT' || isAbortLike(err)) {
      throw new QuotaError(TIMEOUT_MESSAGES.workbuddy);
    }
    if (code === 'WB_OVERFLOW' || code === 'EOVERFLOW') {
      throw new QuotaError('WorkBuddy status output too large');
    }
    // Never propagate an injectable runner's raw error message (could carry stdout).
    throw new QuotaError('WorkBuddy status command failed');
  }

  if (!result || typeof result !== 'object') {
    throw new QuotaError('WorkBuddy status command failed');
  }
  const exitCode = result.code == null ? 0 : Number(result.code);
  if (!Number.isFinite(exitCode)) {
    throw new QuotaError('WorkBuddy status command failed');
  }
  if (exitCode !== 0) {
    throw new QuotaError(`WorkBuddy status exited with code ${exitCode}`);
  }

  let raw = '';
  if (typeof result.stdout === 'string') raw = result.stdout;
  else if (Buffer.isBuffer(result.stdout)) raw = result.stdout.toString('utf8');
  if (Buffer.byteLength(raw, 'utf8') > WB_STDOUT_LIMIT_BYTES) {
    throw new QuotaError('WorkBuddy status output too large');
  }
  raw = stripBom(raw).trim();
  if (raw === '') throw new QuotaError('WorkBuddy status returned no output');

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QuotaError('WorkBuddy status returned invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QuotaError('WorkBuddy status returned invalid JSON');
  }
  if (parsed.status !== 'signed-in') {
    throw new QuotaError('WorkBuddy is not signed in');
  }
  const cn = parsed.regions && typeof parsed.regions === 'object' ? parsed.regions.cn : null;
  if (!cn || typeof cn !== 'object' || cn.status !== 'signed-in') {
    throw new QuotaError('WorkBuddy CN region is not signed in');
  }
  // Installed CLI emits `credits: 0` together with a non-null `creditsError`
  // when signed in but the credit lookup failed. That is a quota failure, not a
  // zero balance: discard the message and let the stale fallback keep the last
  // successful balance/lastSuccessAt. A genuine 0 without creditsError is valid.
  if (cn.creditsError !== undefined && cn.creditsError !== null) {
    throw new QuotaError('WorkBuddy credits unavailable');
  }
  const balance = cn.credits;
  if (typeof balance !== 'number' || !Number.isFinite(balance)) {
    throw new QuotaError('WorkBuddy credits unavailable');
  }
  return {
    windows: [],
    credits: { balance, unit: 'credits' },
    plan: null,
    accounts: null,
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function numberOption(value, fallback, { allowZero = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (allowZero ? value < 0 : value <= 0) return fallback;
  return value;
}

function cloneJsonLike(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * Create the quota service.
 *
 * @param {object} [options]
 * @param {string} [options.homeDir]          default os.homedir()
 * @param {typeof fetch} [options.fetchImpl]  injectable fetch (tests)
 * @param {(name: string) => Promise<string|undefined>} [options.getCredential]
 * @param {object} [options.env]              default process.env
 * @param {() => number} [options.now]        injectable ms clock
 * @param {() => Promise<{stdout:string, stderr?:string, code?:number}>} [options.runWorkbuddy]
 * @param {number} [options.cacheTtlMs]       default 60000
 * @param {number} [options.agyMaxAgeMs]      source sample lifetime, default 4500000
 * @param {number} [options.timeoutMs]        default 15000
 */
export function createQuotaService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() !== ''
    ? opts.homeDir
    : os.homedir();
  const fetchImpl = typeof opts.fetchImpl === 'function'
    ? opts.fetchImpl
    : (...args) => globalThis.fetch(...args);
  const getCredential = typeof opts.getCredential === 'function' ? opts.getCredential : undefined;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const cacheTtlMs = numberOption(opts.cacheTtlMs, DEFAULT_CACHE_TTL_MS, { allowZero: true });
  const agyMaxAgeMs = numberOption(opts.agyMaxAgeMs, AGY_MAX_AGE_MS);
  const timeoutMs = numberOption(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const customWorkbuddyRunner = typeof opts.runWorkbuddy === 'function' ? opts.runWorkbuddy : null;
  const defaultWorkbuddyRunner = makeDefaultWorkbuddyRunner({ env, homeDir, timeoutMs });

  const currentMs = () => {
    try {
      const v = Number(nowFn());
      if (Number.isFinite(v)) return v;
    } catch {
      // fall through
    }
    return Date.now();
  };

  const entries = {};
  for (const id of QUOTA_PROVIDER_IDS) {
    entries[id] = {
      id,
      label: LABELS[id],
      data: null,            // last successful payload { windows, credits, plan, accounts }
      hasSuccess: false,
      lastSuccessAt: null,   // ISO of last success
      updatedAt: null,       // ISO of last attempt (success or failure)
      cacheAt: null,         // ms timestamp of last attempt; null => expired/invalidated
      ok: false,             // outcome of the last attempt
      error: null,           // controlled error string of the last attempt
      inFlight: null,        // shared promise for concurrent callers
      generation: 0,         // increments per attempt; only the winner may commit
    };
  }
  let topUpdatedMs = null;

  const adapters = {
    'opencode-go': ({ signal }) => fetchOpencodeGo({ fetchImpl, getCredential, homeDir, timeoutMs, signal }),
    agy: ({ deadline }) => readAgyQuota({ homeDir, deadline }),
    codex: ({ deadline }) => readCodexQuota({ homeDir, deadline }),
    workbuddy: ({ signal }) => readWorkbuddyQuota({
      customRunner: customWorkbuddyRunner,
      defaultRunner: defaultWorkbuddyRunner,
      signal,
    }),
  };

  function recordAttempt(entry, attemptMs) {
    const iso = isoFromMs(attemptMs);
    entry.updatedAtMs = attemptMs;
    entry.updatedAt = iso;
    entry.cacheAt = attemptMs;
    if (topUpdatedMs === null || attemptMs > topUpdatedMs) topUpdatedMs = attemptMs;
    return iso;
  }

  /**
   * Run one adapter attempt under the whole-attempt timeout budget.
   * The race commits exactly once: either the adapter settles first or the timer
   * wins. A late adapter result/rejection belongs to an already-abandoned race,
   * is swallowed by the attached rejection handler (no unhandled rejection), and
   * can never overwrite the cache. `generation` adds a second guard against stale
   * commits if a retry has already superseded this attempt.
   */
  async function attempt(id, generation) {
    const entry = entries[id];
    const timeoutMessage = TIMEOUT_MESSAGES[id] || `${entry.label} quota check timed out`;
    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    let timer = null;
    let settled = false;

    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        if (settled) return;
        try {
          controller.abort();
        } catch {
          // ignore abort listener failures
        }
        resolve({ timedOut: true });
      }, timeoutMs);
    });

    // Both settlement paths are handled here, so late rejections are never unhandled.
    const adapterPromise = Promise.resolve()
      .then(() => adapters[id]({ signal: controller.signal, deadline }))
      .then((data) => ({ data }), (error) => ({ error }));

    let outcome;
    try {
      outcome = await Promise.race([adapterPromise, timeoutPromise]);
    } catch (err) {
      outcome = { error: err };
    } finally {
      settled = true;
      if (timer !== null) clearTimeout(timer);
    }

    // A newer attempt has superseded this one: do not touch the cache at all.
    if (entry.generation !== generation) return entry;

    let data = null;
    let error = null;
    if (outcome && outcome.timedOut) {
      error = timeoutMessage;
    } else if (outcome && outcome.error !== undefined) {
      const err = outcome.error;
      if (err instanceof QuotaError) {
        error = oneLine(err.message, WB_MAX_ERROR_LENGTH) || `${entry.label} quota check failed`;
      } else {
        error = `${entry.label} quota check failed`;
      }
    } else {
      data = outcome ? outcome.data : null;
      if (!data || typeof data !== 'object') {
        error = `${entry.label} returned no data`;
      }
    }
    const attemptMs = currentMs();
    const iso = recordAttempt(entry, attemptMs);
    if (error === null) {
      entry.data = data;
      entry.hasSuccess = true;
      entry.ok = true;
      entry.error = null;
      entry.lastSuccessAt = iso;
    } else {
      entry.ok = false;
      entry.error = error;
      // Previous successful data and lastSuccessAt are intentionally retained.
    }
    return entry;
  }

  function ensure(id, force) {
    const entry = entries[id];
    if (entry.inFlight) return entry.inFlight;
    if (!force && entry.cacheAt !== null && currentMs() - entry.cacheAt < cacheTtlMs) {
      return Promise.resolve(entry);
    }
    const generation = ++entry.generation;
    const p = attempt(id, generation)
      .catch(() => {
        // Absolute safety net: attempt() is already total, but never let a provider
        // rejection escape getSnapshot/refresh.
        try {
          if (entry.generation === generation) {
            const attemptMs = currentMs();
            recordAttempt(entry, attemptMs);
            entry.ok = false;
            entry.error = `${entry.label} quota check failed`;
          }
        } catch {
          // ignore
        }
        return entry;
      })
      .finally(() => {
        if (entry.inFlight === p) entry.inFlight = null;
      });
    entry.inFlight = p;
    return p;
  }

  function itemFor(entry) {
    const item = {
      id: entry.id,
      label: entry.label,
      ok: entry.ok,
      stale: false,
      updatedAt: entry.updatedAt,
      lastSuccessAt: entry.lastSuccessAt,
      error: entry.ok ? null : entry.error,
      windows: [],
      credits: null,
      plan: null,
      accounts: null,
    };
    if (entry.hasSuccess && entry.data) {
      const data = cloneJsonLike(entry.data);
      item.windows = Array.isArray(data.windows) ? data.windows : [];
      item.credits = data.credits ?? null;
      item.plan = data.plan ?? null;
      item.accounts = data.accounts ?? null;
      item.stale = !entry.ok;
    }
    if (entry.id === 'agy') {
      // Re-evaluate even on cache hits and read failures. 'stale' above only
      // describes fallback after a failed read, independently of sample age.
      const now = currentMs();
      item.dataUpdatedAt = entry.data?.dataUpdatedAt ?? null;
      for (const account of item.accounts ?? []) {
        account.dataStale = !account.dataUpdatedAt
          || now - Date.parse(account.dataUpdatedAt) > agyMaxAgeMs
          || account.windows.some((w) => Date.parse(w.resetsAt) <= now);
      }
      item.dataStale = !item.dataUpdatedAt || item.accounts.some((a) => a.dataStale);
    }
    return item;
  }

  function buildSnapshot() {
    return {
      updatedAt: topUpdatedMs === null ? null : isoFromMs(topUpdatedMs),
      items: QUOTA_PROVIDER_IDS.map((id) => itemFor(entries[id])),
    };
  }

  async function collect(forceAll, forceId) {
    await Promise.all(QUOTA_PROVIDER_IDS.map((id) => ensure(
      id,
      forceAll || (forceId !== undefined && id === forceId),
    )));
    return buildSnapshot();
  }

  return {
    /**
     * @param {{ force?: boolean }} [args]
     * @returns {Promise<{ updatedAt: string|null, items: object[] }>}
     */
    async getSnapshot({ force = false } = {}) {
      return collect(Boolean(force), undefined);
    },

    /**
     * Force refresh all providers, or only `provider` when given.
     * Unknown provider ids reject with an Error whose `code` is 'UNKNOWN_PROVIDER'.
     * @param {{ provider?: string }} [args]
     */
    async refresh({ provider } = {}) {
      if (provider === undefined || provider === null) {
        return collect(true, undefined);
      }
      if (typeof provider !== 'string' || !QUOTA_PROVIDER_IDS.includes(provider)) {
        const err = new Error('Unknown quota provider');
        err.code = 'UNKNOWN_PROVIDER';
        throw err;
      }
      return collect(false, provider);
    },

    /** Clear cache timestamps so the next getSnapshot refetches every provider. */
    invalidate() {
      for (const id of QUOTA_PROVIDER_IDS) {
        entries[id].cacheAt = null;
      }
    },
  };
}
