// content.js — isolated world. reads the board DOM, talks to background for engine moves,
// executes moves via synthetic pointer events (the only path confirmed to actually commit the
// move server-side / trigger the bot's reply — see playUciMove), with the page_hook programmatic
// API only as a last-resort fallback. Also injects an on-page control panel (shadow DOM).

const PIECE_RE = /\b([wb])([pnbrqk])\b/;
const SQUARE_RE = /square-?(\d)(\d)/;

const FILES = "abcdefgh";

const LOG = (...args) => console.log("%c[ChessBot]", "color:#ffd23f;font-weight:bold", ...args);

let lastFen = null;
let moveResolvers = new Map();
let stateResolvers = new Map();
let lastStatus = { color: null, engine: "init", lastMove: null, mode: null, oppAvgMs: null };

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

// ---------------------------------------------------------------------------------------------
// suggest-only overlay: draws an arrow for the engine's move without touching the board
// ---------------------------------------------------------------------------------------------

let overlaySvg = null;
let overlayFen = null; // fen the current arrow was drawn for — any other fen invalidates it

function ensureOverlay(boardEl) {
  if (overlaySvg && overlaySvg.isConnected) return overlaySvg;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.id = "chess-auto-player-overlay";
  svg.style.position = "absolute";
  svg.style.top = "0";
  svg.style.left = "0";
  svg.style.pointerEvents = "none";
  svg.style.zIndex = "9999";

  const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");

  const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
  marker.id = "cap-arrowhead";
  marker.setAttribute("markerWidth", "4.2");
  marker.setAttribute("markerHeight", "4.2");
  marker.setAttribute("refX", "1.6");
  marker.setAttribute("refY", "2.1");
  marker.setAttribute("orient", "auto");
  const markerPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  markerPath.setAttribute("d", "M0,0 L4.2,2.1 L0,4.2 L1.1,2.1 Z");
  markerPath.setAttribute("fill", "url(#cap-grad)");
  marker.appendChild(markerPath);
  defs.appendChild(marker);

  const grad = document.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
  grad.id = "cap-grad";
  grad.setAttribute("gradientUnits", "userSpaceOnUse");
  [["0%", "#34e8a0"], ["100%", "#22c3ff"]].forEach(([off, c]) => {
    const stop = document.createElementNS("http://www.w3.org/2000/svg", "stop");
    stop.setAttribute("offset", off);
    stop.setAttribute("stop-color", c);
    grad.appendChild(stop);
  });
  defs.appendChild(grad);

  const glow = document.createElementNS("http://www.w3.org/2000/svg", "filter");
  glow.id = "cap-glow";
  glow.setAttribute("x", "-50%");
  glow.setAttribute("y", "-50%");
  glow.setAttribute("width", "200%");
  glow.setAttribute("height", "200%");
  const blur = document.createElementNS("http://www.w3.org/2000/svg", "feGaussianBlur");
  blur.setAttribute("stdDeviation", "2.5");
  blur.setAttribute("result", "blur");
  glow.appendChild(blur);
  const merge = document.createElementNS("http://www.w3.org/2000/svg", "feMerge");
  const m1 = document.createElementNS("http://www.w3.org/2000/svg", "feMergeNode");
  m1.setAttribute("in", "blur");
  const m2 = document.createElementNS("http://www.w3.org/2000/svg", "feMergeNode");
  m2.setAttribute("in", "SourceGraphic");
  merge.appendChild(m1);
  merge.appendChild(m2);
  glow.appendChild(merge);
  defs.appendChild(glow);

  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = `
    .cap-arrow-line { stroke-dasharray: 10 6; animation: cap-dash 0.9s linear infinite; }
    @keyframes cap-dash { to { stroke-dashoffset: -32; } }
    .cap-arrow-dot { animation: cap-pulse 1.4s ease-in-out infinite; transform-origin: center; }
    @keyframes cap-pulse { 0%,100% { opacity: 0.55; transform: scale(1); } 50% { opacity: 1; transform: scale(1.25); } }
  `;
  defs.appendChild(style);

  svg.appendChild(defs);

  const parent = boardEl.offsetParent || boardEl.parentElement || document.body;
  if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
  parent.appendChild(svg);

  overlaySvg = svg;
  return svg;
}

function clearOverlay() {
  overlayFen = null;
  if (overlaySvg) {
    while (overlaySvg.childNodes.length > 1) overlaySvg.removeChild(overlaySvg.lastChild); // keep defs
  }
}

