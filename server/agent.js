// The agent loop. Plan-free on purpose: cheap models do better with a tight
// observe → act → observe cycle and a hard step budget than with a planning
// phase they will not follow.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, DEMO, PATHS } from './config.js';
import { chat, costOf, ensureModel, llmStatus } from './llm.js';
import { NullDriver } from './browser.js';
import { runTool, schemaFor } from './tools/index.js';
import { estimateTokens, truncate, uid, writeJson } from './util.js';

const OBSERVE_TOOLS = new Set(['browser_navigate', 'browser_act', 'browser_tabs', 'skill_run']);

export function systemPrompt({ agent, rec, workspace, caps, skills }) {
  const custom = agent.system?.trim() ? `\n\nUSER RULES FOR THIS AGENT:\n${agent.system.trim()}` : '';
  return `You are an autonomous browser + filesystem agent running locally on the user's machine.

SESSION
- context: "${rec.name}" (id ${rec.id}, mode ${rec.mode}, locale ${rec.locale}, tz ${rec.timezone})
- workspace: ${workspace}
- approval: ${agent.approval || CONFIG.agent.approval} (you do not need to ask; act)

HOW YOU WORK
1. Call browser_observe before any click/fill — it returns the [ref] ids you must use.
2. Then browser_act. The new page state is appended to the tool result automatically, so read it instead of observing again.
3. One to three tool calls per turn. Never invent refs, URLs or file contents.
4. For static pages and APIs use http_get — it is far cheaper than the browser.
5. Files: fs_list / fs_read / fs_write / fs_search / shell / media. Prefer shell for real work (scripts, ffmpeg, pip).
6. If a site blocks you, call browser_detect, then change approach (slower typing, http_get, alternate entry).
7. When the task is done or impossible, call finish(summary="...") — short, concrete, no markdown.

STYLE
- Do not explain what you are about to do; just do it. No apologies, no filler.
- Answer in the language of the user's task (German task -> German summary).
- Never dump more than ~15 lines of file content into a message.

CAPABILITIES ON THIS MACHINE
${caps}

${skills?.length ? `RECORDED SKILLS (replay with skill_run):\n${skills.map((s) => `- ${s.name} (${s.host || 'any'}, ${s.steps.length} steps)`).join('\n')}` : 'RECORDED SKILLS: none yet'}${custom}`;
}

function stateCard(driver, rec) {
  const url = driver?.page?.url?.() || '';
  return `\n\nNOW: ${url || 'no page loaded'} @ ${new Date().toISOString()}`;
}

export class Runtime {
  constructor({ hub, store, browser, capsText, replaySkill }) {
    this.hub = hub;
    this.store = store;
    this.browser = browser;
    this.capsText = capsText;
    this.replaySkill = replaySkill;
    this.active = new Map(); // runId -> { abort: AbortController, cancelled }
    this.approvals = new Map();
  }

  emit(type, data) {
    this.hub?.emit(type, data);
  }

  findContext(key) {
    const contexts = this.store.contexts.list();
    if (!key) return contexts[0];
    return contexts.find((c) => c.id === key || c.name === key) || contexts[0];
  }

  /** Start a run in the background. Returns the run record immediately. */
  async start({ agentId, contextId, task, depth = 0, parentRunId = null }) {
    const agent = this.store.agents.get(agentId) || this.store.agents.list()[0];
    if (!agent) throw new Error('no agent configured');
    const rec = this.findContext(contextId);
    if (!rec) throw new Error('no context configured — create one first');
    const model = ensureModel(agent.model);
    const run = this.store.runs.create({ agentId: agent.id, contextId: rec.id, task });
    run.model = model;
    run.parentRunId = parentRunId;
    run.depth = depth;
    this.store.runs.update(run.id, { model, parentRunId, depth });

    const ctrl = new AbortController();
    this.active.set(run.id, { ctrl, cancelled: false });

    this.execute({ run, agent, rec, model, depth, signal: ctrl.signal }).catch((err) => {
      this.emit('run', { runId: run.id, status: 'failed', error: err.message });
      this.store.runs.update(run.id, { status: 'failed', error: String(err.message || err), endedAt: new Date().toISOString() });
      this.store.runs.log(run.id, { type: 'error', text: String(err.stack || err.message) });
      this.active.delete(run.id);
    });

    return run;
  }

  abort(runId) {
    const entry = this.active.get(runId);
    if (!entry) return false;
    entry.cancelled = true;
    entry.ctrl.abort();
    this.store.runs.update(runId, { status: 'aborted', endedAt: new Date().toISOString() });
    this.emit('run', { runId, status: 'aborted' });
    return true;
  }

