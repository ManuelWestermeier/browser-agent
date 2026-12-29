// Teach mode. You drive the browser yourself; a recorder turns your clicks and
// typing into a replayable skill. Works two ways:
//   1. managed/attach context -> recorder injected into the page, events come
//      back through a playwright binding.
//   2. your own browser -> same recorder ships inside the extension, which also
//      lets the agent drive that tab (ExtensionDriver, command queue below).
import { PATHS } from './config.js';
import { nowIso, readJson, sleep, truncate, uid, writeJson } from './util.js';
import fs from 'node:fs';
import path from 'node:path';

export const RECORDER_SRC = `(() => {
  if (window.__baRecorder) return;
  const send = (evt) => {
    try {
      if (typeof window.__baRecord === 'function') window.__baRecord(evt);
      else if (window.__baToExtension) window.__baToExtension(evt);
    } catch (e) {}
  };
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && !/^[0-9]/.test(el.id)) return '#' + CSS.escape(el.id);
    const tid = el.getAttribute('data-testid');
    if (tid) return '[data-testid="' + tid + '"]';
    const nm = el.getAttribute('name');
    if (nm) return el.tagName.toLowerCase() + '[name="' + nm + '"]';
    const al = el.getAttribute('aria-label');
    if (al) return el.tagName.toLowerCase() + '[aria-label="' + al.replace(/"/g, '\\\\"') + '"]';
    const parts = [];
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 7) {
      let sel = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) sel += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(sel);
      if (node === document.body) break;
      node = parent;
    }
    return parts.join(' > ');
  };
  const label = (el) => norm(
    el.getAttribute('aria-label') ||
    el.getAttribute('placeholder') ||
    el.getAttribute('title') ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.innerText ||
    el.value || ''
  );
  const interactive = (el) => {
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 5) {
      const tag = node.tagName.toLowerCase();
      if (['a', 'button', 'input', 'select', 'textarea', 'summary', 'label'].includes(tag)) return node;
      if (node.getAttribute('role') && /button|link|tab|menuitem|checkbox|option/.test(node.getAttribute('role'))) return node;
      if (node.getAttribute('contenteditable') === 'true') return node;
      node = node.parentElement;
    }
    return el;
  };
  let lastMousedown = 0;
  window.addEventListener('mousedown', (e) => {
    lastMousedown = Date.now();
    const el = interactive(e.target);
    if (!el) return;
    send({ kind: 'click', selector: cssPath(el), label: label(el), tag: el.tagName.toLowerCase(), url: location.href, file: el.type === 'file' });
  }, true);
  window.addEventListener('click', (e) => {
    if (Date.now() - lastMousedown < 400) return;
    const el = interactive(e.target);
    if (!el) return;
    send({ kind: 'click', selector: cssPath(el), label: label(el), tag: el.tagName.toLowerCase(), url: location.href });
  }, true);
  const typeTimers = new WeakMap();
  window.addEventListener('input', (e) => {
    const el = interactive(e.target);
    if (!el || !('value' in el)) return;
    clearTimeout(typeTimers.get(el));
    typeTimers.set(el, setTimeout(() => {
      send({ kind: 'fill', selector: cssPath(el), value: String(el.value).slice(0, 500), label: label(el), tag: el.tagName.toLowerCase(), url: location.href, sensitive: el.type === 'password' });
    }, 600));
  }, true);
  window.addEventListener('change', (e) => {
    const el = e.target;
    if (el && el.tagName === 'SELECT') {
      send({ kind: 'select', selector: cssPath(el), value: el.value, label: label(el), url: location.href });
    }
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const el = interactive(e.target);
      send({ kind: 'press', key: 'Enter', selector: el ? cssPath(el) : '', label: el ? label(el) : '', url: location.href });
    }
  }, true);
  window.addEventListener('submit', (e) => {
    send({ kind: 'submit', selector: cssPath(e.target), url: location.href });
  }, true);
  window.__baRecorder = { version: 1, stop() { window.__baRecorder = null; } };
  send({ kind: 'armed', url: location.href });
})();`;

