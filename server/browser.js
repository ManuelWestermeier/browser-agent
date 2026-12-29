// Browser manager: one isolated context per record, either as a private
// persistent profile (managed) or as a CDP browser-context inside the browser
// you already have open (attach). Contexts can be copied/exported as
// storageState (cookies + localStorage) so sessions are portable.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, PATHS } from './config.js';
import { IGNORE_DEFAULT_ARGS, LAUNCH_ARGS, STEALTH_INIT_SRC, seedFor, stealthInit } from './stealth.js';
import { Queue, nowIso, readJson, sleep, truncate, withTimeout, writeJson } from './util.js';

let chromium = null;
let pwError = '';
try {
  ({ chromium } = await import('playwright-core'));
} catch (err) {
  pwError = `playwright-core not installed (${err.message}). Run: npm install`;
}

const CHROME_CANDIDATES = {
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Arc.app/Contents/MacOS/Arc',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  ],
};

export function findChrome() {
  if (CONFIG.browser.chromePath && fs.existsSync(CONFIG.browser.chromePath)) return CONFIG.browser.chromePath;
  const list = CHROME_CANDIDATES[process.platform] || CHROME_CANDIDATES.linux;
  for (const p of list) if (fs.existsSync(p)) return p;
  for (const p of (process.env.PATH || '').split(path.delimiter)) {
    for (const bin of ['google-chrome', 'chromium', 'chromium-browser', 'chrome', 'brave-browser']) {
      const full = path.join(p, bin);
      if (fs.existsSync(full)) return full;
    }
  }
  return '';
}

export const capabilities = () => ({
  playwright: Boolean(chromium),
  playwrightError: pwError,
  chrome: findChrome(),
  mode: CONFIG.browser.mode,
  cdpUrl: CONFIG.browser.cdpUrl,
  headless: CONFIG.browser.headless,
  canLaunch: Boolean(chromium && findChrome()),
  platform: process.platform,
});

/** Page snapshot: compact, ref-tagged, token-cheap. Runs inside the page. */
export function snapshotInPage({ maxElements = 240, maxText = 3500 } = {}) {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.bottom < -400 || r.top > innerHeight + 4000) return false;
    return true;
  };
  const labelFor = (el) => {
    const tag = el.tagName.toLowerCase();
    const explicit =
      el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby'))?.innerText) ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('alt') ||
      (el.labels && el.labels[0]?.innerText);
    let text = clean(explicit || el.innerText || el.value || '');
    if (!text) {
      const prev = el.previousElementSibling;
      if (prev && prev.innerText && prev.innerText.length < 80) text = clean(prev.innerText);
    }
    if (!text) {
      const parentLabel = el.closest('label');
      if (parentLabel) text = clean(parentLabel.innerText);
    }
    return text.slice(0, 110);
  };
  const typeOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') return `input:${el.type || 'text'}`;
    if (tag === 'a') return 'link';
    if (tag === 'select') return 'select';
    if (tag === 'textarea') return 'textarea';
    if (el.getAttribute('role')) return `role:${el.getAttribute('role')}`;
    if (el.getAttribute('contenteditable') === 'true') return 'editable';
    return tag;
  };

  const sel = [
    'a[href]',
    'button',
    'input:not([type=hidden])',
    'select',
    'textarea',
    '[role=button]',
    '[role=link]',
    '[role=textbox]',
    '[role=checkbox]',
    '[role=tab]',
    '[role=menuitem]',
    '[contenteditable="true"]',
    '[onclick]',
    'summary',
  ].join(',');

  const lines = [];
  let n = 0;
  const seen = new Set();
  for (const el of document.querySelectorAll(sel)) {
    if (n >= maxElements) break;
    if (seen.has(el)) continue;
    seen.add(el);
    if (!visible(el)) continue;
    if (el.closest('[aria-hidden="true"]')) continue;
    const ref = String(++n);
    el.setAttribute('data-ba-ref', ref);
    const label = labelFor(el);
    const bits = [`[${ref}]`, typeOf(el)];
    if (label) bits.push(JSON.stringify(label));
    for (const attr of ['name', 'id', 'href', 'type', 'value', 'aria-expanded', 'aria-checked', 'disabled', 'required']) {
      const v = el.getAttribute(attr);
      if (!v || attr === 'type' && typeOf(el).startsWith('input:') && v === 'text') continue;
      if (attr === 'value' && el.type === 'password') continue;
      bits.push(`${attr}=${JSON.stringify(String(v).slice(0, 80))}`);
    }
    if (el.tagName === 'SELECT') {
      const opts = [...el.options].slice(0, 12).map((o) => `${o.value}${o.selected ? '*' : ''}`).join('|');
      bits.push(`options=${opts}`);
    }
    lines.push(bits.join(' '));
  }

  const text = clean(document.body?.innerText || '').slice(0, maxText);
  return {
    url: location.href,
    title: document.title,
    scroll: { y: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight) },
    elements: lines,
    text,
    count: n,
  };
}

