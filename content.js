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
let lastStatus = { color: null, engine: "init", lastMove: null, mode: null, oppAvgMs: null, predictedMove: null, opponent: null };
let lastPredictedFen = null;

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
// opponent identification + public profile — scrapes the player tag above/below the board,
// picking whichever one sits on the opposite side of the board from "my" side (flipped-based,
// same orientation logic as color auto-detect), then asks background.js to pull chess.com's
// public API for that username. Chess.com's own practice bots (Iron Pawn, Grook, ...) aren't
// real accounts and simply come back "not found", which the panel shows as-is.
// ---------------------------------------------------------------------------------------------

const NAME_TAG_SELECTORS = [
  "[data-test-element='user-tagline-username']",
  ".user-username-component",
  ".cc-user-popover-component",
  ".player-tagline-username",
  ".player-component .user-tagline-username",
];

function scrapeOpponentTag(boardEl) {
  const boardRect = boardEl.getBoundingClientRect();
  const candidates = [];
  for (const sel of NAME_TAG_SELECTORS) {
    document.querySelectorAll(sel).forEach((el) => candidates.push(el));
  }
  if (candidates.length === 0) return null;

  // dedupe by element, keep the ones with real text
  const seen = new Set();
  const tagged = [];
  for (const el of candidates) {
    if (seen.has(el)) continue;
    seen.add(el);
    const text = (el.textContent || "").trim();
    if (!text) continue;
    const rect = el.getBoundingClientRect();
    tagged.push({ el, text, top: rect.top });
  }
  if (tagged.length === 0) return null;

  // opponent's tag sits on the opposite vertical half of the board from ours
  tagged.sort((a, b) => a.top - b.top);
  const opponentTag = tagged[0].top < boardRect.top + boardRect.height / 2 ? tagged[0] : tagged[tagged.length - 1];

  const m = opponentTag.text.match(/^(.*?)\s*\((\d+)\)\s*$/);
  if (m) return { name: m[1].trim(), rating: parseInt(m[2], 10) };
  return { name: opponentTag.text, rating: null };
}

let lastOpponentName = null;
let opponentProfileCache = null;

function fetchOpponentProfile(username) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "GET_OPPONENT_PROFILE", username }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) return resolve(null);
        resolve(resp.profile);
      });
    } catch {
      resolve(null);
    }
  });
}

