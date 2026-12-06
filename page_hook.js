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

  // best-effort direct read of chess.com's own game state — far more reliable than scraping
  // .piece divs, since it sidesteps DOM class-name churn entirely. Tries several method/property
  // names because the controller's shape differs between the live-play bundle and the vs-bot one.
  function tryReadState() {
    const el = findBoardComponent();
    if (!el || !el.game) return null;
    const g = el.game;
    try {
      let fen = null;
      if (typeof g.getFEN === "function") fen = g.getFEN();
      else if (typeof g.getFen === "function") fen = g.getFen();
      else if (typeof g.fen === "function") fen = g.fen();
      else if (typeof g.pgn === "object" && g.pgn && g.pgn.fen) fen = g.pgn.fen;

      let playingAs = null;
      if (typeof g.getPlayingAs === "function") playingAs = g.getPlayingAs();
      else if (g.playingAs) playingAs = g.playingAs;
      // chess.com encodes color as 1=white, 2=black in several builds
      if (playingAs === 1) playingAs = "white";
      if (playingAs === 2) playingAs = "black";

      if (!fen) return null;
      return { fen, playingAs: playingAs || null };
    } catch (err) {
      return null;
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (!event.data || event.data.__chessAutoPlayer !== true) return;

    if (event.data.action === "tryMove") {
      const ok = tryProgrammaticMove(event.data.from, event.data.to, event.data.promotion);
      window.postMessage({ __chessAutoPlayer: true, action: "tryMoveResult", ok, requestId: event.data.requestId }, "*");
    }

    if (event.data.action === "getState") {
      const state = tryReadState();
      window.postMessage({ __chessAutoPlayer: true, action: "getStateResult", state, requestId: event.data.requestId }, "*");
    }
  });
})();