export function formatSnapshot(snap, { maxElements = 240 } = {}) {
  const head = `URL: ${snap.url}\nTITLE: ${snap.title}\nSCROLL: ${snap.scroll.y}/${snap.scroll.height}\nELEMENTS (use the [n] refs):`;
  const els = snap.elements.slice(0, maxElements).join('\n');
  const body = truncate(snap.text, 3000);
  return `${head}\n${els}\n\nPAGE TEXT:\n${body}`;
}

/** Drives a real Chrome page through playwright-core. */
export class PlaywrightDriver {
  constructor(contextId, page, context) {
    this.kind = 'playwright';
    this.contextId = contextId;
    this.page = page;
    this.context = context;
    this.queue = new Queue();
  }

  run(fn) {
    return this.queue.run(fn);
  }

  async goto(url, { waitUntil = 'domcontentloaded', timeout = 45000 } = {}) {
    const target = /^[a-z]+:/i.test(url) ? url : `https://${url}`;
    await this.page.goto(target, { waitUntil, timeout });
    await sleep(250);
    return { url: this.page.url(), title: await this.page.title() };
  }

  async snapshot(opts) {
    const snap = await this.page.evaluate(snapshotInPage, { maxElements: 240, maxText: 3500 });
    return formatSnapshot(snap, opts);
  }
  async snapshotRaw(opts) {
    return this.page.evaluate(snapshotInPage, opts || {});
  }

