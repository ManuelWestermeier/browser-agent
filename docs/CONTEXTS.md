# Contexts: Isolation, Kopieren, Umziehen

Ein **Context** ist eine Browser-Sitzung mit eigenem Cookie-Jar, eigenem
localStorage, eigenem Fingerprint und (im managed-Modus) eigenem Profilordner.
Logins in Context A sind in Context B unsichtbar.

## Modi

### managed (Default)

```json
POST /api/contexts { "name": "shop", "mode": "managed" }
```

- Chrome startet mit `--user-data-dir=~/.browser-agent/profiles/<id>`.
- Eigener Prozess, eigenes Cookie-Jar auf Platte, eigene Downloads.
- Überlebt Neustarts: Cookies sind im Profil, nicht im RAM.
- Vorteil: maximale Trennung, echtes persistentes Login.
- Nachteil: ein Chrome-Prozess pro Context (~200–400 MB).

### attach

```bash
# dein Chrome, separates Datenverzeichnis, Debug-Port offen
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-agent
```

```json
POST /api/contexts { "name": "work", "mode": "attach" }
```

- Verbindet sich per CDP (`chromium.connectOverCDP`), erzeugt darin **neue
  Browser-Contexts** (`Target.createBrowserContext`) — also isolierte
  Cookie-Jars *innerhalb* deines laufenden Browsers.
- Dein normales Profil bleibt unangetastet (eigenes `--user-data-dir`!).
- Vorteil: ein Browser, mehrere Sessions, sichtbar für dich.
- Nachteil: stirbt der Browser, sind die attach-Contexts weg (Cookies nur im
  RAM, solange nicht exportiert).

### extension

Entsteht automatisch, wenn sich die Extension meldet (`POST /api/ext/hello`).
Der Agent steuert den Tab über die Command-Queue der Extension, nicht über CDP.
Gut für „einmal schnell ein Formular ausfüllen", nicht für lange Navigationen.

## Kopieren

Drei Wege, gleiche Semantik: Cookies + localStorage werden übernommen, der
Fingerprint-Seed bleibt verwandt, die neue Sitzung ist eigenständig.

```bash
# UI: rail → context wählen → "copy"  (im browser-Panel)

curl -X POST localhost:8787/api/contexts/cx_123/copy      # flach: storageState
curl -X POST localhost:8787/api/contexts/cx_123/copy \
     -H 'content-type: application/json' -d '{"deep":true}'  # + Profilordner kopieren
```

- **flach** (Default): `storageState` (Cookies + localStorage je Origin) landet
  in `contexts/copy-<ts>.json` und wird beim ersten Öffnen des neuen Contexts
  eingespielt. Funktioniert auch, wenn der Quell-Context gerade zu ist.
- **deep**: zusätzlich der komplette Profilordner (IndexedDB, Service Worker,
  Cache). Nur bei managed Contexts und nur bei geschlossenem Quell-Context
  sinnvoll.

## Export / Import

```bash
curl localhost:8787/api/contexts/cx_123/export      # schreibt contexts/cx_123.json
curl localhost:8787/api/contexts/cx_123/state       # zeigt Cookies + Origins
curl -X POST localhost:8787/api/contexts/import \
  -H 'content-type: application/json' \
  -d '{"name":"von-laptop","file":"contexts/cx_123.json"}'
```

Der Export ist eine `storageState`-Datei: Cookie-Name, Domain, Pfad, Ablauf,
`httpOnly`, `secure`, `sameSite` — aber **kein** Passwort. Wer die Datei hat,
ist in der Sitzung drin; behandle sie wie einen Schlüssel.

## Cookie-Realität (was nicht portabel ist)

- Chrome verschlüsselt Cookie-Werte im Profil (OS-Keychain / DPAPI). Ein
  einfaches Kopieren der `Cookies`-SQLite-Datei auf eine andere Maschine
  funktioniert deshalb nicht zuverlässig. Deshalb ist `storageState` der
  Transportweg, nicht der Profilordner.
- `session`-Cookies ohne Ablaufdatum überleben kein Neuladen des Profils.
- Service-Worker-Caches und IndexedDB stecken nur im Profilordner (deep copy).
- Ein `sameSite=Strict`-Cookie kann beim Einspielen auf einer anderen Domain
  wirkungslos sein.

## Fingerprint pro Context

Jeder Context bekommt aus seiner ID einen deterministischen Seed
(`seedFor(id)`) für: `hardwareConcurrency`, `deviceMemory`, WebGL-Vendor/Renderer,
Sprachnoise. Damit sieht derselbe Context bei jedem Start gleich aus, und zwei
Contexts unterscheiden sich — was bei mehreren Accounts auf derselben Seite
wichtig ist.

Locale/Timezone/Viewport/Proxy sind pro Context konfigurierbar:

```bash
curl -X PATCH localhost:8787/api/contexts/cx_123 \
  -H 'content-type: application/json' \
  -d '{"locale":"de-DE","timezone":"Europe/Berlin","proxy":"127.0.0.1:8080"}'
```

## Aufräumen

```bash
curl -X POST localhost:8787/api/contexts/cx_123/close           # Browser zu, Profil bleibt
curl -X DELETE 'localhost:8787/api/contexts/cx_123?profile=1'   # Datensatz + Profil weg
```

`profile=1` löscht den Ordner inklusive Cookies. Ohne Flag bleibt das Profil
liegen und kann wiederverwendet werden.
