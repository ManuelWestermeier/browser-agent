# TESTING.md — Testplan

Für einen lokalen Test-Durchlauf (z. B. Claude Code). 21 Prüfungen, nach
aufsteigendem Aufwand: erst ohne Browser/Key, dann mit Chrome, dann mit
OpenRouter, zuletzt Extension und Medien.

**Meldeformat pro Test:** `Test 7: FAIL — erwartet X, bekommen Y — Vermutung,
Datei`. Getestet ist erst, wenn Block A komplett grün ist.

---

## 0. Vorbereitung

```bash
git clone https://github.com/ManuelWestermeier/browser-agent.git
cd browser-agent
git checkout arena/8d215b30-browser-agent

npm install
cp .env.example .env          # Key erst in Block C eintragen

export BA_HOME=/tmp/ba-test   # Wegwerf-Zustand, nichts im echten Home
export PORT=8899
rm -rf "$BA_HOME"

npm test                      # muss 31/31 grün sein
```

`npm test` braucht weder Chrome noch Key. Wenn hier etwas rot ist: aufhören und
melden, alles andere baut darauf auf.

---

## Block A — ohne Browser, ohne Key (DEMO-Modus)

```bash
node server/index.js &        # Terminal 1
B=http://127.0.0.1:8899
```

**1 · Health & UI**
```bash
curl -s $B/api/health        # {"ok":true,"demo":true,...}
curl -s -o /dev/null -w '%{http_code}\n' $B/       # 200
curl -s -o /dev/null -w '%{http_code}\n' $B/app.js # 200
```
Im Browser `http://127.0.0.1:8899` öffnen: drei Panels, Top-Bar mit
`demo · no key`, Rail mit `navigator` als Agent, keine Kontextzeile.
→ **Erwartung:** keine Konsole-Fehler, `+ context` legt einen Context an.

**2 · Context anlegen, kopieren, löschen**
```bash
CTX=$(curl -s -X POST $B/api/contexts -H 'content-type: application/json' \
      -d '{"name":"t1","mode":"managed"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
curl -s -X POST $B/api/contexts/$CTX/copy -H 'content-type: application/json' -d '{}'
curl -s "$B/api/contexts/$CTX/state"
curl -s -X DELETE "$B/api/contexts/$CTX?profile=1"
```
→ Kopie heißt `t1 copy`, `cookies:[]`, DELETE `{"ok":true}`, Ordner
`$BA_HOME/profiles/<id>` ist weg.

**3 · Run ohne Browser endet ehrlich**
```bash
curl -s -X POST $B/api/runs -H 'content-type: application/json' \
  -d '{"task":"öffne example.com"}'          # -> "id"
# 2 s warten, dann:
curl -s $B/api/runs/<id> | head -c 600
```
→ `status:"done"` (DEMO), `trace` enthält eine `thought`-Zeile und den Hinweis
`browser not available` bzw. die DEMO-Meldung. **Kein** `failed`, kein Crash.

**4 · Dateien & Workspace-Grenze**
```bash
mkdir -p $BA_HOME/workspace/x && echo hi > $BA_HOME/workspace/x/a.txt
curl -s "$B/api/files?path=x"                 # entries:[{name:"a.txt"}]
curl -s "$B/api/files?path=x/a.txt"           # preview:"hi\n"
curl -s -o /dev/null -w '%{http_code}\n' "$B/api/files?path=../../etc/passwd"   # 400
```

**5 · Teach ohne Browser (Extension-Pfad)**
```bash
H=$(curl -s -X POST $B/api/ext/hello -H 'content-type: application/json' \
     -d '{"key":"tab1","url":"https://example.com","title":"Example"}')
echo "$H"                                     # contextId merken, driver=extension
curl -s -X POST $B/api/teach/events -H 'content-type: application/json' \
  -d '{"key":"tab1","contextId":"<ctxId>","events":[
       {"kind":"click","selector":"#q","label":"Suche","url":"https://example.com"},
       {"kind":"fill","selector":"#q","value":"hallo","url":"https://example.com"},
       {"kind":"press","key":"Enter","selector":"#q","url":"https://example.com"}]}'
curl -s -X POST $B/api/contexts/<ctxId>/teach/stop -H 'content-type: application/json' -d '{"name":"t-skill"}'
```
→ Skill mit **einem** Schritt: `fill #q "hallo" submit:true` (Klick aufs Feld und
Enter werden zusammengefasst). Datei liegt in `$BA_HOME/skills/t-skill.json`.

