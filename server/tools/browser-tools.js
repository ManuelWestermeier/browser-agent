// Browser tools. One observation tool + one action tool keeps the schema small
// enough for cheap models to use reliably; refs from browser_observe are the
// only way to address elements.
import { PATHS } from '../config.js';
import { detectInPage, scoreFindings } from '../stealth.js';
import { truncate } from '../util.js';

const ACTIONS = ['click', 'fill', 'press', 'scroll', 'select', 'wait', 'upload', 'hover', 'check', 'uncheck', 'back', 'reload'];

export const browserTools = [
  {
    name: 'browser_status',
    description: 'Report which browser context you are attached to, the current page, and whether the browser is actually running.',
    parameters: { type: 'object', properties: {} },
    run: async (_args, ctx) => {
      const st = await ctx.driver.status().catch((e) => ({ error: e.message }));
      return {
        context: ctx.rec.name,
        mode: ctx.rec.mode,
        driver: ctx.driver.kind,
        ...st,
        browserCaps: ctx.services.browserCaps,
      };
    },
  },
  {
    name: 'browser_navigate',
    description: 'Go to a URL, or go back / forward / reload. Always follow with browser_observe.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'absolute or bare domain' },
        back: { type: 'boolean' },
        forward: { type: 'boolean' },
        reload: { type: 'boolean' },
        waitMs: { type: 'integer', description: 'extra settle time, default 300' },
      },
    },
    run: async (args, ctx) => {
      let res;
      if (args.back) res = await ctx.driver.back();
      else if (args.forward) res = await ctx.driver.forward();
      else if (args.reload) res = await ctx.driver.reload();
      else if (args.url) res = await ctx.driver.goto(args.url);
      else return { ok: false, error: 'give url, back, forward or reload' };
      return { ok: true, ...res };
    },
  },
  {
    name: 'browser_observe',
    description:
      'Read the page: URL, title, interactive elements with [ref] ids, and the visible text. This is your eyes — call it after every action and before you decide anything.',
    parameters: {
      type: 'object',
      properties: { maxElements: { type: 'integer', description: 'default 240' } },
    },
    run: async (args, ctx) => {
      const snap = await ctx.driver.snapshot({ maxElements: args.maxElements || 240 });
      return { observation: snap };
    },
  },
  {
    name: 'browser_act',
    description:
      'Act on the page. click/fill take a [ref] from browser_observe. Use action=click for buttons and links, fill for inputs (set submit=true to press Enter after), select for dropdowns, press for keys, scroll to move down the page.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        ref: { type: 'string', description: 'element ref from browser_observe, e.g. "12"' },
        text: { type: 'string', description: 'text to fill / option label to select' },
        key: { type: 'string', description: 'key for press, e.g. Enter, Escape, Tab, Ctrl+A' },
        dy: { type: 'integer', description: 'scroll pixels, positive = down' },
        ms: { type: 'integer', description: 'wait milliseconds' },
        submit: { type: 'boolean' },
        path: { type: 'string', description: 'workspace-relative file for upload' },
      },
      required: ['action'],
    },
    run: async (args, ctx) => {
      const { action, ref, text, key, dy, ms, submit, path: file } = args;
      const d = ctx.driver;
      switch (action) {
        case 'click':
        case 'hover':
        case 'check':
        case 'uncheck': {
          if (!ref) return { ok: false, error: 'ref is required' };
          if (action === 'hover') return await d.hover(ref);
          if (action === 'check' || action === 'uncheck') return await d.setChecked(ref, action === 'check');
          return await d.click(ref);
        }
        case 'fill':
        case 'select': {
          if (!ref) return { ok: false, error: 'ref is required' };
          return await d.fill(ref, text ?? '', { submit: Boolean(submit) });
        }
        case 'press':
          return await d.press(key || 'Enter');
        case 'scroll':
          return await d.scroll({ dy: dy ?? 900 });
        case 'wait':
          return await d.waitFor({ ms: ms ?? 1000 });
        case 'upload':
          return await d.upload(ref, file);
        case 'back':
          return await d.back();
        case 'reload':
          return await d.reload();
        default:
          return { ok: false, error: `unknown action ${action}` };
      }
    },
  },
  {
    name: 'browser_tabs',
    description: 'List, open, switch or close tabs in the current context.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        index: { type: 'integer' },
        url: { type: 'string' },
      },
      required: ['action'],
    },
    run: async (args, ctx) => {
      const d = ctx.driver;
      if (!d.context?.pages) return { ok: false, error: 'tab control is not available with this driver — the user switches tabs in their own browser' };
      const pages = d.context.pages();
      if (args.action === 'list') {
        return {
          tabs: await Promise.all(
            pages.map(async (p, i) => ({ index: i, url: p.url(), title: await p.title().catch(() => ''), active: p === d.page })),
          ),
        };
      }
      if (args.action === 'new') {
        const page = await d.context.newPage();
        if (args.url) await page.goto(args.url.startsWith('http') ? args.url : `https://${args.url}`, { waitUntil: 'domcontentloaded' });
        return await d.usePage(page);
      }
      if (args.action === 'switch') {
        const page = pages[args.index ?? 0];
        if (!page) return { ok: false, error: 'no such tab index' };
        await page.bringToFront();
        return await d.usePage(page);
      }
      if (args.action === 'close') {
        const page = pages[args.index ?? pages.length - 1];
        await page?.close();
        return { ok: true, remaining: d.context.pages().length };
      }
      return { ok: false, error: 'bad action' };
    },
  },
  {
    name: 'browser_eval',
    description:
      'Evaluate a JavaScript expression in the page and return its JSON value. Use for reading data the snapshot does not show. No arguments: write e.g. document.querySelectorAll("h2").length',
    parameters: {
      type: 'object',
      properties: { js: { type: 'string' } },
      required: ['js'],
    },
    run: async ({ js }, ctx) => {
      const value = await ctx.driver.evaluate(js);
      return { ok: true, value: truncate(JSON.stringify(value), 6000) };
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Save a PNG screenshot of the visible viewport into the workspace and return its path.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'file name, default screenshot-<time>.png' } },
    },
    run: async ({ name }, ctx) => {
      if (!ctx.driver.page) return { ok: false, error: 'screenshots need a playwright context' };
      const file = `${PATHS.workspace}/screens/${name || `shot-${Date.now()}.png`}`;
      await ctx.driver.screenshot(file);
      return { ok: true, path: file.replace(`${PATHS.workspace}/`, '') };
    },
  },
  {
    name: 'browser_detect',
    description:
      'Anti-bot self-check: reports what a detection script would see (webdriver flag, plugins, WebGL, languages, UA) and a score. Use when a site blocks you.',
    parameters: { type: 'object', properties: {} },
    run: async (_args, ctx) => {
      const page = ctx.driver.page;
      if (!page) return { ok: false, error: 'no page' };
      const findings = await page.evaluate(detectInPage);
      return { ok: true, score: scoreFindings(findings), findings };
    },
  },
];
