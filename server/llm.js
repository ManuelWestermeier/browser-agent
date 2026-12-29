// OpenRouter client. Deliberately tiny: one POST, tool calling, retries,
// per-run accounting. Also the model catalogue (live from OpenRouter when
// reachable, bundled fallback otherwise) and a DEMO backend for running the
// whole app without a key.
import fs from 'node:fs';
import { CONFIG, DEMO, PATHS, ROOT } from './config.js';
import { readJson, sleep, writeJson } from './util.js';

// --- catalogue -------------------------------------------------------------
const BUNDLED = () => readJson(`${ROOT}/server/models.json`, { models: [] }).models;

let catalogue = null;
let catalogueMeta = { live: false, fetchedAt: null };

export function models() {
  if (catalogue) return { models: catalogue, ...catalogueMeta };
  const live = readJson(PATHS.models, null);
  if (live?.models?.length) {
    catalogue = live.models;
    catalogueMeta = { live: true, fetchedAt: live.fetchedAt || null };
  } else {
    catalogue = BUNDLED();
    catalogueMeta = { live: false, fetchedAt: null };
  }
  return { models: catalogue, ...catalogueMeta };
}

export function allowedModels() {
  const { models: list } = models();
  return list
    .filter((m) => Number(m.completion) <= CONFIG.maxOutPrice)
    .sort((a, b) => a.completion - b.completion || a.prompt - b.prompt);
}

export function priceFor(id) {
  const m = models().models.find((x) => x.id === id);
  return m ? { prompt: Number(m.prompt), completion: Number(m.completion) } : { prompt: 0.1, completion: 0.2 };
}

export function costOf(id, usage) {
  const p = priceFor(id);
  const prompt = (usage?.prompt_tokens || usage?.prompt || 0);
  const completion = (usage?.completion_tokens || usage?.completion || 0);
  return (prompt / 1e6) * p.prompt + (completion / 1e6) * p.completion;
}

/** Pull the real list from OpenRouter and keep only models inside the price cap. */
export async function refreshModels() {
  const res = await fetch(`${CONFIG.openrouter.base}/models`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`openrouter/models -> ${res.status}`);
  const json = await res.json();
  const list = (json.data || [])
    .map((m) => {
      const prompt = Number(m.pricing?.prompt || 0) * 1e6;
      const completion = Number(m.pricing?.completion || 0) * 1e6;
      const params = m.supported_parameters || [];
      return {
        id: m.id,
        label: m.name || m.id,
        prompt: Number(prompt.toFixed(4)),
        completion: Number(completion.toFixed(4)),
        tools: params.includes('tools') || params.includes('tool_choice'),
        vision: (m.architecture?.input_modalities || []).includes('image'),
        context: m.context_length || m.top_provider?.context_length || 0,
        tier: completion <= 0.06 ? 'cheapest' : completion <= CONFIG.maxOutPrice ? 'budget' : 'over-cap',
      };
    })
    .filter((m) => m.completion > 0 && m.completion <= CONFIG.maxOutPrice)
    .sort((a, b) => Number(b.tools) - Number(a.tools) || a.completion - b.completion);

  writeJson(PATHS.models, { fetchedAt: new Date().toISOString(), models: list });
  catalogue = list;
  catalogueMeta = { live: true, fetchedAt: new Date().toISOString() };
  return { count: list.length, models: list };
}

// --- chat ------------------------------------------------------------------
export class LLMError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function withRetry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retriable = !err.status || err.status === 429 || err.status >= 500;
      if (!retriable || i === attempts - 1) break;
      await sleep(600 * 2 ** i + Math.random() * 300);
    }
  }
  throw lastErr;
}

/**
 * One chat completion.
 * @returns {{message: object, usage: object, cost: number, raw: object}}
 */
