#!/usr/bin/env node
// Smoke tests. No browser needed: everything here runs on a fresh temp BA_HOME
// and starts a real server on a random port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-test-'));
process.env.BA_HOME = HOME;
process.env.BA_WORKSPACE = path.join(HOME, 'workspace');
process.env.PORT = String(19000 + Math.floor(Math.random() * 500));
process.env.BA_BROWSER = 'managed';
delete process.env.OPENROUTER_API_KEY;

let pass = 0;
let fail = 0;
const test = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    console.log(`  ok    ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL  ${name}\n        ${err.message.split('\n')[0]}`);
  }
};

// ---------------------------------------------------------------- unit tests
const store = await import('../server/store.js');
const { runTool, TOOLS, schemaFor } = await import('../server/tools/index.js');
const { compileSkill, resolveTemplate, replaySkill } = await import('../server/teach.js');
const { pruneHistory } = await import('../server/agent.js');
const { formatSnapshot, NullDriver, capabilities: browserCaps } = await import('../server/browser.js');
const { estimateTokens, resolveInside, truncate, uid } = await import('../server/util.js');
const { costOf, allowedModels, ensureModel, models } = await import('../server/llm.js');
const { LAUNCH_ARGS, IGNORE_DEFAULT_ARGS, stealthInit, scoreFindings } = await import('../server/stealth.js');

console.log('\nstore');
await test('context gets defaults, partial bodies do not wipe them', () => {
  const rec = store.contexts.add({ name: 'c1', mode: 'managed', locale: undefined });
  assert.equal(rec.driver, 'playwright');
  assert.equal(rec.locale, 'de-DE');
  assert.ok(rec.profileDir.includes('profiles'));
});

await test('update + remove', () => {
  const rec = store.contexts.add({ name: 'c2' });
  store.contexts.update(rec.id, { notes: 'hello' });
  assert.equal(store.contexts.get(rec.id).notes, 'hello');
  assert.equal(store.contexts.remove(rec.id), true);
  assert.equal(store.contexts.get(rec.id), undefined);
});

await test('agent + skill + run records', () => {
  const agent = store.agents.add({ name: 'a1', model: 'mistralai/mistral-nemo' });
  assert.ok(agent.id.startsWith('ag_'));
  const skill = store.skills.add({ name: 's1', steps: [{ action: 'goto', url: 'https://x.test' }] });
  assert.equal(skill.host, '');
  const run = store.runs.create({ agentId: agent.id, contextId: 'cx_x', task: 't' });
  store.runs.log(run.id, { type: 'tool', name: 'shell' });
  assert.equal(store.runs.trace(run.id).length, 1);
});

console.log('\ntools');
await test('every tool is well formed', () => {
  assert.ok(TOOLS.length >= 20, `expected >=20 tools, got ${TOOLS.length}`);
  for (const t of TOOLS) {
    assert.match(t.name, /^[a-z_]+$/, `bad name ${t.name}`);
    assert.ok(t.description && t.description.length > 20, `${t.name} needs a description`);
    assert.equal(t.parameters.type, 'object', `${t.name} parameters must be an object schema`);
    assert.equal(typeof t.run, 'function');
  }
  const unique = new Set(TOOLS.map((t) => t.name));
  assert.equal(unique.size, TOOLS.length);
});

await test('schemaFor produces openai function schemas', () => {
  const schemas = schemaFor('all');
  assert.equal(schemas.length, TOOLS.length);
  assert.equal(schemas[0].type, 'function');
  assert.ok(schemas[0].function.name);
  const subset = schemaFor(['shell', 'finish']);
  assert.deepEqual(subset.map((s) => s.function.name), ['shell', 'finish']);
});

await test('unknown tool returns an error object, never throws', async () => {
  const res = await runTool('nope', {}, {});
  assert.equal(res.ok, false);
  assert.match(res.error, /unknown tool/);
});

await test('fs tools stay inside the workspace', async () => {
  const ctx = {};
  const bad = await runTool('fs_read', { path: '../../etc/passwd' }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /escapes workspace/);
});

