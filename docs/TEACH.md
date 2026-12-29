# Teach-Modus und Skills

Idee: du machst die Arbeit einmal selbst, der Agent kann sie danach wiederholen
— deterministisch, ohne Modellkosten.

## Ablauf (managed / attach Context)

1. Context öffnen, Seite laden.
2. Panel **teach** → `record` (oder Extension: `Alt+Shift+R`).
3. Du klickst, tippst, scrollst im Browserfenster wie immer.
4. `stop & save` → Skill liegt in `~/.browser-agent/skills/<name>.json` und im
   Panel.
5. Jeder Agent kann ihn abspielen: `skill_run` oder der `run`-Link in der Liste.

Aufgezeichnet wird: `click`, `fill` (600 ms nach dem letzten Tastendruck),
`select`, `press Enter`, `submit`, Navigation. Nicht: Mausbewegungen,
Scroll-Positionen, Hover-Zustände.

## Selektoren

Der Recorder wählt in dieser Reihenfolge:

1. `#id` (wenn nicht numerisch)
2. `[data-testid=…]`
3. `tag[name=…]`
4. `tag[aria-label=…]`
5. Pfad mit `:nth-of-type()` bis `body` (max. 7 Ebenen)

Das ist absichtlich konservativ: lieber ein stabiler ID-Selektor als ein
hässlicher Pfad. Wenn eine Seite instabile Klassen nutzt, ändere den Selektor
in der JSON-Datei — Skills sind einfache Dateien, dafür sind sie da.

## Skill-Format

```json
{
  "name": "rechnung-download",
  "host": "portal.example.com",
  "steps": [
    { "action": "goto",    "url": "https://portal.example.com/rechnungen" },
    { "action": "fill",    "selector": "#user", "value": "{{env:BA_SECRET_USER}}" },
    { "action": "fill",    "selector": "#pass", "value": "{{env:BA_SECRET_PASS}}", "submit": true },
    { "action": "click",   "selector": "[data-testid=month]", "label": "Dezember" },
    { "action": "wait",    "ms": 1500 },
    { "action": "extract", "selector": "table", "max": 4000 }
  ]
}
```

Unterstützte Aktionen: `goto`, `click`, `fill` (mit `submit`), `select`,
`press`, `wait`, `extract`.

## Secrets

Passwortfelder (`type=password`) werden **nie** im Klartext gespeichert. Der
Compiler schreibt stattdessen einen Platzhalter:

```json
{ "action": "fill", "selector": "#pass", "value": "{{env:BA_SECRET_PASSWORT}}", "sensitive": true }
```

Beim Abspielen wird `{{env:NAME}}` aus der Umgebung (`.env`) ersetzt. Fehlt die
Variable, bricht der Skill mit einer klaren Meldung ab:

```
set BA_SECRET_PASSWORT in .env to replay this skill (secret field #pass)
```

Das ist der einzige richtige Weg: Secrets gehören in die Umgebung, nicht in
eine JSON-Datei, die man vielleicht weitergibt.

## Im eigenen Browser (Extension)

1. `chrome://extensions` → Developer mode → **Load unpacked** →
   `browser-agent/extension`
2. Der Server muss laufen (`npm start`). Adresse und Token liegen in
   `chrome.storage.local` (`server`, `token`).
3. Tab öffnen → `Alt+Shift+R` → normal arbeiten → nochmal `Alt+Shift+R`.
   Die Events gehen über `POST /api/ext/events` an denselben Compiler.
4. `Alt+Shift+A` öffnet das Prompt-Feld: Anweisung tippen, Enter. Der Agent
   arbeitet **auf diesem Tab** — über eine Command-Queue, die der Service Worker
   long-pollt und der Content-Script ausführt.

Was die Extension kann: `snapshot`, `click`, `fill`, `select`, `focus`, `hover`,
`check`, `press`, `scroll`, `goto`, `back`, `forward`, `reload`, `extract`,
`waitFor`.

Was sie nicht kann (ehrlich): `browser_eval` (CSP der Seite verbietet `eval` im
MAIN-World, und im isolierten World verbietet es die Extension-CSP),
Screenshots des Tabs (dafür bräuchte es `tabs.captureVisibleTab` + zusätzliche
Berechtigung), Datei-Uploads.

## Skills versionieren

`skills/*.json` sind normale Dateien: ins Repo committen, zwischen Rechnern
kopieren, per `importSkillFiles()` beim Start einlesen. Der Store führt sie
zusätzlich in `store.json` (für die UI), die Datei ist die Quelle der Wahrheit
für Menschen.

## Grenzfälle

| Fall | Verhalten |
|---|---|
| Doppelklick-Events | dedupliziert (`click` mit gleichem Selektor direkt hintereinander) |
| Fill nach Klick auf dasselbe Feld | der Klick wird verworfen (Label-Fokus) |
| Enter nach Fill | wird zu `submit: true` am Fill-Schritt |
| Navigation mitten im Fill | Fill geht verloren, `goto`-Schritt entsteht |
| Shadow DOM / iframes | wird nicht aufgezeichnet (Selektoren brechen sonst) |
| Captcha | wird aufgezeichnet, aber nicht replaybar — bewusst |
