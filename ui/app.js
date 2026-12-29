// Vanilla UI. No framework, no build step, no state library: fetch /api/state,
// subscribe to SSE, re-render the affected pane. Everything you can click is in
// the top bar, the rail, or a panel row — no hidden menus.

const $ = (sel) => document.querySelector(sel);
const TABS = ['browser', 'chat', 'teach', 'files', 'settings'];

const S = {
  state: null,
  models: [],
  tab: 'browser',
  ctxId: null,
  agentId: null,
  log: [],
  logShown: 0,
  live: {}, // runId -> { run, msgs: [] }
  runId: null,
  shot: 0,
  detect: {},
  recording: {},
  files: { path: '.', selected: null, data: null, listing: null },
  doctor: null,
  busy: false,
};

// --- api -------------------------------------------------------------------
async function api(path, { method = 'GET', body, raw } = {}) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  if (raw) opts.body = raw;
  const res = await fetch(path, opts);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(data.error || `${res.status}`);
  return data;
}

const logLocal = (text, level = 'evt') => {
  S.log.push({ level, text, at: new Date().toISOString() });
  renderLog();
};

const fmtTime = (iso) => {
  try {
    return new Date(iso).toLocaleTimeString('de-DE', { hour12: false });
  } catch {
    return '--:--:--';
  }
};
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (n) => `$${Number(n || 0).toFixed(4)}`;

// --- boot ------------------------------------------------------------------
async function boot() {
  await refresh();
  await loadModels();
  connectSSE();
  bindKeys();
  bindChrome();
  setInterval(() => {
    if (S.tab === 'browser') void refreshShot();
  }, 2500);
  setInterval(refresh, 20000);
}

async function refresh() {
  try {
    S.state = await api('/api/state');
  } catch (err) {
    logLocal(`state: ${err.message}`, 'error');
    return;
  }
  if (!S.ctxId || !S.state.contexts.some((c) => c.id === S.ctxId)) S.ctxId = S.state.contexts[0]?.id || null;
  if (!S.agentId || !S.state.agents.some((a) => a.id === S.agentId)) S.agentId = S.state.agents[0]?.id || null;
  for (const t of S.state.teach || []) S.recording[t.contextId] = true;
  renderAll();
}

async function loadModels() {
  try {
    const data = await api('/api/models');
    S.models = data.allowed || [];
  } catch {}
}

// --- sse -------------------------------------------------------------------
function connectSSE() {
  const es = new EventSource('/api/events');
  es.onmessage = () => {};
  const handle = (type) => (e) => {
    let data = {};
    try {
      data = JSON.parse(e.data);
    } catch {}
    onEvent(type, data);
  };
  for (const type of ['log', 'run', 'step', 'thought', 'tool', 'result', 'context', 'browser', 'teach', 'ext', 'approval']) {
    es.addEventListener(type, handle(type));
  }
  es.onerror = () => {
    logLocal('event stream lost — reconnecting', 'warn');
  };
}

function onEvent(type, d) {
  switch (type) {
    case 'log':
      S.log.push({ level: d.level || 'evt', text: d.text, at: d.at });
      renderLog();
      break;
    case 'thought':
    case 'tool':
    case 'result': {
      const live = S.live[d.runId];
      if (live) {
        if (type === 'thought') live.msgs.push({ kind: 'thought', text: d.text });
        if (type === 'tool') live.msgs.push({ kind: 'tool', text: `${d.name} ${previewArgs(d.args)}` });
        if (type === 'result') live.msgs.push({ kind: 'result', text: d.preview, ok: d.ok });
        if (S.tab === 'chat' && d.runId === S.runId) appendLive(type, d);
      }
      break;
    }
    case 'run': {
      const live = S.live[d.runId] || (S.live[d.runId] = { msgs: [] });
      live.status = d.status;
      if (d.error) live.msgs.push({ kind: 'error', text: d.error });
      if (d.summary) live.msgs.push({ kind: 'summary', text: d.summary });
      if (['done', 'failed', 'stopped', 'aborted'].includes(d.status)) {
        if (S.tab === 'chat') renderPanel();
        refresh();
      } else if (S.tab === 'chat') {
        appendLive('run', d);
      }
      renderStatus();
      break;
    }
    case 'browser':
      refresh();
      break;
    case 'teach':
      if (d.state === 'recording') S.recording[d.contextId] = true;
      if (d.state === 'stopped' || d.state === 'saved') delete S.recording[d.contextId];
      if (S.tab === 'teach') renderPanel();
      renderRail();
      break;
    case 'ext':
      logLocal(`extension ${d.state}${d.url ? ` ${d.url}` : ''}`);
      refresh();
      break;
    case 'approval':
      S.log.push({ level: 'warn', text: `approval needed: ${d.label} ${JSON.stringify(d.detail)}`, at: d.at });
      renderLog();
      break;
    default:
      break;
  }
}

