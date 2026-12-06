// offscreen.js — hosts the actual stockfish worker, speaks UCI, returns a (humanized) move.
//
// Humanization: chess.com's fair-play detection isn't about *how* a move gets clicked — it's
// behavioral, comparing your move history against engine output regardless of input method.
// Always returning literally the engine's #1 line at skill 20 with sub-second think times is a
// near-100% engine-correlation signature and gets flagged fast (as happened here). MultiPV asks
// stockfish for its top N lines instead of just one, and pickMove() below chooses among them with
// a skill-scaled weighted random instead of always taking #1 — cuts the correlation percentage
// without needing to touch Skill Level's own (fairly coarse) weakening.

const engine = new Worker("stockfish/stockfish.js");
let uciReady = false;
let currentRequestId = null;
let currentSkillLevel = 14;
const MULTIPV = 4;

let multipvLines = {}; // multipv index -> first move of that line's pv

engine.onerror = (e) => {
  console.error("[ChessBot/offscreen] worker error:", e.message, e);
};

engine.postMessage("uci");

function pickMove(candidates, skillLevel) {
  if (candidates.length <= 1) return candidates[0];
  const s = Math.max(0, Math.min(20, skillLevel ?? 14));
  // decay close to 0 => always take the top line; closer to 1 => nearly uniform across lines.
  // skill 20 stays heavily peaked on #1, skill 0 spreads out a lot more.
  const decay = 0.1 + (20 - s) * 0.035;
  const weights = candidates.map((_, i) => Math.pow(decay, i));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < candidates.length; i++) {
    r -= weights[i];
    if (r <= 0) return candidates[i];
  }
  return candidates[0];
}

engine.onmessage = (e) => {
  const line = typeof e.data === "string" ? e.data : e.data?.data;
  if (!line) return;

  if (line === "uciok") {
    uciReady = true;
    engine.postMessage("setoption name MultiPV value " + MULTIPV);
    engine.postMessage("setoption name Skill Level value " + currentSkillLevel);
    engine.postMessage("isready");
    return;
  }

  if (line.startsWith("info") && line.includes(" pv ")) {
    const mpvMatch = line.match(/multipv (\d+)/);
    const pvMatch = line.match(/\spv\s(\S+)/);
    if (mpvMatch && pvMatch) {
      multipvLines[parseInt(mpvMatch[1], 10)] = pvMatch[1];
    }
    return;
  }

  if (line.startsWith("bestmove")) {
    const parts = line.split(" ");
    const topMove = parts[1]; // uci format e.g. "e2e4" or "e7e8q" — stockfish's own #1 choice

    const candidates = Object.keys(multipvLines)
      .map((k) => parseInt(k, 10))
      .sort((a, b) => a - b)
      .map((k) => multipvLines[k])
      .filter(Boolean);
    multipvLines = {};

    const pool = candidates.length > 0 ? candidates : (topMove && topMove !== "(none)" ? [topMove] : []);
    const move = pool.length > 0 ? pickMove(pool, currentSkillLevel) : topMove;

    chrome.runtime.sendMessage({ type: "ENGINE_BESTMOVE", requestId: currentRequestId, move });
  }
};

function waitUntilReady(timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (uciReady) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("engine init timeout"));
      setTimeout(check, 50);
    };
    check();
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "ENGINE_GO") return;

  (async () => {
    try {
      await waitUntilReady();

      if (msg.skillLevel !== currentSkillLevel) {
        currentSkillLevel = msg.skillLevel;
        engine.postMessage("setoption name Skill Level value " + currentSkillLevel);
      }

      multipvLines = {};
      currentRequestId = msg.requestId;
      engine.postMessage("position fen " + msg.fen);
      engine.postMessage("go movetime " + (msg.thinkMs || 1000));
    } catch (err) {
      chrome.runtime.sendMessage({ type: "ENGINE_BESTMOVE", requestId: msg.requestId, move: null, error: String(err) });
    }
  })();
});