/** Turn raw events into a deterministic, replayable step list. */
export function compileSkill(events, { name, host } = {}) {
  const steps = [];
  let lastKey = '';
  const clean = (s) => String(s || '').trim();
  // The starting host comes from the first event that carries a URL — including
  // the "armed" event the recorder sends when recording starts.
  const firstUrl = events.find((e) => e && e.url)?.url || '';
  const startHost = host || hostOf(firstUrl);
  for (const evt of events) {
    if (!evt || evt.kind === 'armed' || evt.kind === 'scroll') continue;
    if (evt.kind === 'click') {
      if (!evt.selector) continue;
      // Clicking into an input is focus noise — the fill step covers it.
      if (['input', 'textarea', 'select'].includes(String(evt.tag || '').toLowerCase())) continue;
      const key = `click:${evt.selector}`;
      if (key === lastKey) continue; // double-fired
      lastKey = key;
      steps.push({ action: 'click', selector: evt.selector, label: clean(evt.label), url: evt.url || '' });
    } else if (evt.kind === 'fill') {
      if (!evt.selector) continue;
      lastKey = '';
      const prev = steps[steps.length - 1];
      if (prev && prev.action === 'fill' && prev.selector === evt.selector) {
        prev.value = evt.value;
        prev.sensitive = evt.sensitive || prev.sensitive;
        continue;
      }
      // Drop a fill that is immediately followed by a click on the same element
      // (usually the label click that focuses the input).
      if (prev && prev.action === 'click' && prev.selector === evt.selector) steps.pop();
      if (evt.sensitive) {
        const varName = `BA_SECRET_${String(evt.label || evt.selector || 'field').toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24)}`;
        steps.push({ action: 'fill', selector: evt.selector, value: `{{env:${varName}}}`, label: clean(evt.label), sensitive: true, url: evt.url || '' });
        continue;
      }
      steps.push({ action: 'fill', selector: evt.selector, value: evt.value, label: clean(evt.label), sensitive: false, url: evt.url || '' });
    } else if (evt.kind === 'select') {
      lastKey = '';
      steps.push({ action: 'select', selector: evt.selector, value: evt.value, label: clean(evt.label) });
    } else if (evt.kind === 'press') {
      if (evt.key === 'Enter' && steps[steps.length - 1]?.action === 'fill') {
        steps[steps.length - 1].submit = true;
        continue;
      }
      steps.push({ action: 'press', key: evt.key || 'Enter', selector: evt.selector || '' });
    } else if (evt.kind === 'submit') {
      const prev = steps[steps.length - 1];
      if (prev?.action === 'fill') prev.submit = true;
      else steps.push({ action: 'press', key: 'Enter', selector: evt.selector || '' });
    } else if (evt.kind === 'nav') {
      const prev = steps[steps.length - 1];
      if (prev?.action === 'goto' && prev.url === evt.url) continue;
      steps.push({ action: 'goto', url: evt.url });
    }
  }
  // A run of steps with no navigation in between inherits the starting URL.
  return {
    name: name || `skill-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`,
    host: startHost || hostOf(steps[0]?.url || ''),
    steps: steps.slice(0, 80),
    createdAt: nowIso(),
  };
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Replace {{env:NAME}} placeholders with values from the environment. */
export function resolveTemplate(value) {
  const missing = [];
  const out = String(value ?? '').replace(/\{\{env:([A-Z0-9_]+)\}\}/g, (_m, name) => {
    const v = process.env[name];
    if (v == null || v === '') {
      missing.push(name);
      return '';
    }
    return v;
  });
  return { value: out, missing };
}

/** Replay a compiled skill against any driver that supports selectors. */
export async function replaySkill(skill, driver, log = () => {}) {
  const result = { ok: true, steps: 0, errors: [] };
  for (const step of skill.steps || []) {
    result.steps += 1;
    try {
      if (step.action === 'goto' && step.url) {
        log(`goto ${step.url}`);
        await driver.goto(step.url);
      } else if (step.action === 'click') {
        log(`click ${step.label || step.selector}`);
        await driver.clickSelector(step.selector, { optional: true });
        await sleep(350);
      } else if (step.action === 'fill') {
        const resolved = resolveTemplate(step.value);
        if (resolved.missing.length) {
          result.ok = false;
          result.errors.push(`set ${resolved.missing.join(', ')} in .env to replay this skill (secret field ${step.selector})`);
          continue;
        }
        log(`fill ${step.selector}`);
        await driver.fillSelector(step.selector, resolved.value ?? '', { submit: step.submit });
      } else if (step.action === 'select') {
        await driver.selectSelector(step.selector, step.value);
      } else if (step.action === 'press') {
        if (step.selector) await driver.focusSelector(step.selector).catch(() => {});
        await driver.press(step.key || 'Enter');
      } else if (step.action === 'wait') {
        await driver.waitFor({ ms: step.ms || 1000, selector: step.selector || '' });
      } else if (step.action === 'extract') {
        const text = await driver.extract({ selector: step.selector || 'body', max: step.max || 4000 });
        result.text = truncate(`${result.text || ''}\n${text}`, 8000);
      }
      await sleep(120);
    } catch (err) {
      result.ok = false;
      result.errors.push(`${step.action} ${step.selector || step.url || ''}: ${err.message}`);
      if (result.errors.length > 4) break;
      await sleep(300);
    }
  }
  return result;
}

/** Owns in-flight teach recordings for playwright-driven contexts. */
export class TeachManager {
  constructor({ hub, store, browser }) {
    this.hub = hub;
    this.store = store;
    this.browser = browser;
    this.sessions = new Map(); // contextId -> session
    this.lastSkill = null;
  }

  get(contextId) {
    return this.sessions.get(contextId) || null;
  }

  list() {
    return [...this.sessions.values()].map((s) => ({ contextId: s.contextId, name: s.name, events: s.events.length, startedAt: s.startedAt }));
  }

  async start(contextId, { name } = {}) {
    const rec = this.store.contexts.get(contextId);
    if (!rec) throw new Error('context not found');
    const session = await this.browser.open(rec);
    if (!session.context?.exposeBinding) throw new Error('this context cannot be recorded (no live browser)');

    const teach = {
      id: uid('teach_'),
      contextId,
      name: name || `teach-${new Date().toISOString().slice(11, 19)}`,
      events: [],
      startedAt: nowIso(),
      host: '',
    };
    this.sessions.set(contextId, teach);

    await session.context.exposeBinding('__baRecord', (_source, evt) => {
      const live = this.sessions.get(contextId);
      if (!live || !evt) return;
      live.events.push({ ...evt, ts: Date.now() });
      if (evt.url && !live.host) live.host = hostOf(evt.url);
      this.hub?.emit('teach', { contextId, kind: evt.kind, label: evt.label || evt.value || evt.url || '', count: live.events.length });
    });

    await session.context.addInitScript({ content: RECORDER_SRC });
    for (const page of session.context.pages()) {
      await page.evaluate(RECORDER_SRC).catch(() => {});
      page.on('framenavigated', (frame) => {
        if (frame !== page.mainFrame()) return;
        const live = this.sessions.get(contextId);
        if (!live) return;
        live.events.push({ kind: 'nav', url: frame.url(), ts: Date.now() });
        this.hub?.emit('teach', { contextId, kind: 'nav', label: frame.url(), count: live.events.length });
      });
    }

    this.hub?.emit('teach', { contextId, state: 'recording', name: teach.name });
    return { ok: true, recording: teach.name, contextId, hint: 'Use the browser window normally. Stop when done to save the skill.' };
  }

  async stop(contextId, { name } = {}) {
    const teach = this.sessions.get(contextId);
    if (!teach) throw new Error('not recording this context');
    this.sessions.delete(contextId);
    const compiled = compileSkill(teach.events, { name: name || teach.name, host: teach.host });
    if (!compiled.steps.length) {
      this.hub?.emit('teach', { contextId, state: 'stopped', events: teach.events.length });
      return { ok: false, error: 'no usable steps recorded — click something in the page and try again', events: teach.events.length };
    }
    const skill = this.store.skills.add({ ...compiled, source: 'teach', note: `${teach.events.length} events` });
    this.lastSkill = skill;
    this.hub?.emit('teach', { contextId, state: 'saved', name: skill.name, steps: skill.steps.length });
    return { ok: true, skill };
  }

  /** Ingest events coming from the extension instead of the binding. */
  ingestExternal(contextId, events, meta = {}) {
    let teach = this.sessions.get(contextId);
    if (!teach) {
      teach = { id: uid('teach_'), contextId, name: meta.name || 'teach-ext', events: [], startedAt: nowIso(), host: meta.host || '' };
      this.sessions.set(contextId, teach);
      this.hub?.emit('teach', { contextId, state: 'recording', name: teach.name, source: 'extension' });
    }
    for (const evt of events || []) {
      teach.events.push({ ...evt, ts: Date.now() });
      if (evt.url && !teach.host) teach.host = hostOf(evt.url);
      this.hub?.emit('teach', { contextId, kind: evt.kind, label: evt.label || evt.value || evt.url || '', count: teach.events.length, source: 'extension' });
    }
    return { ok: true, count: teach.events.length };
  }
}

// ---------------------------------------------------------------------------
// Extension driver: the agent drives whatever tab the extension is on, through
// a long-poll command queue. Same method surface as PlaywrightDriver so the
// tools do not care which one they got.
// ---------------------------------------------------------------------------
export class ExtensionDriver {
  constructor(contextId, session) {
    this.kind = 'extension';
    this.contextId = contextId;
    this.session = session;
    this.page = null;
    this.context = null;
  }

  async command(name, args = {}, timeoutMs = 25000) {
    const id = uid('cmd_');
    const cmd = { id, name, args, createdAt: Date.now() };
    this.session.queue.push(cmd);
    this.session.pending.set(id, cmd);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (cmd.result) {
        this.session.pending.delete(id);
        return cmd.result;
      }
      await sleep(120);
    }
    this.session.pending.delete(id);
    throw new Error(`extension did not answer "${name}" in ${timeoutMs}ms (is the tab still open?)`);
  }

  async goto(url) {
    const target = /^[a-z]+:/i.test(url) ? url : `https://${url}`;
    return this.command('goto', { url: target }, 40000);
  }
  async back() {
    return this.command('back', {});
  }
  async forward() {
    return this.command('forward', {});
  }
  async reload() {
    return this.command('reload', {});
  }
  async snapshot() {
    const snap = await this.command('snapshot', {});
    return formatExtSnapshot(snap);
  }
  async snapshotRaw() {
    return this.command('snapshot', {});
  }
  async click(ref) {
    return this.command('click', { ref });
  }
  async clickSelector(selector, { optional = false } = {}) {
    return this.command('click', { selector, optional });
  }
  async fill(ref, text, opts = {}) {
    return this.command('fill', { ref, text, submit: opts.submit });
  }
  async fillSelector(selector, text, opts = {}) {
    return this.command('fill', { selector, text, submit: opts.submit });
  }
  async selectSelector(selector, value) {
    return this.command('select', { selector, value });
  }
  async focusSelector(selector) {
    return this.command('focus', { selector });
  }
  async press(key) {
    return this.command('press', { key });
  }
  async scroll({ dy = 800, to = '' } = {}) {
    return this.command('scroll', { dy: Number(dy) || 800, to });
  }
  async hover(ref) {
    return this.command('hover', { ref });
  }
  async setChecked(ref, checked) {
    return this.command('check', { ref, checked });
  }
  async extract({ selector = '', max = 6000 } = {}) {
    const res = await this.command('extract', { selector, max });
    return truncate(res?.text || '', max);
  }
  async evaluate() {
    return {
      ok: false,
      error: 'browser_eval is not available when driving a tab through the extension (page CSP). Use browser_observe or browser_act extract instead.',
    };
  }
  async waitFor({ ms = 800, selector = '' } = {}) {
    if (selector) return this.command('waitFor', { selector, ms: 15000 });
    await sleep(Math.min(ms, 15000));
    return { ok: true };
  }
  async screenshot() {
    return { ok: false, error: 'screenshots need a playwright-driven context; ask the user or use browser_eval' };
  }
  async upload() {
    return { ok: false, error: 'file uploads are not available through the extension driver' };
  }
  async status() {
    return { url: this.session.url, title: this.session.title, connected: true, driver: 'extension', lastSeen: this.session.lastSeen };
  }
  async usePage(page) {
    return { ok: false, error: 'tab switching is done by the user in the extension' };
  }
}