function appendLive(kind, d) {
  const box = $('#chat-log');
  if (!box) return;
  const div = document.createElement('div');
  if (kind === 'thought') {
    div.className = 'msg';
    div.innerHTML = `<div class="who">denkt</div><div class="text">${esc(d.text)}</div>`;
  } else if (kind === 'tool') {
    div.className = 'msg tool';
    div.innerHTML = `<div class="who">${esc(d.name)}</div><pre>${esc(previewArgs(d.args))}</pre>`;
  } else if (kind === 'result') {
    div.className = 'msg result';
    div.innerHTML = `<div class="who">result ${d.ok === false ? '· error' : ''}</div><pre>${esc(d.preview || '')}</pre>`;
  } else if (kind === 'run') {
    div.className = 'msg system';
    div.innerHTML = `<div class="who">run</div><div class="text">${esc(d.status)}</div>`;
  }
  box.appendChild(div);
  box.parentElement.scrollTop = box.parentElement.scrollHeight;
}

const previewArgs = (args) => {
  if (!args) return '';
  const parts = [];
  for (const [k, v] of Object.entries(args)) {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    parts.push(`${k}=${val.length > 90 ? `${val.slice(0, 90)}…` : val}`);
  }
  return parts.join(' ');
};

// --- render ----------------------------------------------------------------
function renderAll() {
  renderTop();
  renderRail();
  renderTabs();
  renderPanel();
  renderComposerTarget();
  renderStatus();
  renderLog();
}

function renderTop() {
  const st = S.state;
  if (!st) return;
  const c = st.contexts.find((x) => x.id === S.ctxId);
  const a = st.agents.find((x) => x.id === S.agentId);
  const chips = [];
  if (st.demo) chips.push('<span class="chip warn">demo · no key</span>');
  chips.push(`<span class="chip">${esc(a?.model?.split('/').pop() || 'no model')}</span>`);
  chips.push(`<span class="chip">${st.totalModels} models ≤ $${st.config.maxOutPrice}/M</span>`);
  if (c) chips.push(`<span class="chip">${esc(c.mode)}${c.live?.open ? ' · open' : ''}</span>`);
  if (st.caps.extensions?.length) chips.push(`<span class="chip">ext ${st.extensions.length}</span>`);
  $('#top-meta').innerHTML = chips.join('');
}

function renderRail() {
  const st = S.state;
  if (!st) return;
  $('#ctx-count').textContent = st.contexts.length;
  $('#agent-count').textContent = st.agents.length;

  $('#ctx-list').innerHTML = st.contexts
    .map((c) => {
      const other = st.runs.find((r) => r.contextId === c.id);
      return `<button class="row ${c.id === S.ctxId ? 'sel' : ''}" data-ctx="${c.id}">
        <span class="name"><span class="dot ${c.live?.open ? 'open' : ''}"></span>${esc(c.name)}
          ${S.recording[c.id] ? '<span class="tag">rec</span>' : `<span class="tag">${esc(c.driver === 'extension' ? 'ext' : c.mode)}</span>`}
        </span>
        <span class="sub">${esc(c.live?.url || other?.task?.slice(0, 48) || c.notes || 'no page yet')}</span>
      </button>`;
    })
    .join('');

  $('#agent-list').innerHTML = st.agents
    .map(
      (a) => `<button class="row ${a.id === S.agentId ? 'sel' : ''}" data-agent="${a.id}">
        <span class="name">${esc(a.name)}<span class="tag">${esc((a.model || '').split('/').pop()?.slice(0, 16))}</span></span>
        <span class="sub">${esc(a.tools === 'all' ? 'all tools' : (a.tools || []).join(' '))} · ${a.maxSteps} steps · ${money(a.budgetUsd)}</span>
      </button>`,
    )
    .join('');

  $('#ctx-list')
    .querySelectorAll('[data-ctx]')
    .forEach((el) =>
      el.addEventListener('click', () => {
        S.ctxId = el.dataset.ctx;
        renderAll();
        openContext(S.ctxId);
      }),
    );
  $('#agent-list')
    .querySelectorAll('[data-agent]')
    .forEach((el) =>
      el.addEventListener('click', () => {
        S.agentId = el.dataset.agent;
        renderAll();
      }),
    );
}

