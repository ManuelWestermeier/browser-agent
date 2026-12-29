// HTTP server: static UI + JSON API + SSE. Node built-ins only.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CONFIG, DEMO, PATHS, ROOT, ensureDirs } from './config.js';
import { BrowserManager, capabilities as browserCapabilities, formatSnapshot, findChrome } from './browser.js';
import { Runtime } from './agent.js';
import { allowedModels, llmStatus, models, refreshModels } from './llm.js';
import { detectInPage, scoreFindings } from './stealth.js';
import { ExtensionHub, TeachManager, importSkillFiles, replaySkill } from './teach.js';
import * as store from './store.js';
import { capabilities as procCaps, describeCapabilities } from './exec.js';
import { EventHub, bytes, nowIso, readJson, resolveInside, truncate, uid, writeJson } from './util.js';

ensureDirs();

const hub = new EventHub();
const browser = new BrowserManager(hub);
const teach = new TeachManager({ hub, store, browser });
const ext = new ExtensionHub({ hub, store });
browser.extensionFactory = (rec) => ext.driverFor(rec);
browser.caps = browserCapabilities();

const capsText = () => {
  const b = browserCapabilities();
  return [
    `browser: playwright=${b.playwright ? 'yes' : 'no'} chrome=${b.chrome || 'NOT FOUND'} mode=${b.mode}`,
    describeCapabilities(),
  ].join('\n');
};

const runtime = new Runtime({
  hub,
  store,
  browser,
  capsText,
  replaySkill,
});

importSkillFiles(store);

// --- helpers ---------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
};

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};

const readBody = (req, limit = 30 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (!raw.length) return resolve({});
      const ct = req.headers['content-type'] || '';
      if (ct.includes('application/json') || raw[0] === 0x7b) {
        try {
          return resolve(JSON.parse(raw.toString('utf8')));
        } catch (err) {
          return reject(new Error(`invalid json: ${err.message}`));
        }
      }
      resolve({ __raw: raw });
    });
    req.on('error', reject);
  });

function authorized(req, url) {
  if (!CONFIG.token) return true;
  const header = req.headers['x-ba-token'] || url.searchParams.get('token');
  return header === CONFIG.token;
}

function statePayload() {
  const contexts = store.contexts.list().map((c) => {
    const st = browser.status(c);
    return { ...c, live: st };
  });
  return {
    contexts,
    agents: store.agents.list(),
    runs: store.runs.list(40),
    skills: store.skills.list(),
    llm: llmStatus(),
    models: allowedModels().slice(0, 12),
    totalModels: allowedModels().length,
    caps: {
      browser: browserCapabilities(),
      tools: Object.values(procCaps()).filter((c) => c.ok).map((c) => c.id),
      missing: Object.values(procCaps()).filter((c) => !c.ok && !c.id.startsWith('py:')).map((c) => c.id),
      chrome: findChrome(),
    },
    config: {
      mode: CONFIG.browser.mode,
      headless: CONFIG.browser.headless,
      approval: CONFIG.agent.approval,
      maxOutPrice: CONFIG.maxOutPrice,
      workspace: PATHS.workspace,
      home: PATHS.home,
      port: CONFIG.port,
    },
    teach: teach.list(),
    extensions: ext.list(),
    demo: DEMO,
    now: nowIso(),
  };
}

// --- routes ----------------------------------------------------------------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp(
    `^${pattern.replace(/:[a-zA-Z]+/g, (m) => {
      keys.push(m.slice(1));
      return '([^/]+)';
    })}$`,
  );
  routes.push({ method, re, keys, handler });
};

// SSE
route('GET', '/api/events', async (req, res) => {
  hub.add(res);
});

route('GET', '/api/health', async (req, res) => json(res, 200, { ok: true, demo: DEMO, at: nowIso() }));

route('GET', '/api/state', async (req, res) => json(res, 200, statePayload()));

