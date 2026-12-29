// Service worker: the only place that talks to the local server. Content
// scripts never fetch directly (CSP, mixed content, MV3 lifetime).
const DEFAULTS = { server: 'http://127.0.0.1:8787', token: '', record: false };

let polling = new Map(); // tabId -> AbortController

async function settings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function call(path, body, method = 'POST') {
  const { server, token } = await settings();
  const url = `${server.replace(/\/$/, '')}${path}`;
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-ba-token'] = token;
  const res = await fetch(url, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text().catch(() => '')}`);
  return res.json();
}

function badge(tabId, text, color = '#111111') {
  try {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {}
}

async function hello(tabId, info) {
  try {
    const res = await call('/api/ext/hello', { key: String(tabId), ...info });
    startPolling(tabId);
    return res;
  } catch (err) {
    badge(tabId, 'off', '#a32020');
    return { ok: false, error: String(err.message || err) };
  }
}

async function startPolling(tabId) {
  if (polling.has(tabId)) return;
  const ctrl = new AbortController();
  polling.set(tabId, ctrl);
  const { server, token } = await settings();
  const loop = async () => {
    while (!ctrl.signal.aborted) {
      try {
        const headers = token ? { 'x-ba-token': token } : {};
        const res = await fetch(`${server.replace(/\/$/, '')}/api/ext/poll?key=${tabId}&wait=20000`, {
          headers,
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (data.command) {
          badge(tabId, '•', '#1a6b3c');
          let result = null;
          let error = null;
          try {
            result = await chrome.tabs.sendMessage(tabId, { type: 'ba:command', command: data.command });
          } catch (err) {
            error = `tab not reachable: ${err.message}`;
          }
          await call('/api/ext/result', { key: String(tabId), id: data.command.id, result, error });
          badge(tabId, '', '#111111');
        }
      } catch (err) {
        if (ctrl.signal.aborted) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    polling.delete(tabId);
  };
  loop();
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  (async () => {
    const tabId = msg.tabId || sender.tab?.id;
    try {
      if (msg.type === 'ba:hello') {
        respond(await hello(tabId, { url: msg.url, title: msg.title, host: msg.host }));
      } else if (msg.type === 'ba:events') {
        await call('/api/ext/events', { key: String(tabId), contextId: msg.contextId, events: msg.events, url: msg.url, name: msg.name });
        respond({ ok: true });
      } else if (msg.type === 'ba:snapshot') {
        await call('/api/ext/snapshot', { key: String(tabId), snapshot: msg.snapshot });
        respond({ ok: true });
      } else if (msg.type === 'ba:instruct') {
        const res = await call('/api/ext/instruct', { key: String(tabId), instruction: msg.instruction, url: msg.url, title: msg.title });
        badge(tabId, 'run', '#1a6b3c');
        respond(res);
      } else if (msg.type === 'ba:settings') {
        respond(await settings());
      } else if (msg.type === 'ba:setSettings') {
        await chrome.storage.local.set(msg.values);
        respond({ ok: true });
      } else if (msg.type === 'ba:recording') {
        await chrome.storage.local.set({ record: Boolean(msg.value) });
        respond({ ok: true });
      } else {
        respond({ ok: false, error: `unknown message ${msg.type}` });
      }
    } catch (err) {
      respond({ ok: false, error: String(err.message || err) });
    }
  })();
  return true; // async respond
});

chrome.commands?.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: command === 'toggle-record' ? 'ba:toggleRecord' : 'ba:togglePanel' }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  polling.get(tabId)?.abort();
  polling.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'complete' && tab.url?.startsWith('http')) {
    chrome.tabs.sendMessage(tabId, { type: 'ba:hello' }).catch(() => {});
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'ba:togglePanel' }).catch(() => {});
});
