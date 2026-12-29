// Document / image / video / audio processing. Every operation shells out to a
// well-known CLI (ffmpeg, ImageMagick, pandoc, poppler, tesseract, yt-dlp) and
// fails with an install hint instead of a stack trace.
import fs from 'node:fs';
import path from 'node:path';
import { which, run, capabilities, installHint } from './exec.js';
import { PATHS } from './config.js';
import { resolveInside, truncate } from './util.js';

const need = (id, alt = []) => {
  const bins = capabilities();
  const found = [id, ...alt].map((b) => bins[b]).find((b) => b?.ok);
  if (!found) throw new Error(`${id} not installed — ${installHint(id)}`);
  return found.path;
};

const ensureOut = (out, defExt) => {
  const name = out || `out-${Date.now()}${defExt}`;
  const abs = resolveInside(PATHS.workspace, name);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
};
const ensureIn = (input) => {
  const abs = resolveInside(PATHS.workspace, input);
  if (!fs.existsSync(abs)) throw new Error(`input not found in workspace: ${input}`);
  return abs;
};

const num = (v, d) => (v == null || v === '' ? d : Number(v));

export const MEDIA_OPS = [
  'probe', 'image_resize', 'image_convert', 'image_crop', 'image_rotate', 'image_compress', 'image_ocr',
  'video_trim', 'video_thumbnail', 'video_gif', 'video_resize', 'video_compress', 'video_audio',
  'audio_convert', 'audio_trim', 'audio_normalize', 'audio_info',
  'pdf_text', 'pdf_pages', 'docx_text', 'md_to_docx', 'md_to_html', 'csv_to_json', 'xlsx_to_csv',
  'download', 'zip',
];

