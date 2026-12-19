"use strict";
/* Quality Inspection — shop floor app.
   Demo mode: localStorage. Production: wire Supabase (see README + supabase/schema.sql).
   Optional config: window.QI_SUPABASE = { url: "...", anonKey: "..." } set before app.js.
   No secrets in this file. The anon key is public by design; RLS protects data. */
const SUPABASE = (typeof window !== "undefined" && window.QI_SUPABASE) || null;
const LS_KEY = "qi_app_v1";
const ROLES = ["admin", "supervisor", "inspector", "viewer"];
const PERMS = {
  admin:      { design: true,  inspect: true,  reports: true,  users: true },
  supervisor: { design: true,  inspect: true,  reports: true,  users: false },
  inspector:  { design: false, inspect: true,  reports: false, users: false },
  viewer:     { design: false, inspect: false, reports: true,  users: false }
};
const FIELD_TYPES = [
  ["passfail", "Pass / Fail"], ["defect", "Defect tally counter"],
  ["numeric", "Numeric (USL / LSL)"], ["dropdown", "Dropdown"],
  ["checkbox", "Checkbox"], ["text", "Text note"]
];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const todayKey = d => { const x = new Date(d); return x.getFullYear() + "-" + String(x.getMonth()+1).padStart(2,"0") + "-" + String(x.getDate()).padStart(2,"0"); };

function seedData() {
  const sheetId = uid();
  const fields = [
    { id: uid(), type: "passfail", label: "Weld appearance OK", required: true, help: "No cracks, spatter, or missed welds" },
    { id: uid(), type: "defect", label: "Weld defects", required: false, help: "Tap + for each defect found" },
    { id: uid(), type: "numeric", label: "Hole position (mm)", required: true, usl: 25.30, lsl: 24.70, help: "Caliper, datum A" },
    { id: uid(), type: "numeric", label: "Bolt torque (Nm)", required: true, usl: 115, lsl: 95, help: "Torque wrench TW-04" },
    { id: uid(), type: "passfail", label: "Coating / paint OK", required: true, help: "No runs, bare metal, or damage" },
    { id: uid(), type: "dropdown", label: "Label check", required: true, options: ["Correct label", "Wrong label", "Label missing"] },
    { id: uid(), type: "checkbox", label: "Part in correct rack", required: false },
    { id: uid(), type: "text", label: "Note (optional)", required: false }
  ];
  const sheet = { id: sheetId, name: "Suspension Arm — Final Inspection", part: "SA-1042",
    line: "Line 3", station: "Final QC", status: "published", version: 1, fields, sample: true };
  const users = [
    { id: uid(), name: "Swaroop (sample)", role: "admin", sample: true },
    { id: uid(), name: "Priya Supervisor (sample)", role: "supervisor", sample: true },
    { id: uid(), name: "Marcus Inspector (sample)", role: "inspector", sample: true },
    { id: uid(), name: "Elena Inspector (sample)", role: "inspector", sample: true },
    { id: uid(), name: "Plant Viewer (sample)", role: "viewer", sample: true }
  ];
  const inspections = [];
  const defectPool = [["Weld defects", 3], ["Weld defects", 1], ["Coating / paint OK", 1], ["Label check", 1]];
  for (let i = 0; i < 18; i++) {
    const fail = i % 6 === 5;
    const t = new Date(); t.setHours(6 + Math.floor(i / 3), (i * 17) % 60, 0, 0);
    if (t > new Date()) t.setTime(Date.now() - (18 - i) * 20 * 60000);
    const defects = {};
    if (fail) { const d = defectPool[i % defectPool.length]; defects[d[0]] = d[1]; }
    inspections.push({ id: uid(), sheetId, sheetName: sheet.name, part: sheet.part, line: sheet.line,
      shift: t.getHours() < 14 ? "1st" : "2nd", operator: i % 2 ? "Marcus Inspector (sample)" : "Elena Inspector (sample)",
      ts: t.toISOString(), result: fail ? "fail" : "pass", defects, answers: {}, sample: true });
  }
  return { role: "admin", users, sheets: [sheet], inspections, seeded: true };
}

let DB;
try { DB = JSON.parse(localStorage.getItem(LS_KEY)) || null; } catch (e) { DB = null; }
if (!DB || !DB.sheets) { DB = seedData(); save(); }
function save() { try { localStorage.setItem(LS_KEY, JSON.stringify(DB)); } catch (e) {} }
const can = p => !!(PERMS[DB.role] && PERMS[DB.role][p]);