  async click(ref, { modifiers = [] } = {}) {
    const sel = `[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`;
    const loc = this.page.locator(sel).first();
    await loc.waitFor({ state: 'visible', timeout: 10000 });
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => '');
    if (tag === 'a' || tag === 'button') {
      const modal = await loc.evaluate((el) => Boolean(el.closest('dialog,[role=dialog],form[method=post]'))).catch(() => false);
      if (!modal) {
        await loc.click({ timeout: 12000 }).catch(async () => {
          const box = await loc.boundingBox();
          if (box) await this.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          else await loc.click({ force: true });
        });
        await sleep(400);
        return { clicked: ref, navigatedTo: this.page.url() };
      }
    }
    await loc.click({ timeout: 12000 });
    await sleep(250);
    return { clicked: ref, url: this.page.url() };
  }

  async fill(ref, text, { submit = false } = {}) {
    const loc = this.page.locator(`[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`).first();
    await loc.waitFor({ state: 'visible', timeout: 10000 });
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input');
    if (tag === 'select') {
      await loc.selectOption({ label: String(text) }).catch(() => loc.selectOption(String(text)));
      return { filled: ref, value: text };
    }
    await loc.click({ timeout: 8000 }).catch(() => {});
    // Clear like a human: select all + delete before typing.
    const current = await loc.inputValue().catch(() => '');
    if (current) {
      await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await this.page.keyboard.press('Backspace');
    }
    if (String(text).length > 40) await loc.fill(String(text));
    else await this.page.keyboard.type(String(text), { delay: 22 + Math.random() * 30 });
    if (submit) await this.page.keyboard.press('Enter');
    return { filled: ref, value: await loc.inputValue().catch(() => text) };
  }

  async press(key) {
    await this.page.keyboard.press(key);
    await sleep(200);
    return { pressed: key };
  }

  async scroll({ dy = 800, to = '' } = {}) {
    if (to === 'top') await this.page.evaluate(() => scrollTo({ top: 0 }));
    else if (to === 'bottom') await this.page.evaluate(() => scrollTo({ top: document.body.scrollHeight }));
    else await this.page.mouse.wheel(0, dy);
    await sleep(300);
    return { y: await this.page.evaluate(() => Math.round(scrollY)) };
  }

  async extract({ selector = 'body', max = 4000 } = {}) {
    const text = await this.page
      .evaluate((sel) => {
        const el = document.querySelector(sel) || document.body;
        return el.innerText || el.textContent || '';
      }, selector)
      .catch(() => '');
    return truncate(text.replace(/\n{3,}/g, '\n\n').trim(), max);
  }

  async evaluate(expression) {
    const src = String(expression).trim().replace(/;$/, '');
    // Expressions are evaluated through CDP (not page eval), so a strict page
    // CSP does not block them. Statements fall back to an IIFE wrapper.
    try {
      return await this.page.evaluate(src);
    } catch (err) {
      if (!/SyntaxError|Unexpected token|is not defined/i.test(err.message)) throw err;
      return await this.page.evaluate(`(() => { ${src} })()`);
    }
  }

  async waitFor({ selector = '', text = '', ms = 0 } = {}) {
    if (ms) await sleep(Math.min(ms, 30000));
    if (selector) await this.page.waitForSelector(selector, { timeout: 20000, state: 'visible' });
    if (text) await this.page.getByText(String(text), { exact: false }).first().waitFor({ timeout: 20000 });
    return { ok: true };
  }

  async screenshot(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await this.page.screenshot({ path: file, fullPage: false });
    return file;
  }

  async upload(ref, filePath) {
    const loc = this.page.locator(`[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`).first();
    await loc.setInputFiles(filePath);
    return { uploaded: filePath };
  }

  async back() {
    await this.page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return { url: this.page.url() };
  }
  async forward() {
    await this.page.goForward({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return { url: this.page.url() };
  }
  async reload() {
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return { url: this.page.url() };
  }

  /** Selector-based primitives, used by skill replay (refs are not stable). */
  async clickSelector(selector, { optional = false } = {}) {
    const loc = this.page.locator(selector).first();
    try {
      await loc.waitFor({ state: 'visible', timeout: 8000 });
      await loc.click({ timeout: 10000 });
      return { clicked: selector };
    } catch (err) {
      if (optional) return { skipped: selector, reason: err.message.slice(0, 120) };
      throw err;
    }
  }

  async fillSelector(selector, text, { submit = false } = {}) {
    const loc = this.page.locator(selector).first();
    await loc.waitFor({ state: 'visible', timeout: 8000 });
    await loc.click({ timeout: 8000 }).catch(() => {});
    const current = await loc.inputValue().catch(() => '');
    if (current) {
      await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await this.page.keyboard.press('Backspace');
    }
    if (String(text).length > 40) await loc.fill(String(text));
    else await this.page.keyboard.type(String(text), { delay: 25 });
    if (submit) await this.page.keyboard.press('Enter');
    return { filled: selector };
  }

  async selectSelector(selector, value) {
    const loc = this.page.locator(selector).first();
    await loc.selectOption(String(value)).catch(() => loc.selectOption({ label: String(value) }));
    return { selected: selector, value };
  }

  async focusSelector(selector) {
    await this.page.locator(selector).first().focus({ timeout: 6000 });
    return { focused: selector };
  }

  async hover(ref) {
    const loc = this.page.locator(`[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`).first();
    await loc.hover({ timeout: 8000 });
    return { hovered: ref };
  }

  async setChecked(ref, checked) {
    const loc = this.page.locator(`[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`).first();
    if (checked) await loc.check({ timeout: 8000 });
    else await loc.uncheck({ timeout: 8000 });
    return { ref, checked };
  }

  /** Make another tab the active page of this driver. */
  async usePage(page) {
    this.page = page;
    page.setDefaultTimeout(15000);
    return { ok: true, index: this.context.pages().indexOf(page), url: page.url(), title: await page.title().catch(() => '') };
  }

  async status() {
    return {
      url: this.page.url(),
      title: await this.page.title().catch(() => ''),
      pages: this.context.pages().length,
      viewport: this.page.viewportSize(),
    };
  }
}

/** Used when no browser can be launched: keeps runs, tools and the UI alive
 *  and tells the agent (and you) exactly what is missing. */
export class NullDriver {
  constructor(contextId, reason) {
    this.kind = 'null';
    this.contextId = contextId;
    this.reason = reason;
    this.page = null;
    this.context = null;
  }
  blocked(capability) {
    return {
      ok: false,
      error: `browser not available: ${this.reason}`,
      fix: 'Install Chrome and set CHROME_PATH in .env, or start your browser with --remote-debugging-port=9222 and set BA_BROWSER=attach. Everything that is not a browser action (fs, shell, media, http_get) still works.',
      capability,
    };
  }
  async status() { return { open: false, error: this.reason }; }
  async goto() { return this.blocked('navigate'); }
  async back() { return this.blocked('back'); }
  async forward() { return this.blocked('forward'); }
  async reload() { return this.blocked('reload'); }
  async snapshot() {
    return `BROWSER NOT AVAILABLE: ${this.reason}\nNo page to observe. Use http_get for static pages, or fix the browser setup (capabilities tool).`;
  }
  async snapshotRaw() { return { url: '', title: 'no browser', elements: [], text: this.reason, scroll: { y: 0, height: 0 }, count: 0 }; }
  async click() { return this.blocked('click'); }
  async fill() { return this.blocked('fill'); }
  async press() { return this.blocked('press'); }
  async scroll() { return this.blocked('scroll'); }
  async hover() { return this.blocked('hover'); }
  async setChecked() { return this.blocked('check'); }
  async extract() { return this.reason; }
  async evaluate() { return this.blocked('eval'); }
  async waitFor() { return this.blocked('wait'); }
  async screenshot() { return this.blocked('screenshot'); }
  async upload() { return this.blocked('upload'); }
  async usePage() { return this.blocked('tabs'); }
}

/** Manager: owns browsers, contexts, pages, state import/export. */
export class BrowserManager {
  constructor(hub) {
    this.hub = hub;
    this.sessions = new Map(); // contextId -> { kind, context, browser, page, driver, profileDir }
    this.cdp = null; // shared CDP connection in attach mode
    this.launching = new Map();
  }

  get ready() {
    return Boolean(chromium) && (Boolean(findChrome()) || CONFIG.browser.mode === 'attach');
  }

  async connectCDP() {
    if (this.cdp && this.cdp.isConnected?.() !== false) return this.cdp;
    if (!chromium) throw new Error(pwError || 'playwright-core missing');
    this.cdp = await withTimeout(
      chromium.connectOverCDP(CONFIG.browser.cdpUrl, { timeout: 12000 }),
      15000,
      'CDP connect',
    );
    this.cdp.on('disconnected', () => {
      this.cdp = null;
      this.hub?.emit('browser', { state: 'disconnected' });
    });
    return this.cdp;
  }

  contextOptions(rec, extra = {}) {
    const opts = {
      viewport: rec.viewport || CONFIG.browser.viewport,
      locale: rec.locale || 'de-DE',
      timezoneId: rec.timezone || 'Europe/Berlin',
      colorScheme: 'light',
      deviceScaleFactor: 1,
      hasTouch: false,
      isMobile: false,
      acceptDownloads: true,
      ignoreHTTPSErrors: false,
      ...extra,
    };
    if (rec.userAgent) opts.userAgent = rec.userAgent;
    if (rec.proxy) {
      const [host, port] = String(rec.proxy).replace(/^https?:\/\//, '').split(':');
      opts.proxy = { server: `http://${host}:${port || 8080}` };
    }
    return opts;
  }

  async applyStealth(context, rec) {
    const seed = seedFor(rec.id);
    const cfg = {
      seed,
      languages: rec.locale ? [rec.locale, rec.locale.split('-')[0], 'en-US', 'en'] : ['de-DE', 'de', 'en-US', 'en'],
      webglVendor: 'Intel Inc.',
      webglRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    };
    await context.addInitScript({ content: `(${stealthInit.toString()})(${JSON.stringify(cfg)});` });
    await context.addInitScript({
      content: `
        // stable per-context preference noise so localStorage-based fingerprints
        // do not look factory-fresh
        try { if (!localStorage.getItem('__ba_seed')) localStorage.setItem('__ba_seed', '${seed}'); } catch (e) {}
      `,
    });
  }

  /** Open (or return) a live session for a context record. */
  async open(rec) {
    if (this.sessions.has(rec.id)) return this.sessions.get(rec.id);
    if (rec.driver === 'extension') {
      const driver = this.extensionFactory ? this.extensionFactory(rec) : null;
      if (!driver) throw new Error('extension bridge not available');
      const session = { kind: 'extension', context: null, browser: null, page: null, driver, rec };
      this.sessions.set(rec.id, session);
      this.hub?.emit('browser', { state: 'open', contextId: rec.id, kind: 'extension' });
      return session;
    }
    if (this.launching.has(rec.id)) return this.launching.get(rec.id);
    const task = (async () => {
      if (!chromium) throw new Error(pwError || 'playwright-core missing');
      let context;
      let browser = null;
      let kind = 'managed';

      if (rec.mode === 'attach') {
        kind = 'attach';
        browser = await this.connectCDP();
        context = await browser.newContext(this.contextOptions(rec));
        await this.applyStealth(context, rec);
      } else {
        const exe = findChrome();
        if (!exe) throw new Error('no Chrome/Chromium found. Set CHROME_PATH in .env or use BA_BROWSER=attach.');
        fs.mkdirSync(rec.profileDir, { recursive: true });
        const launchOpts = {
          executablePath: exe,
          headless: CONFIG.browser.headless,
          args: LAUNCH_ARGS,
          ignoreDefaultArgs: IGNORE_DEFAULT_ARGS,
          ...this.contextOptions(rec),
        };
        try {
          context = await chromium.launchPersistentContext(rec.profileDir, launchOpts);
        } catch (err) {
          // Some Chrome builds refuse the stripped default args. Email the
          // truth instead of dying: retry with playwright defaults + stealth.
          this.hub?.emit('log', {
            level: 'warn',
            text: `launch with stripped args failed (${err.message.slice(0, 120)}), retrying with defaults`,
          });
          context = await chromium.launchPersistentContext(rec.profileDir, { ...launchOpts, ignoreDefaultArgs: [] });
        }
        await this.applyStealth(context, rec);
        context.on('close', () => {
          this.sessions.delete(rec.id);
          this.hub?.emit('browser', { state: 'closed', contextId: rec.id });
        });
      }

      context.setDefaultTimeout(15000);
      context.setDefaultNavigationTimeout(45000);

      // Replay pending imported state (cookies/localStorage) on first open.
      if (rec.statePath && fs.existsSync(rec.statePath)) {
        try {
          const state = readJson(rec.statePath, null);
          if (state) await this.applyState(rec, context, state);
          this.hub?.emit('log', { level: 'info', text: `state applied to ${rec.name}` });
        } catch (err) {
          this.hub?.emit('log', { level: 'warn', text: `state replay failed: ${err.message}` });
        }
      }

      const pages = context.pages();
      const page = pages[0] || (await context.newPage());
      page.setDefaultTimeout(15000);
      this.attachPageListeners(rec, page);

      const session = { kind, context, browser, page, driver: new PlaywrightDriver(rec.id, page, context), rec };
      this.sessions.set(rec.id, session);
      this.hub?.emit('browser', { state: 'open', contextId: rec.id, kind, mode: rec.mode });
      return session;
    })();
    this.launching.set(rec.id, task);
    try {
      return await task;
    } finally {
      this.launching.delete(rec.id);
    }
  }

  attachPageListeners(rec, page) {
    const tag = (kind) => this.hub?.emit('browser', { state: kind, contextId: rec.id, url: page.url() });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) tag('navigated');
    });
    page.on('dialog', async (dialog) => {
      this.hub?.emit('log', { level: 'info', text: `${rec.name}: dialog "${dialog.message()}" -> accept` });
      await dialog.accept().catch(() => {});
    });
    page.on('crash', () => this.hub?.emit('browser', { state: 'crashed', contextId: rec.id }));
    page.on('popup', (popup) => this.attachPageListeners(rec, popup));
  }

  async page(rec) {
    const session = this.sessions.get(rec.id) || (await this.open(rec));
    return session.driver;
  }

  async applyState(rec, context, state) {
    if (state.cookies?.length) await context.addCookies(state.cookies);
    for (const origin of state.origins || []) {
      const page = await context.newPage();
      try {
        await page.goto(origin.origin, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.evaluate((items) => {
          for (const { name, value } of items) {
            try {
              localStorage.setItem(name, value);
            } catch {}
          }
        }, origin.localStorage || []);
      } catch {
        /* origin may be unreachable offline; cookies are still set */
      } finally {
        await page.close().catch(() => {});
      }
    }
  }

  /** storageState of a context: works on open contexts, and on closed managed profiles. */
  async exportState(rec) {
    const session = this.sessions.get(rec.id);
    if (session) return session.context.storageState();
    if (rec.statePath && fs.existsSync(rec.statePath)) return readJson(rec.statePath, { cookies: [], origins: [] });
    if (rec.mode === 'managed' && fs.existsSync(rec.profileDir)) {
      return this.readProfileCookies(rec.profileDir);
    }
    return { cookies: [], origins: [] };
  }

  /** Best-effort cookie read from a closed Chromium profile (SQLite, read as text). */
  readProfileCookies(profileDir) {
    const out = { cookies: [], origins: [] };
    const db = path.join(profileDir, 'Default', 'Cookies');
    if (!fs.existsSync(db)) return out;
    return out; // encrypted values are not portable; documented in docs/CONTEXTS.md
  }

  async saveState(rec) {
    const state = await this.exportState(rec);
    const file = path.join(PATHS.contexts, `${rec.id}.json`);
    writeJson(file, { ...state, exportedAt: nowIso(), name: rec.name });
    return { file, cookies: state.cookies?.length || 0, origins: state.origins?.length || 0 };
  }

  async cookieCount(rec) {
    try {
      const state = await this.exportState(rec);
      return { cookies: state.cookies?.length || 0, origins: state.origins?.length || 0 };
    } catch {
      return { cookies: 0, origins: 0 };
    }
  }

  /** Create a copy: same cookies/localStorage/fingerprint, fresh profile. */
  async copy(rec, store, { deep = false } = {}) {
    const state = await this.exportState(rec);
    const file = path.join(PATHS.contexts, `copy-${Date.now()}.json`);
    writeJson(file, state);
    const copy = store.contexts.add({
      name: `${rec.name} copy`,
      mode: rec.mode,
      driver: rec.driver,
      locale: rec.locale,
      timezone: rec.timezone,
      viewport: rec.viewport,
      userAgent: rec.userAgent,
      proxy: rec.proxy,
      notes: `copied from ${rec.name}`,
      statePath: file,
    });
    if (deep && rec.mode === 'managed' && fs.existsSync(rec.profileDir)) {
      fs.cpSync(rec.profileDir, copy.profileDir, { recursive: true, dereference: false, filter: (p) => !/lockfile|Singleton|\.log$/i.test(p) });
    }
    return { copy, cookies: state.cookies?.length || 0 };
  }

  async close(rec, { deleteProfile = false } = {}) {
    const session = this.sessions.get(rec.id);
    if (session) {
      await session.context?.close().catch(() => {});
      this.sessions.delete(rec.id);
    }
    if (deleteProfile && rec.profileDir) {
      await sleep(150);
      fs.rmSync(rec.profileDir, { recursive: true, force: true });
    }
    this.hub?.emit('browser', { state: 'closed', contextId: rec.id });
  }

  status(rec) {
    const s = this.sessions.get(rec.id);
    return {
      contextId: rec.id,
      open: Boolean(s),
      kind: s?.kind || null,
      url: s?.page?.url?.() || '',
      title: '',
    };
  }

  async statusAll(records) {
    return Promise.all(
      records.map(async (rec) => {
        const st = this.status(rec);
        if (st.open) st.title = await this.sessions.get(rec.id).page.title().catch(() => '');
        return st;
      }),
    );
  }

  async shutdown() {
    for (const [id, session] of this.sessions) {
      await session.context?.close().catch(() => {});
      this.sessions.delete(id);
    }
    if (this.cdp) await this.cdp.close().catch(() => {});
  }
}
