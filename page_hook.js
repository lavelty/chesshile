// page_hook.js — runs in the PAGE's own JS context (not the isolated extension world), so it can
// see chess.com's actual board/game objects instead of just the DOM. Chess.com's frontend exposes
// a custom element whose instance holds a `.game` controller with a programmatic `.move()` API —
// this avoids simulating mouse events entirely when it's reachable. Falls back silently if the
// element's internal shape changed (minified bundle update breaks property names here first).

(function () {
  function findBoardComponent() {
    const el = document.querySelector("wc-chess-board, chess-board");
    if (!el) return null;
    return el;
  }

  function tryProgrammaticMove(fromSquare, toSquare, promotion) {
    const el = findBoardComponent();
    if (!el || !el.game) return false;

    try {
      // chess.com's internal game controller: game.move({from, to, promotion}) in algebraic-ish
      // coordinate objects, or a UCI-style string depending on build. Try both shapes.
      if (typeof el.game.move === "function") {
        el.game.move({ from: fromSquare, to: toSquare, promotion: promotion || undefined });
        return true;
      }
    } catch (err) {
      // bundle shape mismatch — DOM fallback in content.js handles this
    }
    return false;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (!event.data || event.data.__chessAutoPlayer !== true) return;

    if (event.data.action === "tryMove") {
      const ok = tryProgrammaticMove(event.data.from, event.data.to, event.data.promotion);
      window.postMessage({ __chessAutoPlayer: true, action: "tryMoveResult", ok, requestId: event.data.requestId }, "*");
    }
  });
})();
