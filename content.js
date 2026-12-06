// content.js — isolated world. reads the board DOM, talks to background for engine moves,
// executes moves either via page_hook.js (fast path) or synthetic pointer events (fallback).

const PIECE_RE = /\b([wb])([pnbrqk])\b/;
const SQUARE_RE = /square-?(\d)(\d)/;

const FILES = "abcdefgh";

const LOG = (...args) => console.log("%c[ChessBot]", "color:#ffd23f;font-weight:bold", ...args);

let running = false;
let lastFen = null;
let pendingRequestId = null;
let moveResolvers = new Map();
let stateResolvers = new Map();
let lastStatus = { color: null, engine: "init", lastMove: null, mode: null };

function pushStatus(patch) {
  lastStatus = { ...lastStatus, ...patch };
  chrome.storage.local.set({ __status: lastStatus });
}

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
  if (event.data.action === "getStateResult") {
    const resolver = stateResolvers.get(event.data.requestId);
    if (resolver) {
      resolver(event.data.state);
      stateResolvers.delete(event.data.requestId);
    }
  }
});

function requestPageState() {
  return new Promise((resolve) => {
    const requestId = "st_" + Math.random().toString(36).slice(2);
    stateResolvers.set(requestId, resolve);
    window.postMessage({ __chessAutoPlayer: true, action: "getState", requestId }, "*");
    setTimeout(() => {
      if (stateResolvers.has(requestId)) {
        stateResolvers.delete(requestId);
        resolve(null);
      }
    }, 250);
  });
}

function getBoardElement() {
  return document.querySelector("wc-chess-board, chess-board");
}

// --- suggest-only overlay: draws an arrow for the engine's move without touching the board ---

let overlaySvg = null;

function ensureOverlay(boardEl) {
  if (overlaySvg && overlaySvg.isConnected) return overlaySvg;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.id = "chess-auto-player-overlay";
  svg.style.position = "absolute";
  svg.style.top = "0";
  svg.style.left = "0";
  svg.style.pointerEvents = "none";
  svg.style.zIndex = "9999";

  const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
  marker.id = "cap-arrowhead";
  marker.setAttribute("markerWidth", "6");
  marker.setAttribute("markerHeight", "6");
  marker.setAttribute("refX", "3");
  marker.setAttribute("refY", "3");
  marker.setAttribute("orient", "auto");
  const markerPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  markerPath.setAttribute("d", "M0,0 L6,3 L0,6 Z");
  markerPath.setAttribute("fill", "#ffd23f");
  marker.appendChild(markerPath);
  const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
  defs.appendChild(marker);
  svg.appendChild(defs);

  const parent = boardEl.offsetParent || boardEl.parentElement || document.body;
  if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
  parent.appendChild(svg);

  overlaySvg = svg;
  return svg;
}

function clearOverlay() {
  if (overlaySvg) {
    while (overlaySvg.lastChild) overlaySvg.removeChild(overlaySvg.lastChild);
  }
}

function drawSuggestionArrow(boardEl, fromSq, toSq, flipped) {
  const boardRect = boardEl.getBoundingClientRect();
  const parent = (boardEl.offsetParent || boardEl.parentElement || document.body).getBoundingClientRect();

  const svg = ensureOverlay(boardEl);
  svg.setAttribute("width", boardRect.width);
  svg.setAttribute("height", boardRect.height);
  svg.style.left = (boardRect.left - parent.left) + "px";
  svg.style.top = (boardRect.top - parent.top) + "px";

  while (svg.childNodes.length > 1) svg.removeChild(svg.lastChild); // keep defs (first child)

  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);
  const fromLocal = { x: from.x - boardRect.left, y: from.y - boardRect.top };
  const toLocal = { x: to.x - boardRect.left, y: to.y - boardRect.top };

  // pull the arrowhead back a bit so it doesn't bury itself inside the destination piece
  const dx = toLocal.x - fromLocal.x, dy = toLocal.y - fromLocal.y;
  const len = Math.hypot(dx, dy) || 1;
  const shrink = (boardRect.width / 8) * 0.35;
  const endX = toLocal.x - (dx / len) * shrink;
  const endY = toLocal.y - (dy / len) * shrink;

  const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
  line.setAttribute("x1", fromLocal.x);
  line.setAttribute("y1", fromLocal.y);
  line.setAttribute("x2", endX);
  line.setAttribute("y2", endY);
  line.setAttribute("stroke", "#ffd23f");
  line.setAttribute("stroke-width", Math.max(4, boardRect.width / 8 * 0.18));
  line.setAttribute("stroke-linecap", "round");
  line.setAttribute("opacity", "0.9");
  line.setAttribute("marker-end", "url(#cap-arrowhead)");
  svg.appendChild(line);

  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("cx", fromLocal.x);
  dot.setAttribute("cy", fromLocal.y);
  dot.setAttribute("r", boardRect.width / 8 * 0.12);
  dot.setAttribute("fill", "#ffd23f");
  dot.setAttribute("opacity", "0.9");
  svg.appendChild(dot);
}