export function formatExtSnapshot(snap) {
  if (!snap) return 'no snapshot yet — click the page once so the extension can send it';
  const els = (snap.elements || []).join('\n');
  return `URL: ${snap.url}\nTITLE: ${snap.title}\nELEMENTS:\n${els}\n\nPAGE TEXT:\n${truncate(snap.text || '', 2500)}`;
}

/** Registry of connected extension tabs. */
export class ExtensionHub {
  constructor({ hub, store }) {
    this.hub = hub;
    this.store = store;
    this.sessions = new Map(); // key -> session
  }

  hello({ key, url, title, tabId, host }) {
    const k = key || 'default';
    let session = this.sessions.get(k);
    if (!session) {
      session = { key: k, queue: [], pending: new Map(), url, title, tabId, host, lastSeen: nowIso(), events: [] };
      this.sessions.set(k, session);
      this.hub?.emit('ext', { state: 'connected', key: k, url, title });
    }
    Object.assign(session, { url: url || session.url, title: title || session.title, tabId: tabId ?? session.tabId, lastSeen: nowIso() });
    return session;
  }

  /** Ensure a store context record exists for this extension tab. */
  contextFor(key, { url, title } = {}) {
    const existing = this.store.contexts.list().find((c) => c.driver === 'extension' && c.extKey === key);
    if (existing) {
      this.store.contexts.update(existing.id, { lastUsedAt: nowIso(), notes: title || existing.notes });
      return existing;
    }
    return this.store.contexts.add({
      name: `extension-${key}`.slice(0, 40),
      mode: 'attach',
      driver: 'extension',
      extKey: key,
      notes: url ? `your browser: ${title || ''} ${url}` : 'your own browser tab',
    });
  }

