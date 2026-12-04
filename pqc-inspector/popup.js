/* global chrome */
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const send = (msg) => chrome.runtime.sendMessage(msg);

// The test opens this page in a tab of its own and names the tab to inspect with ?tab=.
const forced = new URLSearchParams(location.search).get("tab");
let tabId;

function verdictText(o) {
  if (!o.verdict) return ["not checked", "muted"];
  if (o.verdict.pq) return [`PQC · ${o.verdict.group}`, "pq"];
  return [o.verdict.group ? `not PQC · ${o.verdict.group}` : o.verdict.reason, "nopq"];
}

async function render(s) {
  s = s || (await send({ type: "status", tabId }));
  const main = s.origins.find((o) => o.main);
  $("site").textContent = s.site || "No website in this tab";
  const verdict = $("verdict");
  if (s.siteAllowed) [verdict.textContent, verdict.className] = ["Allowed: nothing is blocked on this site", "muted"];
  else if (s.siteBlocked) [verdict.textContent, verdict.className] = ["On the block list", "nopq"];
  else if (main && main.verdict) {
    verdict.textContent = (main.verdict.pq ? "Post-quantum: " : "Not post-quantum: ") + main.verdict.reason;
    verdict.className = main.verdict.pq ? "pq" : "nopq";
  } else [verdict.textContent, verdict.className] = [s.site ? "Not checked yet" : "", "muted"];

  const act = (label, msg, cls = "") => el("button", { textContent: label, className: cls, onclick: async () => {
    await send({ ...msg, tabId, reload: true });
    window.close();
  } });
  const actions = [];
  if (s.site) {
    if (s.siteBlocked) actions.push(act("Unblock this site and reload", { type: "unblock", host: s.site }, "primary"));
    else if (!s.siteAllowed) actions.push(act("Block this site", { type: "block", host: s.site }, main?.verdict && !main.verdict.pq ? "primary" : ""));
    const mode = (m) => ({ type: "siteMode", site: s.site, mode: m });
    if (s.siteAllowed) {
      const b = act("Stop allowing this site", mode("default"));
      b.title = "The block list applies to this site's pages again";
      actions.push(b);
    } else if (!s.siteBlocked) {
      if (!s.strict) actions.push(act("Block non-PQC requests on this site", mode("strict")));
      if (s.strict || s.blockedHere.length) {
        const b = act("Allow non-PQC requests on this site", mode("allowed"), "primary");
        b.title = "Nothing this site's pages load is blocked, servers on the block list included";
        actions.push(b);
      }
    }
  }
  $("actions").replaceChildren(...actions);

  const unchecked = s.origins.filter((o) => !o.verdict).length;
  const failing = s.origins.filter((o) => o.verdict && !o.verdict.pq).length;
  $("note").textContent = s.inspecting ? "Checking…"
    : s.origins.length ? `${s.origins.length} server(s): ${failing} not post-quantum, ${unchecked} not checked.` : "";

  $("origins").replaceChildren(...s.origins.map((o) => {
    const [text, cls] = verdictText(o);
    return el("tr", { title: `${o.count} request(s): ${o.types.join(", ")}${o.blocked ? `; ${o.blocked} blocked` : ""}` },
      el("td", { textContent: o.origin.replace(/^https:\/\//, "") + (o.main ? " (page)" : "") }),
      el("td", { className: `v ${cls}`, textContent: text + (o.blocked ? ` · ${o.blocked} blocked` : "") }));
  }));
  $("inspect").disabled = !unchecked || s.inspecting;

  for (const k of ["inspectOnOpen", "autoInspect", "autoBlock", "exemptLocal"]) $(k).checked = s.settings[k];
  $("mode").value = s.settings.mode;

  const list = (id, obj, label, msgFor, tip) => {
    const entries = Object.entries(obj).sort(([a], [b]) => a.localeCompare(b));
    $(id).replaceChildren(...(entries.length
      ? entries.map(([host, meta]) => el("li", { title: meta.reason ? `${meta.reason}${meta.auto ? " (added automatically)" : ""}` : `since ${meta.since}` },
          el("span", { textContent: host }),
          el("button", { textContent: label, title: tip, onclick: async () => { await send(msgFor(host)); render(); } })))
      : [el("li", { className: "muted", textContent: "None" })]));
  };
  $("here").replaceChildren(...(s.blockedHere.length
    ? s.blockedHere.map((b) => el("li", { title: `${b.reason}${b.auto ? " (added automatically)" : ""}` },
        el("span", { textContent: b.host }),
        el("button", { textContent: "Unblock", title: "Takes the server off the block list, marks it allowed and reloads the page", onclick: async () => {
          await send({ type: "unblock", host: b.host, tabId, reload: true });
          render();
        } })))
    : [el("li", { className: "muted", textContent: "None" })]));
  $("all-count").textContent = `(${Object.keys(s.blocked).length} on block list, ${Object.keys(s.strictSites).length} blocking non-PQC, ${Object.keys(s.allowed).length} allowed)`;
  list("blocked", s.blocked, "Remove", (host) => ({ type: "forget", host }), "Takes the server off the block list");
  list("strict", s.strictSites, "Remove", (site) => ({ type: "siteMode", site, mode: "default" }), "The site's non-PQC requests are no longer blocked");
  list("allowed", s.allowed, "Remove", (host) => ({ type: "forget", host }), "Takes the site off the allowed list; the block list applies to it again");
}

async function runInspect(force) {
  $("note").textContent = "Checking…";
  $("inspect").disabled = $("recheck").disabled = true;
  const s = await send({ type: "inspect", tabId, force });
  $("recheck").disabled = false;
  render(s);
}

for (const id of ["mode", "inspectOnOpen", "autoInspect", "autoBlock", "exemptLocal"]) {
  $(id).addEventListener("change", async (e) => {
    const value = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    await send({ type: "settings", patch: { [id]: value } });
    render();
  });
}
$("inspect").addEventListener("click", () => runInspect(false));
$("recheck").addEventListener("click", () => runInspect(true));
$("copylog").addEventListener("click", async () => {
  const log = await send({ type: "log" });
  await navigator.clipboard.writeText(log.map((l) => JSON.stringify(l)).join("\n"));
  $("copylog").textContent = "Copied to clipboard";
});

(async () => {
  tabId = forced ? Number(forced) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
  const s = await send({ type: "status", tabId });
  await render(s);
  if (s.settings.inspectOnOpen && s.origins.some((o) => !o.verdict)) runInspect(false);
})();
