# Werkzeuge: Dateien, Shell, Medien, Dokumente

Alle Datei- und Medienoperationen laufen relativ zum **Workspace**
(`~/.browser-agent/workspace`, per `BA_WORKSPACE` änderbar). Pfade können nicht
ausbrechen: `resolveInside()` lehnt `../` ab.

## Das Tool-Set (bewusst klein)

| Tool | Zweck |
|---|---|
| `browser_status` | wo bin ich, was kann der Browser |
| `browser_navigate` | URL, back, forward, reload |
| `browser_observe` | Ref-Baum + Seitentext (die Augen) |
| `browser_act` | click, fill, select, press, scroll, wait, upload, hover, check |
| `browser_tabs` | list, new, switch, close |
| `browser_eval` | JS-Ausdruck in der Seite (nicht in extension-Contexts) |
| `browser_screenshot` | PNG in den Workspace |
| `browser_detect` | Bot-Self-Check mit Score |
| `fs_list` / `fs_read` / `fs_write` / `fs_move` / `fs_search` | Dateien |
| `shell` | echte Shell im Workspace, Timeout + Output-Cap |
| `install` | npm / pip / apt / brew |
| `capabilities` | was ist installiert, was fehlt (mit Install-Hinweis) |
| `http_get` / `web_download` | statische Seiten, APIs, Downloads |
| `media` | Bilder, Video, Audio, PDF, DOCX, CSV/XLSX, OCR, zip |
| `contexts` | list / create / copy / open / close / state |
| `spawn_agent` | zweiter Agent parallel auf anderem Context |
| `skill_run` | aufgezeichnete Skills abspielen |
| `finish` | Run beenden mit Zusammenfassung |

23 Tools insgesamt, davon 11 Kern-Tools. Mehr Tools heißt bei billigen Modellen:
mehr Fehlgriffe — deshalb sind `media`, `browser_act` und `contexts` Dispatcher
geworden statt je Operation ein eigener Eintrag.

## Medien-Pipeline

Der Agent prüft zuerst (`capabilities`), was da ist, und schlägt sonst die
Installation vor. Fehlt ein CLI, kommt eine Meldung mit Befehl — kein Stacktrace.

### Bilder

| Op | braucht | Beispiel |
|---|---|---|
| `image_resize` | ImageMagick | `{op:"image_resize", input:"in.png", output:"out.png", width:800}` |
| `image_convert` | ImageMagick | png → webp mit `quality` |
| `image_crop` | ImageMagick | `width,height,x,y` |
| `image_rotate`, `image_compress` | ImageMagick | `degrees`, `quality` |
| `image_ocr` | tesseract | `lang:"deu+eng"` → Text |
| `probe` | ffprobe/identify | Metadaten |

### Video

| Op | Beispiel |
|---|---|
| `video_trim` | `{start:"00:01:10", duration:20}` (copy, ohne Reencode; `reencode:true` für exakte Schnitte) |
| `video_thumbnail` | `{at:"00:00:05", width:720}` |
| `video_gif` | `{start, duration, fps:12, width:480}` |
| `video_resize` / `video_compress` | `width`, `crf` (23 = gut, 30 = klein) |
| `video_audio` | Ton als mp3 herausziehen |

### Audio

`audio_convert`, `audio_trim`, `audio_normalize` (loudnorm −16 LUFS),
`audio_info`.

### Dokumente

| Op | braucht | Ergebnis |
|---|---|---|
| `pdf_text` | poppler `pdftotext` | Text mit Layout, Seitenzahl |
| `pdf_pages` | `pdftoppm` | Seiten als PNG/JPG (für Vision oder OCR) |
| `docx_text` | `python-docx` | Absätze + Tabellen |
| `md_to_docx` / `md_to_html` | pandoc | fertige Datei |
| `csv_to_json` | python | JSON-Array |
| `xlsx_to_csv` | `openpyxl` | CSV mit Sheet-Headern |
| `download` | yt-dlp | Video/Audio von einer URL |

Kombinationen, die gut funktionieren:

- **Scan-PDF → Text**: `pdf_pages` (dpi 200) → je Seite `image_ocr` → `fs_write` als `.md`
- **Meeting-Video → Zusammenfassung**: `video_audio` → lokales whisper
  (`pip install --user openai-whisper`, dann `shell`) → Text an Agent
- **Rechnung als Screenshot → Tabelle**: `browser_screenshot` → `image_ocr` →
  `csv_to_json`/`fs_write`

## Installation der CLIs

```bash
# macOS
brew install ffmpeg imagemagick pandoc poppler tesseract tesseract-lang yt-dlp

# Debian/Ubuntu
sudo apt-get install -y ffmpeg imagemagick pandoc poppler-utils \
     tesseract-ocr tesseract-ocr-deu yt-dlp zip

# Python-Extras (ohne sudo, in ~/.local)
pip install --user python-docx openpyxl python-pptx pillow pymupdf openai-whisper
```

Danach `npm run doctor` — zeigt Zeile für Zeile, was erkannt wurde.

Der Agent darf das selbst: `install`-Tool mit `manager:"pip"`,
`packages:"openpyxl"`. `apt` braucht passwortloses sudo (`sudo -n`), sonst
schlägt es fehl und der Agent sagt dir den Befehl.

## Shell: was geht und was nicht

- Arbeitsverzeichnis ist der Workspace; `cwd` kann relativ gesetzt werden.
- Timeout `BA_SHELL_TIMEOUT` (Default 120 s), Output auf 24 kB gekürzt
  (Kopf + Ende, Mitte markiert).
- Katastrophale Muster (`rm -rf /`, `mkfs`, `dd of=/dev/…`, Fork-Bomb) werden
  abgelehnt — alles andere läuft im Auto-Modus ohne Rückfrage.
- Kein PTY. Interaktive Tools (vim, top) hängen und laufen in den Timeout.
  `git`, `curl`, `ffmpeg`, `python3 script.py` funktionieren normal.

## Dateien aus dem Browser in den Workspace

Downloads landen im Chrome-Profil (managed) — für Dateien, die der Agent
weiterverarbeiten soll, ist `web_download` (direkte URL) oder der Upload in der
UI (`files`-Panel) der gerade Weg.
