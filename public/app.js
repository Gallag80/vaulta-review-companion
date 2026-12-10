// Applicant app. All AI calls, rules and data live on the server; this file only shows them.
const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const res = await fetch("/api/" + path, {
    method: opts.body ? "POST" : "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
};

const SAMPLE_LABELS = {
  jordan_bill_good: "Electric bill (kitchen table)",
  jordan_bill_dark: "Electric bill (late at night)",
  jordan_old_statement: "Old bank statement",
  denise_cert_good: "Marriage certificate",
  denise_cert_thumb: "Marriage certificate (quick shot)",
  denise_cert_partial: "Marriage certificate (county copy)",
  maya_license_blurry: "License (back room light)",
  maya_license_good: "License (by the window)",
  tyler_bill_cropped: "Power bill (quick snap)",
  tyler_bill_blurry: "Power bill (walking)",
  tyler_bill_good: "Power bill (flat on desk)",
  other_person_id: "Roommate's license",
};
const RESULT_TITLES = {
  ready: "Ready to send",
  fix: "One thing to fix",
  cannot_read: "We can't read this yet",
  wrong_document: "This isn't the right document",
  unchecked: "We couldn't check this photo",
};

let personas = [];
let chosen = null;
let caseId = null;
let state = null;
let selected = null; // { dataUrl, sampleId }
let lastUpload = null;

function show(screen) {
  for (const s of ["s-status", "s-upload", "s-sent"]) $(s).classList.toggle("hidden", s !== screen);
}

function personaCard(p, el) {
  el.innerHTML = "";
  const n = document.createElement("div");
  n.className = "name";
  n.textContent = `${p.first_name}, ${p.age}`;
  const m = document.createElement("div");
  m.className = "meta";
  m.textContent = `${p.device} · ${p.city}`;
  const c = document.createElement("p");
  c.textContent = p.card;
  const q = document.createElement("p");
  q.className = "quote";
  q.textContent = `“${p.quote}” (Vaulta ${p.source_interview})`;
  el.append(n, m, c, q);
}

async function loadPersonas() {
  personas = (await api("personas")).personas;
  const box = $("personas");
  for (const p of personas) {
    const el = document.createElement("div");
    el.className = "card persona";
    personaCard(p, el);
    el.onclick = () => {
      chosen = p.id;
      document.querySelectorAll(".persona").forEach((x) => x.classList.remove("on"));
      el.classList.add("on");
      $("go").disabled = false;
      $("go").textContent = `Start as ${p.first_name}`;
    };
    box.append(el);
  }
  const last = localStorage.getItem("rc_case");
  if (last) $("resume").classList.remove("hidden");
}

async function openCase(id) {
  caseId = id;
  localStorage.setItem("rc_case", id);
  const u = new URL(location.href);
  u.searchParams.set("case", id);
  history.replaceState(null, "", u);
  $("start").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("case-id").textContent = id;
  await loadStatus();
}

async function loadStatus() {
  show("s-status");
  $("status-loading").classList.remove("hidden");
  $("status-body").classList.add("hidden");
  try {
    state = await api(`cases/${caseId}/status`);
  } catch (e) {
    $("status-loading").textContent = e.message;
    if (/not found/i.test(e.message)) localStorage.removeItem("rc_case");
    return;
  }
  const { case: c, card, ai } = state;
  const p = personas.find((x) => x.first_name === c.first_name);
  if (p) personaCard(p, $("persona-card"));
  $("hello").textContent = `Hi, ${c.first_name}`;
  $("headline").textContent = card.headline;
  $("body").textContent = card.body;
  const decided = ["approved", "rejected"].includes(c.status);
  $("eyebrow").textContent = decided ? "Review complete" : c.status === "doc_submitted" ? "Document received" : "Account review";
  $("facts").classList.toggle("hidden", decided);
  $("range").textContent = card.range_text || "No estimate yet";
  $("next").textContent = card.next_update || "—";
  const steps = [
    ["ID and selfie", "done"],
    ["A person reviews your account", decided ? "done" : "now"],
    ["Start investing", c.status === "approved" ? "now" : ""],
  ];
  $("steps").innerHTML = "";
  for (const [t, s] of steps) {
    const li = document.createElement("li");
    li.className = s;
    const d = document.createElement("span");
    d.className = "dot";
    li.append(d, document.createTextNode(t));
    $("steps").append(li);
  }
  const canUpload = card.show_upload && c.upload_allowed && c.status === "in_review";
  $("add-doc").classList.toggle("hidden", !canUpload);
  $("add-doc").textContent = c.attempts > 0 ? "Continue adding your document" : "Add document";
  $("ai-note").textContent = ai.fallback
    ? "Standard message shown (the assistant was unavailable)."
    : "Written by Vaulta's assistant from your review status. A person decides every account.";
  $("status-loading").classList.add("hidden");
  $("status-body").classList.remove("hidden");
}

function renderSamples() {
  const box = $("samples");
  box.innerHTML = "";
  for (const id of state.case.samples) {
    const b = document.createElement("button");
    b.className = "sample";
    const img = document.createElement("img");
    img.src = `/docs/${id}.jpg`;
    img.alt = SAMPLE_LABELS[id] || id;
    const s = document.createElement("span");
    s.textContent = SAMPLE_LABELS[id] || id;
    b.append(img, s);
    b.onclick = async () => {
      document.querySelectorAll(".sample").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      // Block "Check" until the new photo has loaded, so the previous photo is never sent by mistake.
      selected = null;
      $("check").disabled = true;
      const blob = await (await fetch(`/docs/${id}.jpg`)).blob();
      selected = { dataUrl: await toDataUrl(blob), sampleId: id };
      previewSelected();
    };
    box.append(b);
  }
}

function toDataUrl(blob) {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.readAsDataURL(blob);
  });
}