function renderTabs() {
  $('#tabs').innerHTML =
    TABS.map((t, i) => `<button class="tab ${S.tab === t ? 'on' : ''}" data-tab="${t}">${t}</button>`).join('') +
    '<div class="spacer"></div><div class="hint">⌘K · 1-5 · n</div>';
  $('#tabs')
    .querySelectorAll('[data-tab]')
    .forEach((el) =>
      el.addEventListener('click', () => {
        S.tab = el.dataset.tab;
        renderTabs();
        renderPanel();
      }),
    );
}

function ctx() {
  return S.state?.contexts.find((c) => c.id === S.ctxId) || null;
}

function renderPanel() {
  const panel = $('#panel');
  if (S.tab === 'files' && !S.files.listing) {
    loadFiles('.');
    return;
  }
  const scroll = panel.scrollTop;
  const c = ctx();
  if (!S.state) {
    panel.innerHTML = '<div class="empty">verbinde …</div>';
    return;
  }
  if (S.tab === 'browser') panel.innerHTML = viewBrowser(c);
  else if (S.tab === 'chat') panel.innerHTML = viewChat(c);
  else if (S.tab === 'teach') panel.innerHTML = viewTeach(c);
  else if (S.tab === 'files') panel.innerHTML = viewFiles();
  else if (S.tab === 'settings') panel.innerHTML = viewSettings();
  panel.scrollTop = scroll;
  wirePanel(c);
  if (S.tab === 'chat') {
    const box = $('#chat-log');
    if (box) box.parentElement.scrollTop = box.parentElement.scrollHeight;
  }
}

function viewBrowser(c) {
  if (!c) return '<div class="empty">Kein Context. <span class="link" data-act="new">+ context</span></div>';
  const caps = S.state.caps.browser;
  const det = S.detect[c.id];
  const isExt = c.driver === 'extension';
  const canShow = c.live?.open && !isExt && caps.playwright;
  return `<div class="browser">
    <div class="urlbar">
      <span class="url">${esc(c.live?.url || 'about:blank')}</span>
      <span class="dim">${esc(c.live?.kind || c.mode)}</span>
      <span style="flex:1"></span>
      <button class="btn tiny" data-act="open">open</button>
      <button class="btn tiny" data-act="copy">copy</button>
      <button class="btn tiny" data-act="detect">detect</button>
      <button class="btn tiny ghost" data-act="close">close</button>
    </div>
    <div class="shotwrap">${
      canShow
        ? `<img id="shot" src="/api/contexts/${c.id}/screenshot?t=${S.shot}" alt="viewport" />`
        : `<div class="empty">${
            isExt
              ? `Dieser Context läuft in <b>deinem</b> Browser über die Extension.<br>Öffne die Extension auf dem Tab, den der Agent steuern soll (Alt+Shift+A).<br><br>Das Panel zeigt Snapshots im Chat; Screenshots gibt es nur für managed Contexts.`
              : caps.playwright && caps.chrome
                ? 'Context ist zu. <span class="link" data-act="open">open</span> startet ein Fenster.'
                : `Kein Chrome gefunden.<br><br>Entweder: <code>CHROME_PATH=/pfad/zu/chrome</code> in <code>.env</code><br>oder eigenes Chrome mit <code>--remote-debugging-port=9222</code> starten und <code>BA_BROWSER=attach</code> setzen.<br><br>FS, Shell und Medien-Tools funktionieren trotzdem.`
          }</div>`
    }</div>
  </div>
  ${
    det
      ? `<div class="pad" style="border-top:1px solid var(--rule)">
          <h2>bot self-check · score ${det.score}<span class="dim">/100</span></h2>
          <div class="kv">${(det.findings || [])
            .map((f) => `<div>${esc(f.label)}</div><div><span class="pill ${f.verdict === 'pass' ? 'ok' : f.verdict === 'fail' ? 'bad' : f.verdict === 'warn' ? 'warn' : ''}">${esc(f.verdict)}</span> ${esc(f.detail)}</div>`)
            .join('')}</div></div>`
      : ''
  }`;
}

