# Chess.com Auto Player — Chrome Extension

MV3 extension. Reads the live board DOM on chess.com, runs stockfish in an offscreen
document, and plays moves either through chess.com's internal board API (page hook)
or via synthetic pointer-drag events as a fallback.

## Setup

1. `chrome://extensions` → enable Developer mode → Load unpacked → select this folder.
2. Open a game on chess.com. A floating control panel appears over the top-right of the page
   (drag it by its header, collapse with the `—` button). Set mode/skill/think-time, hit Start.

Engine is bundled (`stockfish/stockfish.js` + `stockfish/stockfish.wasm`, single-threaded
lite build, no SharedArrayBuffer needed) — nothing else to download. Color is auto-detected
from board orientation, no setting needed.

## Files

- `manifest.json` — MV3 manifest (needs the `offscreen` permission + a wasm-unsafe-eval CSP
  for the stockfish worker — don't drop either when editing)
- `content.js` — board reader (DOM/hook → FEN), move executor, adaptive think-time, suggestion
  overlay, and the injected on-page control panel (shadow DOM)
- `page_hook.js` — injected into page context; primary use is reading the real FEN straight off
  chess.com's `.game` controller (far more reliable than DOM scraping); its programmatic
  `.game.move()` is kept only as a last-resort move path (see fragile points below)
- `background.js` — service worker, routes FEN/move requests to the offscreen document by
  originating tab id
- `offscreen.js` — hosts the stockfish worker, speaks UCI
- `offscreen.html` — offscreen document shell
- `popup.html` — just points at the on-page panel; no real controls live here anymore

## Known fragile points

- `square-XY` class regex and the move-list selectors in `countPly()` depend on chess.com's
  current DOM — these are only a fallback now (see below), but verify against the live board if
  the fallback ever needs to carry weight after a site update.
- Moves are executed via synthetic pointer-drag (`domFallbackMove`) — confirmed to be the path
  that actually registers with chess.com's own handlers and gets the bot opponent to reply.
  `page_hook.js`'s programmatic `el.game.move()` was tried as the primary path first but in some
  builds only mutates local render state without committing the move server-side, which is why
  auto-play moves were visually happening but the opponent never responded. It's now only used
  as a fallback, and `playUciMove()` verifies the turn actually flipped after the DOM drag before
  falling back to it.
- The suggestion-mode arrow is invalidated the instant the FEN it was drawn for changes (tracked
  via `overlayFen`), so it can't get stuck on screen after a move happens off a stale position.

## Engine license

`stockfish/stockfish.js` + `.wasm` are the prebuilt lite single-threaded binaries from the
`stockfish` npm package (nmrugg/stockfish.js wrapper around official Stockfish). Stockfish
itself is GPLv3 — see `stockfish/LICENSE.txt`.
