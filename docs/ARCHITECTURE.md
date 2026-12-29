# Architektur

## Ein Satz

Ein Node-Prozess, der drei Dinge gleichzeitig ist: **Browser-Manager** (viele
isolierte Chrome-Contexts), **Agent-Runner** (LLM-Loop mit Werkzeugen) und
**Server** für eine UI ohne Build-Schritt.

## Module und Verantwortlichkeiten

```
                       ┌──────────────┐
  UI (Browser)  ⇄ SSE  │  index.js    │  HTTP, Routing, statisches UI
  Extension     ⇄ poll │              │  Auth (optional), CORS
                       └──────┬───────┘
                              │
        ┌─────────────────────┼──────────────────────┐
        ▼                     ▼                      ▼
   store.js              agent.js               browser.js
   Kontexte, Agents,     Loop, Budget,          Contexts, Profile,
   Runs, Skills,         Prompt-Bau,            Pages, Snapshot,
   Trace-JSONL           Auto-Observation       storageState, CDP
                              │                      │
                    ┌─────────┴─────────┐            │
                    ▼                   ▼            ▼
               tools/index.js      llm.js        stealth.js
               23 Tools            OpenRouter    Flags + Init-Script
                    │               Katalog       + Self-Check
        ┌───────────┼───────────┐
        ▼           ▼           ▼
     fs-tools   browser-tools  media.js → ffmpeg / magick / pandoc / …
                teach.js → Recorder, Skill-Compiler, Extension-Bridge
```

## Warum diese Entscheidungen

**Ein Tool-Loop, kein Planner.** Billige Modelle (7B–30B) planen schlecht, aber
sie können einen Schritt nach dem anderen. Deshalb: `browser_observe` liefert
einen kompakten Baum mit `[ref]`-IDs, `browser_act` handelt darauf, und das
Ergebnis enthält **automatisch** den neuen Seitenzustand (`OBSERVE_TOOLS` in
`agent.js`). Das spart pro Aktion einen kompletten Model-Roundtrip — bei einem
Modell für 0.18 $/Mio Token ist das der Unterschied zwischen 3 ct und 15 ct pro
Aufgabe.

**Snapshots statt HTML.** `snapshotInPage()` setzt `data-ba-ref`-Attribute auf
sichtbare interaktive Elemente und liefert Zeilen wie
`[12] button "Anmelden"`, plus 3.5 kB Seitentext. Kein DOM-Dump, keine
doppelten Elemente, keine unsichtbaren Overlays. Das ist der größte
Token-Sparhebel.

**Contexts sind Datensätze, nicht Objekte.** `store.json` beschreibt jeden
Context (Name, Modus, Profilpfad, Locale, Timezone, Proxy, State-Datei). Der
Browser-Prozess lebt daneben und ist austauschbar — dadurch überleben Contexts
einen Neustart, und ein Context kann als `storageState` in einen anderen Modus
umziehen.

**Zwei Driver, ein Interface.** `PlaywrightDriver` und `ExtensionDriver` (in
`teach.js`) implementieren `goto/snapshot/click/fill/press/scroll/...`. Die
Tools kennen nur das Interface. Wenn du deinen eigenen Browser steuerst, läuft
alles über eine Command-Queue statt über CDP — der Agent merkt keinen
Unterschied, außer bei `browser_eval` und Screenshots (dort gibt es eine
ehrliche Fehlermeldung).

**Kein Websocket.** SSE für Server→UI, Long-Poll für Server→Extension. Weniger
Bewegungsteile, funktioniert durch jeden Proxy, MV3-freundlich (Service Worker
darf jederzeit einschlafen, der Long-Poll weckt ihn wieder).

## Datenfluss eines Runs

1. `POST /api/runs {agentId, contextId, task}` → `Runtime.start()`
   legt einen Run an (`store.runs.create`, legt `runs/<id>/` an) und kehrt
   sofort zurück. Der Loop läuft im Hintergrund.
2. `Runtime.execute()` öffnet den Context (`browser.open`) — oder bekommt einen
   `NullDriver`, falls kein Chrome da ist, damit der Run nicht schon beim ersten
   Schritt stirbt.
3. Pro Schritt: History prunen (22k Token), `llm.chat()` mit Tool-Schemas,
   Antwort interpretieren:
   - `tool_calls` → Tool ausführen, Ergebnis + ggf. Auto-Observation als
     `role: tool` anhängen, Trace schreiben, SSE-Event.
   - kein Tool-Call → als Abschluss werten (`status: done`).
   - `finish()` → sofort beenden.
4. Budget-/Step-Grenzen brechen ab; `run.json` + `trace.jsonl` bleiben liegen.
5. Die UI bekommt alles über `/api/events` (SSE) und liest Zustand über
   `/api/state`.

## Persistenz

```
~/.browser-agent/
  store.json              Kontexte, Agents, Runs (max 500), Skills, Settings
  profiles/<id>/          Chrome-Profil pro managed Context (Cookies!)
  contexts/<id>.json      exportierter storageState
  runs/<id>/trace.jsonl   jeder Schritt, jede Tool-Antwort (gekürzt)
  runs/<id>/usage.jsonl   Token + Kosten pro Modellaufruf
  workspace/              der Arbeitsordner des Agenten (fs + shell)
  skills/*.json           Skills als Dateien
  models.json             zuletzt geladener Live-Katalog
```

`store.json` wird atomar geschrieben (tmp + rename), 120 ms debounced.
Traces werden angehängt, nicht neu geschrieben.

## Grenzen der Architektur

- Ein Node-Prozess, ein Port. Kein Multi-User, keine Queue über Prozesse
  hinweg. Für „viele Agents gleichzeitig" ist die Grenze der Chrome-RAM.
- Snapshot ist eine Momentaufnahme des sichtbaren Viewports (±600 px). Für
  Endlos-Listen muss gescrollt werden — das ist Absicht (Token).
- `browser_eval` führt beliebiges JS in der Seite aus. Das ist mächtig und
  gehört zu „richtiger Agent"; im Auto-Modus ohne Rückfrage.