export async function media(op, args = {}) {
  const a = args;
  switch (op) {
    case 'probe': {
      const file = ensureIn(a.input);
      const isMedia = /\.(mp4|mov|mkv|webm|avi|mp3|wav|m4a|ogg|flac|opus|aac)$/i.test(file);
      if (isMedia && which('ffprobe')) {
        const res = await run([need('ffprobe'), '-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
        return { ok: res.code === 0, kind: 'media', info: safeJson(res.stdout), stderr: res.stderr };
      }
      if (which('identify')) {
        const res = await run([which('identify'), file]);
        return { ok: res.code === 0, kind: 'image', info: res.stdout.trim(), stderr: res.stderr };
      }
      const stat = fs.statSync(file);
      return { ok: true, kind: 'file', info: { size: stat.size, mtime: stat.mtime } };
    }

    case 'image_resize': {
      const magick = need('magick', ['convert']);
      const out = ensureOut(a.output, path.extname(a.input) || '.png');
      const w = num(a.width, 1200);
      const h = a.height ? `${num(a.height)}` : '';
      const res = await run([magick, ensureIn(a.input), '-resize', `${w}x${h}`, '-quality', String(num(a.quality, 85)), out]);
      return done(res, out);
    }
    case 'image_convert': {
      const magick = need('magick', ['convert']);
      const out = ensureOut(a.output, `.${a.format || 'webp'}`);
      const res = await run([magick, ensureIn(a.input), '-quality', String(num(a.quality, 85)), out]);
      return done(res, out);
    }
    case 'image_crop': {
      const magick = need('magick', ['convert']);
      const out = ensureOut(a.output, path.extname(a.input) || '.png');
      const geom = `${num(a.width, 512)}x${num(a.height, 512)}+${num(a.x, 0)}+${num(a.y, 0)}`;
      const res = await run([magick, ensureIn(a.input), '-crop', geom, '+repage', out]);
      return done(res, out);
    }
    case 'image_rotate': {
      const magick = need('magick', ['convert']);
      const out = ensureOut(a.output, path.extname(a.input) || '.png');
      const res = await run([magick, ensureIn(a.input), '-rotate', String(num(a.degrees, 90)), out]);
      return done(res, out);
    }
    case 'image_compress': {
      const magick = need('magick', ['convert']);
      const out = ensureOut(a.output, '.jpg');
      const res = await run([magick, ensureIn(a.input), '-strip', '-interlace', 'Plane', '-quality', String(num(a.quality, 72)), out]);
      return done(res, out);
    }
    case 'image_ocr': {
      const tess = need('tesseract');
      const inFile = ensureIn(a.input);
      const res = await run([tess, inFile, 'stdout', '-l', a.lang || 'deu+eng']);
      if (res.code !== 0 && /Failed loading language|not found/i.test(res.stderr)) {
        const retry = await run([tess, inFile, 'stdout']);
        return { ok: retry.code === 0, text: retry.stdout.trim(), stderr: truncate(retry.stderr, 500) };
      }
      return { ok: res.code === 0, text: res.stdout.trim(), stderr: truncate(res.stderr, 500) };
    }

    case 'video_trim': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, path.extname(a.input) || '.mp4');
      const argv = [ff, '-y', '-ss', String(a.start || '00:00:00'), '-i', ensureIn(a.input)];
      if (a.duration) argv.push('-t', String(a.duration));
      if (a.reencode) argv.push('-c:v', 'libx264', '-crf', '23', '-c:a', 'aac');
      else argv.push('-c', 'copy');
      argv.push(out);
      return done(await run(argv), out);
    }
    case 'video_thumbnail': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.jpg');
      const res = await run([ff, '-y', '-ss', String(a.at || '00:00:03'), '-i', ensureIn(a.input), '-frames:v', '1', '-vf', `scale=${num(a.width, 720)}:-2`, out]);
      return done(res, out);
    }
    case 'video_gif': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.gif');
      const filter = `fps=${num(a.fps, 12)},scale=${num(a.width, 480)}:-1:flags=lanczos`;
      const res = await run([ff, '-y', '-ss', String(a.start || '00:00:00'), '-t', String(num(a.duration, 4)), '-i', ensureIn(a.input), '-vf', filter, '-loop', '0', out]);
      return done(res, out);
    }
    case 'video_resize': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.mp4');
      const res = await run([ff, '-y', '-i', ensureIn(a.input), '-vf', `scale=${num(a.width, 1280)}:-2`, '-c:v', 'libx264', '-crf', String(num(a.crf, 23)), '-c:a', 'copy', out]);
      return done(res, out);
    }
    case 'video_compress': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.mp4');
      const res = await run([ff, '-y', '-i', ensureIn(a.input), '-c:v', 'libx264', '-crf', String(num(a.crf, 30)), '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '96k', out]);
      return done(res, out);
    }
    case 'video_audio': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.mp3');
      const res = await run([ff, '-y', '-i', ensureIn(a.input), '-vn', '-acodec', 'libmp3lame', '-q:a', String(num(a.quality, 4)), out]);
      return done(res, out);
    }
    case 'audio_convert': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, '.mp3');
      const res = await run([ff, '-y', '-i', ensureIn(a.input), out]);
      return done(res, out);
    }
    case 'audio_trim': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, path.extname(a.input) || '.mp3');
      const res = await run([ff, '-y', '-ss', String(a.start || '0'), '-i', ensureIn(a.input), '-t', String(num(a.duration, 30)), out]);
      return done(res, out);
    }
    case 'audio_normalize': {
      const ff = need('ffmpeg');
      const out = ensureOut(a.output, path.extname(a.input) || '.mp3');
      const res = await run([ff, '-y', '-i', ensureIn(a.input), '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', out]);
      return done(res, out);
    }
    case 'audio_info': {
      const ff = need('ffprobe');
      const res = await run([ff, '-v', 'error', '-show_format', '-show_streams', '-of', 'json', ensureIn(a.input)]);
      return { ok: res.code === 0, info: safeJson(res.stdout) };
    }

    case 'pdf_text': {
      const bin = need('pdftotext');
      const res = await run([bin, '-layout', '-enc', 'UTF-8', ensureIn(a.input), '-']);
      return { ok: res.code === 0, text: truncate(res.stdout, num(a.max, 20000)), pages: (res.stdout.match(/\f/g) || []).length + 1 };
    }
    case 'pdf_pages': {
      const bin = need('pdftoppm');
      const out = ensureOut(a.output || 'page', '');
      const res = await run([bin, '-r', String(num(a.dpi, 120)), a.format === 'jpg' ? '-jpeg' : '-png', ensureIn(a.input), out]);
      return { ...done(res, out), files: fs.readdirSync(path.dirname(out)).filter((f) => f.startsWith(path.basename(out))) };
    }
    case 'docx_text': {
      const py = need('python3');
      const script = `import sys,docx
d=docx.Document(sys.argv[1])
print("\\n".join(p.text for p in d.paragraphs))
for t in d.tables:
    for row in t.rows:
        print(" | ".join(c.text.strip() for c in row.cells))`;
      const res = await run([py, '-c', script, ensureIn(a.input)]);
      if (res.code !== 0) throw new Error(`python-docx missing — pip install --user python-docx\n${res.stderr}`);
      return { ok: true, text: truncate(res.stdout, num(a.max, 20000)) };
    }
    case 'md_to_docx':
    case 'md_to_html': {
      const bin = need('pandoc');
      const out = ensureOut(a.output, op === 'md_to_docx' ? '.docx' : '.html');
      const res = await run([bin, ensureIn(a.input), '-o', out, '--standalone']);
      return done(res, out);
    }
    case 'csv_to_json': {
      const py = need('python3');
      const script = `import csv,sys,json
with open(sys.argv[1],newline='',encoding='utf-8-sig') as f:
    rows=list(csv.DictReader(f))
print(json.dumps(rows,ensure_ascii=False,indent=1)[:400000])`;
      const out = ensureOut(a.output, '.json');
      const res = await run([py, '-c', script, ensureIn(a.input)]);
      fs.writeFileSync(out, res.stdout);
      return { ok: res.code === 0, output: out, rows: safeJson(res.stdout, []).length };
    }
    case 'xlsx_to_csv': {
      const py = need('python3');
      const script = `import sys,openpyxl,csv
wb=openpyxl.load_workbook(sys.argv[1],data_only=True)
for ws in wb.worksheets:
    print("### "+ws.title)
    w=csv.writer(sys.stdout)
    for row in ws.iter_rows(values_only=True):
        w.writerow(["" if c is None else c for c in row])`;
      const res = await run([py, '-c', script, ensureIn(a.input)]);
      if (res.code !== 0) throw new Error(`openpyxl missing — pip install --user openpyxl\n${truncate(res.stderr, 400)}`);
      const out = ensureOut(a.output, '.csv');
      fs.writeFileSync(out, res.stdout);
      return { ok: true, output: out, preview: truncate(res.stdout, 1500) };
    }
    case 'download': {
      const bin = need('yt-dlp');
      const out = ensureOut(a.output || 'download', '.mp4');
      const res = await run([bin, '-o', out, '--no-playlist', String(a.url)], { timeout: num(a.timeout, 300) });
      const exists = fs.existsSync(out);
      return { ok: res.code === 0 || exists, output: exists ? out : null, stderr: truncate(res.stderr, 800) };
    }
    case 'zip': {
      const bin = which('zip') ? 'zip' : '';
      if (!bin) throw new Error(`zip not installed — ${installHint('zip')}`);
      const out = ensureOut(a.output, '.zip');
      const target = a.input || '.';
      const res = await run([bin, '-r', out, target], { cwd: PATHS.workspace });
      return done(res, out);
    }
    default:
      throw new Error(`unknown media op "${op}". Known: ${MEDIA_OPS.join(', ')}`);
  }
}

function done(res, out) {
  const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
  return {
    ok: res.code === 0 && size > 0,
    output: out.replace(PATHS.workspace + path.sep, ''),
    bytes: size,
    stderr: res.code === 0 ? undefined : truncate(res.stderr, 800),
  };
}

function safeJson(s, fallback = {}) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}
