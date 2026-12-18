import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const keys = ['model', 'model_reasoning_effort'];
const unsafeConfig = () => new Error('Cannot safely edit top-level strings in Codex config.toml');
const configConflict = () => {
  const error = new Error('Codex config changed on disk; reload and try again');
  error.name = 'CodexConfigConflictError';
  error.code = 'CODEX_CONFIG_CONFLICT';
  return error;
};

function rawPair(source) {
  return {
    model: source.fields.get('model')?.value ?? null,
    effort: source.fields.get('model_reasoning_effort')?.value ?? null,
  };
}

function sameRawPair(a, b) {
  return (a?.model ?? null) === (b?.model ?? null) && (a?.effort ?? null) === (b?.effort ?? null);
}

// Consume one TOML string, including up to two quotes immediately before a triple delimiter.
function stringEnd(text, start) {
  const quote = text[start];
  const triple = text.startsWith(quote.repeat(3), start);
  for (let i = start + (triple ? 3 : 1); i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') {
      i++;
    } else if (text[i] === quote) {
      if (!triple) return i + 1;
      if (text.startsWith(quote.repeat(3), i)) {
        let end = i + 3;
        while (end < i + 5 && text[end] === quote) end++;
        return end;
      }
    } else if (!triple && text[i] === '\n') {
      throw unsafeConfig();
    }
  }
  throw unsafeConfig();
}

function stringValue(token) {
  const width = token.startsWith(token[0].repeat(3)) ? 3 : 1;
  let value = token.slice(width, -width).replace(/\r\n/g, '\n');
  if (width === 3) value = value.replace(/^\n/, '');
  if (token[0] === "'") return value;
  const escapes = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
  return value.replace(/\\([ \t]*\n\s*|u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{2}|.)/g, (_, code) => {
    if (code.includes('\n')) return '';
    if (Object.hasOwn(escapes, code)) return escapes[code];
    const point = parseInt(code.slice(1), 16);
    if (!Number.isInteger(point) || point > 0x10ffff) throw unsafeConfig();
    return String.fromCodePoint(point);
  });
}

// Only a new statement can start a table or a root assignment. Ignore lookalikes
// inside strings, comments, arrays and inline tables, even across physical lines.
function nextStatement(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = stringEnd(text, i) - 1;
    } else if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) break;
      i = newline - 1;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      if (--depth < 0) throw unsafeConfig();
    } else if (ch === '\n' && !depth) {
      return i + 1;
    }
  }
  if (depth) throw unsafeConfig();
  return text.length;
}