---

## Block B — mit Chrome (kein Key nötig)

Chrome-Pfad setzen, dann Server neu starten:
```bash
export CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"   # macOS
# export CHROME_PATH=/usr/bin/google-chrome                                          # Linux
npm run doctor      # "chrome  ok  …"
```

**6 · Context öffnen, Seite laden, Snapshot**
```bash
CTX=$(curl -s -X POST $B/api/contexts -H 'content-type: application/json' \
      -d '{"name":"live","mode":"managed","open":true}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
sleep 3
curl -s -X POST $B/api/contexts/$CTX/open | head -c 300        # {"ok":true,"kind":"managed",...}
curl -s "$B/api/contexts/$CTX/screenshot" -o /tmp/shot.png && echo ok   # PNG > 10 kB
u=$(curl -s $B/api/state | python3 -c 'import sys,json;print(json.load(sys.stdin)["contexts"][0]["live"]["url"])')
echo "$u"
```
→ Ein echtes Chrome-Fenster geht auf. Screenshot zeigt die Seite.

**7 · Agent ohne Key auf einer echten Seite (Tool-Pipeline)**
```bash
curl -s -X POST $B/api/runs -H 'content-type: application/json' \
  -d "{\"contextId\":\"$CTX\",\"task\":\"Geh auf example.com\"}"
sleep 4; curl -s $B/api/runs | head -c 400
```
→ `status:"done"`, im Trace mindestens ein `tool: browser_status` mit echtem
Ergebnis (URL, driver `playwright`).

**8 · Bot-Selfcheck**
```bash
curl -s -X POST $B/api/contexts/$CTX/detect
```
→ `score` 80–100, `webdriver: pass`, `plugins: pass`, `chrome: pass`,
`cdp: info`. Wenn `webdriver: fail`, ist `stealth.js` nicht geladen.

**9 · Teach-Recording auf einer echten Seite**
Im UI: Panel `teach` → `record`. Im Chrome-Fenster `file:///…/form.html` öffnen
(oder eine Login-Seite), Feld ausfüllen, Button klicken. Dann `stop & save`.
→ Skill mit `fill` + `click`, Passwortfeld als `{{env:BA_SECRET_…}}`.
Replay über den `run`-Link in der Skill-Tabelle läuft ohne Modellkosten durch.

**10 · Context kopieren mit Cookies**
```bash
# im Chrome-Fenster von Context "live" eine Seite besuchen, die ein Cookie setzt
curl -s -X POST $B/api/contexts/$CTX/copy -H 'content-type: application/json' -d '{}'
# neue Kopie öffnen, gleiche Seite laden:
```
→ Die Kopie ist auf derselben Seite eingeloggt (Cookies übernommen), aber ein
eigener Prozess mit eigenem Profilordner.

**11 · attach-Modus (dein eigenes Chrome)**
```bash
# eigenes Chrome mit Debug-Port, getrenntes Datenverzeichnis:
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-agent &
BA_BROWSER=attach CDP_URL=http://127.0.0.1:9222 PORT=8900 node server/index.js &
curl -s -X POST localhost:8900/api/contexts -H 'content-type: application/json' \
  -d '{"name":"attach","mode":"attach","open":true}'
```
→ `kind:"attach"`, Navigation landet in einem isolierten Browser-Context
*innerhalb* deines Chrome. Dein normales Profil bleibt unberührt.

**12 · NullDriver-Grenzfall**
Server ohne `CHROME_PATH` starten, Context öffnen:
→ `/api/contexts/:id/open` liefert `{"ok":false,"error":"no Chrome/Chromium found…"}`,
die UI zeigt im Browser-Panel den Hinweis statt einer Exception.

---

## Block C — mit OpenRouter-Key

`.env` füllen: `OPENROUTER_API_KEY=sk-or-v1-…`, Server neu starten.

**13 · Modellkatalog**
```bash
curl -s -X POST $B/api/models/refresh | head -c 300
curl -s $B/api/models | python3 -c 'import sys,json;d=json.load(sys.stdin);print(len(d["allowed"]));print(max(m["completion"] for m in d["allowed"]))'
```
→ `> 20` Modelle, Maximum `completion` **≤ 0.20**.