function viewChat(c) {
  const runs = (S.state.runs || []).filter((r) => !c || r.contextId === c.id).slice(0, 12).reverse();
  const live = S.runId ? S.live[S.runId] : null;
  return `<div class="chat" id="chat-log">
    ${runs
      .map(
        (r) => `<div class="msg task">
          <div class="who">${esc(r.status)} · ${esc((r.model || '').split('/').pop())} · step ${r.steps} · ${money(r.cost)} · ${fmtTime(r.startedAt)}</div>
          <div class="text">${esc(r.task)}</div>
          ${r.summary ? `<div class="text dim" style="margin-top:4px">${esc(r.summary)}</div>` : ''}
          ${r.error ? `<div class="text" style="color:var(--error);margin-top:4px">${esc(r.error)}</div>` : ''}
        </div>`,
      )
      .join('')}
    ${
      live
        ? `<div class="msg task"><div class="who">live · ${esc(live.status || 'running')}</div><div class="text">${esc(live.run?.task || '')}</div></div>` +
          (live.msgs || [])
            .map((m) => {
              if (m.kind === 'thought') return `<div class="msg"><div class="who">denkt</div><div class="text">${esc(m.text)}</div></div>`;
              if (m.kind === 'tool') return `<div class="msg tool"><div class="who">tool</div><pre>${esc(m.text)}</pre></div>`;
              if (m.kind === 'result') return `<div class="msg result"><div class="who">result</div><pre>${esc(m.text || '')}</pre></div>`;
              if (m.kind === 'summary') return `<div class="msg system"><div class="who">ergebnis</div><div class="text">${esc(m.text)}</div></div>`;
              if (m.kind === 'error') return `<div class="msg error"><div class="who">fehler</div><div class="text">${esc(m.text)}</div></div>`;
              return '';
            })
            .join('')
        : ''
    }
    ${!runs.length && !live ? '<div class="empty">Noch keine Runs in diesem Context. Aufgabe unten eingeben.</div>' : ''}
  </div>`;
}

function viewTeach(c) {
  const rec = c && S.recording[c.id];
  const skills = S.state.skills || [];
  return `<div class="pad">
    <h2>teach mode</h2>
    <p class="dim">Du klickst und tippst selbst — der Recorder schreibt daraus einen Skill, den jeder Agent auf jedem Context wieder abspielen kann. Passwortfelder werden nicht mitgespeichert.</p>
    <div style="display:flex;gap:6px;margin:10px 0 4px">
      <button class="btn ${rec ? 'on' : ''}" data-act="teach-start" ${!c ? 'disabled' : ''}>record</button>
      <button class="btn" data-act="teach-stop" ${!rec ? 'disabled' : ''}>stop &amp; save</button>
      <span class="dim mono" style="align-self:center">${c ? esc(c.name) : 'kein context'}${rec ? ' · ● recording' : ''}</span>
    </div>
    <p class="dim" style="margin-top:8px">Im eigenen Browser: Extension laden (siehe settings), dann <code>Alt+Shift+A</code> — dieselben Events landen hier.</p>
    <h2>skills (${skills.length})</h2>
    ${
      skills.length
        ? `<table><thead><tr><th>name</th><th>host</th><th>steps</th><th>source</th><th></th></tr></thead><tbody>
          ${skills
            .map(
              (s) => `<tr>
                <td>${esc(s.name)}</td>
                <td class="dim">${esc(s.host || '—')}</td>
                <td>${s.steps.length}</td>
                <td class="dim">${esc(s.source)}</td>
                <td><span class="link" data-skill-run="${s.id}">run</span> · <span class="link" data-skill-del="${s.id}">del</span></td>
              </tr>`,
            )
            .join('')}
        </tbody></table>`
        : '<p class="dim">Noch keine Skills. Record starten, ein paar Dinge im Browser machen, stop.</p>'
    }
  </div>`;
}