let view = "dashboard";
let inspectState = null;   // {sheetId, shift, operator, answers, startedAt, timerId, lastResult}
let designId = null;       // sheet being designed

const $app = document.getElementById("app");
const $tabs = document.getElementById("tabs");
const $role = document.getElementById("roleSelect");
$role.value = DB.role;
document.getElementById("modeBadge").textContent = SUPABASE ? "Supabase configured" : "Demo mode";
$role.addEventListener("change", () => {
  DB.role = $role.value; save();
  if (!allowedViews().includes(view)) view = allowedViews()[0];
  toast("Role: " + DB.role);
  render();
});

function allowedViews() {
  const v = ["dashboard"];
  if (can("inspect")) v.push("inspect");
  if (can("design")) v.push("sheets");
  if (can("reports")) v.push("reports");
  v.push("access");
  return v;
}
const VIEW_LABELS = { dashboard: "Dashboard", inspect: "Inspect", sheets: "Check Sheets", reports: "Reports", access: "Access" };

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2600);
}

function statsFor(list) {
  const total = list.length;
  const passed = list.filter(i => i.result === "pass").length;
  const failed = total - passed;
  const fpy = total ? Math.round(passed / total * 1000) / 10 : 0;
  const defects = {};
  list.forEach(i => Object.entries(i.defects || {}).forEach(([k, n]) => { defects[k] = (defects[k] || 0) + n; }));
  const top = Object.entries(defects).sort((a, b) => b[1] - a[1]);
  return { total, passed, failed, fpy, top };
}
function todayInspections() {
  const k = todayKey(new Date());
  return DB.inspections.filter(i => todayKey(i.ts) === k);
}

/* ---------- Dashboard ---------- */
function viewDashboard() {
  const list = todayInspections();
  const s = statsFor(list);
  const maxDef = s.top.length ? s.top[0][1] : 1;
  const hours = {};
  list.forEach(i => {
    const h = new Date(i.ts).getHours();
    hours[h] = hours[h] || { total: 0, pass: 0, fail: 0 };
    hours[h].total++; hours[h][i.result === "pass" ? "pass" : "fail"]++;
  });
  const hourRows = Object.keys(hours).sort((a, b) => a - b).map(h => {
    const x = hours[h];
    return `<tr><td>${String(h).padStart(2, "0")}:00</td><td>${x.total}</td><td>${x.pass}</td><td>${x.fail}</td><td>${x.total ? Math.round(x.pass / x.total * 100) : 0}%</td></tr>`;
  }).join("");
  const recent = [...DB.inspections].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 8).map(i =>
    `<tr><td>${new Date(i.ts).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})}</td>
     <td>${esc(i.part)} · ${esc(i.line)}</td><td>${esc(i.operator)}</td>
     <td><span class="pill ${i.result}">${i.result.toUpperCase()}</span></td></tr>`).join("");
  return `
  <div class="grid cols4">
    <div class="kpi ${s.fpy >= 95 ? "good" : s.fpy >= 85 ? "" : "bad"}"><div class="v">${s.fpy}%</div><div class="l">First pass yield (today)</div></div>
    <div class="kpi"><div class="v">${s.total}</div><div class="l">Inspected today</div></div>
    <div class="kpi good"><div class="v">${s.passed}</div><div class="l">Passed</div></div>
    <div class="kpi bad"><div class="v">${s.failed}</div><div class="l">Failed</div></div>
  </div>
  <div class="grid cols2" style="margin-top:14px">
    <section class="card"><h2>Top defects today</h2>
      ${s.top.length ? s.top.slice(0, 6).map(([k, n]) =>
        `<div class="bar-row"><span><strong>${esc(k)}</strong></span><span>${n}</span>
         <div class="bar"><div style="width:${Math.round(n / maxDef * 100)}%"></div></div></div>`).join("")
        : `<div class="empty">No defects recorded today. Good shift.</div>`}
    </section>
    <section class="card"><h2>Hourly tally</h2>
      ${hourRows ? `<table><thead><tr><th>Hour</th><th>Inspected</th><th>Pass</th><th>Fail</th><th>FPY</th></tr></thead><tbody>${hourRows}</tbody></table>`
        : `<div class="empty">No inspections yet today.</div>`}
    </section>
  </div>
  <section class="card"><h2>Recent submissions</h2>
    ${recent ? `<table><thead><tr><th>Time</th><th>Part · Line</th><th>Operator</th><th>Result</th></tr></thead><tbody>${recent}</tbody></table>`
      : `<div class="empty">Nothing submitted yet.</div>`}
  </section>`;
}