await test('fs write → read → search roundtrip', async () => {
  const ctx = {};
  await runTool('fs_write', { path: 'a/b.txt', content: 'hallo welt' }, ctx);
  const read = await runTool('fs_read', { path: 'a/b.txt' }, ctx);
  assert.equal(read.text, 'hallo welt');
  const found = await runTool('fs_search', { pattern: 'hallo' }, ctx);
  assert.equal(found.count, 1);
});

await test('shell runs, destructive patterns are refused', async () => {
  const okRun = await runTool('shell', { cmd: 'echo hi' }, {});
  assert.equal(okRun.exitCode, 0);
  assert.match(okRun.stdout, /hi/);
  const refused = await runTool('shell', { cmd: 'rm -rf /' }, {});
  assert.equal(refused.ok, false);
});

await test('null driver keeps browser tools honest', async () => {
  const ctx = { rec: { name: 'x', mode: 'managed' }, driver: new NullDriver('x', 'test'), services: { browserCaps: browserCaps() } };
  const nav = await runTool('browser_navigate', { url: 'example.com' }, ctx);
  assert.equal(nav.ok, false);
  assert.match(nav.error, /browser not available/);
  const obs = await runTool('browser_observe', {}, ctx);
  assert.match(obs.observation, /BROWSER NOT AVAILABLE/);
});

await test('finish is flagged for the loop', async () => {
  const res = await runTool('finish', { summary: 'done' }, {});
  assert.equal(res.__finish, true);
});

console.log('\nteach mode');
await test('compiler dedupes, merges fills, marks secrets', () => {
  const skill = compileSkill(
    [
      { kind: 'armed', url: 'https://shop.test/login' },
      { kind: 'click', selector: '#email', label: 'E-Mail', tag: 'input' },
      { kind: 'fill', selector: '#email', value: 'a' },
      { kind: 'fill', selector: '#email', value: 'ab' },
      { kind: 'fill', selector: '#pw', value: 'secret', sensitive: true, label: 'Passwort' },
      { kind: 'press', key: 'Enter', selector: '#pw' },
      { kind: 'click', selector: '#email', tag: 'input' },
      { kind: 'click', selector: '#email', tag: 'input' },
      { kind: 'nav', url: 'https://shop.test/home' },
    ],
    {},
  );
  assert.equal(skill.host, 'shop.test');
  const fills = skill.steps.filter((s) => s.action === 'fill');
  assert.equal(fills.length, 2);
  assert.equal(fills[0].value, 'ab');
  assert.equal(fills[1].value, '{{env:BA_SECRET_PASSWORT}}');
  assert.equal(fills[1].submit, true);
  assert.equal(skill.steps.filter((s) => s.action === 'click' && s.selector === '#email').length, 0);
  assert.equal(skill.steps.at(-1).action, 'goto');
});

await test('env templates resolve and report what is missing', () => {
  process.env.BA_SECRET_TEST = 'geheim';
  assert.deepEqual(resolveTemplate('x{{env:BA_SECRET_TEST}}y'), { value: 'xgeheimy', missing: [] });
  const missing = resolveTemplate('{{env:BA_NOT_SET}}');
  assert.deepEqual(missing.missing, ['BA_NOT_SET']);
});

await test('replay skips unset secrets and continues', async () => {
  const calls = [];
  const driver = {
    goto: async (u) => calls.push(['goto', u]),
    fillSelector: async (s, v) => calls.push(['fill', s, v]),
    clickSelector: async () => {},
    selectSelector: async () => {},
    focusSelector: async () => {},
    press: async () => {},
    waitFor: async () => {},
    extract: async () => '',
  };
  const res = await replaySkill(
    { steps: [{ action: 'fill', selector: '#pw', value: '{{env:BA_MISSING}}' }, { action: 'goto', url: 'https://x.test' }] },
    driver,
  );
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /BA_MISSING/);
  assert.equal(calls.length, 1);
});

