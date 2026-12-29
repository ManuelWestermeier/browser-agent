# browser-agent

Ein lokaler Agent, der im Browser **und** im Dateisystem arbeitet. Mehrere
isolierte Browser-Contexts (eigene Cookies, Logins, Fingerprints), mehrere
Agents parallel, billige OpenRouter-Modelle im Hintergrund, echter Shell- und
FS-Zugriff, Medien-Pipeline, Teach-Modus per Browser-Extension. UI: drei feste
Panels, 1px-Linien, keine Rundungen, drei Knöpfe.

```
┌─ browser-agent ──────────────────────────────────────────────────────────┐
│ contexts      │ browser │ chat │ teach │ files │ settings │   activity    │
│ ● shop        │ ─────────────────────────────────────────  │ 12:04 run …   │
│ ● banking     │  https://…                     open copy …  │ 12:04 tool …  │
│ ● research    │  [ viewport / screenshot ]                  │ 12:05 result  │
│ agents        │                                             │               │
│ navigator     │                                             │               │
│ researcher    │ ─────────────────────────────────────────  │               │
│               │ agent ▸ shop   Aufgabe beschreiben …  [run] │               │
└─────────────────────────────────────────────────────────────────────────┘
```

## Quickstart

```bash
npm install                       # nur playwright-core
cp .env.example .env              # OPENROUTER_API_KEY eintragen
npm start                         # http://localhost:8787
```

Chrome/Chromium muss installiert sein (wird gesucht; sonst `CHROME_PATH` setzen).
Ohne Key läuft alles in **DEMO** — Kontexte, Teach, Files und Tool-Traces
funktionieren, es wird nur kein Modell aufgerufen.

**Kein Docker, kein Container, kein Build.** Ein Node-Prozess, ein Port, eine
Dependency (`playwright-core`). Start = `npm start`, Stop = `Ctrl+C`.

```bash
npm run doctor                    # was auf dieser Maschine geht, und was fehlt
npm run models                    # echte Preise von OpenRouter ziehen, <= Cap filtern
npm test                          # Smoke-Tests (startet einen Server auf freiem Port)
```

## Die drei Modi, die es zu verstehen gibt

| | was passiert | wann |
|---|---|---|
| **managed Context** | eigener Chrome-Prozess mit eigenem Profilordner pro Context (`~/.browser-agent/profiles/…`) | Standard. Maximale Isolation, echtes Cookie-Jar pro Context. |
| **attach Context** | dein bereits laufendes Chrome via CDP (`--remote-debugging-port=9222`); Contexts werden als eigene Browser-Contexts darin erzeugt | wenn du in „deinem" Browser arbeiten willst, ohne dein Profil anzufassen |
| **extension Context** | dein Tab, gesteuert über die Extension (Command-Queue) | Teach-Modus im Alltagsbrowser, Formulare füllen per Hotkey |

Copy/Export/Import arbeitet über `storageState` (Cookies + localStorage), also
portabel zwischen allen drei Modi: `POST /api/contexts/:id/copy`.

## Modelle: unter 20 ct / Mio Output

Der Runner filtert die Modellliste hart auf `completion <= BA_MAX_OUT_PRICE`
(Default `0.20`) und bevorzugt Modelle, die Tool-Calls zuverlässig können —
ein 4B-Modell, das keine Tool-Calls hinbekommt, ist teurer als ein 24B-Modell.
Details, Preise und Auswahlhilfe: [docs/MODELS.md](docs/MODELS.md).

## Was der Agent kann

- **Browser**: navigieren, beobachten (kompakter Ref-Baum statt HTML), klicken,
  tippen, scrollen, Tabs, Screenshots, JS-Eval, Bot-Self-Check.
- **Filesystem**: lesen, schreiben, suchen, verschieben, Ordner anlegen — alles
  im Workspace (`~/.browser-agent/workspace`), Pfade können nicht ausbrechen.
- **Shell**: echte Kommandos, Timeouts, Output-Cap; Pakete installieren
  (`npm`, `pip`, `apt`, `brew`) über das `install`-Tool.
- **Medien/Dokumente**: Bilder (resize, crop, convert, compress, OCR), Video
  (trim, thumbnail, gif, resize, compress, audio extrahieren), Audio (convert,
  trim, normalisieren), PDF (Text, Seiten als Bilder), DOCX, CSV/XLSX,
  Markdown→DOCX/HTML, Downloads via yt-dlp. Fehlt ein CLI, sagt der Agent
  welches und wie man es installiert: [docs/TOOLS.md](docs/TOOLS.md).