/* ---------- Inspect (fast) ---------- */
function publishedSheets() { return DB.sheets.filter(s => s.status === "published"); }
function fieldDone(f, v) {
  if (f.type === "passfail") return v === "pass" || v === "fail";
  if (f.type === "numeric") return v !== "" && v != null && !isNaN(Number(v));
  if (f.type === "defect") return true;
  if (f.type === "checkbox") return v === true;
  return v != null && String(v).trim() !== "";
}
function fieldFailed(f, v) {
  if (f.type === "passfail") return v === "fail";
  if (f.type === "numeric" && fieldDone(f, v)) {
    const n = Number(v);
    return (f.usl != null && n > f.usl) || (f.lsl != null && n < f.lsl);
  }
  if (f.type === "dropdown") return /wrong|missing|fail|reject/i.test(String(v || ""));
  return false;
}
function viewInspect() {
  const sheets = publishedSheets();
  if (!inspectState) {
    if (!sheets.length) return `<section class="card"><h2>Inspect</h2><div class="empty">No published check sheets. ${can("design") ? "Publish one in Check Sheets." : "Ask a supervisor to publish one."}</div></section>`;
    const ops = DB.users.filter(u => u.role === "inspector" || u.role === "supervisor" || u.role === "admin");
    return `<section class="card"><h2>Start inspection</h2>
      <p class="muted">Pick the sheet, tap Start. Everything after this is big buttons.</p>
      <label class="f" for="inSheet">Check sheet</label>
      <select id="inSheet">${sheets.map(s => `<option value="${s.id}">${esc(s.name)} · ${esc(s.part)} · ${esc(s.line)}</option>`).join("")}</select>
      <div class="row">
        <div><label class="f" for="inShift">Shift</label>
          <select id="inShift"><option>1st</option><option>2nd</option><option>3rd</option></select></div>
        <div><label class="f" for="inOperator">Operator</label>
          <select id="inOperator">${ops.map(u => `<option>${esc(u.name)}</option>`).join("") || "<option>Operator</option>"}</select></div>
      </div>
      <div style="height:14px"></div>
      <button class="btn primary" style="width:100%;min-height:84px;font-size:24px" data-act="start-inspect">START INSPECTION</button>
    </section>`;
  }
  const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
  if (!sheet) { inspectState = null; return viewInspect(); }
  const a = inspectState.answers;
  const req = sheet.fields.filter(f => f.required);
  const doneReq = req.filter(f => fieldDone(f, a[f.id])).length;
  const pct = req.length ? Math.round(doneReq / req.length * 100) : 100;
  const fieldsHtml = sheet.fields.map(f => {
    const v = a[f.id];
    const cls = fieldFailed(f, v) ? "failed" : fieldDone(f, v) && f.type !== "defect" ? "done" : "";
    let body = "";
    if (f.type === "passfail") {
      body = `<div class="pf">
        <button class="pass ${v === "pass" ? "sel-pass" : ""}" data-act="pf" data-f="${f.id}" data-v="pass">✓ PASS</button>
        <button class="fail ${v === "fail" ? "sel-fail" : ""}" data-act="pf" data-f="${f.id}" data-v="fail">✕ FAIL</button></div>`;
    } else if (f.type === "defect") {
      body = `<div class="counter">
        <button data-act="count" data-f="${f.id}" data-d="-1" aria-label="Minus one">−</button>
        <div class="count">${Number(v) || 0}</div>
        <button class="plus" data-act="count" data-f="${f.id}" data-d="1" aria-label="Plus one defect">+</button>
        <span class="muted">defects</span></div>`;
    } else if (f.type === "numeric") {
      const ok = fieldDone(f, v) && !fieldFailed(f, v);
      const ng = fieldFailed(f, v);
      body = `<div class="numwrap">
        <input type="number" inputmode="decimal" step="any" placeholder="Enter value" value="${v == null ? "" : esc(v)}"
          data-num="${f.id}" aria-label="${esc(f.label)}">
        <div class="spec ${ok ? "ok" : ng ? "ng" : ""}">${f.lsl != null ? f.lsl : "—"} to ${f.usl != null ? f.usl : "—"}<br>${ok ? "IN SPEC" : ng ? "OUT OF SPEC" : "spec"}</div></div>`;
    } else if (f.type === "dropdown") {
      body = `<div class="choices">${(f.options || []).map(o =>
        `<button class="${v === o ? "sel" : ""}" data-act="choice" data-f="${f.id}" data-v="${esc(o)}">${esc(o)}</button>`).join("")}</div>`;
    } else if (f.type === "checkbox") {
      body = `<label class="bigcheck"><input type="checkbox" data-check="${f.id}" ${v ? "checked" : ""}><span>Done</span></label>`;
    } else {
      body = `<input type="text" placeholder="Type note" value="${esc(v || "")}" data-text="${f.id}" aria-label="${esc(f.label)}">`;
    }
    return `<div class="field ${cls}"><div class="flabel">${esc(f.label)}${f.required ? ' <span class="req">*</span>' : ""}</div>
      ${f.help ? `<div class="fhelp">${esc(f.help)}</div>` : ""}${body}</div>`;
  }).join("");
  return `
  ${inspectState.lastResult ? `<div class="result-banner ${inspectState.lastResult}">Last part: ${inspectState.lastResult.toUpperCase()} — next part ready</div>` : ""}
  <section class="card">
    <div class="inspect-head">
      <div><h2 style="margin:0">${esc(sheet.name)}</h2>
      <div class="muted">${esc(sheet.part)} · ${esc(sheet.line)} · ${esc(sheet.station || "")} · Shift ${esc(inspectState.shift)} · ${esc(inspectState.operator)}</div></div>
      <div class="timer" id="timer">00:00</div>
    </div>
    <div class="progress"><div style="width:${pct}%"></div></div>
    <div class="muted small">${doneReq} of ${req.length} required checks done</div>
  </section>
  ${fieldsHtml}
  <div class="submit-bar">
    <div class="btn-row">
      <button class="btn" data-act="stop-inspect">Stop</button>
      <button class="btn primary" style="flex:2 1 220px;min-height:84px;font-size:22px" data-act="submit-next">SUBMIT &amp; NEXT PART →</button>
    </div>
  </div>`;
}
function startTimer() {
  clearInterval(inspectState && inspectState.timerId);
  if (!inspectState) return;
  inspectState.timerId = setInterval(() => {
    const el = document.getElementById("timer");
    if (!el || !inspectState) { clearInterval(inspectState && inspectState.timerId); return; }
    const sec = Math.floor((Date.now() - inspectState.startedAt) / 1000);
    el.textContent = String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0");
  }, 500);
}
function submitInspection() {
  const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
  const a = inspectState.answers;
  const missing = sheet.fields.filter(f => f.required && !fieldDone(f, a[f.id]));
  if (missing.length) { toast("Missing: " + missing.map(f => f.label).join(", ")); return; }
  const defects = {};
  let failed = false;
  sheet.fields.forEach(f => {
    if (fieldFailed(f, a[f.id])) { failed = true; defects[f.label] = (defects[f.label] || 0) + 1; }
    if (f.type === "defect" && Number(a[f.id]) > 0) { defects[f.label] = (defects[f.label] || 0) + Number(a[f.id]); failed = true; }
  });
  const result = failed ? "fail" : "pass";
  DB.inspections.push({ id: uid(), sheetId: sheet.id, sheetName: sheet.name, part: sheet.part,
    line: sheet.line, shift: inspectState.shift, operator: inspectState.operator,
    ts: new Date().toISOString(), result, defects, answers: { ...a } });
  save();
  inspectState.answers = {};
  inspectState.lastResult = result;
  inspectState.startedAt = Date.now();
  toast("Saved: " + result.toUpperCase());
  render(); window.scrollTo(0, 0);
}