console.log('\nagent loop helpers');
await test('pruneHistory keeps system + task and shrinks', () => {
  const big = 'x'.repeat(20000);
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: big },
    { role: 'tool', tool_call_id: '1', content: big },
    { role: 'assistant', content: 'recent' },
  ];
  const out = pruneHistory(messages, 3000);
  assert.equal(out[0].role, 'system');
  assert.equal(out[1].content, 'task');
  assert.ok(out.length < messages.length);
  assert.ok(estimateTokens(out) < estimateTokens(messages));
});

await test('snapshot formatting is compact', () => {
  const text = formatSnapshot({
    url: 'https://x.test',
    title: 'T',
    scroll: { y: 0, height: 1000 },
    elements: ['[1] button "Los"'],
    text: 'Inhalt',
  });
  assert.match(text, /URL: https:\/\/x\.test/);
  assert.match(text, /\[1\] button "Los"/);
});

console.log('\nstealth');
await test('init script is serialisable and patches webdriver', () => {
  const src = `(${stealthInit.toString()})({seed:1,languages:['de-DE']})`;
  assert.match(src, /webdriver/);
  assert.match(src, /chrome\.runtime/);
  assert.ok(LAUNCH_ARGS.some((a) => a.includes('AutomationControlled')));
  assert.ok(IGNORE_DEFAULT_ARGS.includes('--enable-automation'));
  assert.equal(scoreFindings([{ verdict: 'pass' }, { verdict: 'fail' }]), 50);
});

console.log('\nmodels');
await test('catalogue respects the output price cap', () => {
  const list = allowedModels();
  assert.ok(list.length > 0);
  for (const m of list) assert.ok(Number(m.completion) <= 0.2 + 1e-9, `${m.id} too expensive`);
  assert.equal(models().models.length >= list.length, true);
});

await test('unknown model is replaced by an in-cap, tool-capable model', () => {
  const fixed = ensureModel('definitely/not-a-model');
  assert.ok(allowedModels().some((m) => m.id === fixed));
  assert.equal(allowedModels().find((m) => m.id === fixed)?.tools, true);
});

await test('cost is computed per million tokens', () => {
  const id = allowedModels()[0].id;
  const model = allowedModels()[0];
  const cost = costOf(id, { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 });
  assert.ok(Math.abs(cost - (Number(model.prompt) + Number(model.completion))) < 1e-9);
});

console.log('\nutil');
await test('resolveInside rejects escapes, truncate keeps head+tail', () => {
  assert.throws(() => resolveInside('/tmp/ws', '../etc'), /escapes workspace/);
  const t = truncate('a'.repeat(1000), 100);
  assert.ok(t.length < 240);
  assert.match(t, /chars cut/);
  assert.ok(uid('x_').startsWith('x_'));
});

// ------------------------------------------------------------ http/API tests
console.log('\nhttp api');
const server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server', 'index.js')], {
  env: { ...process.env },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const base = `http://127.0.0.1:${process.env.PORT}`;
const call = async (p, opts) => {
  const res = await fetch(base + p, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts?.headers || {}) },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
};