function viewFiles() {
  const f = S.files;
  const listing = f.listing;
  const rows = (listing?.entries || [])
    .map(
      (e) => `<div class="item ${f.selected === e.name ? 'sel' : ''}" data-file="${esc(e.dir ? `${e.name}/` : e.name)}">
        ${e.dir ? '▸' : ' '} ${esc(e.name)}<span class="sz">${e.dir ? '' : bytes(e.size)}</span></div>`,
    )
    .join('');
  const d = f.data;
  let preview = '<div class="empty">Datei wählen.</div>';
  if (d && !d.dir) {
    if (/\.(png|jpe?g|gif|webp|svg|mp4|webm|mp3|wav)$/i.test(d.path)) {
      preview = `<img src="/api/files/raw?path=${encodeURIComponent(d.path)}" alt="${esc(d.path)}" />`;
    } else if (d.preview) {
      preview = `<pre>${esc(d.preview)}</pre>`;
    } else preview = `<div class="empty">${esc(d.sizeLabel)} · ${esc(d.mime)} — binär</div>`;
  } else if (d?.dir) {
    preview = `<div class="empty">${esc(d.path)} — ${d.entries?.length || 0} Einträge</div>`;
  }
  return `<div class="files">
    <div class="tree">
      <div class="rail-head" style="position:sticky;top:0">
        <span>${esc(f.path)}</span>
        <span style="display:flex;gap:8px">
          <span class="link" data-act="up">up</span>
          <span class="link" data-act="upload">up↑</span>
        </span>
      </div>
      ${rows || '<div class="item dim">leer</div>'}
      <input id="file-input" type="file" hidden />
    </div>
    <div class="preview">${preview}</div>
  </div>`;
}

