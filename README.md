# Chess.com Auto Player — Chrome Extension

MV3 extension. Reads the live board DOM on chess.com, runs stockfish in an offscreen
document, and plays moves either through chess.com's internal board API (page hook)
or via synthetic pointer-drag events as a fallback.

## Setup

1. Download a single-threaded (non-SharedArrayBuffer) stockfish build:
   https://github.com/lichess-org/stockfish.wasm/releases
   Rename the `.js` file to `stockfish.js` and keep its matching `.wasm` next to it,
   both inside `stockfish/`.
2. `chrome://extensions` → enable Developer mode → Load unpacked → select this folder.
3. Open a game on chess.com, click the extension icon, set color + skill level, Start.

## Files

- `manifest.json` — MV3 manifest
- `content.js` — board reader (DOM → FEN), move executor (hook + DOM fallback)
- `page_hook.js` — injected into page context, tries chess.com's internal `.game.move()` API
- `background.js` — service worker, routes FEN requests to the offscreen document
- `offscreen.js` — hosts the stockfish worker, speaks UCI
- `offscreen.html` — offscreen document shell
- `popup.html` / `popup.js` — on/off toggle, color, skill level, think-time range

## Known fragile points

- `square-XY` class regex and `vertical-move-list .node` turn counter depend on chess.com's
  current DOM — verify against the live board if moves stop registering after a site update.
- `page_hook.js`'s `el.game.move()` call assumes a property shape in chess.com's minified
  bundle; if it silently fails, the DOM pointer-event fallback in `content.js` still works.
