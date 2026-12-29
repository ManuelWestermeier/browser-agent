# Wissensquellen

Kuratiert, keine Linkliste. Jeweils: was dort steht, was man daraus für dieses
Projekt mitnimmt.

## Browser-Automation

- **Playwright — API-Doku** · https://playwright.dev/docs/api/class-browser
  `newContext`, `storageState`, `addInitScript`, `connectOverCDP`. Das sind die
  vier APIs, auf denen `server/browser.js` komplett aufbaut.
- **Playwright — Browser Contexts** · https://playwright.dev/docs/browser-contexts
  Warum Cookies pro Context isoliert sind und was `storageState` genau enthält
  (cookies + localStorage pro Origin, keine IndexedDB).
- **Chrome DevTools Protocol** · https://chromedevtools.github.io/devtools-protocol/
  `Target.createBrowserContext` (der Mechanismus hinter attach-Contexts) und
  `Runtime.enable` (die Quelle der meisten Bot-Tells).
- **Chrome — „User Data Directory"** · `chrome --help` / chromium docs
  Warum `--remote-debugging-port` nur mit eigenem `--user-data-dir` sauber ist.

## Fingerprinting / Detektion

- **CreepJS** · https://abrahamjuliot.github.io/creepjs/
  Der ehrlichste Fingerprint-Test, den es frei gibt. Zeigt auch, welche
  Entropie-Quellen man nicht patchen kann.
- **BrowserLeaks** · https://browserleaks.com/
  Canvas, WebGL, Fonts, TLS/JA3 — einzeln nachschauen, was der eigene Context
  abstrahlt.
- **`navigator.webdriver` und der Rest** · MDN
  https://developer.mozilla.org/en-US/docs/Web/API/Navigator/webdriver
  Die Prüfung, die 90 % der Seiten zuerst machen.
- **fingerprintjs / bot-detection-Sammlungen** (GitHub)
  Nicht als Dependency, sondern als Liste: was wird abgefragt? Genau das prüft
  `browser_detect`.

## Modelle & Kosten

- **OpenRouter — Models** · https://openrouter.ai/models
  Mit Filter „max price" und „tools" genau die Liste, die `npm run models` zieht.
- **OpenRouter — API-Referenz** · https://openrouter.ai/docs/api-reference/overview
  `tools`, `tool_choice`, `usage: {include: true}` (die Kostenanzeige).
- **OpenRouter — Provider Routing** · https://openrouter.ai/docs/features/provider-routing
  Wenn ein billiges Modell mal wieder 429 zurückgibt: `provider.order`,
  `allow_fallbacks`.
- **Function Calling** · https://platform.openai.com/docs/guides/function-calling
  Das JSON-Schema-Format, das `schemaFor()` erzeugt, ist kompatibel.

## Medien & Dokumente

- **FFmpeg** · https://ffmpeg.org/ffmpeg.html
  `-ss` **vor** `-i` (schnell, Keyframe) vs. danach (exakt). `-crf` 18–30 ist der
  Qualitätsregler. Genau das machen `video_trim` und `video_compress`.
- **ImageMagick** · https://imagemagick.org/Usage/
  `-resize 800x` (Höhe automatisch), `-strip` (Metadaten weg), `-quality` gilt
  für jpg/webp. Grundlage aller `image_*`-Ops.
- **Pandoc** · https://pandoc.org/MANUAL.html
  `--standalone` für vollständige HTML-Dateien; DOCX-Templates über `--reference-doc`.
- **Tesseract** · https://tesseract-ocr.github.io/tessdoc/
  `-l deu+eng`, `--psm 6` für Tabellen. Sprachpakete: `tesseract-ocr-deu`.
- **Poppler** · `pdftotext -layout` (Text mit Layout) und `pdftoppm -r 200`
  (Seiten als Bilder für OCR/Vision).
- **python-docx / openpyxl** · https://python-docx.readthedocs.io/ ·
  https://openpyxl.readthedocs.io/ — die zwei Module, die DOCX/XLSX wirklich
  lesbar machen.

## Agent-Design

- **ReAct** (Reason + Act, arXiv:2210.03629) — das Muster hinter dem Loop, hier
  bewusst auf „ein Tool pro Schritt" reduziert.
- **Anthropic — Building effective agents** · https://www.anthropic.com/research/building-effective-agents
  Der wichtigste Satz für dieses Projekt: nimm den einfachsten Loop, der
  funktioniert, keine Multi-Agenten-Choreografie.
- **OWASP LLM Top 10** · https://owasp.org/www-project-top-10-for-large-language-model-applications/
  Prompt Injection (LLM01) ist bei einem Agenten, der Webseiten liest, die
  relevante Gefahr. Gegenmaßnahmen in `docs/SECURITY.md`.

## Browser-Extensions

- **Chrome Extensions — MV3** · https://developer.chrome.com/docs/extensions/develop
  Service Worker, `chrome.scripting`, `host_permissions`, Long-Poll-Lebensdauer.
- **Content Scripts — isolierte Welt** · https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts
  Warum `eval` dort nicht geht (CSP) und warum `content.js` deshalb nur
  DOM-Operationen ausführt.

## Dieses Repo lesen

In dieser Reihenfolge, wenn du etwas ändern willst:

1. `server/agent.js` — der Loop. Alles andere ist Zulieferung.
2. `server/tools/index.js` + `tools/browser-tools.js` — was der Agent tun kann.
3. `server/browser.js` — wie ein Context lebendig wird.
4. `server/stealth.js` — warum der Browser nicht wie ein Bot aussieht.
5. `ui/app.js` — die gesamte Oberfläche, ~700 Zeilen, kein Framework.