function bytes(n) {
  if (!n) return '';
  if (n < 1024) return `${n}b`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)}k`;
  return `${(n / 1024 ** 2).toFixed(1)}m`;
}

function viewSettings() {
  const st = S.state;
  const a = st.agents.find((x) => x.id === S.agentId);
  const c = ctx();
  const doctor = S.doctor;
  const modelOpts = (S.models.length ? S.models : st.models)
    .map((m) => `<option value="${esc(m.id)}" ${a?.model === m.id ? 'selected' : ''}>${esc(m.id)} — $${m.completion}/M out${m.tools ? '' : ' (no tools)'}</option>`)
    .join('');
  return `<div class="pad">
    <h2>model</h2>
    <p class="dim">Nur Modelle unter $${st.config.maxOutPrice} pro Mio Output-Token. Liste wird aus OpenRouter geladen, sonst gebündelt.</p>
    <div style="display:flex;gap:6px;margin:8px 0;align-items:center">
      <select id="model-select">${modelOpts}</select>
      <button class="btn tiny" data-act="refresh-models">refresh</button>
      <span class="dim mono">${st.llm.catalogue}${st.llm.fetchedAt ? ` · ${st.llm.fetchedAt.slice(0, 16)}` : ''}</span>
    </div>
    <div class="kv">
      <div>agent</div><div>${esc(a?.name || '—')}</div>
      <div>max steps</div><div>${a?.maxSteps}</div>
      <div>budget / run</div><div>${money(a?.budgetUsd)}</div>
      <div>approval</div><div>${esc(a?.approval || st.config.approval)}</div>
      <div>context</div><div>${esc(c?.name || '—')} · ${esc(c?.mode || '')} · ${esc(c?.locale || '')} ${esc(c?.timezone || '')}</div>
    </div>
    <p class="dim" style="margin-top:8px">Eigenes Budget/Steps pro Agent: <code>PATCH /api/agents/:id</code>.</p>

    <h2>browser</h2>
    <div class="kv">
      <div>mode</div><div>${esc(st.config.mode)}</div>
      <div>chrome</div><div>${esc(st.caps.chrome || 'nicht gefunden — CHROME_PATH setzen')}</div>
      <div>playwright</div><div>${st.caps.browser.playwright ? 'ok' : esc(st.caps.browser.playwrightError || 'fehlt')}</div>
      <div>headless</div><div>${st.config.headless ? 'yes' : 'no'}</div>
      <div>cdp</div><div>${esc(st.config.mode === 'attach' ? st.caps.browser.cdpUrl : '—')}</div>
    </div>

    <h2>extension (teach + eigener browser)</h2>
    <p class="dim">Chrome → <code>chrome://extensions</code> → Developer mode → „Load unpacked" → Ordner <code>${esc(st.config.home)}/..</code> bzw. <code>extension/</code> aus diesem Repo wählen. Hotkey im Tab: <code>Alt+Shift+A</code> öffnet das Prompt-Feld, <code>Alt+Shift+R</code> startet/stoppt Recording.</p>
    <div class="kv">${
      (st.extensions || []).length
        ? st.extensions.map((e) => `<div>${esc(e.key)}</div><div>${esc(e.title || '')} ${esc(e.url || '')}</div>`).join('')
        : '<div>extension</div><div class="dim">nicht verbunden</div>'
    }</div>

    <h2>tools</h2>
    <p class="mono dim" style="font-family:var(--mono);font-size:10.5px">vorhanden: ${st.caps.tools.join(' ') || '—'}<br>fehlt: ${(st.caps.missing || []).join(' ') || '—'}</p>
    <div style="margin-top:8px"><button class="btn tiny" data-act="doctor">doctor</button></div>
    ${
      doctor
        ? `<div class="kv" style="margin-top:10px">${doctor.checks
            .map((x) => `<div>${esc(x.id)}</div><div><span class="pill ${x.ok ? 'ok' : 'bad'}">${x.ok ? 'ok' : 'fail'}</span> ${esc(x.detail)}</div>`)
            .join('')}</div>`
        : ''
    }

    <h2>paths</h2>
    <div class="kv">
      <div>home</div><div>${esc(st.config.home)}</div>
      <div>workspace</div><div>${esc(st.config.workspace)}</div>
      <div>port</div><div>${st.config.port}</div>
    </div>
  </div>`;
}

function wirePanel(c) {
  $('#panel')
    .querySelectorAll('[data-act]')
    .forEach((el) =>
      el.addEventListener('click', () => {
        const act = el.dataset.act;
        if (act === 'new') showNewContext(true);
        if (act === 'open') openContext(S.ctxId);
        if (act === 'close') closeContext(S.ctxId);
        if (act === 'copy') copyContext(S.ctxId);
        if (act === 'detect') detect(S.ctxId);
        if (act === 'teach-start') teachStart(S.ctxId);
        if (act === 'teach-stop') teachStop(S.ctxId);
        if (act === 'up') {
          const parts = S.files.path.split('/').filter(Boolean);
          parts.pop();
          loadFiles(parts.join('/') || '.');
        }
        if (act === 'upload') $('#file-input')?.click();
        if (act === 'refresh-models') refreshModels();
        if (act === 'doctor') doctor();
      }),
    );
  $('#panel')
    .querySelectorAll('[data-skill-run]')
    .forEach((el) =>
      el.addEventListener('click', async () => {
        try {
          const res = await api(`/api/skills/${el.dataset.skillRun}/run`, { method: 'POST', body: { contextId: S.ctxId } });
          logLocal(`skill replay: ${res.steps} steps, ${res.errors?.length || 0} errors`);
        } catch (err) {
          logLocal(`skill: ${err.message}`, 'error');
        }
      }),
    );
  $('#panel')
    .querySelectorAll('[data-skill-del]')
    .forEach((el) =>
      el.addEventListener('click', async () => {
        await api(`/api/skills/${el.dataset.skillDel}`, { method: 'DELETE' });
        refresh();
      }),
    );
  $('#panel')
    .querySelectorAll('[data-file]')
    .forEach((el) =>
      el.addEventListener('click', () => {
        const name = el.dataset.file;
        if (name.endsWith('/')) loadFiles(`${S.files.path === '.' ? '' : `${S.files.path}/`}${name.slice(0, -1)}`);
        else openFile(`${S.files.path === '.' ? '' : `${S.files.path}/`}${name}`);
      }),
    );
  const fileInput = $('#file-input');
  if (fileInput) fileInput.addEventListener('change', uploadFile);
  const sel = $('#model-select');
  if (sel) sel.addEventListener('change', async () => {
    try {
      await api(`/api/agents/${S.agentId}`, { method: 'PATCH', body: { model: sel.value } });
      logLocal(`model → ${sel.value}`);
      refresh();
    } catch (err) {
      logLocal(`model: ${err.message}`, 'error');
    }
  });
}

function renderComposerTarget() {
  const c = ctx();
  const a = S.state?.agents.find((x) => x.id === S.agentId);
  $('#composer-target').textContent = `${a?.name || 'agent'} ▸ ${c?.name || 'context'}`;
}

function renderStatus() {
  const st = S.state;
  if (!st) return;
  const c = ctx();
  const live = S.runId ? S.live[S.runId] : null;
  const running = Object.values(S.live).filter((l) => l.status === 'running').length;
  const spend = (st.runs || []).reduce((sum, r) => sum + (r.cost || 0), 0);
  $('#statusbar').innerHTML = [
    `<b>${esc(c?.name || '—')}</b>`,
    `<span>${esc(c?.live?.url || 'about:blank')}</span>`,
    '<span class="sep">|</span>',
    `<span>${esc(c?.driver === 'extension' ? 'extension' : c?.mode || '')}</span>`,
    '<span class="sep">|</span>',
    `<span>${running ? `running ${running}` : 'idle'}</span>`,
    `<span>${live ? `step ${live.msgs?.filter((m) => m.kind === 'tool').length || 0}` : ''}</span>`,
    '<span style="flex:1"></span>',
    `<span>session ${money(spend)}</span>`,
    `<span class="sep">|</span>`,
    `<span>${esc(st.llm.catalogue)}</span>`,
    `<span class="sep">|</span>`,
    `<span>${st.config.mode}</span>`,
  ].join('');
}

function renderLog() {
  const box = $('#log');
  if (!box) return;
  if (S.logShown > S.log.length) S.logShown = 0;
  const frag = document.createDocumentFragment();
  for (let i = S.logShown; i < S.log.length; i++) {
    const entry = S.log[i];
    const row = document.createElement('div');
    row.className = `log-row ${entry.level}`;
    row.innerHTML = `<span class="t">${fmtTime(entry.at)}</span><span class="body">${esc(entry.text)}</span>`;
    frag.appendChild(row);
  }
  S.logShown = S.log.length;
  box.appendChild(frag);
  while (box.children.length > 600) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

// --- actions ---------------------------------------------------------------
async function openContext(id) {
  const c = S.state?.contexts.find((x) => x.id === id);
  if (!c || c.live?.open || c.driver === 'extension') return;
  try {
    const res = await api(`/api/contexts/${id}/open`, { method: 'POST' });
    logLocal(`opened ${c.name} (${res.kind || res.driver})`);
    refresh();
  } catch (err) {
    logLocal(`open ${c.name}: ${err.message}`, 'warn');
  }
}

async function closeContext(id) {
  try {
    await api(`/api/contexts/${id}/close`, { method: 'POST' });
    logLocal('context closed');
    refresh();
  } catch (err) {
    logLocal(err.message, 'error');
  }
}

async function copyContext(id) {
  try {
    const res = await api(`/api/contexts/${id}/copy`, { method: 'POST', body: {} });
    logLocal(`copied → ${res.context.name} (${res.cookies} cookies)`);
    S.ctxId = res.context.id;
    await refresh();
  } catch (err) {
    logLocal(`copy: ${err.message}`, 'error');
  }
}

async function detect(id) {
  try {
    const res = await api(`/api/contexts/${id}/detect`, { method: 'POST' });
    S.detect[id] = res;
    logLocal(`detect score ${res.score}/100`);
    renderPanel();
  } catch (err) {
    logLocal(`detect: ${err.message}`, 'error');
  }
}

async function teachStart(id) {
  try {
    const res = await api(`/api/contexts/${id}/teach/start`, { method: 'POST', body: {} });
    S.recording[id] = true;
    logLocal(`recording ${res.recording} — benutze das Browserfenster`);
    renderRail();
    renderPanel();
  } catch (err) {
    logLocal(`teach: ${err.message}`, 'error');
  }
}

async function teachStop(id) {
  try {
    const res = await api(`/api/contexts/${id}/teach/stop`, { method: 'POST', body: {} });
    delete S.recording[id];
    if (res.ok) logLocal(`skill gespeichert: ${res.skill.name} (${res.skill.steps.length} steps)`);
    else logLocal(`teach: ${res.error}`, 'warn');
    refresh();
  } catch (err) {
    logLocal(`teach: ${err.message}`, 'error');
  }
}

async function runTask(task) {
  if (!task.trim()) return;
  if (!S.ctxId) {
    logLocal('kein context — erst "+ context"', 'warn');
    return;
  }
  try {
    const run = await api('/api/runs', { method: 'POST', body: { agentId: S.agentId, contextId: S.ctxId, task } });
    S.runId = run.id;
    S.live[run.id] = { run, msgs: [], status: 'queued' };
    S.tab = 'chat';
    renderTabs();
    renderPanel();
    logLocal(`run ${run.id} → ${S.state.contexts.find((c) => c.id === S.ctxId)?.name}`);
    refresh();
  } catch (err) {
    logLocal(`run: ${err.message}`, 'error');
  }
}

async function stopRun() {
  const id = S.runId || Object.entries(S.live).find(([, l]) => l.status === 'running')?.[0];
  if (!id) return logLocal('nichts läuft', 'warn');
  try {
    await api(`/api/runs/${id}/abort`, { method: 'POST' });
    logLocal(`aborted ${id}`);
  } catch (err) {
    logLocal(err.message, 'error');
  }
}

async function refreshShot() {
  const c = ctx();
  if (!c?.live?.open || c.driver === 'extension') return;
  const img = $('#shot');
  if (!img) return;
  const next = new Image();
  next.onload = () => {
    img.src = next.src;
  };
  S.shot = Date.now();
  next.src = `/api/contexts/${c.id}/screenshot?t=${S.shot}`;
}

async function loadFiles(path = '.') {
  try {
    const data = await api(`/api/files?path=${encodeURIComponent(path)}`);
    S.files.path = path;
    S.files.listing = data;
    S.files.data = null;
    S.files.selected = null;
    renderPanel();
  } catch (err) {
    logLocal(`files: ${err.message}`, 'error');
  }
}

async function openFile(path) {
  try {
    S.files.data = await api(`/api/files?path=${encodeURIComponent(path)}`);
    S.files.selected = path.split('/').pop();
    renderPanel();
  } catch (err) {
    logLocal(`file: ${err.message}`, 'error');
  }
}

async function uploadFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const dir = S.files.path === '.' ? '' : S.files.path;
  try {
    await fetch(`/api/files/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
    logLocal(`uploaded ${file.name}`);
    loadFiles(S.files.path);
  } catch (err) {
    logLocal(`upload: ${err.message}`, 'error');
  }
}

