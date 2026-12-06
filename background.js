// background.js (MV3 service worker) — routes FEN requests to the offscreen document
// (service workers can die mid-WASM-init, so the actual stockfish worker lives in an
// offscreen page that stays alive as long as it's "in use").

let offscreenReady = false;
let offscreenCreating = null;
const pendingTabs = new Map(); // requestId -> tabId

// ---------------------------------------------------------------------------------------------
// engine request queue — stockfish is a single-threaded, single-search-at-a-time engine, but
// content.js can legitimately fire two independent requests close together: "what's my best
// move" and "what would the opponent play" (the red-arrow guess). Without serialization here,
// a second ENGINE_GO sent while the first search is still running would make offscreen.js
// overwrite its one `currentRequestId` and attribute the eventual bestmove to the WRONG request
// — which is exactly the "it tells me to play the opponent's move" bug. Queue instead: only one
// GET_BEST_MOVE is ever in flight against the engine at a time, the rest wait their turn.
// ---------------------------------------------------------------------------------------------

let engineBusy = false;
let engineQueue = []; // { fen, skillLevel, thinkMs, requestId }
let engineJobTimeout = null;

function processEngineQueue() {
  if (engineBusy || engineQueue.length === 0) return;
  engineBusy = true;
  const job = engineQueue[0];

  // safety valve: if the engine never reports back (crashed worker, dropped message), don't
  // wedge the queue forever — fail this job out after its think time plus slack and move on.
  engineJobTimeout = setTimeout(() => {
    engineJobTimeout = null;
    engineQueue = engineQueue.filter((j) => j.requestId !== job.requestId);
    engineBusy = false;
    const tabId = pendingTabs.get(job.requestId);
    pendingTabs.delete(job.requestId);
    if (tabId) chrome.tabs.sendMessage(tabId, { type: "BEST_MOVE_RESULT", requestId: job.requestId, move: null }).catch(() => {});
    processEngineQueue();
  }, (job.thinkMs || 1000) + 6000);

  (async () => {
    try {
      await ensureOffscreen();
      chrome.runtime.sendMessage({ type: "ENGINE_GO", fen: job.fen, skillLevel: job.skillLevel, thinkMs: job.thinkMs, requestId: job.requestId });
    } catch (err) {
      console.error("[ChessBot/bg] ensureOffscreen failed:", err);
      if (engineJobTimeout) {
        clearTimeout(engineJobTimeout);
        engineJobTimeout = null;
      }
      engineQueue = engineQueue.filter((j) => j.requestId !== job.requestId);
      engineBusy = false;
      const tabId = pendingTabs.get(job.requestId);
      pendingTabs.delete(job.requestId);
      if (tabId) chrome.tabs.sendMessage(tabId, { type: "BEST_MOVE_RESULT", requestId: job.requestId, move: null }).catch(() => {});
      processEngineQueue();
    }
  })();
}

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

// ---------------------------------------------------------------------------------------------
// CDP-level input injection — chess.com's move-commit path apparently checks for a trusted
// input event (isTrusted) somewhere in its pointer handling: plain JS-dispatched PointerEvents
// move the piece visually but never get the opponent bot to reply, while a real mouse drag does.
// chrome.debugger's Input.dispatchMouseEvent goes through Chrome's own input pipeline instead of
// the page's JS event dispatch, so it's indistinguishable from real hardware input to the page —
// this is the same technique CDP-based automation (Puppeteer/Playwright) relies on.
// ---------------------------------------------------------------------------------------------

const debuggedTabs = new Set();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function debuggerAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (err && !/already attach/i.test(err.message || "")) return reject(new Error(err.message));
      debuggedTabs.add(tabId);
      resolve();
    });
  });
}

function debuggerSendCommand(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      resolve(result);
    });
  });
}

async function ensureDebuggerAttached(tabId) {
  if (debuggedTabs.has(tabId)) return;
  await debuggerAttach(tabId);
}