function scan(text) {
  // Scan every table/array-table header line: a table whose first decoded path
  // component names a target key would collide with the root scalar we edit.
  for (const line of text.split(/\r?\n/)) {
    const opener = /^[ \t]*\[\[?/.exec(line);
    if (!opener) continue;
    let at = opener[0].length;
    while (line[at] === ' ' || line[at] === '\t') at++;
    let first = null;
    if (line[at] === '"' || line[at] === "'") {
      try {
        const end = stringEnd(line, at);
        first = stringValue(line.slice(at, end));
      } catch {
        continue;
      }
    } else {
      const part = /^[A-Za-z0-9_-]+/.exec(line.slice(at));
      first = part ? part[0] : null;
    }
    if (first !== null && keys.includes(first)) throw unsafeConfig();
  }
  const fields = new Map();
  let offset = 0;
  while (offset < text.length) {
    let pos = offset;
    while (text[pos] === ' ' || text[pos] === '\t') pos++;
    if (text[pos] === '[') break;
    const next = nextStatement(text, pos);
    const match = /^([A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')[ \t]*([.=])[ \t]*/.exec(text.slice(pos, next));
    if (match) {
      const key = /^["']/.test(match[1]) ? stringValue(match[1]) : match[1];
      if (keys.includes(key)) {
        const start = pos + match[0].length;
        if (fields.has(key) || match[2] !== '=' || !['"', "'"].includes(text[start])) {
          throw unsafeConfig();
        }
        const end = stringEnd(text, start);
        if (!/^[ \t]*(?:#|(?:\r?\n)?$)/.test(text.slice(end, next))) throw unsafeConfig();
        fields.set(key, { start, end, value: stringValue(text.slice(start, end)) });
      }
    }
    offset = next;
  }
  return { fields, offset };
}

function snapshot(homeDir) {
  const path = resolve(homeDir, '.codex', 'config.toml');
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    bytes = null;
  }
  if (bytes && !isUtf8(bytes)) throw unsafeConfig();
  const raw = bytes?.toString('utf8') ?? '';
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = raw.slice(bom.length);
  return { path, bytes, bom, text, ...scan(text) };
}

export function readCodexConfig({ homeDir = homedir() } = {}) {
  const { path, bytes, fields } = snapshot(homeDir);
  return {
    path, exists: bytes !== null,
    model: fields.get('model')?.value ?? null,
    effort: fields.get('model_reasoning_effort')?.value ?? null,
  };
}

function patch({ text, fields, offset, bom }, values) {
  const newline = text.match(/\r?\n/)?.[0] ?? '\n';
  const edits = [];
  let insert = '';
  for (const key of keys) {
    const field = fields.get(key);
    if (field?.value === values[key]) continue;
    const value = JSON.stringify(values[key]);
    if (field) edits.push({ ...field, value });
    else insert += key + ' = ' + value + newline;
  }
  if (insert) {
    if (offset && text[offset - 1] !== '\n') insert = newline + insert;
    edits.push({ start: offset, end: offset, value: insert });
  }
  if (!edits.length) return null;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + value + text.slice(end);
  }
  return bom + text;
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
  throw new Error('Invalid Codex backup date');
}

function targetBytes(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function updateAttempt({ homeDir, model, effort, now, expected, _beforeRename }) {
  for (const [name, value] of Object.entries({ model, effort })) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
      throw new TypeError('Invalid Codex ' + name + ' (expected letters, digits, dot, underscore or hyphen)');
    }
  }
  const source = snapshot(homeDir);
  const { path, bytes } = source;
  if (expected !== undefined && !sameRawPair(rawPair(source), expected)) throw configConflict();
  const output = patch(source, { model, model_reasoning_effort: effort });
  if (output === null) return { retry: false, result: { path, backupPath: null, changed: false, model, effort } };

  await mkdir(dirname(path), { recursive: true });
  const backupPath = bytes === null ? null : await backup(path, bytes, now);
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeExclusive(temp, output);
  try {
    if (typeof _beforeRename === 'function') await _beforeRename({ path, source });
    // If another writer changed, created or removed the target after our
    // snapshot, never replace its work: discard this attempt and retry from
    // fresh bytes (with a fresh backup).
    const current = targetBytes(path);
    const unchanged = bytes === null ? current === null : current !== null && current.equals(bytes);
    if (!unchanged) {
      await rm(temp, { force: true });
      if (backupPath) await rm(backupPath, { force: true });
      return { retry: true };
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return { retry: false, result: { path, backupPath, changed: true, model, effort } };
}

async function update(request) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const outcome = await updateAttempt(request);
    if (!outcome.retry) return outcome.result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Codex config changed while it was being updated; please retry');
}

let pending = Promise.resolve();

export function updateCodexConfig({ homeDir = homedir(), model, effort, now = new Date(), expected, _beforeRename } = {}) {
  // Capture the request before yielding, even when callers reuse their options object.
  const request = {
    homeDir, model, effort, now: new Date(now.getTime()), _beforeRename,
    expected: expected === undefined ? undefined : { model: expected.model ?? null, effort: expected.effort ?? null },
  };
  const result = pending.then(() => update(request));
  pending = result.catch(() => {}); // A failed request must not block later saves.
  return result;
}
