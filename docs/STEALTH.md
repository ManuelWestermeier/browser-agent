# Anti-Bot: was gepatcht wird, was trotzdem leakt

Ziel: der Browser soll wie ein normaler Chrome aussehen, den ein Mensch bedient.
Kein Versprechen, dass Cloudflare, DataDome oder PerimeterX dich nicht erkennen
— das wäre gelogen. Aber die Liste der offensichtlichen Automations-Spuren ist
lang, und die meisten davon sind billig zu entfernen.

## Launch-Flags

```
--disable-blink-features=AutomationControlled
--disable-features=IsolateOrigins,site-per-process,AutomationControlled
--no-default-browser-check --no-first-run --disable-infobars
--disable-backgrounding-occluded-windows --disable-renderer-backgrounding
--disable-ipc-flooding-protection --metrics-recording-only --no-service-autorun
--password-store=basic --use-mock-keychain --disable-session-crashed-bubble
--lang=de-DE
```

Zusätzlich werden Playwright-Defaults entfernt, die sofort auffallen:
`--enable-automation` (setzt `navigator.webdriver` und den Info-Balken),
`--disable-extensions`, `--disable-component-extensions-with-background-pages`.

`--user-data-dir` ist pro Context eigen (managed), `--headless` ist standardmäßig
**aus**: echtes Fenster, echter Compositor, echte GPU-Werte.

## Init-Script (`server/stealth.js`)

Läuft vor jedem Seiten-Skript in jedem Frame:

| Spur | Patch |
|---|---|
| `navigator.webdriver` | aus dem Prototype gelöscht, Getter liefert `undefined` |
| `window.chrome` | `runtime`, `app`, `csi`, `loadTimes` ergänzt (headless hat sie nicht) |
| `navigator.plugins` / `mimeTypes` | fünf PDF-Viewer-Plugins, nicht leer |
| `navigator.languages` | aus der Context-Locale (z. B. `de-DE, de, en-US, en`) |
| `navigator.permissions.query('notifications')` | liefert `prompt` statt `denied` |
| WebGL `UNMASKED_VENDOR/RENDERER` | plausibler Intel-ANGLE-String statt SwiftShader |
| `canPlayType` | mp3/mp4/avc1 → `probably` (headless sagt sonst `''`) |
| `hardwareConcurrency`, `deviceMemory` | aus dem Context-Seed, konsistent pro Context |
| `Function.prototype.toString` | gepatchte Funktionen melden `[native code]` |
| CDP-Stack-Probe | `Error.prepareStackTrace` neutralisiert, Getter-Trick läuft ins Leere |

Alle Werte werden pro Context **konsistent** gehalten (`seedFor(id)`), damit ein
Context nicht bei jedem Reload anders aussieht — inkonsistente Fingerprints sind
selbst ein Signal.

## Humanoides Verhalten

- `fill` tippt zeichenweise mit 22–52 ms Jitter (kurze Werte) bzw. `fill()`
  (lange Werte, weil 200 Zeichen à 30 ms sonst 6 s kosten).
- Klicks für Links/Buttons: erst `waitFor(visible)`, dann echter Maus-Klick;
  bei fehlender Box Fallback auf Center-Click.
- Scrollen per `mouse.wheel`, nicht per `scrollTo`.
- Nach Aktionen 200–400 ms Ruhe, bevor der nächste Snapshot kommt.

## Self-Check

`browser_detect` (oder der „detect"-Knopf im browser-Panel) führt im aktuellen
Tab dieselben Prüfungen aus, die Detektoren benutzen, und gibt einen Score:

```
webdriver            pass     undefined
plugins              pass     5 plugins
languages            pass     de-DE,de,en-US,en
chrome               pass     present
webgl                pass     Intel Inc. / ANGLE (Intel, Intel(R) UHD …)
ua                   pass     Mozilla/5.0 … Chrome/131 …
screen               pass     screen 1440x900, outer 1440x990
timezone             pass     Europe/Berlin
canvas               pass     dataURL length 24806
hardware             pass     10 cores / 8 GB
cdp                  info     getter fired (normal with devtools attached)
```

Score 100 heißt: die billigen Checks bestehen. Es heißt nicht „unsichtbar".

## Was weiterhin leakt (ehrlich)

1. **CDP ist messbar.** Wer `Runtime.enable` fährt, hinterlässt Spuren, die
   manche Detektoren (z. B. CreepJS, DataDome) auslesen. Ein Init-Script kann
   das nicht vollständig heilen — der Debugger ist schon dran, bevor dein
   Skript läuft. Wer das wirklich braucht, muss einen gepatchten Chromium
   (Playwright-Stealth-Fork, Camoufox, `undetected-chromedriver`-Äquivalente)
   einsetzen — bewusst nicht Teil dieses Projekts.
2. **Netzwerk-Fingerprint**: TLS/JA3, HTTP/2-Reihenfolge, IP-Reputation. Ein
   Residential-Proxy pro Context hilft mehr als jedes JS-Patch (`proxy`-Feld).
3. **Verhalten**: ein Agent, der in 300 ms 40 Felder füllt, ist auffällig. Die
   Delays helfen, aber sie sind kein Mensch.
4. **Persistenz**: ein Profil ohne Historie, ohne Erweiterungen, ohne Cache sieht
   „frisch" aus. Deshalb legt der managed-Modus echte Profilordner an, die
   wiederverwendet werden.

## Praxis-Reihenfolge, wenn eine Seite blockt

1. `browser_detect` → welcher Check fällt durch?
2. `browser_status` → bist du wirklich im richtigen Context (Login da?)?
3. `http_get` statt Browser: viele Inhalte brauchen kein JS.
4. Langsamer: `browser_act` mit `wait` zwischen Schritten, oder Teach-Skill mit
   echten menschlichen Pausen.
5. Anderer Einstiegspunkt: direkt zur Deep-Link-URL statt über die Startseite.
6. Proxy (`PATCH /api/contexts/:id {proxy:"host:port"}`) + anderer Context mit
   frischem Profil.
7. Wenn das alles nicht hilft: die Seite will keinen Bot. Das ist eine
   Entscheidung des Betreibers, nicht ein Bug hier — respektiere sie.
