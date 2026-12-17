import { normalizeBase } from "./lib/rank.js";
import { APPS, APP_NAMES } from "./lib/config.js";

const $ = (id) => document.getElementById(id);
const defaults = { autoNavigate: false, openIn: "current", bases: {} };
chrome.storage.sync.get(defaults).then((s) => {
  $("autoNavigate").checked = s.autoNavigate; $("openIn").value = s.openIn;
  for (const a of APPS) $(a).value = s.bases[a] ?? "";
});
$("autoNavigate").onchange = () => chrome.storage.sync.set({ autoNavigate: $("autoNavigate").checked });
$("openIn").onchange = () => chrome.storage.sync.set({ openIn: $("openIn").value });
$("sc").onclick = (e) => { e.preventDefault(); chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };

$("save").onclick = async () => {
  const bases = {}, bad = [];
  for (const a of APPS) {
    const raw = $(a).value.trim();
    if (!raw) continue;
    const b = normalizeBase(raw);
    if (b) { bases[a] = b; $(a).value = b; } else bad.push(APP_NAMES[a]);
  }
  if (bad.length) { $("msg").textContent = `Not a valid URL: ${bad.join(", ")}`; return; }
  const origins = [...new Set(Object.values(bases).map((b) => new URL(b).origin + "/*"))];
  // Must run inside the click: Chrome only shows the permission prompt for a user gesture.
  const ok = origins.length ? await chrome.permissions.request({ origins }) : true;
  await chrome.storage.sync.set({ bases });
  const granted = await chrome.runtime.sendMessage({ type: "register" });
  $("msg").textContent = !ok ? "Saved, but access was not granted: the hotkey palette won't open on those pages (the toolbar button still works)."
    : `Saved. Active on ${granted.length} site${granted.length === 1 ? "" : "s"}; reload open Atlassian tabs.`;
};
