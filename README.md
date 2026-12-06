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
- Moves are executed via `chrome.debugger`'s CDP `Input.dispatchMouseEvent` (`cdpDragMove` in
  `content.js`, dispatched from `background.js`) as the primary path. Both the earlier
  JS-dispatched `PointerEvent` approach and `page_hook.js`'s programmatic `el.game.move()` moved
  the piece visually but chess.com's move-commit logic never registered it server-side, so the
  bot opponent never replied — isTrusted (or an equivalent "was this a real input event" check)
  appears to gate the commit somewhere in their pointer handling. CDP input goes through Chrome's
  own input pipeline rather than page JS, so it's indistinguishable from a real mouse drag to the
  page. This requires the `debugger` permission in `manifest.json` — Chrome shows an infobar
  ("chess.com — Chess.com Auto Player started debugging this browser") while it's attached;
  that's expected, not an error. `playUciMove()` verifies the turn actually flipped after each
  attempt and falls back in order: CDP → plain DOM events → page hook.
- The suggestion-mode arrow is invalidated the instant the FEN it was drawn for changes (tracked
  via `overlayFen`), so it can't get stuck on screen after a move happens off a stale position.

## Fair-play detection — this is behavioral, not input-method

chrome.debugger input fixed the mechanical "bot doesn't respond" problem, but chess.com's
fair-play system flags based on how closely your moves correlate to engine output over a game,
regardless of how the click happened. Skill 20 with a 100-300ms think time is close to 100%
engine-move correlation with an inhumanly flat response time — that combination gets flagged
fast and did (account got the "temporarily suspended" notice during testing). `offscreen.js` now
asks stockfish for its top `MULTIPV = 4` lines instead of just the #1 move and picks among them
with a skill-scaled weighted random (`pickMove()`) — skill 20 still leans hard on the top line,
lower skill spreads across the candidates more. The panel also shows a warning when skill ≥18 is
paired with a sub-second minimum think time. None of this makes high-skill, fast play
undetectable — it's a mitigation, not a guarantee.

## Engine license

`stockfish/stockfish.js` + `.wasm` are the prebuilt lite single-threaded binaries from the
`stockfish` npm package (nmrugg/stockfish.js wrapper around official Stockfish). Stockfish
itself is GPLv3 — see `stockfish/LICENSE.txt`.
