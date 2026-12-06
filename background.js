// background.js (MV3 service worker) — routes FEN requests to the offscreen document
// (service workers can die mid-WASM-init, so the actual stockfish worker lives in an
// offscreen page that stays alive as long as it's "in use").

let offscreenReady = false;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (existing.length > 0) {
    offscreenReady = true;
    return;
  }
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["WORKERS"],
    justification: "Run stockfish.js in a persistent worker for move calculation",
  });
  offscreenReady = true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_BEST_MOVE") {
    (async () => {
      await ensureOffscreen();
      chrome.runtime.sendMessage({ type: "ENGINE_GO", fen: msg.fen, skillLevel: msg.skillLevel, thinkMs: msg.thinkMs, requestId: msg.requestId });
    })();
    return false; // response comes later via a separate ENGINE_BESTMOVE message forwarded below
  }
  if (msg.type === "ENGINE_BESTMOVE") {
    // forward offscreen's result to whichever tab asked (tabId stashed by content script per-request)
    chrome.tabs.query({ active: true, url: "https://www.chess.com/*" }, (tabs) => {
      for (const t of tabs) {
        chrome.tabs.sendMessage(t.id, { type: "BEST_MOVE_RESULT", requestId: msg.requestId, move: msg.move });
      }
    });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ enabled: false, skillLevel: 14, myColor: "white", minThinkMs: 600, maxThinkMs: 2200, mode: "auto" });
});
