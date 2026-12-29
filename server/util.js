// Small helpers shared by every module. No dependencies on purpose.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const nowIso = () => new Date().toISOString();
export const uid = (prefix = '') =>
  prefix + crypto.randomBytes(6).toString('hex');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function truncate(str, max = 4000) {
  const s = String(str ?? '');
  if (s.length <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.7));
  const tail = s.slice(-Math.floor(max * 0.2));
  return `${head}\n…[${s.length - head.length - tail.length} chars cut]…\n${tail}`;
}

export function safeName(name, fallback = 'untitled') {
  const s = String(name || '')
    .trim()
    .replace(/[^\w.\- ]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return s || fallback;
}

/** Resolve a user/agent supplied path inside a sandbox root. Throws on escape. */
export function resolveInside(root, p) {
  const abs = path.resolve(root, p || '.');
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace: ${p}`);
  }
  return abs;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} kB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function estimateTokens(messages) {
  // ~4 chars per token is good enough for budgeting, deliberately pessimistic.
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) chars += (part.text || '').length;
    }
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 3.5);
}

export async function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tiny serial queue, used to keep one page from being driven twice at once. */
export class Queue {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }
}

/** Server-Sent-Events hub. One connection per UI tab, broadcast to all. */
export class EventHub {
  constructor() {
    this.clients = new Set();
    this.buffer = [];
  }
  add(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    this.clients.add(res);
    for (const evt of this.buffer.slice(-50)) this.send(res, evt);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    res.on('close', () => {
      clearInterval(ping);
      this.clients.delete(res);
    });
  }
  send(res, evt) {
    res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
  }
  emit(type, data = {}) {
    const evt = { type, data: { ...data, at: nowIso() } };
    this.buffer.push(evt);
    if (this.buffer.length > 400) this.buffer.shift();
    for (const res of this.clients) {
      try {
        this.send(res, evt);
      } catch {
        this.clients.delete(res);
      }
    }
  }
}