async function detachTab(tabId) {
  if (!debuggedTabs.has(tabId)) return;
  await new Promise((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
  debuggedTabs.delete(tabId);
}

// Chrome's "started debugging this browser" infobar is drawn by the browser chrome itself, not
// the page — there is no API, flag, or manifest key that hides or suppresses it while attached.
// Re-attaching before every single move (and detaching right after) made the bar flash on and
// off constantly, which reads as *more* noticeable than just leaving it up. So: attach once,
// stay attached for as long as the extension is enabled, detach only on Stop. One bar appearing
// once beats it popping in and out on every move.
async function cdpDrag(tabId, points) {
  await ensureDebuggerAttached(tabId);
  for (const p of points) {
    const type = p.t === "down" ? "mousePressed" : p.t === "up" ? "mouseReleased" : "mouseMoved";
    await debuggerSendCommand(tabId, "Input.dispatchMouseEvent", {
      type, x: p.x, y: p.y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1,
    });
    if (p.delay) await sleep(p.delay);
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) debuggedTabs.delete(source.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => debuggedTabs.delete(tabId));

async function detachAllDebuggers() {
  for (const tabId of Array.from(debuggedTabs)) {
    await new Promise((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
    debuggedTabs.delete(tabId);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.enabled && changes.enabled.newValue === false) {
    detachAllDebuggers();
  }
});

// ---------------------------------------------------------------------------------------------
// opponent public profile — chess.com's public read-only API (no auth needed, CORS-open).
// Only returns anything for real accounts; chess.com's own practice bots (Iron Pawn, Grook, ...)
// aren't real accounts and 404 here, which the panel shows plainly rather than guessing.
// ---------------------------------------------------------------------------------------------

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.json();
}

async function fetchOpponentProfile(username) {
  const uname = encodeURIComponent(username.trim().toLowerCase());
  const [profile, stats] = await Promise.all([
    fetchJson(`https://api.chess.com/pub/player/${uname}`).catch(() => null),
    fetchJson(`https://api.chess.com/pub/player/${uname}/stats`).catch(() => null),
  ]);
  if (!profile) return { found: false };

  let recentGames = [];
  try {
    const archives = await fetchJson(`https://api.chess.com/pub/player/${uname}/games/archives`);
    const lastArchiveUrl = archives?.archives?.[archives.archives.length - 1];
    if (lastArchiveUrl) {
      const archive = await fetchJson(lastArchiveUrl);
      const games = archive?.games || [];
      recentGames = games.slice(-5).reverse().map((g) => {
        const white = g.white?.username?.toLowerCase() === uname;
        const me = white ? g.white : g.black;
        const opp = white ? g.black : g.white;
        let result = "D";
        if (me?.result === "win") result = "W";
        else if (opp?.result === "win") result = "L";
        return { result, oppRating: opp?.rating, timeClass: g.time_class };
      });
    }
  } catch {
    // archives are a nice-to-have; profile/stats alone are still useful
  }

  const ratingOf = (key) => stats?.[key]?.last?.rating ?? null;
  return {
    found: true,
    username: profile.username,
    title: profile.title || null,
    name: profile.name || null,
    country: profile.country || null,
    ratings: {
      rapid: ratingOf("chess_rapid"),
      blitz: ratingOf("chess_blitz"),
      bullet: ratingOf("chess_bullet"),
    },
    recentGames,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_OPPONENT_PROFILE") {
    (async () => {
      try {
        sendResponse({ ok: true, profile: await fetchOpponentProfile(msg.username) });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
  if (msg.type === "CDP_DRAG") {
    const tabId = sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "no tab" });
      return false;
    }
    (async () => {
      try {
        await cdpDrag(tabId, msg.points);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true; // async sendResponse
  }
  if (msg.type === "GET_BEST_MOVE") {
    if (sender.tab) pendingTabs.set(msg.requestId, sender.tab.id);
    engineQueue.push({ fen: msg.fen, skillLevel: msg.skillLevel, thinkMs: msg.thinkMs, requestId: msg.requestId });
    processEngineQueue();
    return false; // response comes later via a separate ENGINE_BESTMOVE message forwarded below
  }
  if (msg.type === "ENGINE_BESTMOVE") {
    if (engineJobTimeout) {
      clearTimeout(engineJobTimeout);
      engineJobTimeout = null;
    }
    // drop whichever job this result belongs to (normally the front of the queue — serialized
    // one-at-a-time below — but filter defensively instead of assuming queue[0] in case of any
    // stray/duplicate message) and free the engine up for the next queued request.
    engineQueue = engineQueue.filter((j) => j.requestId !== msg.requestId);
    engineBusy = false;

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

    processEngineQueue();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({
    enabled: false, skillLevel: 14, minThinkMs: 3000, maxThinkMs: 10000, mode: "auto", adaptiveTiming: true,
  });
});