- **Teach-Modus**: du klickst selbst, der Recorder schreibt daraus einen
  replaybaren Skill; Passwortfelder werden zu `{{env:…}}`-Platzhaltern.
- **Parallel**: `spawn_agent` startet einen zweiten Agenten auf einem anderen
  Context; jeder Context hat eine eigene Kommando-Queue.

## UI

Drei Spalten, keine Modals, keine Menüs. Alles per Tastatur:

| Taste | Wirkung |
|---|---|
| `⌘K` / `Ctrl+K` | Kommandozeile fokussieren |
| `⌘↵` | Aufgabe starten |
| `Esc` | Eingabe leeren / Run stoppen |
| `1`…`5` | Panel wechseln |
| `n` | neuer Context |
| `j` / `k` | Context wechseln |

Buttons: `+ context`, `run`, `stop`. Das war's.

## Extension (Teach + eigener Browser)

```
chrome://extensions → Developer mode → Load unpacked → <repo>/extension
```

- `Alt+Shift+A` öffnet das Prompt-Feld im aktuellen Tab: Anweisung tippen,
  Enter — der Agent arbeitet auf genau diesem Tab (Klicks, Formulare, Navigation).
- `Alt+Shift+R` startet/stoppt Recording. Aufgezeichnete Events landen als
  Skill im Panel *teach*.
- Server-Adresse in `chrome.storage.local` (`server`, Default
  `http://127.0.0.1:8787`).

Details + Skill-Format: [docs/TEACH.md](docs/TEACH.md).

## Auto-Modus und Grenzen (ehrlich)

- `BA_APPROVAL=auto` ist Default: jeder Tool-Call läuft ohne Rückfrage. Das ist
  mächtig — Shell und Dateien sind echt. `BA_TOKEN` setzen, wenn der Port nicht
  nur auf localhost hören soll (`docs/SECURITY.md`).
- Pro Run: `BA_MAX_STEPS` Schritte und `BA_RUN_BUDGET` USD (aus Token-Verbrauch
  geschätzt). Beides pro Agent überschreibbar.
- Anti-Bot: es werden die üblichen Automations-Spuren entfernt und Fingerprints
  pro Context konsistent gehalten. `browser_detect` zeigt, was ein Detektor
  sieht. **Kein** Versprechen, dass Cloudflare/DataDome dich nicht erkennen —
  Details und was trotzdem leakt: [docs/STEALTH.md](docs/STEALTH.md).

## Struktur

```
server/
  index.js      HTTP + SSE + statisches UI
  agent.js      Agent-Loop (observe → act → observe, Budgets, Auto-Observation)
  browser.js    Contexts, Profile, CDP, storageState, Snapshot-Format
  stealth.js    Launch-Flags, Init-Script, Self-Check, humanoide Eingabe
  teach.js      Recorder, Skill-Compiler, Replay, Extension-Bridge
  llm.js        OpenRouter-Client, Modell-Katalog, Kosten
  media.js      ffmpeg/ImageMagick/pandoc/poppler/tesseract-Wrapper
  tools/        Tool-Registry (23 Tools, flach gehalten für billige Modelle)
ui/             index.html, app.css, app.js (kein Build)
extension/      MV3: Recorder, Command-Executor, Prompt-Feld
skills/         Skills als JSON (editierbar, versionierbar)
docs/           Architektur, Modelle, Contexts, Tools, Stealth, Teach, Security, API
```

## Docs

| Datei | Inhalt |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Datenfluss, Module, warum welche Entscheidung |
| [docs/CONTEXTS.md](docs/CONTEXTS.md) | Isolation, kopieren, exportieren, Cookie-Realität |
| [docs/MODELS.md](docs/MODELS.md) | Preise, Cap, Auswahl, Refresh |
| [docs/TOOLS.md](docs/TOOLS.md) | Medien-/Dokument-Pipeline + Installationsrezepte |
| [docs/STEALTH.md](docs/STEALTH.md) | was gepatcht wird, was leakt, was hilft |
| [docs/TEACH.md](docs/TEACH.md) | Teach-Modus, Skill-Format, Secrets |
| [docs/SECURITY.md](docs/SECURITY.md) | Auto-Modus, Sandbox, Token, Netzwerk |
| [docs/API.md](docs/API.md) | HTTP-Endpunkte für eigene Clients |
| [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md) | Wissensquellen, die wirklich weiterhelfen |
| [TESTING.md](TESTING.md) | 21 konkrete Prüfungen zum Abarbeiten (auch für Coding-Agenten) |
| [CLAUDE.md](CLAUDE.md) | Projektregeln, Landkarte und bekannte Grenzen — für Claude Code u. a. |
