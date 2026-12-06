// content.js — isolated world. reads the board DOM, talks to background for engine moves,
// executes moves either via page_hook.js (fast path) or synthetic pointer events (fallback).

const PIECE_RE = /\b([wb])([pnbrqk])\b/;
const SQUARE_RE = /square-?(\d)(\d)/;

const FILES = "abcdefgh";

let running = false;
let lastFen = null;
let pendingRequestId = null;
let moveResolvers = new Map();

function injectPageHook() {
  const s = document.createElement("script");
  s.src = chrome.runtime.getURL("page_hook.js");
  s.onload = () => s.remove();
  (document.head || document.documentElement).appendChild(s);
}
injectPageHook();

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (!event.data || event.data.__chessAutoPlayer !== true) return;
  if (event.data.action === "tryMoveResult") {
    const resolver = moveResolvers.get(event.data.requestId);
    if (resolver) {
      resolver(event.data.ok);
      moveResolvers.delete(event.data.requestId);
    }
  }
});

function getBoardElement() {
  return document.querySelector("wc-chess-board, chess-board");
}

function isFlipped(boardEl) {
  return (boardEl.className || "").includes("flipped");
}

function squareIndexToName(fileIdx, rankIdx) {
  return FILES[fileIdx] + (rankIdx + 1);
}

function readPosition() {
  const boardEl = getBoardElement();
  if (!boardEl) return null;

  const flipped = isFlipped(boardEl);
  const pieces = boardEl.querySelectorAll("div.piece");
  const occupancy = {}; // square name -> {color, type}

  pieces.forEach((p) => {
    const pieceMatch = p.className.match(PIECE_RE);
    const sqMatch = p.className.match(SQUARE_RE);
    if (!pieceMatch || !sqMatch) return;

    const [, colorChar, typeChar] = pieceMatch;
    const fileNum = parseInt(sqMatch[1], 10); // 1-8
    const rankNum = parseInt(sqMatch[2], 10); // 1-8
    const sqName = squareIndexToName(fileNum - 1, rankNum - 1);

    occupancy[sqName] = { color: colorChar === "w" ? "white" : "black", type: typeChar };
  });

  const ply = document.querySelectorAll("vertical-move-list .node, .move-list-row .node").length;
  const turn = ply % 2 === 0 ? "white" : "black";

  return { occupancy, flipped, turn, boardEl };
}

function occupancyToFen(occupancy, turn) {
  // builds a FEN board field from the occupancy map; castling/en-passant are simplified since
  // stockfish only needs a legal-ish position to suggest a move — not a full PGN reconstruction.
  const rows = [];
  for (let rank = 8; rank >= 1; rank--) {
    let row = "";
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const sqName = FILES[file] + rank;
      const piece = occupancy[sqName];
      if (!piece) {
        empty++;
        continue;
      }
      if (empty > 0) {
        row += empty;
        empty = 0;
      }
      let ch = piece.type;
      row += piece.color === "white" ? ch.toUpperCase() : ch;
    }
    if (empty > 0) row += empty;
    rows.push(row);
  }
  const boardField = rows.join("/");
  const turnField = turn === "white" ? "w" : "b";
  return `${boardField} ${turnField} KQkq - 0 1`;
}

function getSquareCenter(boardEl, sqName, flipped) {
  const fileIdx = FILES.indexOf(sqName[0]);
  const rankIdx = parseInt(sqName[1], 10) - 1;

  const rect = boardEl.getBoundingClientRect();
  const cell = rect.width / 8;

  let col, row;
  if (!flipped) {
    col = fileIdx;
    row = 7 - rankIdx;
  } else {
    col = 7 - fileIdx;
    row = rankIdx;
  }

  return {
    x: rect.left + cell * col + cell / 2,
    y: rect.top + cell * row + cell / 2,
  };
}

