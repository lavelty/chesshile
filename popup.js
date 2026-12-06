const modeSel = document.getElementById("mode");
const skillSlider = document.getElementById("skill");
const skillVal = document.getElementById("skillVal");
const minThink = document.getElementById("minThink");
const maxThink = document.getElementById("maxThink");
const toggleBtn = document.getElementById("toggle");
const autoOnlySettings = document.getElementById("autoOnlySettings");
const statusDot = document.getElementById("statusDot");
const stColor = document.getElementById("stColor");
const stEngine = document.getElementById("stEngine");
const stMove = document.getElementById("stMove");

function applyModeVisibility() {
  autoOnlySettings.style.display = modeSel.value === "suggest" ? "none" : "block";
}

function renderStatus(status, enabled) {
  stColor.textContent = status?.color ? (status.color === "white" ? "White" : "Black") : "detecting…";
  stMove.textContent = status?.lastMove || "—";

  const engineLabels = {
    init: "starting…", "no-board": "no board found", watching: "watching", thinking: "thinking…",
    idle: "idle", stopped: "stopped",
  };
  stEngine.textContent = engineLabels[status?.engine] || status?.engine || "—";

  statusDot.className = "dot";
  if (!enabled) statusDot.classList.add("off");
  else if (status?.engine === "thinking") statusDot.classList.add("thinking");
  else if (status?.engine === "no-board") statusDot.classList.add("off");
  else statusDot.classList.add("on");
}

async function load() {
  const s = await chrome.storage.local.get([
    "enabled", "skillLevel", "minThinkMs", "maxThinkMs", "mode", "__status",
  ]);
  modeSel.value = s.mode || "auto";
  skillSlider.value = s.skillLevel ?? 14;
  skillVal.textContent = skillSlider.value;
  minThink.value = s.minThinkMs ?? 600;
  maxThink.value = s.maxThinkMs ?? 2200;
  applyModeVisibility();
  updateToggle(!!s.enabled);
  renderStatus(s.__status, !!s.enabled);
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

function updateToggle(enabled) {
  toggleBtn.textContent = enabled ? "Stop" : "Start";
  toggleBtn.className = enabled ? "on" : "off";
}

skillSlider.addEventListener("input", () => {
  skillVal.textContent = skillSlider.value;
  chrome.storage.local.set({ skillLevel: parseInt(skillSlider.value, 10) });
});

minThink.addEventListener("change", () => chrome.storage.local.set({ minThinkMs: parseInt(minThink.value, 10) }));
maxThink.addEventListener("change", () => chrome.storage.local.set({ maxThinkMs: parseInt(maxThink.value, 10) }));

toggleBtn.addEventListener("click", async () => {
  const s = await chrome.storage.local.get("enabled");
  await chrome.storage.local.set({ enabled: !s.enabled });
  updateToggle(!s.enabled);
});

load();