function isFlipped(boardEl) {
  return (boardEl.className || "").includes("flipped");
}

function squareIndexToName(fileIdx, rankIdx) {
  return FILES[fileIdx] + (rankIdx + 1);
}

function countPly() {
  // several chess.com bundles use different move-list markup; try each, keep the first that
  // actually finds entries so this doesn't silently return 0 forever on an unrecognized layout.
  const selectors = [
    "vertical-move-list .node",
    ".move-list-row .node",
    "wc-simple-move-list .node",
    "[data-cy='move-list'] .node",
    ".moves-table .node",
  ];
  for (const sel of selectors) {
    const n = document.querySelectorAll(sel).length;
    if (n > 0) return n;
  }
  return 0;
}

function scrapeOccupancy(boardEl) {
  const pieces = boardEl.querySelectorAll("div.piece");
  const occupancy = {};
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
  return occupancy;
}

async function readPosition() {
  const boardEl = getBoardElement();
  if (!boardEl) return null;

  const flipped = isFlipped(boardEl);
  // your own pieces are always drawn on the bottom of the board, so the board's orientation
  // *is* your color — no setting needed, and it can't go stale if you start a new game.
  const myColor = flipped ? "black" : "white";

  // fast path: ask page_hook.js for the real FEN straight from chess.com's game controller.
  const hookState = await requestPageState();
  if (hookState && hookState.fen) {
    const turn = hookState.fen.split(" ")[1] === "w" ? "white" : "black";
    return { fen: hookState.fen, flipped, turn, myColor, boardEl, source: "hook" };
  }

  // fallback: scrape the DOM ourselves.
  const occupancy = scrapeOccupancy(boardEl);
  if (Object.keys(occupancy).length === 0) return null;
  const ply = countPly();
  const turn = ply % 2 === 0 ? "white" : "black";
  const fen = occupancyToFen(occupancy, turn);
  return { fen, flipped, turn, myColor, boardEl, source: "scrape" };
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

let loggedNoBoard = false;

async function mainLoop() {
  const { enabled, skillLevel, minThinkMs, maxThinkMs, mode } = await chrome.storage.local.get([
    "enabled", "skillLevel", "minThinkMs", "maxThinkMs", "mode",
  ]);

  if (!enabled) {
    clearOverlay();
    pushStatus({ engine: "stopped" });
    setTimeout(mainLoop, 800);
    return;
  }

  const position = await readPosition();
  if (!position) {
    if (!loggedNoBoard) {
      LOG("board not found yet (not on a game page, or chess.com DOM changed)");
      loggedNoBoard = true;
    }
    pushStatus({ engine: "no-board" });
    setTimeout(mainLoop, 1000);
    return;
  }
  loggedNoBoard = false;

  pushStatus({ color: position.myColor, mode, engine: "watching" });

  if (position.fen === lastFen) {
    setTimeout(mainLoop, 400);
    return;
  }
  if (position.turn !== position.myColor) {
    setTimeout(mainLoop, 400);
    return;
  }

  LOG("my turn —", position.source, "fen:", position.fen);
  pushStatus({ engine: "thinking" });

  // suggest mode: run at near-max strength (full skill, longer think) since nothing needs to
  // look human here — no mouse events are fired, it's just an overlay only you can see.
  const effSkill = mode === "suggest" ? 20 : (skillLevel ?? 14);
  const thinkMs = mode === "suggest" ? 1500 : rand(minThinkMs || 600, maxThinkMs || 2200);
  const move = await requestBestMove(position.fen, effSkill, thinkMs);
  LOG("engine move:", move);

  if (move && move !== "(none)") {
    if (mode === "suggest") {
      drawSuggestionArrow(position.boardEl, move.slice(0, 2), move.slice(2, 4), position.flipped);
    } else {
      clearOverlay();
      await playUciMove(move, position);
    }
    lastFen = position.fen;
    pushStatus({ engine: "idle", lastMove: move });
  } else {
    pushStatus({ engine: "idle", lastMove: null });
  }

  setTimeout(mainLoop, rand(300, 800));
}

LOG("content script loaded");
mainLoop();
