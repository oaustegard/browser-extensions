// The new / edit label dialog and the Starter button, shared by the sidebar and the thread map. The dialog
// builds its own markup on first use; the page's stylesheet styles `dialog`.
import { labels, byId, newLabel, store, settings, setSetting, trainable, queueTrain, goldOf, yours, starters, fetchStarter, addStarter, esc, pct } from "./core.js";

// The published starter for label L, when there is one and L does not have that version yet.
export async function newStarterFor(L) {
  const s = (await starters()).find((x) => x.id === L?.id);
  return s && L.starter?.version !== s.version ? s : null;
}
export const starterTitle = (s) => `Add a starter: ${s.posts} posts Sonnet answered, and a spike trained on them that agrees with Sonnet on ${pct(s.test)} of the ${s.nTest} posts it did not train on`;
// The Starter button: adds the starter to L once ask(text) says yes. Returns a line saying what it did.
export async function takeStarter(L, ask) {
  const s = await newStarterFor(L);
  if (!s) return null;
  const mine = yours(L), own = mine.filter((c) => c.split !== "test").length;
  const after = !mine.length ? "" : own >= settings.every ? ` Your ${mine.length} answers stay, and the label retrains with them now.`
    : ` Your ${mine.length} answers stay, and the label retrains with them once ${settings.every} have come in.`;
  if (!await ask(`${starterTitle(s)}?${after} The starter's answers only train the label: your held-out answers still measure it, and the map and the sidebar do not show the starter's answers as yours.`)) return null;
  const r = addStarter(L, await fetchStarter(s), s);
  return r.spike ? `Added ${r.n} starter answers and the starter's spike.`
    : `Added ${r.n} starter answers. ${L.name}'s wording differs from the starter's, so the starter's spike was left out and the label retrains on them.`;
}

let dlg = null, editing = null, onDone = null;
const $ = (id) => dlg.querySelector("#" + id);

function build() {
  dlg = document.createElement("dialog");
  dlg.id = "labelDlg";
  dlg.innerHTML = `<form method="dialog" id="labelForm">
    <h3 id="labelDlgTitle">New label</h3>
    <p class="muted small">A label is one question the model answers for every post: yes or no, or a choice between two or more options, given one per line as <code>name: description</code>.</p>
    <label>Name <input type="text" id="lName" required placeholder="Sarcasm"></label>
    <label>Kind <select id="lType"><option value="noul">yes / no</option><option value="choice">choice</option></select></label>
    <label>Question <input type="text" id="lInstr" placeholder="Is this Bluesky post sarcastic?"></label>
    <label id="lYesL">Yes means <input type="text" id="lYes" placeholder="The post means the opposite of what it literally says."></label>
    <label id="lNoL">No means <input type="text" id="lNo" placeholder="The post means what it says."></label>
    <label id="lOptsL" hidden>Options <textarea id="lOpts" rows="5" placeholder="positive: Happy, pleased or approving.&#10;negative: Angry, sad or disapproving."></textarea></label>
    <label id="lMultiL" hidden><input type="checkbox" id="lMulti"> A post can take more than one option, as a news story about AI is both news and AI</label>
    <label>Gated by <select id="lGate"><option value="">nothing</option></select></label>
    <p class="muted small">When the gating label says yes, this label's chip is struck through. For example, Sentiment is gated by Sarcasm.</p>
    <p id="lErr" class="small err"></p>
    <div class="row end"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Save</button></div>
  </form>`;
  document.body.appendChild(dlg);
  $("lType").onchange = syncType;
  $("labelForm").addEventListener("submit", submit);
}
function syncType() { const ch = $("lType").value === "choice"; $("lOptsL").hidden = !ch; $("lMultiL").hidden = !ch; $("lYesL").hidden = ch; $("lNoL").hidden = ch; }

// Opens the dialog on label L, or on a new label when L is null. done(L) runs after a save.
export function openLabelDlg(L, done = () => {}) {
  if (!dlg) build();
  editing = L; onDone = done;
  $("labelDlgTitle").textContent = L ? `Edit ${L.name}` : "New label";
  $("lName").value = L?.name ?? ""; $("lType").value = L?.type ?? "noul"; $("lInstr").value = L?.instructions ?? "";
  $("lYes").value = L?.type === "noul" ? L.criteria.true : ""; $("lNo").value = L?.type === "noul" ? L.criteria.false : "";
  $("lOpts").value = L?.type === "choice" ? Object.entries(L.criteria).map(([k, v]) => `${k}: ${v}`).join("\n") : "";
  $("lMulti").checked = !!L?.multi;
  $("lGate").innerHTML = `<option value="">nothing</option>` + labels.filter((x) => x.type === "noul" && x !== L).map((x) => `<option value="${esc(x.id)}" ${L?.gatedBy === x.id ? "selected" : ""}>${esc(x.name)}</option>`).join("");
  $("lType").disabled = !!L?.cases.length;   // the answers already given name these options
  $("lErr").textContent = ""; syncType(); dlg.showModal();
}

function submit(e) {
  if (e.submitter?.value !== "ok") return;
  try {
    const name = $("lName").value.trim(), type = $("lType").value, instructions = $("lInstr").value.trim() || `Does this Bluesky post count as ${name}?`;
    if (!name) throw new Error("Give the label a name.");
    let criteria;
    if (type === "noul") criteria = { true: $("lYes").value.trim() || `The post is ${name}.`, false: $("lNo").value.trim() || `The post is not ${name}.` };
    else {
      criteria = {};
      for (const line of $("lOpts").value.split("\n")) { const i = line.indexOf(":"); const k = (i > 0 ? line.slice(0, i) : line).trim().toLowerCase().replace(/[^\w-]/g, "_"); if (k) criteria[k] = (i > 0 ? line.slice(i + 1) : line).trim() || k; }
      if (Object.keys(criteria).length < 2) throw new Error("A choice needs at least two options.");
      if (editing?.cases.length) { const used = new Set(editing.cases.flatMap((c) => goldOf(editing, c))); const gone = [...used].filter((o) => !(o in criteria)); if (gone.length) throw new Error(`Posts are answered ${gone.join(", ")}; keep those options.`); }
    }
    const gatedBy = $("lGate").value || undefined, multi = type === "choice" && $("lMulti").checked;
    if (editing?.multi && !multi && editing.cases.some((c) => goldOf(editing, c).length > 1)) throw new Error("Some posts are answered with more than one option; keep \"more than one option\" ticked.");
    let L = editing;
    if (L) {
      const changed = L.instructions !== instructions || JSON.stringify(L.criteria) !== JSON.stringify(criteria);
      Object.assign(L, { name, instructions, criteria, gatedBy, multi });
      if (changed && L.spike) L.newSince = Math.max(L.newSince, settings.every);   // the wording is part of the input: retrain
      store.put(L);
      if (changed && trainable(L).ok) queueTrain(L);
    } else {
      let id = name.toLowerCase().replace(/[^\w]+/g, "_").replace(/^_|_$/g, "") || "label";
      while (byId(id)) id += "_";
      L = newLabel({ id, name, type, multi, instructions, criteria, gatedBy });
      labels.push(L); store.put(L); setSetting("active", id);
    }
    onDone(L);
  } catch (err) { e.preventDefault(); $("lErr").textContent = err.message; }
}