export async function chat({ model, messages, tools, temperature = 0.2, maxTokens = 1200, signal, jsonMode = false }) {
  if (DEMO) return demoChat({ model, messages, tools });

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    usage: { include: true },
  };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
    body.parallel_tool_calls = false;
  }
  if (jsonMode) body.response_format = { type: 'json_object' };

  const raw = await withRetry(async () => {
    const res = await fetch(`${CONFIG.openrouter.base}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CONFIG.openrouter.key}`,
        'content-type': 'application/json',
        'HTTP-Referer': 'http://localhost',
        'X-Title': CONFIG.openrouter.appName,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LLMError(`openrouter ${res.status}: ${text.slice(0, 400)}`, res.status);
    }
    return res.json();
  });

  const choice = raw.choices?.[0] || {};
  const message = choice.message || { role: 'assistant', content: '' };
  if (typeof message.content !== 'string' && message.content != null) {
    message.content = String(message.content);
  }
  return {
    message,
    usage: raw.usage || {},
    cost: costOf(model, raw.usage),
    raw,
  };
}

// --- DEMO backend ----------------------------------------------------------
// Lets you click through contexts, runs, teach mode and the UI with no key and
// no browser. It never pretends to have done real work: every tool result it
// "asks for" is followed by an honest stop.
const demoSeen = new Map();

function demoChat({ model, messages }) {
  const last = messages[messages.length - 1];
  const firstUser = messages.find((m) => m.role === 'user')?.content || '';
  const toolResults = messages.filter((m) => m.role === 'tool').length;
  const key = firstUser.slice(0, 80);
  const round = (demoSeen.get(key) || 0) + 1;
  demoSeen.set(key, round);

  const usage = { prompt_tokens: 900, completion_tokens: 60 };
  if (last.role === 'tool') {
    return {
      message: {
        role: 'assistant',
        content: `DEMO mode (no OPENROUTER_API_KEY set).\n\nTool result received (${String(last.content).slice(0, 200)}).\n\nSet a key in .env and switch the agent model to run this for real.`,
      },
      usage,
      cost: 0,
      raw: { demo: true },
    };
  }
  if (toolResults === 0) {
    return {
      message: {
        role: 'assistant',
        content: 'DEMO: checking browser capabilities first.',
        tool_calls: [
          {
            id: 'demo_1',
            type: 'function',
            function: { name: 'browser_status', arguments: '{}' },
          },
        ],
      },
      usage,
      cost: 0,
      raw: { demo: true },
    };
  }
  return {
    message: {
      role: 'assistant',
      content:
        'DEMO mode: no OPENROUTER_API_KEY in .env, so no model was called. ' +
        'Everything else on this screen is real — contexts, storage state, the trace, teach mode and the file browser all work.',
    },
    usage,
    cost: 0,
    raw: { demo: true },
  };
}

export const llmStatus = () => ({
  demo: DEMO,
  model: CONFIG.defaultModel,
  maxOutPrice: CONFIG.maxOutPrice,
  catalogue: models().live ? 'live' : 'bundled',
  fetchedAt: models().fetchedAt,
});

export function isValidModel(id) {
  const list = allowedModels().map((m) => m.id);
  return list.includes(id);
}

/**
 * Keep the requested model when it is inside the price cap, otherwise fall back
 * to the most capable model that is — not simply the cheapest, because a 4B
 * model that cannot call tools costs more in retries than it saves.
 */
export function ensureModel(id) {
  const list = allowedModels();
  if (!list.length) return id;
  if (list.some((m) => m.id === id)) return id;
  const score = (m) =>
    (m.tools ? 2 : 0) +
    (m.tier === 'best-tools' ? 1.5 : m.tier === 'long-context' ? 1 : 0) +
    Math.log10(Math.max(Number(m.context) || 8000, 8000) / 1000) * 0.4 -
    Number(m.completion) * 2;
  return [...list].sort((a, b) => score(b) - score(a))[0].id;
}

export function logUsage(runId, model, usage, cost) {
  try {
    fs.appendFileSync(
      `${PATHS.runs}/${runId}/usage.jsonl`,
      `${JSON.stringify({ model, usage, cost, at: new Date().toISOString() })}\n`,
    );
  } catch {}
}