// Shrink a phone photo before sending (max 1600px, JPEG).
async function shrink(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = url; });
  const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  URL.revokeObjectURL(url);
  return c.toDataURL("image/jpeg", 0.85);
}

function previewSelected() {
  $("preview").src = selected.dataUrl;
  $("preview").classList.remove("hidden");
  $("check").disabled = false;
  $("result").classList.add("hidden");
  $("send").classList.add("hidden");
  $("send-anyway").classList.add("hidden");
}

async function openUpload() {
  try {
    await api(`cases/${caseId}/upload-started`, { body: { source: "status_card" } });
  } catch (e) {
    alertBox(e.message);
    return;
  }
  selected = null;
  $("req-doc").textContent = `We asked for ${state.case.requested_document}. We'll check the photo in a few seconds before a person sees it.`;
  $("preview").classList.add("hidden");
  $("check").disabled = true;
  $("result").classList.add("hidden");
  $("send").classList.add("hidden");
  $("send-anyway").classList.add("hidden");
  renderSamples();
  show("s-upload");
}

function alertBox(msg) {
  $("result").className = "result fix";
  $("result").classList.remove("hidden");
  $("result-t").textContent = "Sorry";
  $("result-m").textContent = msg;
  $("result-a").textContent = "";
}

async function runCheck() {
  if (!selected) return;
  $("check").disabled = true;
  $("checking").classList.remove("hidden");
  $("result").classList.add("hidden");
  try {
    const r = await api(`cases/${caseId}/precheck`, { body: { image: selected.dataUrl, sample_id: selected.sampleId } });
    lastUpload = r;
    $("result").className = `result ${r.result}`;
    $("result-t").textContent = RESULT_TITLES[r.result] || r.result;
    $("result-m").textContent = r.message;
    $("result-a").textContent = r.result === "ready" ? "" : `Try ${r.attempt} of ${r.max_attempts}.`;
    $("result").classList.remove("hidden");
    $("send").classList.toggle("hidden", !r.can_send);
    $("send-anyway").classList.toggle("hidden", !r.can_send_anyway);
    $("check").textContent = "Check this photo";
  } catch (e) {
    alertBox(e.message);
  } finally {
    $("checking").classList.add("hidden");
    $("check").disabled = false;
  }
}

async function sendDoc(anyway) {
  if (!lastUpload) return;
  try {
    await api(`cases/${caseId}/submit`, { body: { upload_id: lastUpload.upload_id, send_anyway: anyway } });
    show("s-sent");
  } catch (e) {
    alertBox(e.message);
  }
}

$("go").onclick = async () => {
  $("go").disabled = true;
  try {
    const r = await api("cases", { body: { persona_id: chosen, tester: $("tester").value.trim() } });
    await openCase(r.id);
  } catch (e) {
    $("go").disabled = false;
    alert(e.message);
  }
};
$("resume").onclick = () => openCase(localStorage.getItem("rc_case"));
$("refresh").onclick = loadStatus;
$("add-doc").onclick = openUpload;
$("back1").onclick = loadStatus;
$("check").onclick = runCheck;
$("send").onclick = () => sendDoc(false);
$("send-anyway").onclick = () => sendDoc(true);
$("to-status").onclick = loadStatus;
$("switch").onclick = () => {
  localStorage.removeItem("rc_case");
  location.href = "/";
};
$("file").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  document.querySelectorAll(".sample").forEach((x) => x.classList.remove("on"));
  selected = null;
  $("check").disabled = true;
  selected = { dataUrl: await shrink(f), sampleId: null };
  previewSelected();
};

(async () => {
  await loadPersonas();
  const fromUrl = new URL(location.href).searchParams.get("case");
  if (fromUrl) openCase(fromUrl);
})();
