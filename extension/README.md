# browser-agent bridge (Chrome MV3)

Verbindet deinen eigenen Browser mit dem lokalen `browser-agent`.

## Installation

1. `npm start` im Repo (Server läuft auf `http://127.0.0.1:8787`).
2. `chrome://extensions` → **Developer mode** an → **Load unpacked** →
   diesen Ordner (`browser-agent/extension`) wählen.
3. Tab auf einer beliebigen Seite öffnen.

## Bedienung

| Taste | Wirkung |
|---|---|
| `Alt+Shift+A` | Prompt-Feld unten einblenden (Anweisung + Enter) |
| `Alt+Shift+R` | Teach-Recording starten/stoppen |
| `Esc` | Prompt-Feld schließen |

Das Prompt-Feld schickt deine Anweisung an `POST /api/ext/instruct`. Der Agent
läuft dann auf **diesem Tab**: der Service Worker long-pollt
`/api/ext/poll`, bekommt Befehle (`snapshot`, `click`, `fill`, …) und lässt sie
vom Content Script ausführen.

Beim Recording gehen Klicks und Eingaben als Events an `/api/ext/events` und
landen im `teach`-Panel der UI. Passwortfelder werden als `{{env:…}}`-Platzhalter
gespeichert.

## Einstellungen

```js
// in der Service-Worker-Konsole der Extension
chrome.storage.local.set({ server: 'http://127.0.0.1:8787', token: '' });
```

`token` muss gesetzt werden, wenn der Server mit `BA_TOKEN` läuft.

## Berechtigungen — warum

| Permission | Grund |
|---|---|
| `host_permissions: <all_urls>` | Klicks/Eingaben auf der Seite ausführen, DOM lesen |
| `host_permissions: localhost` | mit dem lokalen Server sprechen |
| `storage` | Server-URL, Token, Recording-Flag |
| `tabs` | aktiven Tab finden, Befehle dorthin schicken |
| `scripting` | für spätere Injektion in Frames/MAIN-World |

Es wird nichts an Dritte gesendet. Der einzige Netzwerkpartner ist
`127.0.0.1:8787` (plus die Seiten, auf denen du die Extension benutzt).

## Grenzen

- Kein `eval` in der Seite (CSP) → `browser_eval` meldet das ehrlich.
- Keine Screenshots des Tabs (`tabs.captureVisibleTab` bräuchte eine weitere
  Berechtigung und zeigt ggf. andere Tabs).
- Kein Datei-Upload.
- Der Service Worker schläft nach ~30 s Inaktivität ein; der Long-Poll weckt ihn
  beim nächsten Bedarf. Ein Befehl kann deshalb bis zu 2 s brauchen.