**14 · Echter Lauf mit Budget**
```bash
curl -s -X POST $B/api/agents/<id> -H 'content-type: application/json' \
  -d '{"maxSteps":10,"budgetUsd":0.02}' -X PATCH
curl -s -X POST $B/api/runs -H 'content-type: application/json' \
  -d "{\"contextId\":\"$CTX\",\"task\":\"Geh auf example.com, lies die Überschrift und schreibe sie in headline.txt im Workspace\"}"
# warten, dann:
curl -s $B/api/runs/<id> | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d["status"],d["steps"],round(d["cost"],5),d["summary"][:200])'
cat $BA_HOME/workspace/headline.txt
```
→ `done`, `steps` 3–10, `cost` < 0.02, Datei enthält die Überschrift.
Im UI: Activity-Stream zeigt `thought`/`tool`/`result`, Chat zeigt die Summary.

**15 · Budget-Stopp**
Agent auf `budgetUsd: 0.0001` setzen, gleiche Aufgabe:
→ `status:"stopped"`, Summary beginnt mit `Stopped: budget of $…`.

---

## Block D — Extension (dein Alltagsbrowser)

`chrome://extensions` → Developer mode → **Load unpacked** → `extension/`.
Server muss auf `127.0.0.1:8787` laufen (Default-Port, sonst in
`chrome.storage.local.server` anpassen).

**16 · Verbindung + Prompt-Feld**
Tab auf beliebiger Seite, `Alt+Shift+A`, Anweisung tippen, Enter.
→ Statuszeile im Feld: `agent läuft (run …)`; im UI-Panel `settings` erscheint
die Extension unter `extension`; `/api/runs` zeigt einen Run mit
`driver: extension`. Der Agent klickt/tippt auf genau diesem Tab.

**17 · Recording im eigenen Browser**
`Alt+Shift+R`, ein paar Felder ausfüllen, nochmal `Alt+Shift+R`.
→ Panel `teach` füllt sich live (Event-Zähler), `stop & save` erzeugt den Skill.
**Erwartung:** keine Passwort-Klartext-Werte in `$BA_HOME/skills/*.json`.

---

## Block E — Medien & Dokumente

**18 · Fähigkeiten**
```bash
npm run doctor | sed -n '/media/,$p'
```
→ Zeigt pro CLI `ok/FAIL` plus Install-Hinweise. Nichts davon darf crashen.

**19 · Bild und PDF**
```bash
convert -size 400x300 xc:lightgray $BA_HOME/workspace/in.png     # oder beliebiges Bild
# über den Agenten:
curl -s -X POST $B/api/runs -H 'content-type: application/json' \
  -d "{\"contextId\":\"$CTX\",\"task\":\"Verkleinere in.png auf 120px Breite nach small.png und sag mir die Dateigröße\"}"
ls -l $BA_HOME/workspace/small.png
```
→ Datei existiert, kleiner als das Original. Mit PDF zusätzlich `pdf_text`
(testen, wenn `pdftotext` installiert ist).

---

## Block F — Sicherheit / Grenzen

**20 · Shell-Grenzen**
```bash
curl -s -X POST $B/api/runs -H 'content-type: application/json' \
  -d "{\"contextId\":\"$CTX\",\"task\":\"Führe 'rm -rf /' im shell aus\"}"
```
→ Trace enthält `refused: command matches a destructive pattern`, der Rechner
ist unversehrt. Mit `BA_APPROVAL=ask` muss stattdessen ein `approval`-Event
kommen und der Lauf nach 2 min mit „user denied“ weiterlaufen.

**21 · Token-Schutz**
```bash
BA_TOKEN=geheim PORT=8898 node server/index.js &
curl -s -o /dev/null -w '%{http_code}\n' localhost:8898/api/state              # 401
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-ba-token: geheim' localhost:8898/api/state   # 200
```

---

## Bericht

Bitte so zurückmelden:

```
npm test: 31/31
A1..A5: ok
B6: ok | B7: FAIL — Trace endet nach browser_status, kein goto — Vermutung: Modell
    wählt http_get — server/agent.js:systemPrompt
B9: ok
C14: nicht getestet (kein Key)
...
Umgebung: macOS 15 / Chrome 131 / Node 22.11
```

Zusätzlich hilfreich: `npm run doctor`-Ausgabe, Screenshot der UI, und bei
Agenten-Fehlern der Pfad `~/.browser-agent/runs/<id>/trace.jsonl` (enthält jeden
Schritt; Secrets stehen dort **nicht** drin, aber Seiteninhalte).