/* ---------- Check sheets + designer ---------- */
function viewSheets() {
  if (designId) return viewDesigner();
  const items = DB.sheets.map(s => `
    <div class="sheet-item">
      <div><div class="t">${esc(s.name)}</div>
      <div class="muted small">${esc(s.part)} · ${esc(s.line)} · ${esc(s.station || "")} · ${s.fields.length} checks · v${s.version || 1}</div></div>
      <span class="pill ${s.status === "published" ? "pub" : "draft"}">${esc(s.status)}</span>
      <div class="btn-row" style="flex:1 1 100%">
        <button class="btn small-btn primary" data-act="design" data-id="${s.id}">Design / Edit</button>
        <button class="btn small-btn" data-act="toggle-pub" data-id="${s.id}">${s.status === "published" ? "Unpublish" : "Publish"}</button>
        <button class="btn small-btn" data-act="dup-sheet" data-id="${s.id}">Duplicate</button>
        <button class="btn small-btn danger" data-act="del-sheet" data-id="${s.id}">Delete</button>
      </div>
    </div>`).join("");
  return `<section class="card"><h2>Check sheets</h2>
    <p class="muted">Design once, inspectors tap. Published sheets appear in Inspect.</p>
    <button class="btn primary" style="width:100%" data-act="new-sheet">+ NEW CHECK SHEET</button>
    <div style="height:14px"></div>${items || `<div class="empty">No check sheets yet.</div>`}
  </section>`;
}
function viewDesigner() {
  const s = DB.sheets.find(x => x.id === designId);
  if (!s) { designId = null; return viewSheets(); }
  const fieldEditors = s.fields.map((f, idx) => `
    <div class="field-edit">
      <div class="head"><span class="type-tag">${esc((FIELD_TYPES.find(t => t[0] === f.type) || [])[1] || f.type)}</span>
        <span class="row narrow" style="flex:0 0 auto">
          <button class="icon-btn" data-act="move" data-i="${idx}" data-d="-1" aria-label="Move up">↑</button>
          <button class="icon-btn" data-act="move" data-i="${idx}" data-d="1" aria-label="Move down">↓</button>
          <button class="icon-btn" data-act="del-field" data-i="${idx}" aria-label="Delete field">✕</button>
        </span></div>
      <label class="f">Label</label>
      <input type="text" value="${esc(f.label)}" data-bind="label" data-i="${idx}">
      <label class="f">Help text (optional)</label>
      <input type="text" value="${esc(f.help || "")}" data-bind="help" data-i="${idx}">
      ${f.type === "numeric" ? `<div class="row">
        <div><label class="f">LSL (min)</label><input type="number" step="any" value="${f.lsl == null ? "" : f.lsl}" data-bind="lsl" data-i="${idx}"></div>
        <div><label class="f">USL (max)</label><input type="number" step="any" value="${f.usl == null ? "" : f.usl}" data-bind="usl" data-i="${idx}"></div></div>` : ""}
      ${f.type === "dropdown" ? `<label class="f">Options (one per line)</label>
        <textarea data-bind="options" data-i="${idx}">${esc((f.options || []).join("\n"))}</textarea>` : ""}
      <label class="switch" style="margin-top:10px"><input type="checkbox" data-bind="required" data-i="${idx}" ${f.required ? "checked" : ""}> Required</label>
    </div>`).join("");
  const preview = s.fields.map(f =>
    `<div class="field"><div class="flabel">${esc(f.label)}${f.required ? ' <span class="req">*</span>' : ""}</div>
     ${f.help ? `<div class="fhelp">${esc(f.help)}</div>` : ""}
     <div class="muted small" style="margin-top:6px">${esc((FIELD_TYPES.find(t => t[0] === f.type) || [])[1] || f.type)}${f.type === "numeric" ? ` · spec ${f.lsl == null ? "—" : f.lsl} to ${f.usl == null ? "—" : f.usl}` : ""}${f.type === "dropdown" ? " · " + esc((f.options || []).join(" / ")) : ""}</div></div>`).join("");
  return `<div class="design-grid">
    <section class="card">
      <div class="btn-row"><button class="btn small-btn" data-act="back-sheets">← All sheets</button>
      <button class="btn small-btn" data-act="toggle-pub" data-id="${s.id}">${s.status === "published" ? "Unpublish" : "Publish"}</button></div>
      <h2 style="margin-top:12px">Design check sheet</h2>
      <label class="f">Sheet name</label><input type="text" value="${esc(s.name)}" data-meta="name">
      <div class="row">
        <div><label class="f">Part number</label><input type="text" value="${esc(s.part)}" data-meta="part"></div>
        <div><label class="f">Line</label><input type="text" value="${esc(s.line)}" data-meta="line"></div>
        <div><label class="f">Station</label><input type="text" value="${esc(s.station || "")}" data-meta="station"></div>
      </div>
      <h3>Checks (${s.fields.length})</h3>
      ${fieldEditors || `<div class="empty">No checks yet. Add one below.</div>`}
      <label class="f" for="newType">Add check</label>
      <div class="row">
        <select id="newType">${FIELD_TYPES.map(t => `<option value="${t[0]}">${t[1]}</option>`).join("")}</select>
        <button class="btn primary narrow" data-act="add-field">+ ADD</button>
      </div>
      <p class="muted small">Changes save automatically on this device. Publish when ready for inspectors.</p>
    </section>
    <section class="card"><h2>Live preview</h2><p class="muted small">What the inspector sees, in order.</p>${preview || `<div class="empty">Add a check to preview.</div>`}</section>
  </div>`;
}