function drawSuggestionArrow(boardEl, fromSq, toSq, flipped, fen) {
  const boardRect = boardEl.getBoundingClientRect();
  const parent = (boardEl.offsetParent || boardEl.parentElement || document.body).getBoundingClientRect();

  const svg = ensureOverlay(boardEl);
  svg.setAttribute("width", boardRect.width);
  svg.setAttribute("height", boardRect.height);
  svg.style.left = (boardRect.left - parent.left) + "px";
  svg.style.top = (boardRect.top - parent.top) + "px";

  while (svg.childNodes.length > 1) svg.removeChild(svg.lastChild); // keep defs

  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);
  const fromLocal = { x: from.x - boardRect.left, y: from.y - boardRect.top };
  const toLocal = { x: to.x - boardRect.left, y: to.y - boardRect.top };

  const dx = toLocal.x - fromLocal.x, dy = toLocal.y - fromLocal.y;
  const len = Math.hypot(dx, dy) || 1;
  const cell = boardRect.width / 8;
  const shrink = cell * 0.4;
  const endX = toLocal.x - (dx / len) * shrink;
  const endY = toLocal.y - (dy / len) * shrink;

  const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
  line.setAttribute("class", "cap-arrow-line");
  line.setAttribute("x1", fromLocal.x);
  line.setAttribute("y1", fromLocal.y);
  line.setAttribute("x2", endX);
  line.setAttribute("y2", endY);
  line.setAttribute("stroke", "url(#cap-grad)");
  line.setAttribute("stroke-width", Math.max(5, cell * 0.2));
  line.setAttribute("stroke-linecap", "round");
  line.setAttribute("filter", "url(#cap-glow)");
  line.setAttribute("marker-end", "url(#cap-arrowhead)");
  svg.appendChild(line);

  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("class", "cap-arrow-dot");
  dot.setAttribute("cx", fromLocal.x);
  dot.setAttribute("cy", fromLocal.y);
  dot.setAttribute("r", cell * 0.14);
  dot.setAttribute("fill", "url(#cap-grad)");
  svg.appendChild(dot);

  overlayFen = fen;
}

function isFlipped(boardEl) {
  return (boardEl.className || "").includes("flipped");
}

function squareIndexToName(fileIdx, rankIdx) {
  return FILES[fileIdx] + (rankIdx + 1);
}

function countPly() {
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
    const fileNum = parseInt(sqMatch[1], 10);
    const rankNum = parseInt(sqMatch[2], 10);
    const sqName = squareIndexToName(fileNum - 1, rankNum - 1);

    occupancy[sqName] = { color: colorChar === "w" ? "white" : "black", type: typeChar };
  });
  return occupancy;
}

async function readPosition() {
  const boardEl = getBoardElement();
  if (!boardEl) return null;

  const flipped = isFlipped(boardEl);
  const myColor = flipped ? "black" : "white";

  const hookState = await requestPageState();
  if (hookState && hookState.fen) {
    const turn = hookState.fen.split(" ")[1] === "w" ? "white" : "black";
    return { fen: hookState.fen, flipped, turn, myColor, boardEl, source: "hook" };
  }

  const occupancy = scrapeOccupancy(boardEl);
  if (Object.keys(occupancy).length === 0) return null;
  const ply = countPly();
  const turn = ply % 2 === 0 ? "white" : "black";
  const fen = occupancyToFen(occupancy, turn);
  return { fen, flipped, turn, myColor, boardEl, source: "scrape" };
}

