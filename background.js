// background.js (MV3 service worker) — routes FEN requests to the offscreen document
// (service workers can die mid-WASM-init, so the actual stockfish worker lives in an
// offscreen page that stays alive as long as it's "in use").

let offscreenReady = false;
let offscreenCreating = null;
const pendingTabs = new Map(); // requestId -> tabId

async function ensureOffscreen() {
  if (offscreenReady) return;
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = (async () => {
    const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (existing.length === 0) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "Run stockfish.js in a persistent worker for move calculation",
      });
    }
    offscreenReady = true;
  })();
  return offscreenCreating;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_BEST_MOVE") {
    if (sender.tab) pendingTabs.set(msg.requestId, sender.tab.id);
    (async () => {
      try {
        await ensureOffscreen();
        chrome.runtime.sendMessage({ type: "ENGINE_GO", fen: msg.fen, skillLevel: msg.skillLevel, thinkMs: msg.thinkMs, requestId: msg.requestId });
      } catch (err) {
        console.error("[ChessBot/bg] ensureOffscreen failed:", err);
        const tabId = pendingTabs.get(msg.requestId);
        pendingTabs.delete(msg.requestId);
        if (tabId) chrome.tabs.sendMessage(tabId, { type: "BEST_MOVE_RESULT", requestId: msg.requestId, move: null });
      }
    })();
    return false; // response comes later via a separate ENGINE_BESTMOVE message forwarded below
  }
  if (msg.type === "ENGINE_BESTMOVE") {
    const tabId = pendingTabs.get(msg.requestId);
    pendingTabs.delete(msg.requestId);
    if (tabId) {
      chrome.tabs.sendMessage(tabId, { type: "BEST_MOVE_RESULT", requestId: msg.requestId, move: msg.move }).catch(() => {});
    } else {
      // requester tab unknown (e.g. offscreen doc restarted) — broadcast to every chess.com tab as a fallback
      chrome.tabs.query({ url: "https://www.chess.com/*" }, (tabs) => {
        for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: "BEST_MOVE_RESULT", requestId: msg.requestId, move: msg.move }).catch(() => {});
      });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({
    enabled: false, skillLevel: 14, minThinkMs: 3000, maxThinkMs: 10000, mode: "auto", adaptiveTiming: true,
  });
});