/* ---------- Reports ---------- */
let reportFilter = { line: "", shift: "", result: "" };
function filteredInspections() {
  return DB.inspections.filter(i =>
    (!reportFilter.line || i.line === reportFilter.line) &&
    (!reportFilter.shift || i.shift === reportFilter.shift) &&
    (!reportFilter.result || i.result === reportFilter.result));
}
function viewReports() {
  const lines = [...new Set(DB.inspections.map(i => i.line))];
  const list = [...filteredInspections()].sort((a, b) => b.ts.localeCompare(a.ts));
  const s = statsFor(list);
  const rows = list.slice(0, 100).map(i => `<tr>
    <td>${new Date(i.ts).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"})}</td>
    <td>${esc(i.sheetName)}<div class="muted small">${esc(i.part)} · ${esc(i.line)} · Shift ${esc(i.shift)}</div></td>
    <td>${esc(i.operator)}</td>
    <td>${esc(Object.entries(i.defects || {}).map(([k, n]) => k + " ×" + n).join(", ") || "—")}</td>
    <td><span class="pill ${i.result}">${i.result.toUpperCase()}</span></td></tr>`).join("");
  return `<section class="card"><h2>Reports</h2>
    <div class="row">
      <div><label class="f">Line</label><select data-filter="line"><option value="">All lines</option>
        ${lines.map(l => `<option ${reportFilter.line === l ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>
      <div><label class="f">Shift</label><select data-filter="shift"><option value="">All shifts</option>
        ${["1st", "2nd", "3rd"].map(x => `<option ${reportFilter.shift === x ? "selected" : ""}>${x}</option>`).join("")}</select></div>
      <div><label class="f">Result</label><select data-filter="result"><option value="">Pass + Fail</option>
        <option value="pass" ${reportFilter.result === "pass" ? "selected" : ""}>Pass</option>
        <option value="fail" ${reportFilter.result === "fail" ? "selected" : ""}>Fail</option></select></div>
    </div>
    <p><strong>${s.total}</strong> inspections · <strong>${s.fpy}%</strong> FPY · ${s.passed} pass · ${s.failed} fail</p>
    <button class="btn navy" data-act="csv">⬇ EXPORT CSV</button>
    <div style="height:10px"></div>
    ${rows ? `<table><thead><tr><th>When</th><th>Sheet</th><th>Operator</th><th>Defects</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">No inspections match.</div>`}
  </section>`;
}
function exportCsv() {
  const list = filteredInspections();
  const head = "timestamp,sheet,part,line,shift,operator,result,defects\n";
  const body = list.map(i => [i.ts, i.sheetName, i.part, i.line, i.shift, i.operator, i.result,
    Object.entries(i.defects || {}).map(([k, n]) => k + " x" + n).join("; ")]
    .map(v => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"').join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([head + body], { type: "text/csv" }));
  a.download = "inspections-" + todayKey(new Date()) + ".csv";
  a.click(); URL.revokeObjectURL(a.href);
  toast("CSV exported");
}

/* ---------- Access ---------- */
function viewAccess() {
  const matrix = ROLES.map(r => `<tr><td><strong>${r}</strong></td>
    <td>${PERMS[r].design ? "✓" : "—"}</td><td>${PERMS[r].inspect ? "✓" : "—"}</td>
    <td>${PERMS[r].reports ? "✓" : "—"}</td><td>${PERMS[r].users ? "✓" : "—"}</td></tr>`).join("");
  const users = DB.users.map(u => `<tr><td>${esc(u.name)}</td><td>${esc(u.role)}</td>
    <td>${can("users") ? `<button class="btn small-btn danger" data-act="del-user" data-id="${u.id}">Remove</button>` : ""}</td></tr>`).join("");
  return `
  <section class="card"><h2>Role-based access</h2>
    <p class="muted">You are acting as <strong>${esc(DB.role)}</strong>. Switch roles at the top to see permissions change.
    In production, Supabase login + row-level security enforces this on the server (see supabase/schema.sql).</p>
    <table><thead><tr><th>Role</th><th>Design sheets</th><th>Inspect</th><th>Reports</th><th>Manage users</th></tr></thead>
    <tbody>${matrix}</tbody></table>
  </section>
  <section class="card"><h2>Users</h2>
    ${users ? `<table><thead><tr><th>Name</th><th>Role</th><th></th></tr></thead><tbody>${users}</tbody></table>` : `<div class="empty">No users.</div>`}
    ${can("users") ? `<h3>Add user</h3><div class="row">
      <input type="text" id="newUserName" placeholder="Name">
      <select id="newUserRole">${ROLES.map(r => `<option>${r}</option>`).join("")}</select>
      <button class="btn primary narrow" data-act="add-user">+ ADD</button></div>`
      : `<p class="muted small">Only Admin can manage users.</p>`}
  </section>
  <section class="card"><h2>Demo data</h2>
    <p class="muted">Sample sheet, users, and inspections are labeled "(sample)". Remove them before real use.</p>
    <div class="btn-row">
      <button class="btn danger" data-act="remove-sample">Remove sample data</button>
      <button class="btn" data-act="reset-demo">Reset demo</button>
    </div>
  </section>`;
}

/* ---------- Render + events ---------- */
function render() {
  const views = allowedViews();
  if (!views.includes(view)) view = views[0];
  $tabs.innerHTML = views.map(v =>
    `<button class="tab ${v === view ? "active" : ""}" data-view="${v}">${VIEW_LABELS[v]}</button>`).join("");
  $app.innerHTML =
    view === "dashboard" ? viewDashboard() :
    view === "inspect" ? viewInspect() :
    view === "sheets" ? viewSheets() :
    view === "reports" ? viewReports() : viewAccess();
  if (view === "inspect" && inspectState) startTimer();
}
document.addEventListener("click", e => {
  const tab = e.target.closest("[data-view]");
  if (tab) { view = tab.dataset.view; render(); window.scrollTo(0, 0); return; }
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const act = b.dataset.act;
  const sheet = designId ? DB.sheets.find(s => s.id === designId) : null;
  if (act === "start-inspect") {
    inspectState = { sheetId: document.getElementById("inSheet").value,
      shift: document.getElementById("inShift").value,
      operator: document.getElementById("inOperator").value,
      answers: {}, startedAt: Date.now(), lastResult: null };
    render(); window.scrollTo(0, 0);
  } else if (act === "stop-inspect") { clearInterval(inspectState.timerId); inspectState = null; render(); }
  else if (act === "submit-next") submitInspection();
  else if (act === "pf") { inspectState.answers[b.dataset.f] = b.dataset.v; render(); }
  else if (act === "choice") { inspectState.answers[b.dataset.f] = b.dataset.v; render(); }
  else if (act === "count") {
    const f = b.dataset.f;
    inspectState.answers[f] = Math.max(0, (Number(inspectState.answers[f]) || 0) + Number(b.dataset.d));
    render();
  }
  else if (act === "new-sheet") {
    const s = { id: uid(), name: "New check sheet", part: "", line: "", station: "",
      status: "draft", version: 1,
      fields: [{ id: uid(), type: "passfail", label: "Visual check OK", required: true }] };
    DB.sheets.unshift(s); save(); designId = s.id; render();
  }
  else if (act === "design") { designId = b.dataset.id; render(); window.scrollTo(0, 0); }
  else if (act === "back-sheets") { designId = null; render(); }
  else if (act === "toggle-pub") {
    const s = DB.sheets.find(x => x.id === b.dataset.id);
    s.status = s.status === "published" ? "draft" : "published";
    if (s.status === "published") s.version = (s.version || 1) + 1;
    save(); toast(s.name + ": " + s.status); render();
  }
  else if (act === "dup-sheet") {
    const s = DB.sheets.find(x => x.id === b.dataset.id);
    const copy = JSON.parse(JSON.stringify(s));
    copy.id = uid(); copy.name += " (copy)"; copy.status = "draft"; copy.version = 1;
    copy.fields.forEach(f => { f.id = uid(); }); delete copy.sample;
    DB.sheets.unshift(copy); save(); toast("Duplicated"); render();
  }
  else if (act === "del-sheet") {
    if (!confirm("Delete this check sheet?")) return;
    DB.sheets = DB.sheets.filter(x => x.id !== b.dataset.id);
    if (designId === b.dataset.id) designId = null;
    save(); render();
  }
  else if (act === "add-field" && sheet) {
    const type = document.getElementById("newType").value;
    const f = { id: uid(), type, label: "New check", required: true };
    if (type === "numeric") { f.lsl = 0; f.usl = 100; }
    if (type === "dropdown") f.options = ["OK", "Not OK"];
    sheet.fields.push(f); save(); render();
  }
  else if (act === "del-field" && sheet) { sheet.fields.splice(Number(b.dataset.i), 1); save(); render(); }
  else if (act === "move" && sheet) {
    const i = Number(b.dataset.i), j = i + Number(b.dataset.d);
    if (j < 0 || j >= sheet.fields.length) return;
    [sheet.fields[i], sheet.fields[j]] = [sheet.fields[j], sheet.fields[i]];
    save(); render();
  }
  else if (act === "csv") exportCsv();
  else if (act === "add-user") {
    const name = document.getElementById("newUserName").value.trim();
    if (!name) { toast("Enter a name"); return; }
    DB.users.push({ id: uid(), name, role: document.getElementById("newUserRole").value });
    save(); render();
  }
  else if (act === "del-user") { DB.users = DB.users.filter(u => u.id !== b.dataset.id); save(); render(); }
  else if (act === "remove-sample") {
    DB.users = DB.users.filter(u => !u.sample);
    DB.sheets = DB.sheets.filter(s => !s.sample);
    DB.inspections = DB.inspections.filter(i => !i.sample);
    designId = null; inspectState = null; save(); toast("Sample data removed"); render();
  }
  else if (act === "reset-demo") {
    if (!confirm("Reset all demo data?")) return;
    DB = seedData(); $role.value = DB.role; designId = null; inspectState = null; save(); render();
  }
});
document.addEventListener("input", e => {
  const el = e.target;
  if (el.dataset.num && inspectState) {
    inspectState.answers[el.dataset.num] = el.value;
    const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
    const f = sheet.fields.find(x => x.id === el.dataset.num);
    const spec = el.parentElement.querySelector(".spec");
    if (spec && f) {
      const ok = fieldDone(f, el.value) && !fieldFailed(f, el.value);
      const ng = fieldFailed(f, el.value);
      spec.className = "spec " + (ok ? "ok" : ng ? "ng" : "");
      spec.innerHTML = (f.lsl == null ? "—" : f.lsl) + " to " + (f.usl == null ? "—" : f.usl) +
        "<br>" + (ok ? "IN SPEC" : ng ? "OUT OF SPEC" : "spec");
    }
    return;
  }
  if (el.dataset.text && inspectState) { inspectState.answers[el.dataset.text] = el.value; return; }
  if (el.dataset.check && inspectState) { inspectState.answers[el.dataset.check] = el.checked; render(); return; }
  const sheet = designId ? DB.sheets.find(s => s.id === designId) : null;
  if (sheet && el.dataset.meta) { sheet[el.dataset.meta] = el.value; save(); return; }
  if (sheet && el.dataset.bind) {
    const f = sheet.fields[Number(el.dataset.i)];
    const k = el.dataset.bind;
    if (k === "required") f.required = el.checked;
    else if (k === "usl" || k === "lsl") f[k] = el.value === "" ? null : Number(el.value);
    else if (k === "options") f.options = el.value.split("\n").map(x => x.trim()).filter(Boolean);
    else f[k] = el.value;
    save();
  }
});
document.addEventListener("change", e => {
  const el = e.target;
  if (el.dataset.filter) { reportFilter[el.dataset.filter] = el.value; render(); }
  if (designId && el.dataset.bind) render(); // refresh preview after editing a field
});
render();