function occupancyToFen(occupancy, turn) {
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

// parses just the piece-placement field of a FEN into {squareName: {color,type}} — used to
// detect captures for the "think a bit longer on a capture" timing heuristic.
function fenOccupancy(fen) {
  const board = fen.split(" ")[0];
  const occupancy = {};
  const ranks = board.split("/");
  for (let i = 0; i < 8; i++) {
    const rank = 8 - i;
    let file = 0;
    for (const ch of ranks[i]) {
      if (/\d/.test(ch)) {
        file += parseInt(ch, 10);
      } else {
        const sqName = FILES[file] + rank;
        occupancy[sqName] = { color: ch === ch.toUpperCase() ? "white" : "black", type: ch.toLowerCase() };
        file++;
      }
    }
  }
  return occupancy;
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

// weakest fallback: plain JS-dispatched events. chess.com's move-commit handler appears to check
// isTrusted somewhere, so this moves the piece visually but the opponent bot often never replies
// — kept only in case the debugger API is unavailable (e.g. "debugger" permission revoked).
async function domFallbackMove(boardEl, fromSq, toSq, flipped) {
  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);

  const fromEl = document.elementFromPoint(from.x, from.y);
  const toEl = document.elementFromPoint(to.x, to.y);
  if (!fromEl || !toEl) return false;

  dispatchPointerSequence(fromEl, from.x, from.y, "down");
  await sleep(rand(30, 80));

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

function requestCdpAction(points) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "CDP_DRAG", points }, (resp) => {
        if (chrome.runtime.lastError) return resolve(false);
        resolve(!!(resp && resp.ok));
      });
    } catch {
      resolve(false);
    }
  });
}

// primary move path: real input-pipeline mouse events via the background's chrome.debugger
// connection (see background.js) — this is what actually gets recognized as a genuine drag by
// chess.com, unlike plain JS-dispatched DOM events, and is what gets the opponent bot to reply.
async function cdpDragMove(boardEl, fromSq, toSq, flipped) {
  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);

  const points = [{ x: from.x, y: from.y, t: "down", delay: rand(40, 90) }];
  const steps = rand(6, 11);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    points.push({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      t: "move",
      delay: rand(6, 16),
    });
  }
  points.push({ x: to.x, y: to.y, t: "up" });

  return requestCdpAction(points);
}

