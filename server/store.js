// Durable state: contexts, agents, runs, skills. Flat JSON file, atomic writes,
// jsonl append per run. Survives restarts, small enough to read by hand.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, PATHS, ensureDirs } from './config.js';
import { nowIso, readJson, uid, writeJson } from './util.js';

ensureDirs();

const EMPTY = { contexts: [], agents: [], runs: [], skills: [], settings: {} };

/** Spread helper: only apply keys that are actually set, so `undefined` from a
 *  partial request body does not wipe a default. */
const defined = (obj = {}) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

let db = readJson(PATHS.store, null) || structuredClone(EMPTY);
for (const key of Object.keys(EMPTY)) if (!db[key]) db[key] = structuredClone(EMPTY[key]);

// Migrate records written by older/partial versions.
for (const c of db.contexts) {
  c.driver = c.driver || 'playwright';
  c.mode = c.mode || CONFIG.browser.mode;
  c.locale = c.locale || 'de-DE';
  c.timezone = c.timezone || 'Europe/Berlin';
  c.viewport = c.viewport || CONFIG.browser.viewport;
  c.stats = c.stats || { runs: 0, pages: 0, cookies: 0 };
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeJson(PATHS.store, db);
  }, 120);
}
export function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  writeJson(PATHS.store, db);
}

export function seed() {
  if (db.agents.length === 0) {
    db.agents.push({
      id: uid('ag_'),
      name: 'navigator',
      model: CONFIG.defaultModel,
      system: '',
      contextIds: [],
      tools: 'all',
      temperature: 0.2,
      maxSteps: CONFIG.agent.maxSteps,
      budgetUsd: CONFIG.agent.runBudgetUsd,
      approval: CONFIG.agent.approval,
      createdAt: nowIso(),
    });
    saveNow();
  }
}
seed();

// --- contexts --------------------------------------------------------------
export const contexts = {
  list: () => db.contexts,
  get: (id) => db.contexts.find((c) => c.id === id),
  add(data) {
    const ctx = {
      id: uid('cx_'),
      name: data.name || `context-${db.contexts.length + 1}`,
      mode: data.mode || CONFIG.browser.mode,
      profileDir: data.profileDir || path.join(PATHS.profiles, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
      driver: data.driver || 'playwright', // playwright | extension
      locale: data.locale || 'de-DE',
      timezone: data.timezone || 'Europe/Berlin',
      viewport: data.viewport || CONFIG.browser.viewport,
      userAgent: data.userAgent || '',
      proxy: data.proxy || '',
      color: data.color || '#111111',
      notes: data.notes || '',
      createdAt: nowIso(),
      lastUsedAt: null,
      open: false,
      stats: { runs: 0, pages: 0, cookies: 0 },
      ...defined(data),
      id: data.id || uid('cx_'),
    };
    db.contexts.push(ctx);
    save();
    return ctx;
  },
  update(id, patch) {
    const ctx = this.get(id);
    if (!ctx) throw new Error(`no such context: ${id}`);
    Object.assign(ctx, patch, { updatedAt: nowIso() });
    save();
    return ctx;
  },
  remove(id) {
    const i = db.contexts.findIndex((c) => c.id === id);
    if (i < 0) return false;
    db.contexts.splice(i, 1);
    save();
    return true;
  },
};

// --- agents ----------------------------------------------------------------
export const agents = {
  list: () => db.agents,
  get: (id) => db.agents.find((a) => a.id === id),
  add(data) {
    const agent = {
      id: uid('ag_'),
      name: data.name || `agent-${db.agents.length + 1}`,
      model: data.model || CONFIG.defaultModel,
      system: data.system || '',
      contextIds: data.contextIds || [],
      tools: data.tools || 'all',
      temperature: data.temperature ?? 0.2,
      maxSteps: data.maxSteps || CONFIG.agent.maxSteps,
      budgetUsd: data.budgetUsd ?? CONFIG.agent.runBudgetUsd,
      approval: data.approval || CONFIG.agent.approval,
      createdAt: nowIso(),
      ...defined(data),
      id: data.id || uid('ag_'),
    };
    db.agents.push(agent);
    save();
    return agent;
  },
  update(id, patch) {
    const a = this.get(id);
    if (!a) throw new Error(`no such agent: ${id}`);
    Object.assign(a, patch, { updatedAt: nowIso() });
    save();
    return a;
  },
  remove(id) {
    const i = db.agents.findIndex((a) => a.id === id);
    if (i < 0) return false;
    db.agents.splice(i, 1);
    save();
    return true;
  },
};

// --- runs ------------------------------------------------------------------
const runDir = (id) => path.join(PATHS.runs, id);

export const runs = {
  list: (limit = 60) => db.runs.slice(-limit).reverse(),
  get: (id) => db.runs.find((r) => r.id === id),
  create({ agentId, contextId, task }) {
    const run = {
      id: uid('run_'),
      agentId,
      contextId,
      task,
      status: 'queued',
      startedAt: nowIso(),
      endedAt: null,
      steps: 0,
      tokens: { prompt: 0, completion: 0 },
      cost: 0,
      model: agents.get(agentId)?.model || CONFIG.defaultModel,
      summary: '',
      error: '',
    };
    db.runs.push(run);
    if (db.runs.length > 500) db.runs.splice(0, db.runs.length - 500);
    fs.mkdirSync(runDir(run.id), { recursive: true });
    save();
    return run;
  },
  update(id, patch) {
    const run = this.get(id);
    if (!run) return null;
    Object.assign(run, patch);
    save();
    return run;
  },
  log(id, entry) {
    const file = path.join(runDir(id), 'trace.jsonl');
    fs.appendFileSync(file, `${JSON.stringify({ ...entry, at: nowIso() })}\n`);
  },
  trace(id) {
    try {
      return fs
        .readFileSync(path.join(runDir(id), 'trace.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  },
};

// --- skills (teach mode output) --------------------------------------------
export const skills = {
  list: () => db.skills,
  get: (id) => db.skills.find((s) => s.id === id),
  add(data) {
    const skill = {
      id: uid('sk_'),
      name: data.name || 'untitled-skill',
      host: data.host || '',
      steps: data.steps || [],
      note: data.note || '',
      source: data.source || 'teach',
      createdAt: nowIso(),
      ...defined(data),
      id: data.id || uid('sk_'),
    };
    db.skills.push(skill);
    save();
    // mirror to disk so skills are plain files you can edit / commit / share
    try {
      fs.mkdirSync(PATHS.skills, { recursive: true });
      fs.writeFileSync(
        path.join(PATHS.skills, `${skill.name.replace(/[^\w.-]+/g, '-')}.json`),
        JSON.stringify(skill, null, 2),
      );
    } catch {}
    return skill;
  },
  remove(id) {
    const i = db.skills.findIndex((s) => s.id === id);
    if (i < 0) return false;
    db.skills.splice(i, 1);
    save();
    return true;
  },
};

export const settings = {
  get: () => db.settings,
  set(patch) {
    Object.assign(db.settings, patch);
    save();
    return db.settings;
  },
};

export function snapshot() {
  return {
    contexts: db.contexts,
    agents: db.agents,
    runs: db.runs.slice(-40).reverse(),
    skills: db.skills,
    settings: db.settings,
  };
}
