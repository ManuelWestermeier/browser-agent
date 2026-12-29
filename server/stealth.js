// Anti-detection: launch flags, page init script, and a self-check that tells
// you what a bot detector would actually see. No black magic, no promises that
// a site cannot tell — just removes the obvious "automation" fingerprints and
// keeps fingerprints internally consistent per context.
import { sleep } from './util.js';

export const LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process,AutomationControlled',
  '--no-default-browser-check',
  '--no-first-run',
  '--disable-infobars',
  '--disable-dev-shm-usage',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--metrics-recording-only',
  '--no-service-autorun',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
  '--lang=de-DE',
  '--window-size=1440,900',
];

// Flags playwright adds by default that scream "automation".
export const IGNORE_DEFAULT_ARGS = ['--enable-automation', '--disable-extensions', '--disable-component-extensions-with-background-pages'];

/** Deterministic per-context fingerprint seed. */
export function seedFor(id) {
  let h = 2166136261;
  for (const ch of String(id)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Serialised into every frame before any page script runs.
 * Keep it dependency free — it is stringified by playwright.
 */
export function stealthInit({ seed = 1, languages = ['de-DE', 'de', 'en-US', 'en'], webglVendor, webglRenderer }) {
  const rnd = (() => {
    let s = seed || 1;
    return () => {
      s = (s * 1664525 + 1013904223) % 4294967296;
      return s / 4294967296;
    };
  })();

  const patch = (obj, prop, value) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      Object.defineProperty(obj, prop, {
        get: () => value,
        configurable: true,
        enumerable: desc ? desc.enumerable : true,
      });
    } catch {}
  };

  // 1. navigator.webdriver — the single most used check.
  try {
    delete Object.getPrototypeOf(navigator).webdriver;
  } catch {}
  patch(Navigator.prototype, 'webdriver', undefined);

  // 2. chrome.* surface that headless Chromium ships without.
  if (!window.chrome) window.chrome = {};
  if (!window.chrome.runtime) {
    window.chrome.runtime = {
      id: undefined,
      connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
      sendMessage: () => {},
      onMessage: { addListener() {}, removeListener() {} },
    };
  }
  if (!window.chrome.app) {
    window.chrome.app = {
      isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      getDetails: () => null,
      getIsInstalled: () => false,
    };
  }
  if (!window.chrome.csi) window.chrome.csi = () => ({ onloadT: Date.now(), startE: Date.now(), pageT: 100, tran: 15 });
  if (!window.chrome.loadTimes) {
    window.chrome.loadTimes = () => ({
      requestTime: Date.now() / 1000,
      startLoadTime: Date.now() / 1000,
      commitLoadTime: Date.now() / 1000,
      finishDocumentLoadTime: Date.now() / 1000,
      finishLoadTime: Date.now() / 1000,
      firstPaintTime: Date.now() / 1000,
      firstPaintAfterLoadTime: 0,
      navigationType: 'Other',
      wasFetchedViaSpdy: true,
      wasNpnNegotiated: true,
      npnNegotiatedProtocol: 'h2',
      wasAlternateProtocolAvailable: false,
      connectionInfo: 'h2',
    });
  }

  // 3. plugins / mimeTypes: headless has an empty array.
  const mkPlugin = (name, filename, desc) => {
    const plugin = Object.create(Plugin.prototype);
    Object.defineProperties(plugin, {
      name: { value: name, enumerable: true },
      filename: { value: filename, enumerable: true },
      description: { value: desc, enumerable: true },
      length: { value: 1, enumerable: true },
    });
    return plugin;
  };
  try {
    const specs = [
      ['PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
      ['Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
      ['Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
      ['Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
      ['WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format'],
    ];
    const plugins = specs.map(([n, f, d]) => mkPlugin(n, f, d));
    if (!navigator.plugins || navigator.plugins.length === 0) {
      patch(Navigator.prototype, 'plugins', Object.assign(Object.create(PluginArray.prototype), { length: plugins.length, item: (i) => plugins[i] || null, namedItem: (n) => plugins.find((p) => p.name === n) || null, [Symbol.iterator]: function* () { yield* plugins; } }));
      patch(Navigator.prototype, 'mimeTypes', Object.assign(Object.create(MimeTypeArray.prototype), { length: 1, item: (i) => (i === 0 ? {} : null), namedItem: () => null }));
    }
  } catch {}

  // 4. Languages & platform consistency.
  patch(Navigator.prototype, 'languages', Object.freeze([...languages]));
  patch(Navigator.prototype, 'language', languages[0]);
  patch(Navigator.prototype, 'hardwareConcurrency', 8 + Math.floor(rnd() * 4));
  patch(Navigator.prototype, 'deviceMemory', 8);
  patch(Navigator.prototype, 'maxTouchPoints', 0);
  patch(Navigator.prototype, 'pdfViewerEnabled', true);
  if (!('connection' in navigator)) {
    patch(Navigator.prototype, 'connection', { downlink: 10, effectiveType: '4g', rtt: 50, saveData: false, onchange: null });
  }

  // 5. Permissions: headless reports "denied" for notifications, real Chrome asks.
  try {
    const origQuery = Permissions.prototype.query;
    Permissions.prototype.query = function (params) {
      if (params && params.name === 'notifications') {
        return Promise.resolve({ state: Notification.permission === 'default' ? 'prompt' : Notification.permission, onchange: null });
      }
      return origQuery.call(this, params);
    };
  } catch {}

  // 6. WebGL vendor/renderer — headless says "Google Inc. (Google) … SwiftShader".
  try {
    const patchGL = (proto) => {
      const orig = proto.getParameter;
      proto.getParameter = function (param) {
        if (param === 37445) return webglVendor || 'Intel Inc.';
        if (param === 37446) return webglRenderer || 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)';
        return orig.call(this, param);
      };
    };
    if (window.WebGLRenderingContext) patchGL(WebGLRenderingContext.prototype);
    if (window.WebGL2RenderingContext) patchGL(WebGL2RenderingContext.prototype);
  } catch {}

  // 7. Media codec surface (headless lacks some proprietary codecs).
  try {
    const origCanPlay = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (type) {
      if (/audio\/mp3|video\/mp4|video\/webm; ?codecs="?avc1/i.test(String(type))) return 'probably';
      return origCanPlay.call(this, type);
    };
  } catch {}

  // 8. Function.prototype.toString must look native for every patch above.
  try {
    const nativeToString = Function.prototype.toString;
    const patched = new WeakSet();
    const handler = {
      apply(target, thisArg, args) {
        if (thisArg && patched.has(thisArg)) return `function ${thisArg.name || ''}() { [native code] }`;
        return Reflect.apply(target, thisArg, args);
      },
    };
    Function.prototype.toString = new Proxy(nativeToString, handler);
    for (const [obj, prop] of [
      [Navigator.prototype, 'webdriver'],
      [Permissions.prototype, 'query'],
      [HTMLMediaElement.prototype, 'canPlayType'],
    ]) {
      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      if (desc?.get) patched.add(desc.get);
      if (desc?.value) patched.add(desc.value);
    }
  } catch {}

  // 9. Stack-trace probe for CDP: `Error.prepareStackTrace` leaking Runtime.enable.
  try {
    const origPrepare = Error.prepareStackTrace;
    Error.prepareStackTrace = (err, frames) => {
      if (origPrepare) return origPrepare(err, frames);
      return frames.map((f) => `    at ${f}`).join('\n');
    };
    // Some detectors read a custom getter on the error's stack while CDP is
    // attached; keeping a plain string avoids the "TypeError: Cannot read
    // properties of undefined (reading 'stack')" tell.
    Object.defineProperty(Error, 'captureStackTrace', { value: Error.captureStackTrace, writable: true, configurable: true });
  } catch {}

  // 10. Hide the init script itself from debugger-ish enumeration.
  try {
    Object.defineProperty(window, '__baStealth', { value: true, enumerable: false });
  } catch {}
}

export const STEALTH_INIT_SRC = `(${stealthInit.toString()})`;

/** Randomised, human-ish interaction helpers (used by the browser tools). */
export async function humanType(page, selectorOrLocator, text, { cps = 12 } = {}) {
  const target = typeof selectorOrLocator === 'string' ? page.locator(selectorOrLocator).first() : selectorOrLocator;
  await target.click({ timeout: 8000 }).catch(() => {});
  for (const ch of String(text)) {
    await page.keyboard.type(ch);
    await sleep(Math.max(12, Math.round(1000 / cps + (Math.random() - 0.5) * 60)));
  }
}

export async function humanMove(page, x, y) {
  const steps = 8 + Math.floor(Math.random() * 8);
  const from = { x: 20 + Math.random() * 200, y: 20 + Math.random() * 200 };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t * t * (3 - 2 * t);
    await page.mouse.move(
      from.x + (x - from.x) * ease + (Math.random() - 0.5) * 3,
      from.y + (y - from.y) * ease + (Math.random() - 0.5) * 3,
    );
    await sleep(8 + Math.random() * 18);
  }
}

export async function humanClick(page, locator) {
  const box = await locator.boundingBox().catch(() => null);
  if (box) {
    await humanMove(page, box.x + box.width / 2, box.y + box.height / 2);
    await sleep(40 + Math.random() * 120);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  } else {
    await locator.click({ timeout: 8000 });
  }
}

/** Runs inside the page and reports what a detector would see. */
export function detectInPage() {
  const out = [];
  const add = (id, label, verdict, detail) => out.push({ id, label, verdict, detail });
  const safe = (fn, fallback = null) => {
    try {
      return fn();
    } catch (e) {
      return fallback;
    }
  };

  const webdriver = navigator.webdriver;
  add('webdriver', 'navigator.webdriver', webdriver ? 'fail' : 'pass', String(webdriver));

  add('plugins', 'PDF plugins', navigator.plugins?.length ? 'pass' : 'fail', `${navigator.plugins?.length || 0} plugins`);
  add('languages', 'navigator.languages', navigator.languages?.length ? 'pass' : 'warn', (navigator.languages || []).join(','));
  add('chrome', 'window.chrome.runtime', window.chrome?.runtime ? 'pass' : 'fail', window.chrome?.runtime ? 'present' : 'missing');

  const notif = safe(() => navigator.permissions.query({ name: 'notifications' }));
  if (notif?.then) {
    notif.then((r) => {
      if (r.state === 'denied') {
        const existing = out.find((o) => o.id === 'permissions');
        if (!existing) out.push({ id: 'permissions', label: 'Notification permission', verdict: 'warn', detail: 'denied (headless tell)' });
      }
    });
  }

  const gl = safe(() => {
    const c = document.createElement('canvas');
    const ctx = c.getContext('webgl');
    if (!ctx) return null;
    const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
    return {
      vendor: ctx.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : 37445),
      renderer: ctx.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : 37446),
    };
  });
  add(
    'webgl',
    'WebGL renderer',
    !gl ? 'warn' : /swiftshader|llvmpipe|software/i.test(String(gl.renderer)) ? 'fail' : 'pass',
    gl ? `${gl.vendor} / ${gl.renderer}` : 'no webgl context',
  );

  add('ua', 'User-Agent', /HeadlessChrome/i.test(navigator.userAgent) ? 'fail' : 'pass', navigator.userAgent);
  add('screen', 'screen vs window', window.outerHeight > 0 ? 'pass' : 'warn', `screen ${screen.width}x${screen.height}, outer ${window.outerWidth}x${window.outerHeight}`);

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offsetMatch = Math.abs(new Date().getTimezoneOffset() - safe(() => -new Date().getTimezoneOffset(), 0)) === 0;
  add('timezone', 'Timezone', tz ? 'pass' : 'warn', `${tz} (offset ${new Date().getTimezoneOffset()}m)`);

  const canvasHash = safe(() => {
    const c = document.createElement('canvas');
    c.width = 200;
    c.height = 40;
    const ctx = c.getContext('2d');
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillStyle = '#f60';
    ctx.fillRect(0, 0, 100, 20);
    ctx.fillStyle = '#069';
    ctx.fillText('browser-agent', 2, 2);
    return c.toDataURL().length;
  }, 0);
  add('canvas', 'Canvas fingerprint', canvasHash > 1000 ? 'pass' : 'warn', `dataURL length ${canvasHash}`);

  add(
    'webglExt',
    'Hardware concurrency',
    navigator.hardwareConcurrency >= 2 ? 'pass' : 'warn',
    `${navigator.hardwareConcurrency} cores / ${navigator.deviceMemory || '?'} GB`,
  );

  // CDP tell: Runtime.enable makes a getter on Error observable.
  const cdp = safe(() => {
    let detected = false;
    const err = new Error();
    Object.defineProperty(err, 'stack', {
      configurable: true,
      get() {
        detected = true;
        return '';
      },
    });
    // eslint-disable-next-line no-unused-expressions
    err.stack;
    return detected;
  }, false);
  add('cdp', 'CDP stack probe', 'info', cdp ? 'getter fired (normal with devtools attached)' : 'getter not fired');

  return out;
}

export function scoreFindings(findings) {
  const weight = { pass: 1, warn: 0.5, fail: 0, info: 1 };
  const relevant = findings.filter((f) => f.verdict !== 'info');
  if (!relevant.length) return 100;
  const total = relevant.reduce((sum, f) => sum + (weight[f.verdict] ?? 0), 0);
  return Math.round((total / relevant.length) * 100);
}