async function refreshOpponentIfNeeded(boardEl) {
  const tag = scrapeOpponentTag(boardEl);
  if (!tag || tag.name === lastOpponentName) return;
  lastOpponentName = tag.name;
  opponentProfileCache = { loading: true, tagRating: tag.rating, tagName: tag.name };
  pushStatus({ opponent: opponentProfileCache });

  const profile = await fetchOpponentProfile(tag.name);
  opponentProfileCache = { loading: false, tagRating: tag.rating, tagName: tag.name, ...(profile || { found: false }) };
  pushStatus({ opponent: opponentProfileCache });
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

  const grad = document.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
  grad.id = "cap-grad";
  grad.setAttribute("gradientUnits", "userSpaceOnUse");
  [["0%", "#34e8a0"], ["55%", "#22c3ff"], ["100%", "#8a6bff"]].forEach(([off, c]) => {
    const stop = document.createElementNS("http://www.w3.org/2000/svg", "stop");
    stop.setAttribute("offset", off);
    stop.setAttribute("stop-color", c);
    grad.appendChild(stop);
  });
  defs.appendChild(grad);

  const shadow = document.createElementNS("http://www.w3.org/2000/svg", "filter");
  shadow.id = "cap-shadow";
  shadow.setAttribute("x", "-60%");
  shadow.setAttribute("y", "-60%");
  shadow.setAttribute("width", "220%");
  shadow.setAttribute("height", "220%");
  const drop = document.createElementNS("http://www.w3.org/2000/svg", "feDropShadow");
  drop.setAttribute("dx", "0");
  drop.setAttribute("dy", "1.5");
  drop.setAttribute("stdDeviation", "2.2");
  drop.setAttribute("flood-color", "#000");
  drop.setAttribute("flood-opacity", "0.45");
  shadow.appendChild(drop);
  defs.appendChild(shadow);

  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = `
    .cap-arrow-shaft { stroke-dasharray: 9 7; animation: cap-dash 1s linear infinite; }
    @keyframes cap-dash { to { stroke-dashoffset: -32; } }
    .cap-arrow-head { }
    .cap-arrow-dot { animation: cap-pulse 1.4s ease-in-out infinite; transform-origin: center; }
    @keyframes cap-pulse { 0%,100% { opacity: 0.5; transform: scale(1); } 50% { opacity: 1; transform: scale(1.3); } }
    .cap-arrow-ring { animation: cap-ring 1.6s ease-out infinite; transform-origin: center; }
    @keyframes cap-ring { 0% { opacity: 0.6; transform: scale(0.7); } 100% { opacity: 0; transform: scale(1.6); } }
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
  const cell = boardRect.width / 8;

  const dx = toLocal.x - fromLocal.x, dy = toLocal.y - fromLocal.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len; // unit vector along the arrow
  const px = -uy, py = ux; // perpendicular unit vector

  // a gentle outward bow instead of a straight line — reads as hand-drawn rather than schematic
  const bow = Math.min(len * 0.16, cell * 0.6);
  const midX = (fromLocal.x + toLocal.x) / 2 + px * bow;
  const midY = (fromLocal.y + toLocal.y) / 2 + py * bow;

  const headLen = cell * 0.34;
  const headWidth = cell * 0.26;
  const shaftWidth = Math.max(4, cell * 0.14);

  // shaft ends where the wedge head begins, pulled back a bit more from the destination square
  const tipX = toLocal.x - ux * (cell * 0.32);
  const tipY = toLocal.y - uy * (cell * 0.32);
  const baseX = tipX - ux * headLen;
  const baseY = tipY - uy * headLen;

  const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
  group.setAttribute("filter", "url(#cap-shadow)");

  const shaft = document.createElementNS("http://www.w3.org/2000/svg", "path");
  shaft.setAttribute("class", "cap-arrow-shaft");
  shaft.setAttribute("d", `M ${fromLocal.x} ${fromLocal.y} Q ${midX} ${midY} ${baseX} ${baseY}`);
  shaft.setAttribute("fill", "none");
  shaft.setAttribute("stroke", "url(#cap-grad)");
  shaft.setAttribute("stroke-width", shaftWidth);
  shaft.setAttribute("stroke-linecap", "round");
  group.appendChild(shaft);

  const head = document.createElementNS("http://www.w3.org/2000/svg", "path");
  head.setAttribute("class", "cap-arrow-head");
  const wingL = { x: baseX + px * headWidth, y: baseY + py * headWidth };
  const wingR = { x: baseX - px * headWidth, y: baseY - py * headWidth };
  const notch = { x: baseX + ux * (headLen * 0.3), y: baseY + uy * (headLen * 0.3) };
  head.setAttribute("d", `M ${tipX} ${tipY} L ${wingL.x} ${wingL.y} L ${notch.x} ${notch.y} L ${wingR.x} ${wingR.y} Z`);
  head.setAttribute("fill", "url(#cap-grad)");
  group.appendChild(head);

  svg.appendChild(group);

  const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  ring.setAttribute("class", "cap-arrow-ring");
  ring.setAttribute("cx", fromLocal.x);
  ring.setAttribute("cy", fromLocal.y);
  ring.setAttribute("r", cell * 0.2);
  ring.setAttribute("fill", "none");
  ring.setAttribute("stroke", "url(#cap-grad)");
  ring.setAttribute("stroke-width", "2");
  svg.appendChild(ring);

  const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  dot.setAttribute("class", "cap-arrow-dot");
  dot.setAttribute("cx", fromLocal.x);
  dot.setAttribute("cy", fromLocal.y);
  dot.setAttribute("r", cell * 0.13);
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

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// primary move path: real input-pipeline mouse events via the background's chrome.debugger
// connection (see background.js) — this is what actually gets recognized as a genuine drag by
// chess.com, unlike plain JS-dispatched DOM events, and is what gets the opponent bot to reply.
// The path is deliberately soft: an eased speed curve (slow-fast-slow, like an actual hand
// movement) plus a small perpendicular wobble that fades out near both ends, instead of a
// robotic constant-velocity straight line.
async function cdpDragMove(boardEl, fromSq, toSq, flipped) {
  const from = getSquareCenter(boardEl, fromSq, flipped);
  const to = getSquareCenter(boardEl, toSq, flipped);

  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const perpAngle = Math.atan2(to.y - from.y, to.x - from.x) + Math.PI / 2;
  const wobbleAmp = Math.min(dist * 0.035, 3.5);

  const points = [{ x: from.x, y: from.y, t: "down", delay: rand(80, 150) }];
  const steps = rand(16, 24);
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    const t = easeInOutCubic(rawT);
    let x = from.x + (to.x - from.x) * t;
    let y = from.y + (to.y - from.y) * t;

    const wobble = Math.sin(rawT * Math.PI) * wobbleAmp * (Math.random() * 0.6 + 0.7);
    x += Math.cos(perpAngle) * wobble;
    y += Math.sin(perpAngle) * wobble;

    // slower at the ends (matching the eased curve), quicker through the middle
    const speedFactor = 0.3 + Math.sin(rawT * Math.PI) * 0.7;
    points.push({ x, y, t: "move", delay: Math.round(rand(6, 14) / speedFactor) });
  }
  points.push({ x: to.x, y: to.y, t: "move", delay: rand(60, 120) }); // brief hover before release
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
  refreshOpponentIfNeeded(position.boardEl); // fire-and-forget, debounced internally by name change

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
    // it's the opponent's turn — run one quick, low-cost analysis of the live position as a
    // "what would the engine play here" guess. Not a real prediction (their actual move is
    // hidden info), just a curiosity readout, computed once per position rather than looped.
    if (position.fen !== lastPredictedFen) {
      lastPredictedFen = position.fen;
      requestBestMove(position.fen, 20, 500).then((guess) => {
        if (guess && guess !== "(none)") pushStatus({ predictedMove: guess });
      });
    }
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
        width: 252px; background: rgba(22,24,29,0.96); backdrop-filter: blur(10px);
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

      .opp-card {
        margin-top: 2px; margin-bottom: 10px; background: rgba(255,255,255,0.03);
        border: 1px solid rgba(255,255,255,0.06); border-radius: 8px; padding: 9px 10px;
      }
      .opp-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
      .opp-name { font-size: 12px; font-weight: 700; color: #e8e8ec; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .opp-badge {
        font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; flex-shrink: 0;
        background: linear-gradient(135deg, #6ea8fe, #8a6bff); color: #fff;
      }
      .opp-sub { font-size: 10.5px; color: #8a8d98; margin-top: 2px; }
      .opp-row { display: flex; justify-content: space-between; font-size: 10.5px; color: #9a9da6; margin-top: 6px; }
      .opp-row b { color: #e8e8ec; }
      .opp-form { display: flex; gap: 4px; margin-top: 6px; }
      .opp-form span {
        width: 16px; height: 16px; border-radius: 5px; font-size: 9px; font-weight: 800;
        display: flex; align-items: center; justify-content: center; color: #15161a;
      }
      .opp-form .W { background: #3fb950; }
      .opp-form .L { background: #f85149; }
      .opp-form .D { background: #c9cdd6; }
      .opp-predicted {
        margin-top: 8px; font-size: 10.5px; color: #8a8d98; display: flex; justify-content: space-between;
      }
      .opp-predicted b { color: #ffd23f; font-family: ui-monospace, monospace; }
    </style>
    <div class="card" id="card">
      <div class="head" id="head">
        <div class="dot" id="dot"></div>
        <div class="title">Chess Auto Player</div>
        <div class="collapse" id="collapseBtn">—</div>
      </div>
      <div class="body" id="body">
        <div class="opp-card" id="oppCard" style="display:none;">
          <div class="opp-head">
            <div class="opp-name" id="oppName">—</div>
            <div class="opp-badge" id="oppBadge" style="display:none;"></div>
          </div>
          <div class="opp-sub" id="oppSub"></div>
          <div class="opp-row"><span>Pace / move</span><b id="oppPace">—</b></div>
          <div class="opp-form" id="oppForm"></div>
          <div class="opp-predicted"><span>Guessed reply</span><b id="oppPredicted">—</b></div>
        </div>

        <div class="status">
          <span>Color</span><b id="stColor">—</b>
          <span>Engine</span><b id="stEngine">—</b>
          <span>Last move</span><b id="stMove">—</b>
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
  const oppCard = $("oppCard");
  const oppName = $("oppName");
  const oppBadge = $("oppBadge");
  const oppSub = $("oppSub");
  const oppPace = $("oppPace");
  const oppForm = $("oppForm");
  const oppPredicted = $("oppPredicted");

  function applyModeVisibility() {
    autoOnlySettings.style.display = modeSel.value === "suggest" ? "none" : "block";
  }

  function renderOpponent(opp) {
    if (!opp) {
      oppCard.style.display = "none";
      return;
    }
    oppCard.style.display = "block";
    oppName.textContent = opp.username || opp.tagName || "—";

    if (opp.loading) {
      oppBadge.style.display = "none";
      oppSub.textContent = "looking up public profile…";
    } else if (opp.found) {
      const best = opp.ratings?.rapid || opp.ratings?.blitz || opp.ratings?.bullet;
      if (best) {
        oppBadge.style.display = "inline-block";
        oppBadge.textContent = (opp.title ? opp.title + " " : "") + best;
      } else {
        oppBadge.style.display = "none";
      }
      const parts = [];
      if (opp.ratings?.rapid) parts.push("rapid " + opp.ratings.rapid);
      if (opp.ratings?.blitz) parts.push("blitz " + opp.ratings.blitz);
      if (opp.ratings?.bullet) parts.push("bullet " + opp.ratings.bullet);
      oppSub.textContent = parts.length ? parts.join(" · ") : (opp.country || "public profile");
    } else {
      oppBadge.style.display = opp.tagRating ? "inline-block" : "none";
      if (opp.tagRating) oppBadge.textContent = String(opp.tagRating);
      oppSub.textContent = "no public profile (practice bot?)";
    }

    oppForm.innerHTML = "";
    (opp.recentGames || []).forEach((g) => {
      const span = document.createElement("span");
      span.className = g.result;
      span.textContent = g.result;
      span.title = g.oppRating ? `vs ${g.oppRating}` : "";
      oppForm.appendChild(span);
    });
  }

  function renderStatus(status, enabled) {
    stColor.textContent = status?.color ? (status.color === "white" ? "White" : "Black") : "detecting…";
    stMove.textContent = status?.lastMove || "—";
    oppPace.textContent = status?.oppAvgMs ? (status.oppAvgMs / 1000).toFixed(1) + "s" : "—";
    oppPredicted.textContent = status?.predictedMove || "—";
    renderOpponent(status?.opponent);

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
