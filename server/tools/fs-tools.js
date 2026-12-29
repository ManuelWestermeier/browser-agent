// Filesystem tools. Everything is confined to the workspace directory; the
// agent gets a real folder it can read, write, search and organise.
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { bytes, resolveInside, truncate } from '../util.js';

const IGNORE = new Set(['node_modules', '.git', '.cache', '__pycache__', '.venv', 'dist', 'build']);

function walk(root, rel = '.', depth = 0, maxDepth = 3, out = []) {
  if (depth > maxDepth || out.length > 400) return out;
  const abs = path.join(root, rel);
  let entries = [];
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORE.has(entry.name)) continue;
    const childRel = path.join(rel, entry.name);
    const stat = fs.statSync(path.join(root, childRel), { throwIfNoEntry: false });
    if (!stat) continue;
    const indent = '  '.repeat(depth);
    out.push(`${indent}${entry.isDirectory() ? 'd' : 'f'} ${childRel.replace(/^\.\//, '')}  ${entry.isDirectory() ? '' : bytes(stat.size)}`);
    if (entry.isDirectory() && depth < maxDepth) walk(root, childRel, depth + 1, maxDepth, out);
    if (out.length > 400) break;
  }
  return out;
}

export const fsTools = [
  {
    name: 'fs_list',
    description: 'List a folder in the workspace as a tree. Root is ".". Use it to see what exists before reading.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'folder relative to workspace, default "."' },
        depth: { type: 'integer', description: '1-4, default 2' },
      },
    },
    run: async ({ path: rel = '.', depth = 2 }) => {
      const abs = resolveInside(PATHS.workspace, rel);
      if (!fs.existsSync(abs)) return { ok: false, error: `not found: ${rel}` };
      const stat = fs.statSync(abs);
      if (stat.isFile()) return { ok: true, file: rel, bytes: stat.size };
      const lines = walk(abs, '.', 0, Math.min(Number(depth) || 2, 4));
      const rootFiles = fs.readdirSync(abs).length;
      return { ok: true, path: rel, entries: lines, total: rootFiles };
    },
  },
  {
    name: 'fs_read',
    description: 'Read a text file from the workspace. Binary files (images, video) return metadata only.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start: { type: 'integer', description: 'first line, 1-based' },
        lines: { type: 'integer', description: 'how many lines, default 400' },
      },
      required: ['path'],
    },
    run: async ({ path: rel, start = 1, lines = 400 }) => {
      const abs = resolveInside(PATHS.workspace, rel);
      if (!fs.existsSync(abs)) return { ok: false, error: `not found: ${rel}` };
      const stat = fs.statSync(abs);
      const ext = path.extname(abs).toLowerCase();
      if (!/\.(txt|md|markdown|json|jsonl|csv|tsv|html|htm|xml|yaml|yml|js|mjs|ts|jsx|tsx|css|py|sh|log|ini|toml|env|sql|rs|go|java|c|cpp|h)$/.test(ext) && stat.size > 4096) {
        return { ok: false, error: `binary or unsupported (${bytes(stat.size)}). Use media tools with op=probe instead.` };
      }
      const raw = fs.readFileSync(abs, 'utf8');
      const all = raw.split('\n');
      const slice = all.slice(start - 1, start - 1 + lines).join('\n');
      return {
        ok: true,
        path: rel,
        bytes: stat.size,
        totalLines: all.length,
        from: start,
        text: truncate(slice, 20000),
      };
    },
  },
  {
    name: 'fs_write',
    description: 'Write or append a text file in the workspace. Creates folders as needed.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        append: { type: 'boolean', description: 'append instead of overwrite' },
      },
      required: ['path', 'content'],
    },
    run: async ({ path: rel, content, append = false }) => {
      const abs = resolveInside(PATHS.workspace, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (append) fs.appendFileSync(abs, content);
      else fs.writeFileSync(abs, content);
      return { ok: true, path: rel, bytes: fs.statSync(abs).size, appended: Boolean(append) };
    },
  },
  {
    name: 'fs_move',
    description: 'Move or rename a file/folder inside the workspace.',
    parameters: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
    run: async ({ from, to }) => {
      const src = resolveInside(PATHS.workspace, from);
      const dst = resolveInside(PATHS.workspace, to);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return { ok: true, from, to };
    },
  },
  {
    name: 'fs_search',
    description: 'Grep for text or a regex inside workspace files. Returns file:line hits.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string', description: 'folder, default "."' },
        limit: { type: 'integer', description: 'max hits, default 60' },
        ignoreCase: { type: 'boolean' },
      },
      required: ['pattern'],
    },
    run: async ({ pattern, path: rel = '.', limit = 60, ignoreCase = true }) => {
      const root = resolveInside(PATHS.workspace, rel);
      let re;
      try {
        re = new RegExp(pattern, ignoreCase ? 'i' : '');
      } catch {
        re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'i' : '');
      }
      const hits = [];
      const visit = (dir, depth = 0) => {
        if (hits.length >= limit || depth > 6) return;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (hits.length >= limit) return;
          if (IGNORE.has(e.name)) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) visit(full, depth + 1);
          else {
            const st = fs.statSync(full, { throwIfNoEntry: false });
            if (!st || st.size > 2_000_000) continue;
            let text = '';
            try {
              text = fs.readFileSync(full, 'utf8');
            } catch {
              continue;
            }
            text.split('\n').forEach((line, i) => {
              if (hits.length < limit && re.test(line)) {
                hits.push(`${path.relative(PATHS.workspace, full)}:${i + 1}: ${line.trim().slice(0, 200)}`);
              }
            });
          }
        }
      };
      visit(root);
      return { ok: true, hits, count: hits.length, truncated: hits.length >= limit };
    },
  },
];
