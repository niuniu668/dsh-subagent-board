/**
 * Quota service for the Subagent Board plugin.
 *
 * Aggregates four independent providers:
 *   - opencode-go : HTTPS usage API (Bearer credential)
 *   - agy         : ~/.dsh/agy-accounts/pool.json
 *   - codex       : newest ~/.codex/sessions/**.jsonl rollout (fast/fallback path) + `codex app-server --stdio` live JSON-RPC (`account/rateLimits/read`)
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
import { randomUUID } from 'node:crypto';
import nodeFs, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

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
const CODEX_MAX_AGE_MS = 5 * 60 * 60_000;
const CODEX_LIVE_TIMEOUT_MS = 10_000;
const CODEX_LIVE_STDOUT_LIMIT_BYTES = 256 * 1024;
const CODEX_LIVE_CLIENT_INFO = Object.freeze({
  name: 'dsh-subagent-board',
  title: 'Subagent Board',
  version: '0.3.0',
});

const WB_STDOUT_LIMIT_BYTES = 64 * 1024;
const WB_MAX_ERROR_LENGTH = 200;
const WB_AUTH_401_CODE = 'WB_AUTH_401';
const QUOTA_CACHE_VERSION = 1;
const QUOTA_CACHE_MAX_BYTES = 256 * 1024;

/** Controlled, user-presentable adapter error. Message must never carry secrets. */
class QuotaError extends Error {
  constructor(message, code = 'QUOTA_ERROR', fallbackData = null) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    this.fallbackData = fallbackData;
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
  return withStats.slice(0, CODEX_MAX_FILES).map((x) => ({
    file: x.file,
    size: x.size,
    mtimeMs: x.mtimeMs,
  }));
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
    if (parsed) {
      const rawTs = toFiniteNumber(event.timestamp)
        ?? (typeof event.timestamp === 'string' && event.timestamp.trim() !== '' ? event.timestamp.trim() : null);
      const tsIso = rawTs !== null ? resetToIso(rawTs) : null;
      const dataUpdatedAt = tsIso ? isoFromMs(Date.parse(tsIso)) : null;
      found = { ...parsed, dataUpdatedAt };
    }
  }
  return found;
}

export function parseCodexLiveRateLimits(result) {
  const container = result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  const rateLimits = container
    ? (container.rateLimits && typeof container.rateLimits === 'object' && !Array.isArray(container.rateLimits)
        ? container.rateLimits
        : (container.rateLimitsByLimitId && typeof container.rateLimitsByLimitId === 'object'
            && container.rateLimitsByLimitId.codex && typeof container.rateLimitsByLimitId.codex === 'object'
            ? container.rateLimitsByLimitId.codex
            : null))
    : null;
  if (!rateLimits) {
    throw new QuotaError('Codex live quota returned no usage data');
  }
  const windows = [];
  for (const [key, name] of CODEX_WINDOW_SPECS) {
    const w = rateLimits[key];
    if (!w || typeof w !== 'object') continue;
    const used = toFiniteNumber(w.usedPercent ?? w.used_percent);
    if (used === null) continue;
    const rawReset = w.resetsAt ?? w.resets_at;
    const numericReset = toFiniteNumber(rawReset);
    windows.push({
      id: key,
      name,
      usedPercent: used,
      remainingPercent: clamp(100 - used, 0, 100),
      resetsAt: resetToIso(numericReset !== null ? numericReset : rawReset),
    });
  }
  if (windows.length === 0) {
    throw new QuotaError('Codex live quota returned no usage windows');
  }
  const rawPlan = typeof rateLimits.planType === 'string'
    ? rateLimits.planType
    : (typeof rateLimits.plan_type === 'string' ? rateLimits.plan_type : '');
  const plan = rawPlan.trim() || null;
  return { windows, plan, credits: null, accounts: null, dataSource: 'live' };
}

export function isCodexDataStale(data, now, codexMaxAgeMs = CODEX_MAX_AGE_MS) {
  if (!data || typeof data !== 'object') return true;
  if (data.liveFallbackFailed) return true;
  const updatedMs = data.dataUpdatedAt ? Date.parse(data.dataUpdatedAt) : NaN;
  if (!Number.isFinite(updatedMs) || now - updatedMs > codexMaxAgeMs) return true;
  const windows = Array.isArray(data.windows) ? data.windows : [];
  for (const w of windows) {
    if (!w || typeof w.resetsAt !== 'string' || w.resetsAt === '') continue;
    const resetMs = Date.parse(w.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= now) return true;
  }
  return false;
}

