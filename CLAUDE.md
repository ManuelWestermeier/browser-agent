# CLAUDE.md — Projektanleitung für Claude Code

Diese Datei ist für dich, wenn du dieses Repo lokal ausprobierst, testest oder
änderst. Lies sie ganz, dann `README.md`, dann `TESTING.md` (der Testplan, den du
abarbeiten sollst).

## Was das ist

Ein lokaler Agent, der einen echten Browser **und** das Dateisystem bedient.
Node ≥ 20, **kein Build-Schritt, kein Bundler, kein Docker, keine Datenbank**.
Eine einzige Laufzeit-Dependency: `playwright-core` (steuert Chrome/Chromium,
bringt selbst keinen Browser mit).

```
npm install                     # einmalig (playwright-core, ~14 MB)
cp .env.example .env            # OPENROUTER_API_KEY=eintragen
npm start                       # http://localhost:8787
npm run doctor                  # was auf dieser Maschine geht / fehlt
npm test                        # 31 Smoke-Tests, kein Browser/Key nötig
```

Alles Zustandsbehaftete liegt in `~/.browser-agent/` (per `BA_HOME` änderbar).
Für Tests **immer** ein Wegwerf-Home benutzen:

```bash
BA_HOME=/tmp/ba-test PORT=8899 node server/index.js
```

## Landkarte

| Datei | Verantwortung |
|---|---|
| `server/index.js` | HTTP-Routing, SSE, statisches UI, Extension-Bridge |
| `server/agent.js` | Agent-Loop: Prompt-Bau, Tool-Ausführung, Auto-Observation, Budgets, History-Pruning |
| `server/browser.js` | Contexts (managed = eigenes Profil, attach = CDP), Snapshots (`data-ba-ref`), storageState, `NullDriver` |
| `server/stealth.js` | Launch-Flags, Init-Script, humanoide Eingabe, In-Page-Bot-Selfcheck |
| `server/teach.js` | Recorder → Skill-Compiler → Replay, `ExtensionDriver`, `ExtensionHub` |
| `server/llm.js` | OpenRouter-Client, Modellkatalog + Preisfilter, DEMO-Backend |
| `server/tools/*` | 23 Tools; `media`/`browser_act`/`contexts` sind Dispatcher |
| `server/media.js` | ffmpeg / ImageMagick / pandoc / poppler / tesseract / yt-dlp |
| `server/exec.js` | Prozess-Ausführung, Timeouts, Capability-Probe |
| `ui/*` | Die komplette Oberfläche: `index.html`, `app.css`, `app.js` (vanilla, kein Framework) |
| `extension/*` | Chrome MV3: Recorder, Command-Executor, Prompt-Feld |
| `test/smoke.mjs` | Der Test, der grün bleiben muss |

## Regeln für Änderungen

1. **Keine neuen Dependencies.** Wenn es mit `node:*` geht, damit machen.
   Ausnahme: ein sehr guter Grund, und dann im PR-Text erklären.
2. **Kein Build-Schritt, kein Framework, kein CSS-Framework.** `ui/app.js` ist
   absichtlich lesbares Vanilla-JS mit Template-Strings und
   `addEventListener` pro Render.
3. **UI-Stil ist Vertrag:** einfarbig, alles eckig (`border-radius: 0`), 1px-Linien,
   Monospace für Daten, drei feste Panels (`--rail` / `1fr` / `--side`),
   höchstens drei globale Buttons. Keine Schatten, keine Animationen, keine Icons.
4. **Deutsch in der UI, Englisch im Code** (Bezeichner, Kommentare, Commit-Messages).
5. **Tools klein halten.** 23 Tools sind die Obergrenze; neue Fähigkeiten wenn
   möglich als Aktion in `browser_act`, `media` oder `contexts` ergänzen.
6. **Jedes Tool liest/schreibt nur im Workspace** (`resolveInside`). Nie `fs` mit
   ungeprüftem Agenten-Pfad.
7. **Fehler ehrlich melden.** Fehlt ein CLI, kommt eine Meldung mit
   Install-Hinweis (`installHint`), kein Stacktrace und kein Fake-Erfolg.
8. **`npm test` muss grün bleiben.** Neue Fähigkeit → neuer Testfall in
   `test/smoke.mjs` (ohne Browser/Key lauffähig).
9. **Nichts committen** aus `~/.browser-agent/` (Cookies, Traces) oder `.env`.

## Was du lokal prüfen kannst und was nicht

- Ohne Chrome und ohne Key: alles außer echten Browser-Aktionen und echten
  Modellaufrufen (DEMO-Modus). Der Run endet dann mit einer klaren Meldung —
  das ist **korrekt**, kein Bug.
- Mit Chrome (`CHROME_PATH` oder `BA_BROWSER=attach`): Browser-Tools,
  Snapshots, Kopieren von Contexts, Teach-Recording, Screenshots.
- Mit `OPENROUTER_API_KEY`: echte Agenten-Läufe, Kosten, Budget-Stopps.
- Die Extension muss in Chrome **manuell** geladen werden
  (`chrome://extensions` → Developer mode → Load unpacked → `extension/`);
  ohne sie bleiben `Alt+Shift+A`/`Alt+Shift+R` wirkungslos.

## Bekannte Grenzen — bitte nicht als Bug melden

| Beobachtung | Warum |
|---|---|
| `browser_eval` scheitert bei extension-Contexts | CSP der Seite / MV3-CSP verbietet `eval`; bewusst nur Fehlermeldung |
| Kein Screenshot bei extension-Contexts | `tabs.captureVisibleTab` bräuchte Extra-Berechtigung |
| `browser_detect` zeigt `cdp: info` / Score < 100 | CDP-Spuren sind mit Init-Scripts nicht vollständig zu heilen (`docs/STEALTH.md`) |
| Preise im Panel sind „bundled" | ohne Netz/OpenRouter-Zugriff; `POST /api/models/refresh` holt echte |
| `attach`-Contexts verlieren Cookies beim Browser-Neustart | sie leben im RAM des fremden Browsers; Export/`copy` nutzen |
| Profilordner-Copy überträgt keine Cookies | Chrome verschlüsselt sie pro Maschine; Transport ist `storageState` |
| Ein Lauf endet nach `BA_MAX_STEPS` „stopped" | Budget-Schutz, kein Absturz |

## Definition of Done für einen Fix

- `npm test` grün (31 Tests, keine Skips)
- `npm run doctor` zeigt keine neuen FAILs, die nicht schon vorher da waren
- Betroffener Pfad einmal **manuell** durchgespielt (Befehl im PR-Text nennen)
- Doku aktualisiert, wenn sich Verhalten oder Konfiguration ändert
  (`README.md`, `docs/*`), inklusive Grenzen