  driverFor(rec) {
    const key = rec.extKey || 'default';
    let session = this.sessions.get(key);
    if (!session) {
      session = { key, queue: [], pending: new Map(), url: '', title: '', lastSeen: null };
      this.sessions.set(key, session);
    }
    return new ExtensionDriver(rec.id, session);
  }

  async poll(key, waitMs = 20000) {
    const session = this.sessions.get(key);
    if (!session) return { ok: false, error: 'unknown session — call hello first' };
    session.lastSeen = nowIso();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (session.queue.length) {
        const cmd = session.queue.shift();
        return { ok: true, command: { id: cmd.id, name: cmd.name, args: cmd.args } };
      }
      await sleep(250);
    }
    return { ok: true, command: null };
  }

  result(key, { id, result, error }) {
    const session = this.sessions.get(key);
    if (!session) return { ok: false };
    const cmd = session.pending.get(id) || session.queue.find((c) => c.id === id);
    if (!cmd) return { ok: false, error: 'unknown command id' };
    cmd.result = error ? { ok: false, error } : result;
    return { ok: true };
  }

  pushSnapshot(key, snapshot) {
    const session = this.sessions.get(key);
    if (!session) return { ok: false };
    session.snapshot = snapshot;
    session.url = snapshot?.url || session.url;
    session.title = snapshot?.title || session.title;
    session.lastSeen = nowIso();
    this.hub?.emit('ext', { state: 'snapshot', key, url: session.url, title: session.title });
    return { ok: true };
  }

  list() {
    return [...this.sessions.values()].map((s) => ({ key: s.key, url: s.url, title: s.title, lastSeen: s.lastSeen }));
  }
}

// ---------------------------------------------------------------------------
// Skill files on disk, so they can be edited, versioned and shared.
// ---------------------------------------------------------------------------
export function importSkillFiles(store) {
  try {
    const dir = PATHS.skills;
    if (!fs.existsSync(dir)) return 0;
    let added = 0;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const data = readJson(path.join(dir, file), null);
      if (!data?.steps) continue;
      if (store.skills.list().some((s) => s.name === data.name)) continue;
      store.skills.add({ ...data, source: data.source || 'file' });
      added += 1;
    }
    return added;
  } catch {
    return 0;
  }
}

export function exportSkillFile(skill) {
  try {
    fs.mkdirSync(PATHS.skills, { recursive: true });
    writeJson(path.join(PATHS.skills, `${skill.name.replace(/[^\w.-]+/g, '-')}.json`), skill);
  } catch {}
}