  async approve(id, approved) {
    const pending = this.approvals.get(id);
    if (!pending) return false;
    this.approvals.delete(id);
    pending.resolve(Boolean(approved));
    return true;
  }

  async execute({ run, agent, rec, model, depth, signal }) {
    const { hub, store, browser } = this;
    let driver;
    try {
      const session = await browser.open(rec);
      driver = session.driver;
    } catch (err) {
      driver = new NullDriver(rec.id, err.message);
      this.emit('log', { level: 'warn', text: `browser unavailable for ${rec.name}: ${err.message}` });
    }

    store.runs.update(run.id, { status: 'running' });
    store.contexts.update(rec.id, { lastUsedAt: new Date().toISOString() });
    this.emit('run', { runId: run.id, status: 'running', agent: agent.name, context: rec.name, model });

    const skillList = store.skills.list();
    const caps = typeof this.capsText === 'function' ? this.capsText() : this.capsText;
    const system = systemPrompt({ agent, rec, workspace: PATHS.workspace, caps, skills: skillList });
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: String(run.task).slice(0, 8000) },
    ];

    const tools = schemaFor(agent.tools || 'all');
    const maxSteps = Math.min(Number(agent.maxSteps) || CONFIG.agent.maxSteps, 60);
    const budget = Number(agent.budgetUsd ?? CONFIG.agent.runBudgetUsd) || 0.05;
    let spent = 0;
    let step = 0;
    let consecutiveErrors = 0;
    let finished = false;
    let summary = '';

    const ctx = {
      rec,
      driver,
      run,
      depth,
      services: {
        browser,
        store,
        browserCaps: browser.caps,
        replaySkill: this.replaySkill,
      },
      log: (text) => {
        this.emit('log', { level: 'info', text: `[${agent.name}] ${text}` });
        store.runs.log(run.id, { type: 'log', text });
      },
      spawn: ({ task, contextId: cid, agentId: aid }) =>
        this.start({ agentId: aid || agent.id, contextId: cid || rec.id, task, depth: depth + 1, parentRunId: run.id }).then((r) => r.id),
      signal,
      approve: async (label, detail) => {
        if ((agent.approval || CONFIG.agent.approval) === 'auto') return true;
        const id = uid('ap_');
        const p = new Promise((resolve) => this.approvals.set(id, { resolve }));
        this.emit('approval', { id, runId: run.id, label, detail });
        const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 120000));
        return Promise.race([p, timeout]);
      },
    };

    try {
      while (step < maxSteps && !finished) {
        if (signal.aborted) throw new Error('aborted by user');
        if (spent > budget) {
          summary = `Stopped: budget of $${budget} reached (spent $${spent.toFixed(4)}).`;
          break;
        }
        step += 1;

        // Keep the context window small: keep system + first user + recent tail.
        // (copy first: pruneHistory may return the same array reference)
        const pruned = pruneHistory([...messages], 22000);
        messages.length = 0;
        messages.push(...pruned);

        this.emit('step', { runId: run.id, step, maxSteps, tokens: estimateTokens(messages), spent });
        store.runs.update(run.id, { steps: step, cost: spent });

        let reply;
        try {
          reply = await chat({
            model,
            messages,
            tools,
            temperature: Number(agent.temperature ?? 0.2),
            maxTokens: 1100,
            signal,
          });
        } catch (err) {
          if (signal.aborted) throw new Error('aborted by user');
          consecutiveErrors += 1;
          this.emit('log', { level: 'error', text: `model error: ${err.message}` });
          store.runs.log(run.id, { type: 'error', text: `model: ${err.message}` });
          if (consecutiveErrors >= 3) throw new Error(`model failed 3 times: ${err.message}`);
          messages.push({ role: 'user', content: 'Your last call failed. Continue with a single tool call, or call finish().' });
          continue;
        }
        consecutiveErrors = 0;

        spent += reply.cost || 0;
        const usage = reply.usage || {};
        run.tokens.prompt += usage.prompt_tokens || 0;
        run.tokens.completion += usage.completion_tokens || 0;
        store.runs.update(run.id, { tokens: run.tokens, cost: spent });

        const msg = reply.message;
        const assistantMsg = { role: 'assistant', content: msg.content || '' };
        if (msg.tool_calls?.length) assistantMsg.tool_calls = msg.tool_calls;
        messages.push(assistantMsg);

        if (msg.content) {
          store.runs.log(run.id, { type: 'thought', text: msg.content });
          this.emit('thought', { runId: run.id, step, text: truncate(msg.content, 1200) });
        }

        if (!msg.tool_calls?.length) {
          summary = String(msg.content || '').trim() || 'No summary produced.';
          finished = true;
          break;
        }

        for (const call of msg.tool_calls.slice(0, 3)) {
          const name = call.function?.name;
          let args = {};
          try {
            args = JSON.parse(call.function?.arguments || '{}');
          } catch {
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ ok: false, error: 'arguments were not valid JSON — send a JSON object' }),
            });
            continue;
          }

          this.emit('tool', { runId: run.id, step, name, args: pruneArgs(args) });
          store.runs.log(run.id, { type: 'tool', name, args });

          const allowed = await ctx.approve(name, args);
          let result;
          if (!allowed) result = { ok: false, error: 'user denied this tool call' };
          else result = await runTool(name, args, ctx);

          if (result?.__finish) {
            summary = result.summary;
            finished = true;
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, ended: true }) });
            break;
          }

          // Auto-observation: saves a whole model round trip per action.
          if (OBSERVE_TOOLS.has(name) && result && result.ok !== false && driver?.snapshot) {
            try {
              const snap = await driver.snapshot({ maxElements: 200 });
              result = { ...result, page: truncate(snap, CONFIG.agent.maxObservationChars) };
            } catch {}
          }

          const payload = truncate(JSON.stringify(result ?? { ok: true }), name.startsWith('browser_') ? 9000 : 6000);
          messages.push({ role: 'tool', tool_call_id: call.id, content: payload });
          store.runs.log(run.id, { type: 'result', name, payload: truncate(payload, 2000) });
          this.emit('result', { runId: run.id, step, name, ok: result?.ok !== false, preview: truncate(payload, 400) });
        }

        // Nudge models that forget to finish.
        if (step >= maxSteps - 2 && !finished) {
          messages.push({ role: 'user', content: 'Step budget almost gone. Call finish(summary=...) with what you have.' });
        }
      }

      if (!summary) summary = finished ? 'Done.' : `Stopped after ${step} steps without finish().`;
      const status = finished ? 'done' : 'stopped';
      store.runs.update(run.id, {
        status,
        summary: truncate(summary, 4000),
        endedAt: new Date().toISOString(),
        cost: spent,
        steps: step,
      });
      this.emit('run', { runId: run.id, status, summary: truncate(summary, 800), cost: spent, steps: step });
      this.emit('log', { level: 'info', text: `[${agent.name}] ${status}: ${truncate(summary, 200)}` });
    } catch (err) {
      const aborted = signal.aborted;
      store.runs.update(run.id, {
        status: aborted ? 'aborted' : 'failed',
        error: String(err.message || err),
        endedAt: new Date().toISOString(),
        cost: spent,
      });
      this.emit('run', { runId: run.id, status: aborted ? 'aborted' : 'failed', error: String(err.message || err) });
      if (!aborted) this.emit('log', { level: 'error', text: `[${agent.name}] ${err.message}` });
    } finally {
      this.active.delete(run.id);
      // Write a self-contained report next to the trace.
      try {
        writeJson(path.join(PATHS.runs, run.id, 'run.json'), {
          ...store.runs.get(run.id),
          model,
          llm: llmStatus(),
          demo: DEMO,
        });
      } catch {}
    }
  }
}

function pruneArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    out[k] = typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v;
  }
  return out;
}

/** Drop the oldest tool/assistant exchange groups until we are under budget.
 *  The tail must never start with a `tool` message (no matching tool_call). */
export function pruneHistory(input, maxTokens) {
  const messages = [...input];
  if (estimateTokens(messages) <= maxTokens) return messages;
  const head = messages.slice(0, 2); // system + task
  let tail = messages.slice(2);
  const overBudget = () => estimateTokens([...head, ...tail]) > maxTokens;

  while (overBudget() && tail.length > 1) {
    let cut = 1;
    if (tail[0].role === 'assistant' && tail[0].tool_calls?.length) {
      while (cut < tail.length && tail[cut].role === 'tool') cut += 1;
    }
    tail = tail.slice(cut);
    while (tail.length > 1 && tail[0].role === 'tool') tail = tail.slice(1);
  }

  if (tail.length === messages.length - 2) return [...head, ...tail];
  return [
    ...head,
    { role: 'user', content: '(earlier steps were pruned to save tokens — continue from the latest state)' },
    ...tail,
  ];
}