function sanitizeEnvEntries(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof k === 'string' && k !== '' && typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function resolveCodexProcessEnv(baseEnv, codexEnv, platform = process.platform) {
  const base = sanitizeEnvEntries(baseEnv);
  if (codexEnv === undefined || codexEnv === null) return base;
  let extra = null;
  try {
    extra = typeof codexEnv === 'function' ? codexEnv() : codexEnv;
  } catch {
    extra = null;
  }
  const cleanExtra = sanitizeEnvEntries(extra);
  if (platform === 'win32') {
    // Windows environment variable lookup is case-insensitive; remove colliding
    // base keys (e.g. `http_proxy` vs `HTTP_PROXY`) so `cleanExtra` wins cleanly.
    const extraUpper = new Set(Object.keys(cleanExtra).map((k) => k.toUpperCase()));
    for (const key of Object.keys(base)) {
      if (extraUpper.has(key.toUpperCase()) && !Object.hasOwn(cleanExtra, key)) {
        delete base[key];
      }
    }
  }
  return { ...base, ...cleanExtra };
}

function makeDefaultCodexLiveRunner({
  env,
  codexEnv,
  timeoutMs,
  spawnImpl = spawn,
  platform = process.platform,
}) {
  return function defaultRunCodexLiveRead({ signal, timeoutMs: callTimeoutMs } = {}) {
    const budgetMs = numberOption(callTimeoutMs, timeoutMs);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let killTimer = null;
      let child = null;
      let onAbort = null;
      let stage = 'init';
      let stdoutBytes = 0;
      let overflowed = false;
      let lineBuf = '';
      const decoder = new StringDecoder('utf8');

      const clearTimers = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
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

      const isWin = platform === 'win32';
      const forceKillChild = () => {
        if (!child) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore: process may already have exited
        }
        if (isWin && spawnImpl === spawn && Number.isInteger(child.pid) && child.pid > 0) {
          try {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.on('error', () => {});
            killer.unref?.();
          } catch {
            // ignore
          }
        }
      };

      const closeChild = (forceKill) => {
        if (!child) return;
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        if (forceKill) {
          forceKillChild();
        } else {
          killTimer = setTimeout(() => {
            killTimer = null;
            forceKillChild();
          }, 250);
          killTimer.unref?.();
        }
      };

      const finish = (fn, value, { forceKill = false } = {}) => {
        if (settled) return;
        settled = true;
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
        closeChild(forceKill);
        fn(value);
      };

      const fail = (message, code, { forceKill = true } = {}) => {
        finish(reject, new QuotaError(message, code), { forceKill });
      };

      if (signal && signal.aborted) {
        fail('Codex live quota check timed out', 'CODEX_LIVE_TIMEOUT', { forceKill: false });
        return;
      }

      const childEnv = resolveCodexProcessEnv(env, codexEnv, platform);
      const cmd = isWin ? 'cmd.exe' : 'codex';
      const args = isWin ? ['/d', '/s', '/c', 'codex app-server --stdio'] : ['app-server', '--stdio'];

      try {
        child = spawnImpl(cmd, args, {
          env: childEnv,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        fail('Codex app-server failed to start', 'CODEX_LIVE_SPAWN', { forceKill: false });
        return;
      }

      if (!child || typeof child !== 'object') {
        fail('Codex app-server failed to start', 'CODEX_LIVE_SPAWN', { forceKill: false });
        return;
      }

      if (signal) {
        onAbort = () => {
          fail('Codex live quota check timed out', 'CODEX_LIVE_TIMEOUT', { forceKill: true });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        fail('Codex live quota check timed out', 'CODEX_LIVE_TIMEOUT', { forceKill: true });
      }, budgetMs);

      const writeMessage = (payload) => {
        if (settled) return false;
        try {
          if (!child.stdin || typeof child.stdin.write !== 'function') return false;
          child.stdin.write(`${JSON.stringify(payload)}\n`);
          return true;
        } catch {
          return false;
        }
      };

      const handleLine = (rawLine) => {
        if (settled) return;
        const line = stripBom(String(rawLine)).trim();
        if (line === '') return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return; // tolerate non-JSON lines
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
        const hasOutcome = Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error');
        if (!hasOutcome) return;

        if (msg.id === 1 && stage === 'init') {
          if (Object.hasOwn(msg, 'error') && msg.error !== undefined && msg.error !== null) {
            fail('Codex app-server initialize failed', 'CODEX_LIVE_INIT', { forceKill: true });
            return;
          }
          stage = 'reading';
          const okNotify = writeMessage({ jsonrpc: '2.0', method: 'initialized' });
          const okRead = okNotify && writeMessage({
            jsonrpc: '2.0',
            id: 2,
            method: 'account/rateLimits/read',
            params: { excludeResetCreditDetails: false },
          });
          if (!okRead) {
            fail('Codex app-server communication failed', 'CODEX_LIVE_WRITE', { forceKill: true });
          }
          return;
        }

        if (msg.id === 2 && stage === 'reading') {
          if (Object.hasOwn(msg, 'error') && msg.error !== undefined && msg.error !== null) {
            fail('Codex live quota request failed', 'CODEX_LIVE_RPC', { forceKill: true });
            return;
          }
          let parsed;
          try {
            parsed = parseCodexLiveRateLimits(msg.result);
          } catch (err) {
            const message = err instanceof QuotaError
              ? err.message
              : 'Codex live quota response was invalid';
            fail(message, 'CODEX_LIVE_PARSE', { forceKill: true });
            return;
          }
          stage = 'done';
          finish(resolve, parsed, { forceKill: false });
        }
      };

      const flushTail = () => {
        if (settled) return;
        lineBuf += decoder.end();
        if (lineBuf !== '') {
          const rest = lineBuf;
          lineBuf = '';
          for (const part of rest.split(/\r?\n/)) {
            handleLine(part);
            if (settled) break;
          }
        }
      };

      child.stdin?.on?.('error', () => {});
      // Drain stderr without storing or surfacing it: it can contain arbitrary output.
      child.stderr?.on?.('data', () => {});
      child.stderr?.on?.('error', () => {});
      child.stdout?.on?.('error', () => {});

      child.stdout?.on?.('data', (chunk) => {
        if (settled || overflowed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buf.length;
        if (stdoutBytes > CODEX_LIVE_STDOUT_LIMIT_BYTES) {
          overflowed = true;
          fail('Codex live quota output too large', 'CODEX_LIVE_OVERFLOW', { forceKill: true });
          return;
        }
        lineBuf += decoder.write(buf);
        let nlIdx;
        while (!settled && (nlIdx = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, nlIdx).replace(/\r$/, '');
          lineBuf = lineBuf.slice(nlIdx + 1);
          handleLine(line);
        }
      });

      child.stdout?.on?.('end', () => {
        flushTail();
      });

      child.on?.('error', (err) => {
        const code = err && typeof err === 'object' ? err.code : '';
        const msg = code === 'ENOENT' ? 'Codex CLI not found' : 'Codex app-server failed to start';
        fail(msg, 'CODEX_LIVE_SPAWN', { forceKill: false });
      });

      child.on?.('close', (code) => {
        clearTimers();
        flushTail();
        if (!settled) {
          const exitMsg = typeof code === 'number' && code !== 0
            ? `Codex app-server exited with code ${code}`
            : 'Codex app-server exited before returning quota';
          fail(exitMsg, 'CODEX_LIVE_EXIT', { forceKill: false });
        }
      });

      if (!writeMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: CODEX_LIVE_CLIENT_INFO,
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
      })) {
        fail('Codex app-server communication failed', 'CODEX_LIVE_WRITE', { forceKill: true });
      }
    });
  };
}