async function cdpClick(x, y) {
  return requestCdpAction([
    { x, y, t: "down", delay: rand(30, 60) },
    { x, y, t: "up" },
  ]);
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

async function clickPromotionPiece(promotion) {
  const promoSel = {
    q: "[data-piece='q'], .promotion-piece.wq, .promotion-piece.bq",
    r: "[data-piece='r'], .promotion-piece.wr, .promotion-piece.br",
    b: "[data-piece='b'], .promotion-piece.wb, .promotion-piece.bb",
    n: "[data-piece='n'], .promotion-piece.wn, .promotion-piece.bn",
  }[promotion];
  const el = document.querySelector(promoSel);
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const ok = await cdpClick(cx, cy);
  if (!ok) el.click();
}

// Move execution, in priority order:
//   1. chrome.debugger / CDP Input.dispatchMouseEvent (cdpDragMove) — real input-pipeline events,
//      indistinguishable from an actual mouse drag to the page. This is what gets the bot
//      opponent to actually reply; chess.com's move-commit path appears to gate on a trusted
//      input event somewhere, so anything JS-dispatched can move the piece visually without the
//      server-side game ever registering it as a real move.
//   2. plain JS-dispatched PointerEvents (domFallbackMove) — kept only for when the debugger API
//      itself is unavailable.
//   3. page_hook's programmatic game.move() — last resort; mutates local render state in some
//      chess.com bundles without committing server-side, so it's the weakest option.
// After attempting, the turn is verified via the page hook's real FEN; if it didn't flip, the
// next option down the list is tried.
async function playUciMove(uciMove, position) {
  const from = uciMove.slice(0, 2);
  const to = uciMove.slice(2, 4);
  const promotion = uciMove.length > 4 ? uciMove[4] : null;

  async function turnFlipped() {
    await sleep(250);
    const verify = await requestPageState();
    const turnNow = verify && verify.fen ? (verify.fen.split(" ")[1] === "w" ? "white" : "black") : null;
    return turnNow !== null && turnNow !== position.myColor;
  }

  const cdpOk = await cdpDragMove(position.boardEl, from, to, position.flipped);
  if (cdpOk && promotion) await clickPromotionPiece(promotion);
  if (cdpOk && (await turnFlipped())) return;

  LOG("CDP drag didn't register — falling back to plain DOM events");
  const domAttempted = await domFallbackMove(position.boardEl, from, to, position.flipped);
  if (domAttempted && promotion) await clickPromotionPiece(promotion);
  if (domAttempted && (await turnFlipped())) return;

  LOG("DOM move didn't register either — falling back to page hook");
  const hookOk = await requestHookMove(from, to, promotion);
  if (hookOk && promotion) await clickPromotionPiece(promotion);
}

function requestBestMove(fen, skillLevel, thinkMs) {
  return new Promise((resolve) => {
    const requestId = "bm_" + Math.random().toString(36).slice(2);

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

// ---------------------------------------------------------------------------------------------
// adaptive think-time: tracks how long the opponent spends per move and blends that into our
// own randomized think window, so the pace roughly follows the actual game instead of a flat
// constant that's trivial to pattern-match.
// ---------------------------------------------------------------------------------------------

let lastTurnSeen = null;
let turnStartedAt = Date.now();
let oppThinkHistory = [];

function trackTurnTiming(position) {
  const now = Date.now();
  if (lastTurnSeen !== null && position.turn !== lastTurnSeen) {
    const oppColor = position.myColor === "white" ? "black" : "white";
    if (lastTurnSeen === oppColor && position.turn === position.myColor) {
      const elapsed = now - turnStartedAt;
      if (elapsed > 50 && elapsed < 120000) {
        oppThinkHistory.push(elapsed);
        if (oppThinkHistory.length > 8) oppThinkHistory.shift();
      }
    }
    turnStartedAt = now;
  }
  lastTurnSeen = position.turn;
}

function oppAvgMs() {
  if (oppThinkHistory.length === 0) return null;
  return Math.round(oppThinkHistory.reduce((a, b) => a + b, 0) / oppThinkHistory.length);
}

function pickThinkMs(minMs, maxMs, adaptive, fenBefore, uciMove) {
  let t = rand(minMs, maxMs);

  if (adaptive) {
    const avg = oppAvgMs();
    if (avg !== null) {
      const clampedAvg = Math.max(minMs, Math.min(avg, maxMs + 5000));
      t = Math.round(t * 0.4 + clampedAvg * 0.6);
    }
  }

  // a capture or a position with few pieces left "deserves" a touch more apparent thought
  if (uciMove && fenBefore) {
    const occ = fenOccupancy(fenBefore);
    const to = uciMove.slice(2, 4);
    if (occ[to]) t += rand(400, 1400);
  }

  return Math.max(minMs, Math.min(t, maxMs + 6000));
}

// ---------------------------------------------------------------------------------------------
// main loop
// ---------------------------------------------------------------------------------------------

let loggedNoBoard = false;

async function mainLoop() {
  const { enabled, skillLevel, minThinkMs, maxThinkMs, mode, adaptiveTiming } = await chrome.storage.local.get([
    "enabled", "skillLevel", "minThinkMs", "maxThinkMs", "mode", "adaptiveTiming",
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

  trackTurnTiming(position);
  pushStatus({ color: position.myColor, mode, engine: "watching", oppAvgMs: oppAvgMs() });

  // the position moved on (ours or the opponent's move) — any arrow drawn for the old position
  // is now stale and must disappear immediately rather than lingering until our next move.
  if (mode === "suggest" && overlayFen && overlayFen !== position.fen) {
    clearOverlay();
  }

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

  const effSkill = mode === "suggest" ? 20 : (skillLevel ?? 14);
  const thinkMs = mode === "suggest"
    ? 1500
    : pickThinkMs(minThinkMs || 3000, maxThinkMs || 10000, adaptiveTiming !== false, position.fen, null);

  const move = await requestBestMove(position.fen, effSkill, thinkMs);
  LOG("engine move:", move);

  if (move && move !== "(none)") {
    if (mode === "suggest") {
      drawSuggestionArrow(position.boardEl, move.slice(0, 2), move.slice(2, 4), position.flipped, position.fen);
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

// ---------------------------------------------------------------------------------------------
// on-page control panel (shadow DOM, draggable) — replaces the toolbar popup as the primary UI
// ---------------------------------------------------------------------------------------------

function injectPanel() {
  if (document.getElementById("chess-auto-player-panel-host")) return;

  const host = document.createElement("div");
  host.id = "chess-auto-player-panel-host";
  host.style.position = "fixed";
  host.style.top = "90px";
  host.style.right = "16px";
  host.style.zIndex = "2147483647";
  document.documentElement.appendChild(host);

  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .card {
        width: 230px; background: rgba(22,24,29,0.96); backdrop-filter: blur(10px);
        border: 1px solid rgba(255,255,255,0.09); border-radius: 14px; color: #e8e8ec;
        box-shadow: 0 10px 34px rgba(0,0,0,0.5), 0 0 0 1px rgba(110,168,254,0.06);
        overflow: hidden; user-select: none;
        animation: cap-panel-in .25s cubic-bezier(.2,.8,.3,1);
      }
      @keyframes cap-panel-in { from { opacity: 0; transform: translateY(-6px) scale(.97); } to { opacity: 1; transform: none; } }
      .head {
        display: flex; align-items: center; gap: 8px; padding: 10px 12px; cursor: grab;
        background: rgba(255,255,255,0.03); border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      .head:active { cursor: grabbing; }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: #6a6f7a; flex-shrink: 0; }
      .dot.on { background: #3fb950; box-shadow: 0 0 6px #3fb950; }
      .dot.off { background: #f85149; }
      .dot.thinking { background: #ffd23f; box-shadow: 0 0 6px #ffd23f; animation: pulse 1s infinite; }
      @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
      .title { font-weight: 700; font-size: 12.5px; flex: 1; }
      .collapse { cursor: pointer; opacity: .6; font-size: 13px; padding: 2px 4px; }
      .collapse:hover { opacity: 1; }
      .body { padding: 10px 12px 12px; }
      .status {
        font-size: 11px; color: #9a9da6; background: rgba(255,255,255,0.03);
        border: 1px solid rgba(255,255,255,0.06); border-radius: 8px; padding: 8px 10px;
        display: grid; grid-template-columns: auto 1fr; gap: 3px 8px; margin-bottom: 10px;
      }
      .status b { color: #e8e8ec; font-weight: 600; }
      label { display: block; margin-top: 8px; font-size: 10px; color: #9a9da6; text-transform: uppercase; letter-spacing: .03em; }
      select, input[type=number] {
        width: 100%; margin-top: 3px; background: #1b1d23; color: #e8e8ec;
        border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 5px 7px; font-size: 12px;
        transition: border-color .12s ease;
      }
      select:focus, input[type=number]:focus { outline: none; border-color: #6ea8fe; }
      input[type=range] { width: 100%; margin-top: 5px; accent-color: #6ea8fe; }
      .val { font-size: 10px; color: #9a9da6; text-align: right; text-transform: none; }
      .row2 { display: flex; gap: 6px; }
      .row2 > div { flex: 1; }
      .chk { display: flex; align-items: center; gap: 6px; margin-top: 9px; font-size: 11px; color: #c7c9d1; }
      .chk input { accent-color: #6ea8fe; }
      button#toggle {
        width: 100%; padding: 10px; margin-top: 12px; border: none; border-radius: 9px;
        font-weight: 700; font-size: 13px; cursor: pointer;
        transition: transform .08s ease, box-shadow .12s ease, filter .12s ease;
      }
      button#toggle:hover { filter: brightness(1.08); }
      button#toggle:active { transform: scale(.97); }
      button#toggle.on { background: linear-gradient(135deg, #f85149, #d6362e); color: #fff; box-shadow: 0 4px 14px rgba(248,81,73,0.35); }
      button#toggle.off { background: linear-gradient(135deg, #3fb950, #2a9e42); color: #fff; box-shadow: 0 4px 14px rgba(63,185,80,0.35); }
      .collapsed .body { display: none; }
    </style>
    <div class="card" id="card">
      <div class="head" id="head">
        <div class="dot" id="dot"></div>
        <div class="title">Chess Auto Player</div>
        <div class="collapse" id="collapseBtn">—</div>
      </div>
      <div class="body" id="body">
        <div class="status">
          <span>Color</span><b id="stColor">—</b>
          <span>Engine</span><b id="stEngine">—</b>
          <span>Last move</span><b id="stMove">—</b>
          <span>Opp. pace</span><b id="stOpp">—</b>
        </div>

        <label>Mode
          <select id="mode">
            <option value="auto">Auto-play (moves for you)</option>
            <option value="suggest">Suggest only (arrow overlay)</option>
          </select>
        </label>

        <div id="autoOnlySettings">
          <label>Skill Level <span id="skillVal" class="val"></span>
            <input type="range" id="skill" min="0" max="20" step="1">
          </label>

          <label>Think time (ms)</label>
          <div class="row2">
            <div><input type="number" id="minThink" step="100"></div>
            <div><input type="number" id="maxThink" step="100"></div>
          </div>

          <div class="chk">
            <input type="checkbox" id="adaptive">
            <label style="margin:0;text-transform:none;font-size:11px;color:#c7c9d1;">Match opponent's pace</label>
          </div>
        </div>

        <button id="toggle">Start</button>
      </div>
    </div>
  `;

  const $ = (id) => root.getElementById(id);
  const card = $("card");
  const modeSel = $("mode");
  const skillSlider = $("skill");
  const skillVal = $("skillVal");
  const minThink = $("minThink");
  const maxThink = $("maxThink");
  const adaptiveChk = $("adaptive");
  const toggleBtn = $("toggle");
  const autoOnlySettings = $("autoOnlySettings");
  const dot = $("dot");
  const stColor = $("stColor");
  const stEngine = $("stEngine");
  const stMove = $("stMove");
  const stOpp = $("stOpp");

  function applyModeVisibility() {
    autoOnlySettings.style.display = modeSel.value === "suggest" ? "none" : "block";
  }

  function renderStatus(status, enabled) {
    stColor.textContent = status?.color ? (status.color === "white" ? "White" : "Black") : "detecting…";
    stMove.textContent = status?.lastMove || "—";
    stOpp.textContent = status?.oppAvgMs ? (status.oppAvgMs / 1000).toFixed(1) + "s" : "—";

    const engineLabels = {
      init: "starting…", "no-board": "no board", watching: "watching", thinking: "thinking…",
      idle: "idle", stopped: "stopped",
    };
    stEngine.textContent = engineLabels[status?.engine] || status?.engine || "—";

    dot.className = "dot";
    if (!enabled) dot.classList.add("off");
    else if (status?.engine === "thinking") dot.classList.add("thinking");
    else if (status?.engine === "no-board") dot.classList.add("off");
    else dot.classList.add("on");
  }

  function updateToggle(enabled) {
    toggleBtn.textContent = enabled ? "Stop" : "Start";
    toggleBtn.className = enabled ? "on" : "off";
  }

  async function load() {
    const s = await chrome.storage.local.get([
      "enabled", "skillLevel", "minThinkMs", "maxThinkMs", "mode", "adaptiveTiming", "__status", "__panelCollapsed",
    ]);
    modeSel.value = s.mode || "auto";
    skillSlider.value = s.skillLevel ?? 14;
    skillVal.textContent = skillSlider.value;
    minThink.value = s.minThinkMs ?? 3000;
    maxThink.value = s.maxThinkMs ?? 10000;
    adaptiveChk.checked = s.adaptiveTiming !== false;
    applyModeVisibility();
    updateToggle(!!s.enabled);
    renderStatus(s.__status, !!s.enabled);
    card.classList.toggle("collapsed", !!s.__panelCollapsed);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.__status) {
      chrome.storage.local.get("enabled", (s) => renderStatus(changes.__status.newValue, !!s.enabled));
    }
  });

  modeSel.addEventListener("change", () => {
    chrome.storage.local.set({ mode: modeSel.value });
    applyModeVisibility();
  });
  skillSlider.addEventListener("input", () => {
    skillVal.textContent = skillSlider.value;
    chrome.storage.local.set({ skillLevel: parseInt(skillSlider.value, 10) });
  });
  minThink.addEventListener("change", () => chrome.storage.local.set({ minThinkMs: parseInt(minThink.value, 10) }));
  maxThink.addEventListener("change", () => chrome.storage.local.set({ maxThinkMs: parseInt(maxThink.value, 10) }));
  adaptiveChk.addEventListener("change", () => chrome.storage.local.set({ adaptiveTiming: adaptiveChk.checked }));
  toggleBtn.addEventListener("click", async () => {
    const s = await chrome.storage.local.get("enabled");
    await chrome.storage.local.set({ enabled: !s.enabled });
    updateToggle(!s.enabled);
  });
  $("collapseBtn").addEventListener("click", () => {
    const collapsed = card.classList.toggle("collapsed");
    chrome.storage.local.set({ __panelCollapsed: collapsed });
  });

  // drag-to-move by the header
  let dragging = false, offX = 0, offY = 0;
  $("head").addEventListener("mousedown", (e) => {
    if (e.target === $("collapseBtn")) return;
    dragging = true;
    const rect = host.getBoundingClientRect();
    offX = e.clientX - rect.left;
    offY = e.clientY - rect.top;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    host.style.left = (e.clientX - offX) + "px";
    host.style.top = (e.clientY - offY) + "px";
    host.style.right = "auto";
  });
  window.addEventListener("mouseup", () => { dragging = false; });

  load();
}

LOG("content script loaded");
injectPanel();
mainLoop();
