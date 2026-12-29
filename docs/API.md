# HTTP-API

Basis: `http://localhost:8787`. Alles JSON. Wenn `BA_TOKEN` gesetzt ist, muss
jeder `/api/*`-Request `x-ba-token: <token>` mitschicken (oder `?token=`).

## Zustand

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/health` | `{ok, demo}` |
| GET | `/api/state` | Contexts (+live), Agents, Runs, Skills, Caps, Config |
| GET | `/api/doctor` | sieben Checks mit Detail |
| GET | `/api/events` | SSE: `log`, `run`, `step`, `thought`, `tool`, `result`, `context`, `browser`, `teach`, `ext`, `approval` |

## Contexts

| Methode | Pfad | Body / Query |
|---|---|---|
| POST | `/api/contexts` | `{name, mode, locale, timezone, proxy, open}` |
| PATCH | `/api/contexts/:id` | beliebige Felder |
| DELETE | `/api/contexts/:id` | `?profile=1` löscht auch das Chrome-Profil |
| POST | `/api/contexts/:id/open` | startet/verbindet den Browser |
| POST | `/api/contexts/:id/close` | schließt ihn (Profil bleibt) |
| POST | `/api/contexts/:id/copy` | `{deep:true}` für Profilkopie |
| GET | `/api/contexts/:id/state` | Cookies + Origins (Übersicht) |
| GET | `/api/contexts/:id/export` | schreibt `contexts/<id>.json` |
| POST | `/api/contexts/import` | `{name, file}` oder `{name, state}` |
| GET | `/api/contexts/:id/screenshot` | PNG des Viewports |
| POST | `/api/contexts/:id/detect` | Bot-Self-Check mit Score |
| POST | `/api/contexts/:id/teach/start` | Recorder an |
| POST | `/api/contexts/:id/teach/stop` | Recorder aus → Skill |

## Agents

| Methode | Pfad | Body |
|---|---|---|
| GET | `/api/agents` | — |
| POST | `/api/agents` | `{name, model, system, tools, maxSteps, budgetUsd, approval, temperature}` |
| PATCH | `/api/agents/:id` | Teilmenge davon |
| DELETE | `/api/agents/:id` | — |

## Runs

| Methode | Pfad | Body |
|---|---|---|
| POST | `/api/runs` | `{agentId, contextId, task}` → Run-Record (läuft im Hintergrund) |
| GET | `/api/runs?limit=40` | Liste |
| GET | `/api/runs/:id` | inkl. `trace` (letzte 400 Einträge) |
| POST | `/api/runs/:id/abort` | Kill-Switch |
| POST | `/api/approvals/:id` | `{approve:true}` (nur bei `BA_APPROVAL=ask`) |

## Skills

| Methode | Pfad | Body |
|---|---|---|
| GET | `/api/skills` | — |
| POST | `/api/skills/:id/run` | `{contextId}` |
| DELETE | `/api/skills/:id` | — |

## Dateien (Workspace)

| Methode | Pfad | Hinweis |
|---|---|---|
| GET | `/api/files?path=.` | Ordner → `entries`, Datei → `preview`/`binary` |
| GET | `/api/files/raw?path=…` | Rohdaten (Bilder, PDFs, Video) |
| POST | `/api/files/upload?path=dir&name=file` | Body = Rohbytes |

## Modelle

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/models` | Katalog + `allowed` (unter Cap) |
| POST | `/api/models/refresh` | live von OpenRouter ziehen |

## Extension-Bridge

| Methode | Pfad | Body |
|---|---|---|
| POST | `/api/ext/hello` | `{key, url, title, tabId}` → `{contextId, recording}` |
| GET | `/api/ext/poll?key=&wait=20000` | Long-Poll, liefert `{command}` |
| POST | `/api/ext/result` | `{key, id, result, error}` |
| POST | `/api/ext/snapshot` | `{key, snapshot}` |
| POST | `/api/ext/events` | `{key, contextId, events[]}` (Recording) |
| POST | `/api/ext/instruct` | `{key, instruction}` → startet Run auf diesem Tab |
| POST | `/api/ext/actions` | `{key, actions:[{type,ref,text}]}` direkter Replay |

## Beispiel: kompletter Ablauf mit curl

```bash
B=http://localhost:8787
CTX=$(curl -s -X POST $B/api/contexts -H 'content-type: application/json' \
      -d '{"name":"demo","mode":"managed","open":true}' | jq -r .id)

RUN=$(curl -s -X POST $B/api/runs -H 'content-type: application/json' \
      -d "{\"contextId\":\"$CTX\",\"task\":\"Geh auf example.com und speichere die Überschrift in headline.txt\"}" | jq -r .id)

sleep 20
curl -s $B/api/runs/$RUN | jq '{status, steps, cost, summary}'
curl -s "$B/api/files?path=." | jq '.entries'
```

## SSE-Format

```
event: tool
data: {"runId":"run_ab12","step":3,"name":"browser_act","args":{"action":"click","ref":"12"},"at":"…"}
```

Ein `EventSource('/api/events')` reicht. Die UI macht genau das.
