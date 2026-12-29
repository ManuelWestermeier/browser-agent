// Configuration + paths. Everything derives from one home directory so the
// whole agent state can be moved/copied/backed up as a single folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Minimal .env loader (no dependency, does not override real env vars).
function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv();

const expand = (p, fallback) => {
  const v = p || fallback;
  if (!v) return v;
  return v.startsWith('~') ? path.join(os.homedir(), v.slice(1)) : path.resolve(v);
};
const bool = (v, d = false) => (v == null ? d : /^(1|true|yes|on)$/i.test(String(v)));

export const HOME = expand(process.env.BA_HOME, '~/.browser-agent');

export const PATHS = {
  home: HOME,
  store: path.join(HOME, 'store.json'),
  contexts: path.join(HOME, 'contexts'), // exported context state (json)
  profiles: path.join(HOME, 'profiles'), // managed browser profiles (cookies live here)
  runs: path.join(HOME, 'runs'),
  workspace: expand(process.env.BA_WORKSPACE, path.join(HOME, 'workspace')),
  skills: path.join(HOME, 'skills'),
  tools: path.join(HOME, 'tools'),
  models: path.join(HOME, 'models.json'),
  tmp: path.join(HOME, 'tmp'),
  screenshots: path.join(HOME, 'screenshots'),
};

export const CONFIG = {
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || '0.0.0.0',
  token: process.env.BA_TOKEN || '',
  openrouter: {
    key: process.env.OPENROUTER_API_KEY || '',
    base: (process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
    appName: 'browser-agent',
  },
  defaultModel: process.env.BA_MODEL || 'mistralai/mistral-small-3.2-24b-instruct',
  maxOutPrice: Number(process.env.BA_MAX_OUT_PRICE || 0.2),
  browser: {
    mode: (process.env.BA_BROWSER || 'managed').toLowerCase(), // managed | attach
    cdpUrl: process.env.CDP_URL || 'http://127.0.0.1:9222',
    chromePath: process.env.CHROME_PATH || '',
    headless: bool(process.env.BA_HEADLESS, false),
    viewport: (() => {
      const [w, h] = String(process.env.BA_VIEWPORT || '1440x900').split('x').map(Number);
      return { width: w || 1440, height: h || 900 };
    })(),
  },
  agent: {
    approval: (process.env.BA_APPROVAL || 'auto').toLowerCase(), // auto | ask
    maxSteps: Number(process.env.BA_MAX_STEPS || 24),
    runBudgetUsd: Number(process.env.BA_RUN_BUDGET || 0.05),
    shellTimeout: Number(process.env.BA_SHELL_TIMEOUT || 120),
    maxObservationChars: 12000,
  },
};

export function ensureDirs() {
  for (const p of Object.values(PATHS)) {
    if (path.extname(p)) continue; // file entries (store.json, models.json)
    fs.mkdirSync(p, { recursive: true });
  }
  fs.mkdirSync(PATHS.profiles, { recursive: true });
}

export const DEMO = !CONFIG.openrouter.key;