async function readCodexLocalQuota({ homeDir, deadline }) {
  const timeoutMessage = TIMEOUT_MESSAGES.codex;
  throwIfExpired(deadline, timeoutMessage);
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');
  const files = await listCodexRolloutFiles(sessionsDir, deadline);
  if (files.length === 0) throw new QuotaError('Codex rollout files not found');
  // Newest file first; files without any usable rate_limits event are ignored and
  // we continue to the next newer rollout. Within a file the last event wins.
  for (const { file, size, mtimeMs } of files) {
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
      const dataUpdatedAt = parsed.dataUpdatedAt ?? isoFromMs(mtimeMs) ?? null;
      return {
        windows: parsed.windows,
        plan: parsed.plan,
        credits: null,
        accounts: null,
        dataUpdatedAt,
        dataSource: 'local',
        liveFallbackFailed: false,
      };
    }
  }
  throw new QuotaError('Codex rate limits not found in recent rollouts');
}

function normalizeCodexLiveResult(raw, readAtMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new QuotaError('Codex live quota returned no usage data');
  }
  const dataUpdatedAt = isoFromMs(readAtMs);
  if (Array.isArray(raw.windows)) {
    const windows = raw.windows
      .filter((w) => w && typeof w === 'object' && toFiniteNumber(w.usedPercent) !== null)
      .map((w) => {
        const used = toFiniteNumber(w.usedPercent);
        return {
          id: typeof w.id === 'string' && w.id ? w.id : 'primary',
          name: typeof w.name === 'string' && w.name ? w.name : '5h',
          usedPercent: used,
          remainingPercent: toFiniteNumber(w.remainingPercent) ?? clamp(100 - used, 0, 100),
          resetsAt: resetToIso(w.resetsAt),
        };
      });
    if (windows.length === 0) {
      throw new QuotaError('Codex live quota returned no usage windows');
    }
    const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim() : null;
    return {
      windows,
      plan,
      credits: null,
      accounts: null,
      dataUpdatedAt,
      dataSource: 'live',
      liveFallbackFailed: false,
    };
  }
  const parsed = parseCodexLiveRateLimits(raw);
  return {
    ...parsed,
    dataUpdatedAt,
    liveFallbackFailed: false,
  };
}