route('GET', '/api/doctor', async (req, res) => {
  const b = browserCapabilities();
  const checks = [
    { id: 'node', ok: true, detail: process.version },
    { id: 'playwright-core', ok: b.playwright, detail: b.playwright ? 'installed' : b.playwrightError },
    { id: 'chrome', ok: Boolean(b.chrome), detail: b.chrome || 'not found — set CHROME_PATH' },
    { id: 'openrouter-key', ok: !DEMO, detail: DEMO ? 'missing — running in DEMO mode' : 'configured' },
    { id: 'workspace', ok: fs.existsSync(PATHS.workspace), detail: PATHS.workspace },
    { id: 'media-tools', ok: ['ffmpeg', 'magick', 'convert', 'pandoc'].some((t) => procCaps()[t]?.ok), detail: describeCapabilities().split('\n').slice(0, 4).join(' | ') },
    { id: 'cdp', ok: b.mode !== 'attach' ? true : await fetch(`${CONFIG.browser.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok).catch(() => false), detail: `${b.mode} ${b.mode === 'attach' ? CONFIG.browser.cdpUrl : ''}` },
  ];
  json(res, 200, { checks });
});

route('GET', '/api/models', async (req, res) => {
  const m = models();
  json(res, 200, { ...m, allowed: allowedModels(), maxOutPrice: CONFIG.maxOutPrice });
});

route('POST', '/api/models/refresh', async (req, res) => {
  try {
    const result = await refreshModels();
    hub.emit('log', { level: 'info', text: `model catalogue refreshed: ${result.count} models under $${CONFIG.maxOutPrice}/M out` });
    json(res, 200, { ok: true, ...result, allowed: allowedModels() });
  } catch (err) {
    json(res, 502, { ok: false, error: err.message });
  }
});

// contexts
route('POST', '/api/contexts', async (req, res) => {
  const body = await readBody(req);
  const rec = store.contexts.add({
    name: body.name,
    mode: body.mode || CONFIG.browser.mode,
    locale: body.locale,
    timezone: body.timezone,
    proxy: body.proxy,
    notes: body.notes,
    driver: body.driver,
    userAgent: body.userAgent,
  });
  hub.emit('context', { state: 'created', id: rec.id, name: rec.name });
  if (body.open) {
    browser.open(rec).catch((err) => hub.emit('log', { level: 'warn', text: `${rec.name}: ${err.message}` }));
  }
  json(res, 200, rec);
});

route('PATCH', '/api/contexts/:id', async (req, res) => {
  const body = await readBody(req);
  const rec = store.contexts.update(req.params.id, body);
  json(res, 200, rec);
});

route('DELETE', '/api/contexts/:id', async (req, res, url) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  await browser.close(rec, { deleteProfile: url.searchParams.get('profile') === '1' });
  store.contexts.remove(rec.id);
  hub.emit('context', { state: 'deleted', id: rec.id });
  json(res, 200, { ok: true });
});

route('POST', '/api/contexts/:id/open', async (req, res) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  if (rec.driver === 'extension') {
    const driver = ext.driverFor(rec);
    return json(res, 200, { ok: true, driver: 'extension', status: await driver.status() });
  }
  try {
    const session = await browser.open(rec);
    store.contexts.update(rec.id, { open: true });
    json(res, 200, { ok: true, kind: session.kind, status: await session.driver.status() });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message, caps: browserCapabilities() });
  }
});

route('POST', '/api/contexts/:id/close', async (req, res) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  await browser.close(rec);
  store.contexts.update(rec.id, { open: false });
  json(res, 200, { ok: true });
});

route('POST', '/api/contexts/:id/copy', async (req, res) => {
  const body = await readBody(req);
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  const { copy, cookies } = await browser.copy(rec, store, { deep: Boolean(body.deep) });
  hub.emit('context', { state: 'copied', from: rec.name, to: copy.name, cookies });
  json(res, 200, { ok: true, context: copy, cookies });
});

route('GET', '/api/contexts/:id/state', async (req, res) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  const state = await browser.exportState(rec);
  json(res, 200, {
    cookies: state.cookies || [],
    origins: (state.origins || []).map((o) => ({ origin: o.origin, keys: o.localStorage?.length || 0 })),
  });
});

route('GET', '/api/contexts/:id/export', async (req, res) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  const { file, cookies } = await browser.saveState(rec);
  json(res, 200, { ok: true, file, cookies });
});

route('POST', '/api/contexts/import', async (req, res) => {
  const body = await readBody(req);
  const name = body.name || 'imported';
  let state = body.state;
  if (!state && body.file) state = readJson(resolveInside(PATHS.home, body.file), null);
  if (!state) return json(res, 400, { error: 'state or file required' });
  const file = path.join(PATHS.contexts, `import-${Date.now()}.json`);
  writeJson(file, state);
  const rec = store.contexts.add({ name, statePath: file, mode: body.mode || CONFIG.browser.mode, notes: 'imported state' });
  json(res, 200, { ok: true, context: rec, cookies: state.cookies?.length || 0 });
});

route('GET', '/api/contexts/:id/screenshot', async (req, res, url) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  try {
    const session = await browser.open(rec);
    if (session.driver.kind !== 'playwright' || !session.page) {
      return json(res, 400, { error: 'screenshots need a managed/attach context (this one is driven by the extension)' });
    }
    fileShot(res, session, url);
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

function fileShot(res, session, url) {
  const file = path.join(PATHS.screenshots, `${session.driver.contextId}.png`);
  session.driver
    .screenshot(file)
    .then(() => {
      const buf = fs.readFileSync(file);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buf.length });
      res.end(buf);
    })
    .catch((err) => json(res, 500, { error: err.message }));
}

route('POST', '/api/contexts/:id/detect', async (req, res) => {
  const rec = store.contexts.get(req.params.id);
  if (!rec) return json(res, 404, { error: 'not found' });
  try {
    const session = await browser.open(rec);
    const findings = await session.page.evaluate(detectInPage);
    json(res, 200, { ok: true, score: scoreFindings(findings), findings, url: session.page.url() });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
});

route('POST', '/api/contexts/:id/teach/start', async (req, res) => {
  const body = await readBody(req);
  try {
    json(res, 200, await teach.start(req.params.id, body));
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
});

route('POST', '/api/contexts/:id/teach/stop', async (req, res) => {
  const body = await readBody(req);
  try {
    json(res, 200, await teach.stop(req.params.id, body));
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
});

// agents
route('GET', '/api/agents', async (req, res) => json(res, 200, store.agents.list()));
route('POST', '/api/agents', async (req, res) => json(res, 200, store.agents.add(await readBody(req))));
route('PATCH', '/api/agents/:id', async (req, res) => json(res, 200, store.agents.update(req.params.id, await readBody(req))));
route('DELETE', '/api/agents/:id', async (req, res) => json(res, 200, { ok: store.agents.remove(req.params.id) }));

// runs
route('POST', '/api/runs', async (req, res) => {
  const body = await readBody(req);
  if (!body.task) return json(res, 400, { error: 'task required' });
  const run = await runtime.start({ agentId: body.agentId, contextId: body.contextId, task: body.task });
  json(res, 200, run);
});

route('GET', '/api/runs', async (req, res, url) => json(res, 200, store.runs.list(Number(url.searchParams.get('limit')) || 40)));

route('GET', '/api/runs/:id', async (req, res) => {
  const run = store.runs.get(req.params.id);
  if (!run) return json(res, 404, { error: 'not found' });
  json(res, 200, { ...run, trace: store.runs.trace(run.id).slice(-400) });
});

route('POST', '/api/runs/:id/abort', async (req, res) => json(res, 200, { ok: runtime.abort(req.params.id) }));

route('POST', '/api/approvals/:id', async (req, res) => {
  const body = await readBody(req);
  json(res, 200, { ok: await runtime.approve(req.params.id, body.approve) });
});

// skills
route('GET', '/api/skills', async (req, res) => json(res, 200, store.skills.list()));
route('DELETE', '/api/skills/:id', async (req, res) => json(res, 200, { ok: store.skills.remove(req.params.id) }));
route('POST', '/api/skills/:id/run', async (req, res) => {
  const body = await readBody(req);
  const skill = store.skills.get(req.params.id);
  if (!skill) return json(res, 404, { error: 'not found' });
  const rec = store.contexts.get(body.contextId) || store.contexts.list()[0];
  if (!rec) return json(res, 400, { error: 'no context' });
  try {
    const session = await browser.open(rec);
    const result = await replaySkill(skill, session.driver, (t) => hub.emit('log', { level: 'info', text: t }));
    json(res, 200, { ok: result.ok, ...result });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
});

// files
route('GET', '/api/files', async (req, res, url) => {
  const rel = url.searchParams.get('path') || '.';
  let abs;
  try {
    abs = resolveInside(PATHS.workspace, rel);
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
  if (!fs.existsSync(abs)) return json(res, 404, { error: 'not found' });
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .map((e) => {
        const s = fs.statSync(path.join(abs, e.name), { throwIfNoEntry: false });
        return { name: e.name, dir: e.isDirectory(), size: s?.size || 0, mtime: s?.mtimeMs || 0 };
      })
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return json(res, 200, { path: rel, dir: true, entries, total: bytes(stat.size) });
  }
  const extName = path.extname(abs).toLowerCase();
  const binary = !/\.(txt|md|json|jsonl|csv|html|css|js|mjs|ts|py|sh|log|yml|yaml|xml|svg)$/.test(extName);
  const out = { path: rel, dir: false, size: stat.size, sizeLabel: bytes(stat.size), binary, mime: MIME[extName] || 'application/octet-stream' };
  if (!binary) out.preview = truncate(fs.readFileSync(abs, 'utf8'), 30000);
  json(res, 200, out);
});

route('GET', '/api/files/raw', async (req, res, url) => {
  const rel = url.searchParams.get('path') || '';
  try {
    const abs = resolveInside(PATHS.workspace, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return json(res, 404, { error: 'not found' });
    const buf = fs.readFileSync(abs);
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'content-length': buf.length,
      'cache-control': 'no-store',
    });
    res.end(buf);
  } catch (err) {
    json(res, 400, { error: err.message });
  }
});

route('POST', '/api/files/upload', async (req, res, url) => {
  const relDir = url.searchParams.get('path') || '.';
  const name = (url.searchParams.get('name') || `upload-${Date.now()}`).replace(/[^\w.\-]+/g, '-');
  const dir = resolveInside(PATHS.workspace, relDir);
  fs.mkdirSync(dir, { recursive: true });
  const body = await readBody(req);
  const raw = body.__raw;
  if (!raw) return json(res, 400, { error: 'raw body expected' });
  const target = path.join(dir, name);
  fs.writeFileSync(target, raw);
  hub.emit('log', { level: 'info', text: `uploaded ${name} (${bytes(raw.length)})` });
  json(res, 200, { ok: true, path: path.relative(PATHS.workspace, target), bytes: raw.length });
});

// teach events from the extension
route('POST', '/api/teach/events', async (req, res) => {
  const body = await readBody(req);
  const rec = store.contexts.get(body.contextId) || ext.contextFor(body.key || 'default', body);
  json(res, 200, teach.ingestExternal(rec.id, body.events || [], body));
});

// extension bridge
route('POST', '/api/ext/hello', async (req, res) => {
  const body = await readBody(req);
  const session = ext.hello({ key: body.key || 'default', url: body.url, title: body.title, tabId: body.tabId, host: body.host });
  const rec = ext.contextFor(body.key || 'default', body);
  json(res, 200, { ok: true, key: session.key, contextId: rec.id, recording: Boolean(teach.get(rec.id)), commands: session.queue.length });
});

route('GET', '/api/ext/poll', async (req, res, url) => {
  const key = url.searchParams.get('key') || 'default';
  const wait = Math.min(Number(url.searchParams.get('wait')) || 20000, 25000);
  json(res, 200, await ext.poll(key, wait));
});

route('POST', '/api/ext/result', async (req, res) => {
  const body = await readBody(req);
  json(res, 200, ext.result(body.key || 'default', body));
});

route('POST', '/api/ext/snapshot', async (req, res) => {
  const body = await readBody(req);
  json(res, 200, ext.pushSnapshot(body.key || 'default', body.snapshot || body));
});

route('POST', '/api/ext/instruct', async (req, res) => {
  const body = await readBody(req);
  const rec = ext.contextFor(body.key || 'default', body);
  const run = await runtime.start({ agentId: body.agentId, contextId: rec.id, task: body.instruction });
  json(res, 200, { ok: true, runId: run.id, contextId: rec.id });
});

// manual replay of a raw action list from the extension prompt box
route('POST', '/api/ext/actions', async (req, res) => {
  const body = await readBody(req);
  const rec = ext.contextFor(body.key || 'default', body);
  const driver = ext.driverFor(rec);
  const results = [];
  for (const action of body.actions || []) {
    try {
      if (action.type === 'fill') results.push(await driver.fill(action.ref || undefined, action.text, {}).catch(() => driver.fillSelector(action.selector, action.text)));
      else if (action.type === 'click') results.push(await driver.click(action.ref).catch(() => driver.clickSelector(action.selector, { optional: true })));
      else if (action.type === 'goto') results.push(await driver.goto(action.url));
    } catch (err) {
      results.push({ ok: false, error: err.message });
    }
  }
  json(res, 200, { ok: true, results });
});

// --- static UI -------------------------------------------------------------
const UI_DIR = path.join(ROOT, 'ui');
const EXT_DIR = path.join(ROOT, 'extension');

function serveFile(res, file) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  const buf = fs.readFileSync(file);
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': buf.length,
  });
  res.end(buf);
}

// --- dispatcher ------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // CORS: the extension runs on a different origin.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, x-ba-token');
  res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      if (!authorized(req, url)) return json(res, 401, { error: 'bad or missing token' });
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = r.re.exec(url.pathname);
        if (!match) continue;
        req.params = {};
        r.keys.forEach((k, i) => {
          req.params[k] = decodeURIComponent(match[i + 1]);
        });
        return await r.handler(req, res, url);
      }
      return json(res, 404, { error: `no route ${req.method} ${url.pathname}` });
    }

    if (url.pathname.startsWith('/extension/')) {
      return serveFile(res, path.join(EXT_DIR, url.pathname.replace('/extension/', '')));
    }

    if (url.pathname === '/extension' || url.pathname === '/extension/') {
      return serveFile(res, path.join(EXT_DIR, 'README.md'));
    }

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    const file = path.join(UI_DIR, rel);
    if (!file.startsWith(UI_DIR)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    serveFile(res, file);
  } catch (err) {
    hub.emit('log', { level: 'error', text: `${req.method} ${url.pathname}: ${err.message}` });
    if (!res.headersSent) json(res, 500, { error: err.message });
    else res.end();
  }
});

server.listen(CONFIG.port, CONFIG.host, () => {
  const caps = browserCapabilities();
  console.log(`\n  browser-agent  ->  http://localhost:${CONFIG.port}`);
  console.log(`  home           ${PATHS.home}`);
  console.log(`  browser        ${caps.mode} ${caps.chrome || '(no chrome found)'} playwright=${caps.playwright}`);
  console.log(`  model          ${CONFIG.defaultModel} ${DEMO ? '(DEMO: no OPENROUTER_API_KEY)' : ''}`);
  console.log(`  workspace      ${PATHS.workspace}\n`);
});

async function shutdown() {
  console.log('\nshutting down…');
  await browser.shutdown();
  store.saveNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
