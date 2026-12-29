#!/usr/bin/env node
// `npm run doctor` — what works on this machine, and how to fix the rest.
import fs from 'node:fs';
import { CONFIG, DEMO, PATHS, ensureDirs } from './config.js';
import { capabilities as browserCaps, findChrome } from './browser.js';
import { describeCapabilities, installHint, capabilities } from './exec.js';
import { allowedModels, models } from './llm.js';

const ok = (b) => (b ? 'ok  ' : 'FAIL');
const line = (name, good, detail) => console.log(`  ${ok(good)}  ${name.padEnd(18)} ${detail}`);

ensureDirs();
console.log('\npaths');
line('home', fs.existsSync(PATHS.home), PATHS.home);
line('workspace', fs.existsSync(PATHS.workspace), PATHS.workspace);
line('store', fs.existsSync(PATHS.store), fs.existsSync(PATHS.store) ? PATHS.store : `${PATHS.store} (wird beim ersten Start angelegt)`);

console.log('\nbrowser');
const b = browserCaps();
line('playwright-core', b.playwright, b.playwright ? 'installed' : b.playwrightError);
line('chrome', Boolean(b.chrome), b.chrome || 'not found — set CHROME_PATH=/path/to/chrome');
line('mode', true, `${CONFIG.browser.mode}${CONFIG.browser.mode === 'attach' ? ` -> ${CONFIG.browser.cdpUrl}` : ''}`);
if (CONFIG.browser.mode === 'attach') {
  try {
    const res = await fetch(`${CONFIG.browser.cdpUrl}/json/version`, { signal: AbortSignal.timeout(2500) });
    const json = await res.json();
    line('cdp', res.ok, json.Browser || 'reachable');
  } catch (err) {
    line('cdp', false, `not reachable (${err.message}) — start chrome with --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-agent`);
  }
}

console.log('\nmodel');
line('openrouter key', !DEMO, DEMO ? 'missing — DEMO mode' : 'present');
const cat = models();
line('catalogue', true, `${cat.live ? 'live from openrouter' : 'bundled fallback'} · ${allowedModels().length} models ≤ $${CONFIG.maxOutPrice}/M out`);
for (const m of allowedModels().slice(0, 6)) {
  console.log(`        ${m.id.padEnd(42)} $${String(m.prompt).padStart(6)} in / $${String(m.completion).padStart(6)} out  tools=${m.tools ? 'yes' : 'no'}`);
}

console.log('\nmedia + shell tools');
for (const lineText of describeCapabilities().split('\n')) console.log(`  ${lineText}`);
const caps = capabilities();
const missing = ['ffmpeg', 'magick', 'pandoc', 'pdftotext', 'tesseract', 'yt-dlp'].filter((t) => !caps[t]?.ok);
if (missing.length) {
  console.log('\n  install hints');
  for (const t of missing) console.log(`    ${t.padEnd(12)} ${installHint(t)}`);
}
console.log('');
