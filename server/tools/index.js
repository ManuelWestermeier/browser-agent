// Tool registry. Kept intentionally small (~15 tools) because the cheap models
// we target degrade badly with large schemas. Each tool returns a plain object
// that is JSON-stringified into the tool message.
import { CONFIG, PATHS } from '../config.js';
import { capabilities as procCaps, describeCapabilities, installHint, run, runShell, which } from '../exec.js';
import { MEDIA_OPS, media } from '../media.js';
import { resolveInside, truncate } from '../util.js';
import { browserTools } from './browser-tools.js';
import { fsTools } from './fs-tools.js';

const DANGEROUS = [/\brm\s+-rf\s+\/(\s|$)/, /\bmkfs\b/, /\bdd\s+if=.*of=\/dev\//, /:\(\)\s*\{\s*:\|:&\s*\};:/];

const coreTools = [
  {
    name: 'shell',
    description:
      'Run a shell command in the workspace. This is your real terminal: install packages, run scripts, call any CLI. Returns exit code, stdout, stderr.',
    parameters: {
      type: 'object',
      properties: {
        cmd: { type: 'string' },
        cwd: { type: 'string', description: 'workspace-relative working dir' },
        timeout: { type: 'integer', description: 'seconds, default 120' },
      },
      required: ['cmd'],
    },
    run: async ({ cmd, cwd, timeout }, ctx) => {
      if (DANGEROUS.some((re) => re.test(cmd))) throw new Error('refused: command matches a destructive pattern');
      const dir = cwd ? resolveInside(PATHS.workspace, cwd) : PATHS.workspace;
      ctx.log?.(`$ ${cmd}`);
      const res = await runShell(cmd, { cwd: dir, timeout: Math.min(Number(timeout) || CONFIG.agent.shellTimeout, 900) });
      return {
        exitCode: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        ms: res.durationMs,
        timedOut: res.timedOut,
      };
    },
  },
  {
    name: 'install',
    description:
      'Install a CLI or library: manager = npm | pip | apt | brew. Also check what is available with capabilities first.',
    parameters: {
      type: 'object',
      properties: {
        manager: { type: 'string', enum: ['npm', 'pip', 'apt', 'brew'] },
        packages: { type: 'string', description: 'space separated package names' },
        global: { type: 'boolean' },
      },
      required: ['manager', 'packages'],
    },
    run: async ({ manager, packages, global = true }) => {
      const pkgs = String(packages).trim().split(/\s+/).filter(Boolean);
      if (!pkgs.length) throw new Error('no packages');
      let argv;
      if (manager === 'npm') argv = global ? ['npm', 'install', '-g', ...pkgs] : ['npm', 'install', ...pkgs];
      else if (manager === 'pip') argv = ['python3', '-m', 'pip', 'install', '--user', ...pkgs];
      else if (manager === 'brew') argv = ['brew', 'install', ...pkgs];
      else {
        const sudo = which('sudo') ? ['sudo', '-n'] : [];
        argv = [...sudo, 'apt-get', 'install', '-y', ...pkgs];
      }
      if (!which(argv[0]) && !which('sudo')) throw new Error(`${argv[0]} not found on this machine`);
      const res = await run(argv, { timeout: 600 });
      return { ok: res.code === 0, exitCode: res.code, stdout: truncate(res.stdout, 3000), stderr: truncate(res.stderr, 2000) };
    },
  },
  {
    name: 'capabilities',
    description: 'List which external tools are installed (ffmpeg, imagemagick, pandoc, tesseract, python modules, ...) and how to install missing ones.',
    parameters: { type: 'object', properties: { fresh: { type: 'boolean' } } },
    run: async ({ fresh }, ctx) => ({
      tools: describeCapabilities(),
      browser: ctx.services.browserCaps,
      missingHints: ['ffmpeg', 'magick', 'pandoc', 'tesseract', 'pdftotext', 'yt-dlp']
        .filter((t) => !procCaps({ fresh })[t]?.ok)
        .map((t) => ({ tool: t, hint: installHint(t) })),
    }),
  },
  {
    name: 'http_get',
    description: 'Fetch a URL server-side and return readable text (HTML is stripped) or JSON. Faster than the browser for static pages and APIs.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        as: { type: 'string', enum: ['text', 'json', 'html'] },
        headers: { type: 'object', description: 'extra request headers' },
      },
      required: ['url'],
    },
    run: async ({ url, as = 'text', headers }, ctx) => {
      ctx.log?.(`GET ${url}`);
      const res = await fetch(url, {
        headers: {
          'user-agent': ctx.rec.userAgent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'de-DE,de;q=0.9,en;q=0.8',
          ...(headers || {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      if (as === 'json') {
        try {
          return { status: res.status, json: JSON.parse(text) };
        } catch {
          return { status: res.status, error: 'not json', text: truncate(text, 2000) };
        }
      }
      if (as === 'html') return { status: res.status, html: truncate(text, 15000) };
      const stripped = text
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n\n');
      return { status: res.status, text: truncate(stripped.trim(), 12000) };
    },
  },
  {
    name: 'web_download',
    description: 'Download a URL straight to a file in the workspace (images, pdfs, zips, csv).',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, path: { type: 'string', description: 'workspace-relative target file' } },
      required: ['url', 'path'],
    },
    run: async ({ url, path: rel }) => {
      const out = resolveInside(PATHS.workspace, rel);
      const fs = await import('node:fs');
      fs.mkdirSync((await import('node:path')).dirname(out), { recursive: true });
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) return { ok: false, status: res.status };
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(out, buf);
      return { ok: true, path: rel, bytes: buf.length, contentType: res.headers.get('content-type') };
    },
  },
  {
    name: 'media',
    description:
      'Process documents, images, video and audio. Ops: probe, image_*, video_*, audio_*, pdf_text, pdf_pages, docx_text, md_to_docx, csv_to_json, xlsx_to_csv, download, zip. Inputs/outputs are workspace-relative.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: MEDIA_OPS },
        input: { type: 'string' },
        output: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        quality: { type: 'integer' },
        start: { type: 'string' },
        duration: { type: 'number' },
        crf: { type: 'integer' },
        lang: { type: 'string' },
        url: { type: 'string' },
        format: { type: 'string' },
        dpi: { type: 'integer' },
        max: { type: 'integer' },
      },
      required: ['op'],
    },
    run: async (args, ctx) => {
      ctx.log?.(`media ${args.op} ${args.input || args.url || ''}`);
      return media(args.op, args);
    },
  },
  {
    name: 'contexts',
    description:
      'Manage browser sessions. list | create (new isolated profile) | copy (clone current session incl. cookies) | open | close | state (cookie/localStorage summary). Use copy to run the same logged-in session in a second agent.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'copy', 'open', 'close', 'state'] },
        id: { type: 'string', description: 'context id or name; default = current context' },
        name: { type: 'string', description: 'for create/copy' },
      },
      required: ['action'],
    },
    run: async (args, ctx) => {
      const { browser, store } = ctx.services;
      const find = (key) => store.contexts.list().find((c) => c.id === key || c.name === key);
      switch (args.action) {
        case 'list': {
          const all = store.contexts.list();
          return {
            current: ctx.rec.name,
            contexts: all.map((c) => ({ id: c.id, name: c.name, mode: c.mode, open: browser.status(c).open, url: browser.status(c).url })),
          };
        }
        case 'create': {
          const rec = store.contexts.add({ name: args.name || `ctx-${Date.now()}`, mode: ctx.rec.mode });
          await browser.open(rec).catch(() => {});
          return { ok: true, id: rec.id, name: rec.name };
        }
        case 'copy': {
          const src = args.id ? find(args.id) : ctx.rec;
          if (!src) return { ok: false, error: 'context not found' };
          const { copy, cookies } = await browser.copy(src, store);
          return { ok: true, id: copy.id, name: copy.name, cookies };
        }
        case 'open':
        case 'close': {
          const target = args.id ? find(args.id) : ctx.rec;
          if (!target) return { ok: false, error: 'context not found' };
          if (args.action === 'open') await browser.open(target);
          else await browser.close(target);
          return { ok: true, name: target.name, open: browser.status(target).open };
        }
        case 'state': {
          const target = args.id ? find(args.id) : ctx.rec;
          const state = await browser.exportState(target);
          return {
            ok: true,
            name: target.name,
            cookies: (state.cookies || []).map((c) => ({ domain: c.domain, name: c.name, expires: c.expires })),
            origins: (state.origins || []).map((o) => o.origin),
          };
        }
        default:
          return { ok: false, error: 'unknown action' };
      }
    },
  },
  {
    name: 'spawn_agent',
    description:
      'Start another agent in the background on a different task or a different context. Returns immediately; progress appears in the activity panel. Use for parallel work (one agent per context).',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        contextId: { type: 'string', description: 'context name or id; default = same context' },
        agentId: { type: 'string' },
      },
      required: ['task'],
    },
    run: async (args, ctx) => {
      if (ctx.depth >= 2) return { ok: false, error: 'nesting limit reached' };
      const runId = await ctx.spawn(args);
      return { ok: true, runId, note: 'running in background; do not wait for it' };
    },
  },
  {
    name: 'skill_run',
    description: 'Replay a recorded teach-mode skill (list them first with action=list).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'run'] },
        name: { type: 'string' },
      },
      required: ['action'],
    },
    run: async (args, ctx) => {
      const { store, replaySkill } = ctx.services;
      if (args.action === 'list') {
        return { skills: store.skills.list().map((s) => ({ name: s.name, host: s.host, steps: s.steps.length })) };
      }
      const skill = store.skills.list().find((s) => s.name === args.name || s.id === args.name);
      if (!skill) return { ok: false, error: `skill not found: ${args.name}` };
      const result = await replaySkill(skill, ctx.driver, ctx.log);
      return { ok: result.ok, skill: skill.name, steps: result.steps, errors: result.errors };
    },
  },
  {
    name: 'finish',
    description: 'End the run. Call this as soon as the task is done (or when it cannot be done) and give the user a short, concrete summary.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'what you did, what you found, where files are' },
        status: { type: 'string', enum: ['done', 'blocked', 'failed'] },
      },
      required: ['summary'],
    },
    run: async (args) => ({ __finish: true, ...args }),
  },
];

export const TOOLS = [...browserTools, ...fsTools, ...coreTools];
export const toolByName = new Map(TOOLS.map((t) => [t.name, t]));

export function schemaFor(allow = 'all') {
  const list = Array.isArray(allow) ? TOOLS.filter((t) => allow.includes(t.name)) : TOOLS;
  return list.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export async function runTool(name, args, ctx) {
  const tool = toolByName.get(name);
  if (!tool) return { ok: false, error: `unknown tool: ${name}` };
  try {
    const result = await tool.run(args || {}, ctx);
    return result;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}
