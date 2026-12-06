const modeSel = document.getElementById("mode");
const colorSel = document.getElementById("color");
const skillSlider = document.getElementById("skill");
const skillVal = document.getElementById("skillVal");
const minThink = document.getElementById("minThink");
const maxThink = document.getElementById("maxThink");
const toggleBtn = document.getElementById("toggle");
const autoOnlySettings = document.getElementById("autoOnlySettings");

function applyModeVisibility() {
  autoOnlySettings.style.display = modeSel.value === "suggest" ? "none" : "block";
}

async function load() {
  const s = await chrome.storage.local.get(["enabled", "skillLevel", "myColor", "minThinkMs", "maxThinkMs", "mode"]);
  modeSel.value = s.mode || "auto";
  colorSel.value = s.myColor || "white";
  skillSlider.value = s.skillLevel ?? 14;
  skillVal.textContent = skillSlider.value;
  minThink.value = s.minThinkMs ?? 600;
  maxThink.value = s.maxThinkMs ?? 2200;
  applyModeVisibility();
  updateToggle(!!s.enabled);
}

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

colorSel.addEventListener("change", () => {
  chrome.storage.local.set({ myColor: colorSel.value });
});

minThink.addEventListener("change", () => chrome.storage.local.set({ minThinkMs: parseInt(minThink.value, 10) }));
maxThink.addEventListener("change", () => chrome.storage.local.set({ maxThinkMs: parseInt(maxThink.value, 10) }));

toggleBtn.addEventListener("click", async () => {
  const s = await chrome.storage.local.get("enabled");
  await chrome.storage.local.set({ enabled: !s.enabled });
  updateToggle(!s.enabled);
});

load();
