// Content script: page recorder, snapshot builder, command executor and the
// minimal prompt box. Runs in the isolated world; talks to the server only via
// the service worker.
(() => {
  if (window.__baContentLoaded) return;
  window.__baContentLoaded = true;

  const SERVER_TAB_KEY = String(window.__baTabId || ''); // filled on hello
  const state = { recording: false, buffer: [], panel: null, toast: null, contextId: null, busy: false };

  // ---------- helpers ----------
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const norm = (s) => clean(s).slice(0, 140);

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && !/^[0-9]/.test(el.id)) return `#${CSS.escape(el.id)}`;
    const tid = el.getAttribute('data-testid');
    if (tid) return `[data-testid="${tid}"]`;
    const nm = el.getAttribute('name');
    if (nm) return `${el.tagName.toLowerCase()}[name="${nm}"]`;
    const al = el.getAttribute('aria-label');
    if (al) return `${el.tagName.toLowerCase()}[aria-label="${al.replace(/"/g, '\\"')}"]`;
    const parts = [];
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 7) {
      let sel = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) sel += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(sel);
      if (node === document.body) break;
      node = parent;
    }
    return parts.join(' > ');
  }

  function labelOf(el) {
    return norm(
      el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.getAttribute('alt') ||
        (el.labels && el.labels[0] && el.labels[0].innerText) ||
        el.innerText ||
        el.value ||
        '',
    );
  }

  function interactive(el) {
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 5) {
      const tag = node.tagName.toLowerCase();
      if (['a', 'button', 'input', 'select', 'textarea', 'summary', 'label'].includes(tag)) return node;
      const role = node.getAttribute('role');
      if (role && /button|link|tab|menuitem|checkbox|option|combobox/.test(role)) return node;
      if (node.getAttribute('contenteditable') === 'true') return node;
      node = node.parentElement;
    }
    return el;
  }

  const visible = (el) => {
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.bottom < -600 || r.top > innerHeight + 6000) return false;
    return true;
  };

  // ---------- snapshot ----------
  const SELECTOR = [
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
    '[role=combobox]',
    '[role=menuitem]',
    '[contenteditable="true"]',
    '[onclick]',
    'summary',
  ].join(',');

  function snapshot(maxElements = 240) {
    const lines = [];
    let n = 0;
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (n >= maxElements) break;
      if (!visible(el)) continue;
      if (el.closest('[aria-hidden="true"]')) continue;
      const ref = String(++n);
      el.setAttribute('data-ba-ref', ref);
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? `input:${el.type || 'text'}` : el.getAttribute('role') ? `role:${el.getAttribute('role')}` : tag;
      const bits = [`[${ref}]`, type];
      const label = labelOf(el);
      if (label) bits.push(JSON.stringify(label));
      for (const attr of ['name', 'id', 'href', 'value', 'aria-expanded', 'aria-checked', 'disabled', 'required']) {
        const v = el.getAttribute(attr);
        if (!v) continue;
        if (attr === 'value' && el.type === 'password') continue;
        bits.push(`${attr}=${JSON.stringify(String(v).slice(0, 80))}`);
      }
      if (tag === 'select') bits.push(`options=${[...el.options].slice(0, 12).map((o) => `${o.value}${o.selected ? '*' : ''}`).join('|')}`);
      lines.push(bits.join(' '));
    }
    return {
      url: location.href,
      title: document.title,
      elements: lines,
      text: clean(document.body?.innerText || '').slice(0, 3500),
      scroll: { y: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight) },
      count: n,
    };
  }

  const snapshotPayload = () => {
    try {
      return snapshot();
    } catch {
      return null;
    }
  };

  // ---------- recorder ----------
  const push = (evt) => {
    if (!state.recording) return;
    state.buffer.push({ ...evt, url: location.href, ts: Date.now() });
  };

  let lastMouseDown = 0;
  window.addEventListener(
    'mousedown',
    (e) => {
      if (!state.recording) return;
      lastMouseDown = Date.now();
      const el = interactive(e.target);
      if (!el) return;
      push({ kind: 'click', selector: cssPath(el), label: labelOf(el), tag: el.tagName.toLowerCase() });
    },
    true,
  );

  const inputTimers = new WeakMap();
  window.addEventListener(
    'input',
    (e) => {
      if (!state.recording) return;
      const el = interactive(e.target);
      if (!el || !('value' in el)) return;
      clearTimeout(inputTimers.get(el));
      inputTimers.set(
        el,
        setTimeout(() => {
          push({
            kind: 'fill',
            selector: cssPath(el),
            value: String(el.value).slice(0, 500),
            label: labelOf(el),
            sensitive: el.type === 'password',
          });
        }, 600),
      );
    },
    true,
  );

  window.addEventListener(
    'change',
    (e) => {
      if (!state.recording) return;
      const el = e.target;
      if (el?.tagName === 'SELECT') push({ kind: 'select', selector: cssPath(el), value: el.value, label: labelOf(el) });
    },
    true,
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && state.recording) {
        const el = interactive(e.target);
        push({ kind: 'press', key: 'Enter', selector: el ? cssPath(el) : '', label: el ? labelOf(el) : '' });
      }
    },
    true,
  );

  window.addEventListener(
    'submit',
    (e) => {
      if (state.recording) push({ kind: 'submit', selector: cssPath(e.target) });
    },
    true,
  );

  setInterval(async () => {
    if (!state.recording || !state.buffer.length) return;
    const batch = state.buffer.splice(0, 40);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ba:events', events: batch, url: location.href, name: document.title.slice(0, 60) });
      if (res?.contextId) state.contextId = res.contextId;
    } catch {}
  }, 1200);

  // ---------- commands ----------
  function byRef(ref) {
    if (!ref) return null;
    return document.querySelector(`[data-ba-ref="${String(ref).replace(/[^\w-]/g, '')}"]`);
  }
  function target(args) {
    return byRef(args.ref) || (args.selector ? document.querySelector(args.selector) : null);
  }
  async function highlight(el) {
    if (!el) return;
    const prev = el.style.outline;
    el.style.outline = '2px solid #1a6b3c';
    setTimeout(() => {
      el.style.outline = prev;
    }, 700);
  }

  const commands = {
    async snapshot() {
      return snapshot();
    },
    async click({ ref, selector, optional }) {
      const el = byRef(ref) || (selector ? document.querySelector(selector) : null);
      if (!el) {
        if (optional) return { ok: true, skipped: true };
        throw new Error(`element not found (ref=${ref || '-'} selector=${selector || '-'})`);
      }
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await highlight(el);
      el.click();
      await new Promise((r) => setTimeout(r, 350));
      return { ok: true, clicked: ref || selector, url: location.href };
    },
    async fill({ ref, text, submit, selector }) {
      const el = byRef(ref) || (selector ? document.querySelector(selector) : null);
      if (!el) throw new Error('input not found');
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await highlight(el);
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      el.select?.();
      if (setter) setter.call(el, String(text ?? ''));
      else el.value = String(text ?? '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (submit) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        el.form?.requestSubmit?.() ?? el.dispatchEvent(new Event('submit', { bubbles: true }));
      }
      return { ok: true, filled: ref || selector, value: el.value };
    },
    async select({ ref, selector, value }) {
      const el = byRef(ref) || (selector ? document.querySelector(selector) : null);
      if (!el) throw new Error('select not found');
      const opt = [...el.options].find((o) => o.value === String(value) || o.text.trim() === String(value));
      el.value = opt ? opt.value : String(value);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    },
    async focus({ ref, selector }) {
      const el = byRef(ref) || (selector ? document.querySelector(selector) : null);
      if (!el) throw new Error('element not found');
      el.focus();
      return { ok: true };
    },
    async hover({ ref, selector }) {
      const el = byRef(ref) || (selector ? document.querySelector(selector) : null);
      if (!el) throw new Error('element not found');
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      return { ok: true };
    },
    async check({ ref, checked }) {
      const el = byRef(ref);
      if (!el) throw new Error('element not found');
      if (el.checked !== checked) el.click();
      return { ok: true, checked: el.checked };
    },
    async press({ key }) {
      const el = document.activeElement || document.body;
      const parts = String(key || 'Enter').split('+');
      const main = parts.pop();
      const opts = { key: main, bubbles: true, ctrlKey: parts.includes('Control'), metaKey: parts.includes('Meta'), shiftKey: parts.includes('Shift'), altKey: parts.includes('Alt') };
      el.dispatchEvent(new KeyboardEvent('keydown', opts));
      el.dispatchEvent(new KeyboardEvent('keyup', opts));
      if (main === 'Enter' && el.form) el.form.requestSubmit?.();
      return { ok: true };
    },
    async scroll({ dy, to }) {
      if (to === 'top') scrollTo({ top: 0 });
      else if (to === 'bottom') scrollTo({ top: document.body.scrollHeight });
      else scrollBy(0, Number(dy) || 800);
      await new Promise((r) => setTimeout(r, 250));
      return { ok: true, y: Math.round(scrollY) };
    },
    async back() {
      history.back();
      return { ok: true };
    },
    async forward() {
      history.forward();
      return { ok: true };
    },
    async reload() {
      location.reload();
      return { ok: true };
    },
    async goto({ url }) {
      location.assign(url);
      return { ok: true, url };
    },
    async extract({ selector, max = 4000 }) {
      const el = selector ? document.querySelector(selector) : document.body;
      return { ok: true, text: String(el?.innerText || '').slice(0, max) };
    },
    async waitFor({ selector, ms = 15000 }) {
      if (!selector) {
        await new Promise((r) => setTimeout(r, Math.min(ms, 15000)));
        return { ok: true };
      }
      const started = Date.now();
      while (Date.now() - started < ms) {
        if (document.querySelector(selector)) return { ok: true };
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`timeout waiting for ${selector}`);
    },
  };

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg?.type === 'ba:togglePanel') {
      togglePanel();
      respond({ ok: true });
      return true;
    }
    if (msg?.type === 'ba:toggleRecord') {
      setRecording(!state.recording);
      respond({ ok: true, recording: state.recording });
      return true;
    }
    if (msg?.type === 'ba:hello') {
      hello();
      respond({ ok: true });
      return true;
    }
    if (msg?.type !== 'ba:command') return false;
    (async () => {
      const { name, args = {} } = msg.command;
      try {
        const handler = commands[name];
        if (!handler) throw new Error(`unsupported command "${name}" in this browser tab (supported: ${Object.keys(commands).join(', ')})`);
        const result = await handler(args);
        if (name !== 'snapshot') chrome.runtime.sendMessage({ type: 'ba:snapshot', snapshot: snapshotPayload() }).catch(() => {});
        respond({ ok: true, ...result, snapshot: name === 'snapshot' ? undefined : undefined });
      } catch (err) {
        respond({ ok: false, error: String(err.message || err) });
      }
    })();
    return true;
  });

  // ---------- ui ----------
  let shadowHost = null;
  let root = null;

  function ui() {
    if (root) return root;
    shadowHost = document.createElement('div');
    shadowHost.style.cssText = 'all:initial;position:fixed;z-index:2147483647;inset:auto 0 0 0;';
    document.documentElement.appendChild(shadowHost);
    root = shadowHost.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); width: min(620px, 92vw);
          border: 1px solid #111; background: #fff; color: #111;
          font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; box-shadow: 0 0 0 1px rgba(255,255,255,.6); }
        .bar { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-bottom: 1px solid #d9d9d3; font-size: 10px;
          letter-spacing: .08em; text-transform: uppercase; color: #6b6b64; }
        .bar b { color: #111; font-weight: 500; letter-spacing: 0; text-transform: none; font-size: 11px; }
        .bar .sp { flex: 1; }
        .bar span.k { border: 1px solid #d9d9d3; padding: 0 4px; }
        input { width: 100%; border: 0; outline: 0; padding: 8px 9px; font: inherit; background: #fff; color: #111; }
        input::placeholder { color: #9a9a92; }
        .status { padding: 4px 9px 5px; font-size: 10px; color: #6b6b64; border-top: 1px solid #f1f1ec; min-height: 18px; }
        .rec { display: inline-flex; align-items: center; gap: 5px; }
        .rec i { width: 6px; height: 6px; background: #a32020; display: inline-block; }
        .hidden { display: none !important; }
      </style>
      <div class="wrap hidden" id="wrap">
        <div class="bar">
          <b>browser-agent</b>
          <span class="sp"></span>
          <span class="k">↵ senden</span>
          <span class="k">R record</span>
          <span class="k">esc</span>
        </div>
        <input id="prompt" placeholder="Was soll passieren? z.B. 'fülle das Formular mit Max Müller aus'" autocomplete="off" spellcheck="false" />
        <div class="status" id="status"></div>
      </div>`;
    const wrap = root.getElementById('wrap');
    const input = root.getElementById('prompt');
    const status = root.getElementById('status');

    const setStatus = (text, rec = false) => {
      status.innerHTML = rec ? `<span class="rec"><i></i>${text}</span>` : text;
    };

    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') {
        wrap.classList.add('hidden');
        return;
      }
      if (e.key === 'Enter' && input.value.trim() && !state.busy) {
        const instruction = input.value.trim();
        state.busy = true;
        setStatus('sende an agent …');
        try {
          const res = await chrome.runtime.sendMessage({ type: 'ba:instruct', instruction, url: location.href, title: document.title });
          if (res?.ok) {
            input.value = '';
            setStatus(`agent läuft (run ${String(res.runId).slice(-6)}) — Aktionen erscheinen im Tab`);
          } else setStatus(`fehler: ${res?.error || 'unbekannt'}`);
        } catch (err) {
          setStatus(`fehler: ${err.message}`);
        }
        state.busy = false;
      }
      if (e.key.toLowerCase() === 'r' && e.ctrlKey) {
        setRecording(!state.recording);
      }
    });

    state.setStatus = setStatus;
    state.wrap = wrap;
    return root;
  }

  function togglePanel() {
    ui();
    const wrap = root.getElementById('wrap');
    wrap.classList.toggle('hidden');
    if (!wrap.classList.contains('hidden')) {
      root.getElementById('prompt').focus();
      if (state.recording) state.setStatus?.('recording — klicks und eingaben werden aufgezeichnet', true);
      else state.setStatus?.('hello — der agent sieht diese seite');
      hello();
    }
  }

  function setRecording(value) {
    state.recording = Boolean(value);
    chrome.runtime.sendMessage({ type: 'ba:recording', value: state.recording }).catch(() => {});
    state.setStatus?.(state.recording ? 'recording — klicks und eingaben werden aufgezeichnet' : 'recording gestoppt', state.recording);
    if (state.recording) toast('● recording', '#a32020');
    else toast('recording gestoppt', '#111');
  }

  function toast(text, color) {
    const t = document.createElement('div');
    t.textContent = text;
    t.style.cssText = `all:initial;position:fixed;top:10px;right:10px;z-index:2147483647;background:#fff;color:${color};border:1px solid ${color};font:10px/1.4 ui-monospace,monospace;padding:2px 6px;`;
    document.documentElement.appendChild(t);
    setTimeout(() => t.remove(), 1800);
  }

  async function hello() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ba:hello', url: location.href, title: document.title, host: location.host });
      if (res?.ok) {
        state.contextId = res.contextId;
        if (res.recording && !state.recording) setRecording(true);
      }
    } catch {}
  }

  // keyboard shortcuts (page-level; the manifest commands are the fallback)
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyA') {
        e.preventDefault();
        togglePanel();
      }
      if (e.altKey && e.shiftKey && e.code === 'KeyR') {
        e.preventDefault();
        setRecording(!state.recording);
      }
    },
    true,
  );

  chrome.storage?.local.get({ record: false }).then((v) => {
    if (v.record) {
      state.recording = true;
      toast('● recording', '#a32020');
    }
  });

  hello();
})();