function dispatchPointerSequence(el, x, y, type) {
  const opts = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0 };
  el.dispatchEvent(new PointerEvent("pointer" + type, opts));
  el.dispatchEvent(new MouseEvent("mouse" + type, opts));
}

async function domFallbackMove(boardEl, fromSq, toSq, flipped) {
  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);

  const fromEl = document.elementFromPoint(from.x, from.y);
  const toEl = document.elementFromPoint(to.x, to.y);
  if (!fromEl || !toEl) return false;

  dispatchPointerSequence(fromEl, from.x, from.y, "down");
  await sleep(rand(30, 80));

  // intermediate move events so chess.com's drag-detection registers an actual drag, not a click+click
  const steps = rand(6, 12);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ix = from.x + (to.x - from.x) * t;
    const iy = from.y + (to.y - from.y) * t;
    dispatchPointerSequence(document.elementFromPoint(ix, iy) || toEl, ix, iy, "move");
    await sleep(rand(5, 15));
  }

  dispatchPointerSequence(toEl, to.x, to.y, "up");
  return true;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function requestHookMove(from, to, promotion) {
  return new Promise((resolve) => {
    const requestId = "mv_" + Math.random().toString(36).slice(2);
    moveResolvers.set(requestId, resolve);
    window.postMessage({ __chessAutoPlayer: true, action: "tryMove", from, to, promotion, requestId }, "*");
    setTimeout(() => {
      if (moveResolvers.has(requestId)) {
        moveResolvers.delete(requestId);
        resolve(false);
      }
    }, 300);
  });
}

async function playUciMove(uciMove, position) {
  const from = uciMove.slice(0, 2);
  const to = uciMove.slice(2, 4);
  const promotion = uciMove.length > 4 ? uciMove[4] : null;

  const hookOk = await requestHookMove(from, to, promotion);
  if (hookOk) return;

  await domFallbackMove(position.boardEl, from, to, position.flipped);

  if (promotion) {
    await sleep(300);
    const promoSel = {
      q: "[data-piece='q'], .promotion-piece.wq, .promotion-piece.bq",
      r: "[data-piece='r'], .promotion-piece.wr, .promotion-piece.br",
      b: "[data-piece='b'], .promotion-piece.wb, .promotion-piece.bb",
      n: "[data-piece='n'], .promotion-piece.wn, .promotion-piece.bn",
    }[promotion];
    const el = document.querySelector(promoSel);
    if (el) el.click();
  }
}

function requestBestMove(fen, skillLevel, thinkMs) {
  return new Promise((resolve) => {
    const requestId = "bm_" + Math.random().toString(36).slice(2);
    pendingRequestId = requestId;

    const listener = (msg) => {
      if (msg.type === "BEST_MOVE_RESULT" && msg.requestId === requestId) {
        chrome.runtime.onMessage.removeListener(listener);
        resolve(msg.move);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    chrome.runtime.sendMessage({ type: "GET_BEST_MOVE", fen, skillLevel, thinkMs, requestId });
  });
}

async function mainLoop() {
  const { enabled, skillLevel, myColor, minThinkMs, maxThinkMs } = await chrome.storage.local.get([
    "enabled", "skillLevel", "myColor", "minThinkMs", "maxThinkMs",
  ]);

  if (!enabled) {
    setTimeout(mainLoop, 800);
    return;
  }

  const position = readPosition();
  if (!position) {
    setTimeout(mainLoop, 1000);
    return;
  }

  const fen = occupancyToFen(position.occupancy, position.turn);
  if (fen === lastFen || position.turn !== myColor) {
    setTimeout(mainLoop, 400);
    return;
  }

  const thinkMs = rand(minThinkMs || 600, maxThinkMs || 2200);
  const move = await requestBestMove(fen, skillLevel || 14, thinkMs);

  if (move && move !== "(none)") {
    await playUciMove(move, position);
    lastFen = fen;
  }

  setTimeout(mainLoop, rand(300, 800));
}

mainLoop();