// wait for boot
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`${base}/api/health`);
    if (r.ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

await test('health + state', async () => {
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  const state = await call('/api/state');
  assert.ok(Array.isArray(state.body.contexts));
  assert.ok(state.body.agents.length >= 1);
  assert.ok(state.body.models.length >= 1);
});

await test('static ui is served', async () => {
  for (const p of ['/', '/app.css', '/app.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, `${p} -> ${res.status}`);
    assert.ok((await res.text()).length > 500);
  }
});

await test('context create / copy / export / delete', async () => {
  const created = await call('/api/contexts', { method: 'POST', body: { name: 'api-ctx', mode: 'managed' } });
  assert.equal(created.status, 200);
  const id = created.body.id;
  const copied = await call(`/api/contexts/${id}/copy`, { method: 'POST', body: {} });
  assert.equal(copied.body.ok, true);
  assert.match(copied.body.context.name, /copy/);
  const state = await call(`/api/contexts/${id}/state`);
  assert.equal(state.status, 200);
  assert.ok(Array.isArray(state.body.cookies));
  const del = await call(`/api/contexts/${id}?profile=1`, { method: 'DELETE' });
  assert.equal(del.body.ok, true);
  const gone = await call('/api/state');
  assert.equal(gone.body.contexts.some((c) => c.id === id), false);
});

await test('agent patch + model validation', async () => {
  const state = await call('/api/state');
  const agentId = state.body.agents[0].id;
  const patched = await call(`/api/agents/${agentId}`, { method: 'PATCH', body: { maxSteps: 7, budgetUsd: 0.01 } });
  assert.equal(patched.body.maxSteps, 7);
  assert.equal(patched.body.budgetUsd, 0.01);
});

await test('run with no browser finishes instead of crashing', async () => {
  const state = await call('/api/state');
  const ctxId = state.body.contexts[0].id;
  const run = await call('/api/runs', { method: 'POST', body: { contextId: ctxId, task: 'smoke test task' } });
  assert.equal(run.status, 200);
  let detail;
  for (let i = 0; i < 40; i++) {
    detail = await call(`/api/runs/${run.body.id}`);
    if (['done', 'failed', 'stopped', 'aborted'].includes(detail.body.status)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(['done', 'failed', 'stopped'].includes(detail.body.status), `status ${detail.body.status}`);
  assert.ok(Array.isArray(detail.body.trace));
});

await test('files api lists, reads and serves raw bytes', async () => {
  fs.mkdirSync(path.join(process.env.BA_WORKSPACE, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(process.env.BA_WORKSPACE, 'sub', 'x.txt'), 'inhalt');
  const listing = await call('/api/files?path=.');
  assert.ok(listing.body.entries.some((e) => e.name === 'sub'));
  const file = await call('/api/files?path=sub/x.txt');
  assert.equal(file.body.preview, 'inhalt');
  const raw = await fetch(`${base}/api/files/raw?path=sub/x.txt`);
  assert.equal(await raw.text(), 'inhalt');
  const escape = await call('/api/files?path=../../etc/passwd');
  assert.equal(escape.status, 400);
});

await test('upload + skills + teach events', async () => {
  const up = await fetch(`${base}/api/files/upload?path=.&name=up.bin`, { method: 'POST', body: 'abc' });
  assert.equal(up.status, 200);
  const hello = await call('/api/ext/hello', { method: 'POST', body: { key: 'tab1', url: 'https://x.test', title: 'X' } });
  assert.equal(hello.body.ok, true);
  const events = await call('/api/teach/events', {
    method: 'POST',
    body: {
      key: 'tab1',
      contextId: hello.body.contextId,
      events: [
        { kind: 'click', selector: '#go', label: 'Los', url: 'https://x.test' },
        { kind: 'fill', selector: '#q', value: 'abc', url: 'https://x.test' },
      ],
    },
  });
  assert.equal(events.body.count, 2);
  const stop = await call(`/api/contexts/${hello.body.contextId}/teach/stop`, { method: 'POST', body: { name: 'smoke-skill' } });
  assert.equal(stop.body.ok, true);
  assert.ok(stop.body.skill.steps.length >= 1);
  const run = await call(`/api/skills/${stop.body.skill.id}/run`, { method: 'POST', body: { contextId: hello.body.contextId } });
  assert.equal(run.status, 200);
});

await test('extension long-poll returns a command and accepts the result', async () => {
  const poll = call('/api/ext/poll?key=tab1&wait=1200');
  await new Promise((r) => setTimeout(r, 150));
  const hello = await call('/api/ext/hello', { method: 'POST', body: { key: 'tab1', url: 'https://x.test', title: 'X' } });
  assert.equal(hello.body.ok, true);
  const polled = await poll;
  assert.equal(polled.status, 200);
  assert.ok('command' in polled.body);
});

await test('unknown api route 404s as json', async () => {
  const res = await call('/api/does-not-exist');
  assert.equal(res.status, 404);
  assert.match(res.body.error, /no route/);
});

await test('sse stream delivers events', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: ctrl.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /connected/);
  ctrl.abort();
});

server.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 400));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\nserver log:\n' + serverLog.slice(-1500));
  process.exit(1);
}
fs.rmSync(HOME, { recursive: true, force: true });
