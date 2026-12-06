// offscreen.js — hosts the actual stockfish worker, speaks UCI, returns best move string.
// FILL: download a single-file stockfish build (e.g. "stockfish-nnue-16-single.js" from
// https://github.com/lichess-org/stockfish.wasm releases, pick the non-threaded .js+.wasm pair
// so it runs in a plain Worker without SharedArrayBuffer/COOP-COEP headers) into ./stockfish/
// and name it stockfish.js below. Mismatched filename is the #1 cause of "engine never responds".

const engine = new Worker("stockfish/stockfish.js");
let uciReady = false;
let currentRequestId = null;
let currentSkillLevel = 14;

engine.onerror = (e) => {
  console.error("[ChessBot/offscreen] worker error:", e.message, e);
};

engine.postMessage("uci");

engine.onmessage = (e) => {
  const line = typeof e.data === "string" ? e.data : e.data?.data;
  if (!line) return;

  if (line === "uciok") {
    uciReady = true;
    engine.postMessage("setoption name Skill Level value " + currentSkillLevel);
    engine.postMessage("isready");
    return;
  }

  if (line.startsWith("bestmove")) {
    const parts = line.split(" ");
    const move = parts[1]; // uci format e.g. "e2e4" or "e7e8q"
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

      currentRequestId = msg.requestId;
      engine.postMessage("position fen " + msg.fen);
      engine.postMessage("go movetime " + (msg.thinkMs || 1000));
    } catch (err) {
      chrome.runtime.sendMessage({ type: "ENGINE_BESTMOVE", requestId: msg.requestId, move: null, error: String(err) });
    }
  })();
});