function toControlledCodexLiveError(err) {
  if (err instanceof QuotaError) return err;
  const code = err && typeof err === 'object' ? err.code : '';
  if (code === 'CODEX_LIVE_TIMEOUT' || code === 'ETIMEDOUT' || isAbortLike(err)) {
    return new QuotaError('Codex live quota check timed out', 'CODEX_LIVE_TIMEOUT');
  }
  if (code === 'CODEX_LIVE_OVERFLOW' || code === 'EOVERFLOW') {
    return new QuotaError('Codex live quota output too large', 'CODEX_LIVE_OVERFLOW');
  }
  return new QuotaError('Codex live quota check failed', 'CODEX_LIVE_FAILED');
}

async function readCodexQuota({
  homeDir,
  deadline,
  signal,
  force,
  entry,
  liveReader,
  nowMs,
  codexMaxAgeMs,
  codexLiveTimeoutMs,
}) {
  const timeoutMessage = TIMEOUT_MESSAGES.codex;
  throwIfExpired(deadline, timeoutMessage);
  if (signal && signal.aborted) {
    throw new QuotaError(timeoutMessage);
  }

  let localData = null;
  let localError = null;
  try {
    localData = await readCodexLocalQuota({ homeDir, deadline });
  } catch (err) {
    localError = err instanceof QuotaError ? err : new QuotaError('Codex rollout read failed');
  }

  if (liveReader === null) {
    if (localData) return localData;
    throw localError;
  }

  const now = nowMs();
  const localStale = !localData || isCodexDataStale(localData, now, codexMaxAgeMs);
  if (!force && localData && !localStale) {
    return localData;
  }

  if (signal && signal.aborted) {
    throw new QuotaError(timeoutMessage);
  }
  const remainingMs = typeof deadline === 'number' ? Math.max(1, deadline - Date.now()) : codexLiveTimeoutMs;
  const liveBudgetMs = Math.min(codexLiveTimeoutMs, remainingMs);

  try {
    let task;
    try {
      task = liveReader({ signal, timeoutMs: liveBudgetMs });
    } catch (syncErr) {
      task = Promise.reject(syncErr);
    }
    const rawLive = await task;
    return normalizeCodexLiveResult(rawLive, nowMs());
  } catch (liveErr) {
    const controlled = toControlledCodexLiveError(liveErr);
    const cachedData = entry && entry.hasSuccess && entry.data ? entry.data : null;
    if (localData) {
      const keepCached = Boolean(
        cachedData
        && cachedData.dataUpdatedAt
        && (!localData.dataUpdatedAt || cachedData.dataUpdatedAt > localData.dataUpdatedAt),
      );
      const fallback = keepCached
        ? { ...cloneJsonLike(cachedData), liveFallbackFailed: true }
        : { ...localData, liveFallbackFailed: true };
      throw new QuotaError(controlled.message, controlled.code, fallback);
    }
    if (cachedData) {
      throw new QuotaError(controlled.message, controlled.code, {
        ...cloneJsonLike(cachedData),
        liveFallbackFailed: true,
      });
    }
    throw controlled;
  }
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
  // zero balance: discard the raw message and let the stale fallback keep the
  // last successful balance/lastSuccessAt. Only classify an edge/HTTP 401 into a
  // controlled code without copying upstream text. A genuine 0 without
  // creditsError is valid.
  if (cn.creditsError !== undefined && cn.creditsError !== null) {
    const isAuth401 = typeof cn.creditsError === 'string'
      && /(?:\b401\b|auth rejection)/i.test(cn.creditsError);
    throw new QuotaError('WorkBuddy credits unavailable', isAuth401 ? WB_AUTH_401_CODE : 'QUOTA_ERROR');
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

// ---------------------------------------------------------------------------
// Non-sensitive last-known quota cache (~/.dsh/subagent-board/quota-cache.json)
// ---------------------------------------------------------------------------

function sanitizeIsoTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? isoFromMs(ms) : null;
}

function sanitizeCachedWindow(win) {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return null;
  const usedPercent = toFiniteNumber(win.usedPercent);
  const remainingPercent = toFiniteNumber(win.remainingPercent);
  if (usedPercent === null && remainingPercent === null) return null;
  const safeUsed = usedPercent !== null ? usedPercent : clamp(100 - remainingPercent, 0, 100);
  const safeRem = remainingPercent !== null ? remainingPercent : clamp(100 - usedPercent, 0, 100);
  const id = typeof win.id === 'string' && win.id.trim() !== '' ? win.id.trim().slice(0, 64) : 'window';
  const name = typeof win.name === 'string' && win.name.trim() !== '' ? win.name.trim().slice(0, 64) : id;
  return {
    id,
    name,
    usedPercent: safeUsed,
    remainingPercent: safeRem,
    resetsAt: sanitizeIsoTimestamp(win.resetsAt),
  };
}

function sanitizeCachedCredits(credits) {
  if (!credits || typeof credits !== 'object' || Array.isArray(credits)) return null;
  const balance = toFiniteNumber(credits.balance);
  if (balance === null) return null;
  const unit = typeof credits.unit === 'string' && credits.unit.trim() !== ''
    ? credits.unit.trim().slice(0, 32)
    : 'credits';
  return { balance, unit };
}

/**
 * Strip provider data down to an explicit allowlist of non-sensitive fields
 * before persisting or restoring from `quota-cache.json`. Never stores errors,
 * stacks, tokens, emails, or arbitrary extra fields.
 */
function sanitizeCachedProviderData(providerId, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const plan = typeof raw.plan === 'string' && raw.plan.trim() !== ''
    ? raw.plan.trim().slice(0, 64)
    : null;
  const credits = sanitizeCachedCredits(raw.credits);
  const windows = Array.isArray(raw.windows)
    ? raw.windows.map(sanitizeCachedWindow).filter(Boolean)
    : [];

  if (providerId === 'workbuddy') {
    if (!credits) return null;
    return { windows: [], credits, plan, accounts: null };
  }

  if (providerId === 'agy') {
    const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
    const accounts = [];
    for (let i = 0; i < rawAccounts.length; i++) {
      const acct = rawAccounts[i];
      if (!acct || typeof acct !== 'object' || Array.isArray(acct)) continue;
      const acctWins = Array.isArray(acct.windows)
        ? acct.windows.map(sanitizeCachedWindow).filter(Boolean)
        : [];
      if (acctWins.length === 0) continue;
      const rawId = typeof acct.id === 'string' ? acct.id.trim() : '';
      const hasEmail = rawId.includes('@');
      const safeId = rawId && !hasEmail ? rawId.slice(0, 64) : `account-${i + 1}`;
      const quotaGroup = typeof acct.quotaGroup === 'string' && acct.quotaGroup.trim() !== ''
        ? acct.quotaGroup.trim().slice(0, 32)
        : 'google';
      const dataUpdatedAt = sanitizeIsoTimestamp(acct.dataUpdatedAt);
      accounts.push({
        id: safeId,
        name: safeId,
        windows: acctWins,
        quotaGroup,
        dataUpdatedAt,
        canSync: !hasEmail && Boolean(acct.canSync),
      });
    }
    if (accounts.length === 0) return null;
    const dataUpdatedAt = sanitizeIsoTimestamp(raw.dataUpdatedAt);
    return {
      windows: accounts[0].windows,
      credits: null,
      plan,
      accounts,
      dataUpdatedAt,
    };
  }

  if (providerId === 'codex') {
    if (windows.length === 0) return null;
    const dataUpdatedAt = sanitizeIsoTimestamp(raw.dataUpdatedAt);
    const dataSource = raw.dataSource === 'live' || raw.dataSource === 'local'
      ? raw.dataSource
      : null;
    return { windows, credits: null, plan, accounts: null, dataUpdatedAt, dataSource };
  }

  // opencode-go
  if (windows.length === 0) return null;
  return { windows, credits: null, plan, accounts: null };
}

function loadQuotaCache(cacheFile) {
  const result = {};
  if (!cacheFile) return result;
  try {
    const stat = nodeFs.statSync(cacheFile);
    if (!stat.isFile() || stat.size <= 0 || stat.size > QUOTA_CACHE_MAX_BYTES) return result;
    const raw = stripBom(nodeFs.readFileSync(cacheFile, 'utf8'));
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    if (parsed.version !== QUOTA_CACHE_VERSION) return result;
    const providers = parsed.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return result;
    for (const id of QUOTA_PROVIDER_IDS) {
      const rec = Object.hasOwn(providers, id) ? providers[id] : null;
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const lastSuccessAt = sanitizeIsoTimestamp(rec.lastSuccessAt);
      const data = sanitizeCachedProviderData(id, rec.data);
      if (!lastSuccessAt || !data) continue;
      result[id] = { lastSuccessAt, data };
    }
  } catch {
    // Missing, unreadable, or corrupt cache is ignored safely.
  }
  return result;
}

function saveQuotaCache(cacheFile, entries) {
  if (!cacheFile) return;
  try {
    const providers = {};
    for (const id of QUOTA_PROVIDER_IDS) {
      const entry = entries[id];
      if (!entry || !entry.hasSuccess || !entry.data) continue;
      const lastSuccessAt = sanitizeIsoTimestamp(entry.lastSuccessAt);
      const data = sanitizeCachedProviderData(id, entry.data);
      if (!lastSuccessAt || !data) continue;
      providers[id] = { lastSuccessAt, data };
    }
    const payload = JSON.stringify({
      version: QUOTA_CACHE_VERSION,
      providers,
    }, null, 2) + '\n';
    nodeFs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const temp = `${cacheFile}.${randomUUID()}.tmp`;
    const fd = nodeFs.openSync(temp, 'wx', 0o600);
    try {
      try {
        nodeFs.writeFileSync(fd, payload, 'utf8');
      } finally {
        nodeFs.closeSync(fd);
      }
      nodeFs.renameSync(temp, cacheFile);
    } catch (err) {
      try {
        nodeFs.rmSync(temp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  } catch {
    // Best-effort persistence: never fail quota refresh or log errors.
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
 * @param {object|(() => object|undefined)} [options.codexEnv] extra env overlay for Codex live RPC
 * @param {() => number} [options.now]        injectable ms clock
 * @param {() => Promise<{stdout:string, stderr?:string, code?:number}>} [options.runWorkbuddy]
 * @param {((opts: {signal?: AbortSignal, timeoutMs?: number}) => Promise<object>)|null} [options.runCodexLiveRead]
 * @param {typeof spawn} [options.spawnImpl]  injectable child_process.spawn (tests)
 * @param {string} [options.codexPlatform]    injectable platform for Codex spawn command (tests)
 * @param {number} [options.cacheTtlMs]       default 60000
 * @param {number} [options.agyMaxAgeMs]      source sample lifetime, default 4500000
 * @param {number} [options.codexMaxAgeMs]    Codex rollout sample lifetime, default 18000000
 * @param {number} [options.codexLiveTimeoutMs] Codex live RPC timeout, default 10000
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
  const codexMaxAgeMs = numberOption(opts.codexMaxAgeMs, CODEX_MAX_AGE_MS);
  const codexLiveTimeoutMs = numberOption(opts.codexLiveTimeoutMs, CODEX_LIVE_TIMEOUT_MS);
  const timeoutMs = numberOption(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const customWorkbuddyRunner = typeof opts.runWorkbuddy === 'function' ? opts.runWorkbuddy : null;
  const persistCache = opts.persistCache !== false;
  const cacheFile = persistCache
    ? (typeof opts.cachePath === 'string' && opts.cachePath.trim() !== ''
        ? opts.cachePath
        : path.join(homeDir, '.dsh', 'subagent-board', 'quota-cache.json'))
    : null;
  const defaultWorkbuddyRunner = makeDefaultWorkbuddyRunner({ env, homeDir, timeoutMs });
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
  const codexPlatform = typeof opts.codexPlatform === 'string' && opts.codexPlatform
    ? opts.codexPlatform
    : process.platform;
  const codexLiveReader = opts.runCodexLiveRead === null || opts.runCodexLiveRead === false
    ? null
    : (typeof opts.runCodexLiveRead === 'function'
        ? opts.runCodexLiveRead
        : makeDefaultCodexLiveRunner({
            env,
            codexEnv: opts.codexEnv,
            timeoutMs: codexLiveTimeoutMs,
            spawnImpl,
            platform: codexPlatform,
          }));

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
  const persisted = loadQuotaCache(cacheFile);
  for (const id of QUOTA_PROVIDER_IDS) {
    const cached = Object.hasOwn(persisted, id) ? persisted[id] : null;
    entries[id] = {
      id,
      label: LABELS[id],
      data: cached ? cached.data : null,            // last successful payload { windows, credits, plan, accounts }
      hasSuccess: Boolean(cached),
      lastSuccessAt: cached ? cached.lastSuccessAt : null,   // ISO of last success
      updatedAt: null,       // ISO of last attempt (success or failure)
      cacheAt: null,         // ms timestamp of last attempt; null => expired/invalidated
      ok: false,             // outcome of the last attempt
      error: null,           // controlled error string of the last attempt
      errorCode: null,       // controlled optional error code (e.g. WB_AUTH_401)
      inFlight: null,        // shared promise for concurrent callers
      generation: 0,         // increments per attempt; only the winner may commit
    };
  }
  let topUpdatedMs = null;

  const adapters = {
    'opencode-go': ({ signal }) => fetchOpencodeGo({ fetchImpl, getCredential, homeDir, timeoutMs, signal }),
    agy: ({ deadline }) => readAgyQuota({ homeDir, deadline }),
    codex: ({ deadline, signal, force, entry }) => readCodexQuota({
      homeDir,
      deadline,
      signal,
      force,
      entry,
      liveReader: codexLiveReader,
      nowMs: currentMs,
      codexMaxAgeMs,
      codexLiveTimeoutMs,
    }),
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
  async function attempt(id, generation, { force = false } = {}) {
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
      .then(() => adapters[id]({ signal: controller.signal, deadline, force, entry }))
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
    let errorCode = null;
    if (outcome && outcome.timedOut) {
      error = timeoutMessage;
    } else if (outcome && outcome.error !== undefined) {
      const err = outcome.error;
      if (err instanceof QuotaError) {
        error = oneLine(err.message, WB_MAX_ERROR_LENGTH) || `${entry.label} quota check failed`;
        if (err.code === WB_AUTH_401_CODE) errorCode = WB_AUTH_401_CODE;
        if (err.fallbackData && typeof err.fallbackData === 'object') {
          entry.data = err.fallbackData;
          entry.hasSuccess = true;
        }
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
      entry.errorCode = null;
      entry.lastSuccessAt = iso;
      saveQuotaCache(cacheFile, entries);
    } else {
      entry.ok = false;
      entry.error = error;
      entry.errorCode = errorCode;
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
    const p = attempt(id, generation, { force })
      .catch(() => {
        // Absolute safety net: attempt() is already total, but never let a provider
        // rejection escape getSnapshot/refresh.
        try {
          if (entry.generation === generation) {
            const attemptMs = currentMs();
            recordAttempt(entry, attemptMs);
            entry.ok = false;
            entry.error = `${entry.label} quota check failed`;
            entry.errorCode = null;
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
    if (!entry.ok && entry.errorCode === WB_AUTH_401_CODE) {
      item.errorCode = WB_AUTH_401_CODE;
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
    } else if (entry.id === 'codex') {
      const now = currentMs();
      item.dataUpdatedAt = entry.data?.dataUpdatedAt ?? null;
      item.dataSource = entry.data?.dataSource ?? null;
      item.dataStale = entry.hasSuccess && entry.data
        ? isCodexDataStale(entry.data, now, codexMaxAgeMs)
        : false;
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