async function refreshModels() {
  logLocal('hole model-liste von openrouter …');
  try {
    const res = await api('/api/models/refresh', { method: 'POST' });
    logLocal(`${res.count} modelle ≤ cap`);
    await loadModels();
    refresh();
  } catch (err) {
    logLocal(`models: ${err.message}`, 'error');
  }
}

async function doctor() {
  try {
    S.doctor = await api('/api/doctor');
    renderPanel();
    logLocal('doctor fertig');
  } catch (err) {
    logLocal(err.message, 'error');
  }
}

function showNewContext(show) {
  const form = $('#ctx-new');
  form.hidden = !show;
  if (show) $('#new-name').focus();
}

// --- chrome wiring ---------------------------------------------------------
function bindChrome() {
  $('#btn-new').addEventListener('click', () => showNewContext($('#ctx-new').hidden));
  $('#btn-run').addEventListener('click', () => {
    $('#cmd').focus();
    if ($('#cmd').value.trim()) runTask($('#cmd').value);
  });
  $('#btn-stop').addEventListener('click', stopRun);
  $('#log-clear').addEventListener('click', () => {
    S.log = [];
    S.logShown = 0;
    $('#log').innerHTML = '';
  });

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#cmd');
    const task = input.value.trim();
    if (!task) return;
    input.value = '';
    runTask(task);
  });

  const modeBtn = $('#new-mode');
  modeBtn.addEventListener('click', () => {
    modeBtn.dataset.mode = modeBtn.dataset.mode === 'managed' ? 'attach' : 'managed';
    modeBtn.textContent = modeBtn.dataset.mode;
  });
  $('#new-ok').addEventListener('click', async () => {
    const name = $('#new-name').value.trim() || `ctx-${S.state.contexts.length + 1}`;
    try {
      const rec = await api('/api/contexts', { method: 'POST', body: { name, mode: modeBtn.dataset.mode, open: true } });
      S.ctxId = rec.id;
      $('#new-name').value = '';
      showNewContext(false);
      logLocal(`context ${name} erstellt`);
      await refresh();
      openContext(rec.id);
    } catch (err) {
      logLocal(err.message, 'error');
    }
  });
  $('#new-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#new-ok').click();
  });
}

function bindKeys() {
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      $('#cmd').focus();
      $('#cmd').select();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      const task = $('#cmd').value.trim();
      if (task) {
        $('#cmd').value = '';
        runTask(task);
      }
      return;
    }
    if (e.key === 'Escape') {
      if (document.activeElement === $('#cmd')) {
        $('#cmd').value = '';
        $('#cmd').blur();
      } else if (!typing) stopRun();
      return;
    }
    if (typing) return;
    if (/^[1-5]$/.test(e.key)) {
      S.tab = TABS[Number(e.key) - 1];
      renderTabs();
      renderPanel();
      return;
    }
    if (e.key === 'n') {
      showNewContext(true);
      return;
    }
    if (e.key === 'j' || e.key === 'k') {
      const list = S.state?.contexts || [];
      const i = list.findIndex((c) => c.id === S.ctxId);
      const next = list[Math.min(Math.max(i + (e.key === 'j' ? 1 : -1), 0), list.length - 1)];
      if (next) {
        S.ctxId = next.id;
        renderAll();
      }
    }
  });
}

boot();
