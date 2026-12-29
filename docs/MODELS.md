# Modelle unter 20 ct / Mio Output-Token

## Der Cap

`BA_MAX_OUT_PRICE=0.20` (USD pro 1 Mio **Output**-Token). Alles, was darüber
liegt, wird aus der Auswahlliste gefiltert und vom Runner abgelehnt. Ein Agent,
dessen Modell über dem Cap liegt, wird beim Start automatisch auf das
leistungsfähigste Modell **innerhalb** des Caps umgestellt (`ensureModel` in
`llm.js`).

Beim Start wird der Katalog benutzt, der gerade da ist:

1. `~/.browser-agent/models.json` (echte Preise, von OpenRouter geladen)
2. `server/models.json` (gebündelter Fallback, ohne Gewähr)

```bash
npm run models                             # zieht live, schreibt models.json
curl -X POST localhost:8787/api/models/refresh   # dasselbe über die UI
```

Der Live-Katalog filtert zusätzlich auf `supported_parameters: tools` — Modelle
ohne Tool-Calling sind für diesen Agenten wertlos, egal wie billig.

**Preise ändern sich.** Die Tabelle unten ist eine Momentaufnahme
(Stand 2025-12) und bewusst konservativ; verlasse dich für Budgets auf den
Live-Katalog, nicht auf dieses Dokument.

## Gebündelter Fallback-Katalog

| Modell | in $/M | out $/M | Tools | Context | Rolle |
|---|---|---|---|---|---|
| `mistralai/mistral-nemo` | 0.02 | 0.04 | ja | 128k | Klassifizieren, Extrahieren, Skill-Zusammenfassungen |
| `meta-llama/llama-3.1-8b-instruct` | 0.02 | 0.05 | ja | 131k | sehr billig, einfache Ein-Schritt-Aufgaben |
| `qwen/qwen3-4b` | 0.03 | 0.10 | ja | 131k | Single-Tool-Turns |
| `amazon/nova-micro-v1` | 0.035 | 0.14 | ja | 128k | kurze, wörtliche Instruktionen |
| `cohere/command-r7b-12-2024` | 0.0375 | 0.15 | ja | 128k | strukturierte Ausgabe |
| `mistralai/mistral-small-3.2-24b-instruct` | 0.06 | **0.18** | ja | 128k | **Default** — billigstes Modell mit zuverlässigen Mehrschritt-Tool-Calls |
| `qwen/qwen3-30b-a3b-instruct-2507` | 0.048 | 0.19 | ja | 262k | MoE, 3B aktiv: schnell, langer Kontext für große Seiten |

### Warum Mistral Small 3.2 als Default

Bei Werkzeug-Agenten entscheidet nicht der Token-Preis, sondern **die Zahl der
Runden**. Ein 4B-Modell, das zweimal falsche `[ref]`s erfindet und einen
Retry braucht, kostet mehr als ein 24B-Modell, das beim ersten Versuch trifft.
Mistral Small 3.2 ist im Cap, kann Vision (Screenshots lesen) und hält
Tool-Calls über 20+ Schritte durch.

## Kostenrechnung (realistisch)

Eine typische Aufgabe „Login, Suche, drei Ergebnisse extrahieren, als JSON
speichern" sind ~12 Schritte mit je ~6–10k Prompt-Token (Snapshot) und ~150
Output-Token.

```
12 Schritte × 8k Prompt  =  96k in   → 96k/1e6 × 0.06  = $0.006
12 Schritte × 150 Output = 1.8k out  → 1.8k/1e6 × 0.18 = $0.0003
                                        zusammen ≈ $0.007
```

Also **unter einem Cent** pro Aufgabe. Die größten Hebel, wenn es teurer wird:
Snapshot-Größe (`maxElements`), Auto-Observation (ist eingebaut), History-Pruning
(22k Token) und `BA_MAX_STEPS`.

## Budgets

| Einstellung | Default | Wirkung |
|---|---|---|
| `BA_MAX_STEPS` | 24 | harter Schleifen-Stopp |
| `BA_RUN_BUDGET` | 0.05 USD | Stopp, sobald die geschätzten Kosten darüber liegen |
| `agent.maxSteps` / `agent.budgetUsd` | pro Agent | überschreibt die Defaults |

Kosten werden aus `usage` + Katalogpreisen berechnet und in
`runs/<id>/usage.jsonl` sowie im Run-Datensatz gespeichert. In DEMO-Modus
(kein Key) sind es 0.

## Modell pro Agent wählen

```bash
curl -X PATCH localhost:8787/api/agents/ag_123 \
  -H 'content-type: application/json' \
  -d '{"model":"qwen/qwen3-30b-a3b-instruct-2507","maxSteps":40,"budgetUsd":0.02}'
```

Sinnvolle Aufteilung:

- **navigator** — Mistral Small 3.2, 24 Schritte, 5 ct Budget
- **extractor** — Qwen3 30B (langer Kontext, große Tabellen), 10 Schritte
- **classifier/summarizer** — Mistral Nemo, 2 Schritte, 0.5 ct Budget

## Wenn ein Modell nicht spurt

Symptome und Gegenmittel:

| Symptom | Ursache | Gegenmittel |
|---|---|---|
| erfundene `[ref]`-IDs | Modell ignoriert Snapshot | stärkeres Modell, oder `agent.system` ergänzen: „Nur Refs aus dem letzten Snapshot verwenden." |
| antwortet ohne Tool-Call | Modell will „helfen" statt handeln | `system` verschärfen; Loop wertet eine Antwort ohne Tool-Call als Abschluss |
| Tool-Args kein valides JSON | kleines Modell | der Loop schickt einen Reparatur-Hinweis; meist reicht ein Retry |
| 400/429 von OpenRouter | Provider-Limit | Retry mit Backoff ist eingebaut (3 Versuche) |
| Endlosschleife auf derselben Seite | Snapshot ändert sich nicht | `BA_MAX_STEPS` niedriger, besseres Modell, oder Task konkreter formulieren |
