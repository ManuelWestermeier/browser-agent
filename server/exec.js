// Process execution helpers. One place where timeouts, output caps and the
// working-directory sandbox are enforced.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, PATHS } from './config.js';
import { truncate } from './util.js';

const MAX_OUT = 24000;

export function run(argv, { cwd = PATHS.workspace, timeout = CONFIG.agent.shellTimeout, env = {}, input = null } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { ...process.env, ...env, BA_WORKSPACE: PATHS.workspace },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(1000, timeout * 1000));
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > MAX_OUT * 3) stdout = stdout.slice(-MAX_OUT * 2);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > MAX_OUT * 3) stderr = stderr.slice(-MAX_OUT * 2);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: String(err.message), durationMs: Date.now() - started, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: truncate(stdout, MAX_OUT),
        stderr: truncate(stderr, MAX_OUT),
        durationMs: Date.now() - started,
        timedOut,
      });
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function runShell(cmd, opts = {}) {
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd];
  return run([shell, ...args], opts);
}

export function which(bin) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const full = path.join(dir, bin + ext);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {}
    }
  }
  return '';
}

const PROBES = [
  { id: 'ffmpeg', bin: 'ffmpeg', label: 'video/audio conversion, trim, thumbnails' },
  { id: 'ffprobe', bin: 'ffprobe', label: 'media metadata' },
  { id: 'magick', bin: 'magick', label: 'ImageMagick 7 (images)' },
  { id: 'convert', bin: 'convert', label: 'ImageMagick 6 (images)' },
  { id: 'pandoc', bin: 'pandoc', label: 'markdown <-> docx/html/pdf' },
  { id: 'pdftotext', bin: 'pdftotext', label: 'pdf text extraction' },
  { id: 'pdftoppm', bin: 'pdftoppm', label: 'pdf pages -> images' },
  { id: 'tesseract', bin: 'tesseract', label: 'OCR (images, scanned pdf)' },
  { id: 'yt-dlp', bin: 'yt-dlp', label: 'video/audio download' },
  { id: 'sox', bin: 'sox', label: 'audio processing' },
  { id: 'python3', bin: 'python3', label: 'python scripting, docx/openpyxl/pillow' },
  { id: 'node', bin: 'node', label: 'node scripting' },
  { id: 'git', bin: 'git', label: 'version control' },
  { id: 'curl', bin: 'curl', label: 'raw http' },
  { id: 'zip', bin: 'zip', label: 'archives' },
  { id: 'sqlite3', bin: 'sqlite3', label: 'sqlite' },
];

let cache = null;
let cacheAt = 0;

export function capabilities({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cacheAt < 60_000) return cache;
  const bins = {};
  for (const p of PROBES) {
    const found = which(p.bin);
    bins[p.id] = { ...p, path: found, ok: Boolean(found) };
  }
  // python extras
  const py = bins.python3?.path;
  if (py) {
    for (const mod of ['docx', 'openpyxl', 'pptx', 'PIL', 'fitz', 'whisper']) {
      const res = runSync([py, '-c', `import ${mod}`]);
      bins[`py:${mod}`] = { id: `py:${mod}`, label: `python module ${mod}`, ok: res === 0, path: py };
    }
  }
  cache = bins;
  cacheAt = Date.now();
  return bins;
}

function runSync(argv) {
  try {
    return spawnSync(argv[0], argv.slice(1), { stdio: 'ignore' }).status ?? 1;
  } catch {
    return 1;
  }
}

export function has(id) {
  return Boolean(capabilities()[id]?.ok);
}

export function describeCapabilities() {
  const bins = capabilities();
  const lines = Object.values(bins)
    .filter((b) => !b.id.startsWith('py:'))
    .map((b) => `${b.ok ? 'yes' : 'no '}  ${b.id.padEnd(10)} ${b.label}`);
  return lines.join('\n');
}

export function installHint(tool) {
  const hints = {
    ffprobe: process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt-get install -y ffmpeg',
    ffmpeg: process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt-get install -y ffmpeg',
    magick: process.platform === 'darwin' ? 'brew install imagemagick' : 'sudo apt-get install -y imagemagick',
    pandoc: process.platform === 'darwin' ? 'brew install pandoc' : 'sudo apt-get install -y pandoc',
    tesseract: process.platform === 'darwin' ? 'brew install tesseract tesseract-lang' : 'sudo apt-get install -y tesseract-ocr tesseract-ocr-deu',
    'yt-dlp': 'pip install --user yt-dlp  (or: npm i -g yt-dlp-exec)',
    pdftotext: process.platform === 'darwin' ? 'brew install poppler' : 'sudo apt-get install -y poppler-utils',
    whisper: 'pip install --user openai-whisper  (needs ffmpeg)',
  };
  return hints[tool] || `install ${tool} with your package manager`;
}
