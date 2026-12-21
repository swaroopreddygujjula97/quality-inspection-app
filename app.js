"use strict";
/* Quality Inspection — multi-tenant SaaS (no build, no CDN).
   Demo mode (default): everything in localStorage, works fully offline.
   Live mode: set window.QI_SUPABASE = { url, anonKey } before this script.
   Supabase is called with plain fetch: Auth REST + PostgREST. The anon key
   is public by design; row-level security (supabase/schema.sql) protects
   data. Never put the service_role key in frontend code.
   Pricing is display-only with a waitlist; there is no checkout. */
const SUPABASE = (typeof window !== "undefined" && window.QI_SUPABASE) || null;
const LIVE = !!(SUPABASE && SUPABASE.url && SUPABASE.anonKey);
const LS_KEY = "qi_app_v1";
const SESSION_KEY = "qi_session_v1";
const PENDING_KEY = "qi_pending_bootstrap_v1";
const ROLES = ["admin", "supervisor", "inspector", "viewer"];
const PERMS = {
  admin:      { design: true,  inspect: true,  reports: true,  users: true,  settings: true,  audit: true },
  supervisor: { design: true,  inspect: true,  reports: true,  users: false, settings: false, audit: true },
  inspector:  { design: false, inspect: true,  reports: false, users: false, settings: false, audit: false },
  viewer:     { design: false, inspect: false, reports: true,  users: false, settings: false, audit: false }
};
const FIELD_TYPES = [
  ["passfail", "Pass / Fail"], ["defect", "Defect tally counter"],
  ["numeric", "Numeric (USL / LSL)"], ["dropdown", "Dropdown"],
  ["checkbox", "Checkbox"], ["text", "Text note"]
];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const uuid = () => (typeof crypto !== "undefined" && crypto.randomUUID)
  ? crypto.randomUUID()
  : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ""));
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const todayKey = d => { const x = new Date(d); return x.getFullYear() + "-" + String(x.getMonth()+1).padStart(2,"0") + "-" + String(x.getDate()).padStart(2,"0"); };
const canFor = (role, perm) => !!(PERMS[role] && PERMS[role][perm]);

/* ---------- Pure logic (unit-tested in tests/logic.test.js) ---------- */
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
/* Designer validation: plain-language issues, each optionally tied to a
   check index so Publish can jump straight to the first problem. */
function sheetIssues(sheet) {
  const issues = [];
  if (!sheet) return [{ message: "Check sheet not found" }];
  if (!String(sheet.name || "").trim()) issues.push({ meta: "name", message: "Add a sheet name" });
  if (!String(sheet.part || "").trim()) issues.push({ meta: "part", message: "Add the part number" });
  if (!String(sheet.line || "").trim()) issues.push({ meta: "line", message: "Add the line" });
  if (!String(sheet.station || "").trim()) issues.push({ meta: "station", message: "Add the station" });
  const fields = sheet.fields || [];
  if (!fields.length) issues.push({ message: "Add at least one check" });
  fields.forEach((f, i) => {
    const n = "Check " + (i + 1);
    if (!String(f.label || "").trim()) issues.push({ field: i, message: n + ": add what should be checked" });
    if (f.type === "numeric") {
      const lo = f.lsl == null || f.lsl === "" ? null : Number(f.lsl);
      const hi = f.usl == null || f.usl === "" ? null : Number(f.usl);
      if (lo == null || isNaN(lo) || hi == null || isNaN(hi))
        issues.push({ field: i, message: n + ": add Minimum (LSL) and Maximum (USL)" });
      else if (lo > hi)
        issues.push({ field: i, message: n + ": Minimum (LSL) is higher than Maximum (USL)" });
    }
    if (f.type === "dropdown" &&
        (f.options || []).filter(o => String(o).trim()).length < 2)
      issues.push({ field: i, message: n + ": add at least two answer choices" });
  });
  return issues;
}
/* ---------- Master data (admin-managed) ---------- */
const MASTER_KINDS = ["parts", "lines", "stations", "shifts"];
function normalizeMaster(org) {
  org = org || {};
  const cleanList = v => [...new Set((Array.isArray(v) ? v : [])
    .map(x => String(x == null ? "" : x).trim()).filter(Boolean))];
  const parts = [];
  (Array.isArray(org.parts) ? org.parts : []).forEach(x => {
    const number = String((x && x.number) || "").trim();
    const name = String((x && x.name) || "").trim();
    if (number && !parts.some(q => q.number.toLowerCase() === number.toLowerCase()))
      parts.push({ number, name });
  });
  return { parts, lines: cleanList(org.lines),
    stations: cleanList(org.stations),
    shifts: cleanList(org.shifts).length ? cleanList(org.shifts) : ["1st", "2nd", "3rd"] };
}
function addMasterItem(org, kind, value, extra) {
  const m = normalizeMaster(org);
  if (kind === "parts") {
    const number = String(value || "").trim(), name = String(extra || "").trim();
    if (!number) return { ok: false, error: "Enter a part number" };
    if (m.parts.some(q => q.number.toLowerCase() === number.toLowerCase()))
      return { ok: false, error: "Part " + number + " is already in the list" };
    m.parts.push({ number, name });
  } else if (MASTER_KINDS.includes(kind)) {
    const v = String(value || "").trim();
    if (!v) return { ok: false, error: "Type a name first" };
    if (m[kind].some(q => q.toLowerCase() === v.toLowerCase()))
      return { ok: false, error: v + " is already in the list" };
    m[kind].push(v);
  } else return { ok: false, error: "Unknown list" };
  Object.assign(org, m);
  return { ok: true };
}
function removeMasterItem(org, kind, value) {
  const m = normalizeMaster(org);
  if (kind === "parts") m.parts = m.parts.filter(q => q.number !== value);
  else if (MASTER_KINDS.includes(kind)) m[kind] = m[kind].filter(q => q !== value);
  Object.assign(org, m);
  return m;
}
function findPart(org, number) {
  const n = String(number || "").trim().toLowerCase();
  return normalizeMaster(org).parts.find(q => q.number.toLowerCase() === n) || null;
}
function groupStats(list, keyFn) {
  const groups = {};
  list.forEach(i => {
    const k = keyFn(i) || "—";
    groups[k] = groups[k] || { key: k, total: 0, passed: 0, failed: 0 };
    groups[k].total++;
    groups[k][i.result === "pass" ? "passed" : "failed"]++;
  });
  return Object.values(groups).map(g => ({
    ...g, fpy: g.total ? Math.round(g.passed / g.total * 1000) / 10 : 0
  }));
}
const trendByDay = list => groupStats(list, i => todayKey(i.ts)).sort((a, b) => a.key.localeCompare(b.key));
function pareto(list) {
  const { top } = statsFor(list);
  const total = top.reduce((sum, [, n]) => sum + n, 0);
  let running = 0;
  return top.map(([label, count]) => {
    running += count;
    return { label, count, pct: total ? Math.round(count / total * 1000) / 10 : 0,
             cumulative: total ? Math.round(running / total * 1000) / 10 : 0 };
  });
}
/* Offline queue: enqueue is idempotent per inspection id. */
function enqueue(queue, item) {
  if (!queue.some(q => q.id === item.id)) queue.push(item);
  return queue;
}
function dequeue(queue, id) {
  const i = queue.findIndex(q => q.id === id);
  if (i >= 0) queue.splice(i, 1);
  return queue;
}

/* ---------- Seed + local state ---------- */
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
    { id: uid(), name: "Swaroop (sample)", email: "", role: "admin", sample: true },
    { id: uid(), name: "Priya Supervisor (sample)", email: "", role: "supervisor", sample: true },
    { id: uid(), name: "Marcus Inspector (sample)", email: "", role: "inspector", sample: true },
    { id: uid(), name: "Elena Inspector (sample)", email: "", role: "inspector", sample: true },
    { id: uid(), name: "Plant Viewer (sample)", email: "", role: "viewer", sample: true }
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
  return { role: "admin", users, sheets: [sheet], inspections, seeded: true,
    org: { id: uid(), name: "Demo Plant", plant: "Sample plant", plan: "free", sample: true,
           lines: ["Line 1", "Line 2", "Line 3"], shifts: ["1st", "2nd", "3rd"],
           parts: [{ number: "SA-1042", name: "Suspension Arm" }], stations: ["Final QC", "Weld Cell"] },
    invites: [], audit: [], waitlist: [], queue: [], demoUser: null };
}
function migrate(db) {
  db.org = db.org || { id: uid(), name: "", plant: "", plan: "free",
    lines: ["Line 1", "Line 2", "Line 3"], shifts: ["1st", "2nd", "3rd"] };
  Object.assign(db.org, normalizeMaster(db.org));
  db.invites = db.invites || []; db.audit = db.audit || [];
  db.waitlist = db.waitlist || []; db.queue = db.queue || [];
  if (!("demoUser" in db)) db.demoUser = null;
  db.users.forEach(u => { if (!("email" in u)) u.email = ""; });
  return db;
}
const hasStorage = typeof localStorage !== "undefined";
let DB;
try { DB = hasStorage ? JSON.parse(localStorage.getItem(LS_KEY)) : null; } catch (e) { DB = null; }
if (!DB || !DB.sheets) DB = seedData();
DB = migrate(DB);
function save() { try { if (hasStorage) localStorage.setItem(LS_KEY, JSON.stringify(DB)); } catch (e) {} }
save();
const can = p => canFor(DB.role, p);

/* ---------- Session (live) ---------- */
let session = null;
try { session = hasStorage ? JSON.parse(localStorage.getItem(SESSION_KEY)) : null; } catch (e) { session = null; }
function setSession(s) {
  session = s;
  try {
    if (hasStorage) {
      if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else localStorage.removeItem(SESSION_KEY);
    }
  } catch (e) {}
}
function sessionFromAuth(data) {
  return { access_token: data.access_token, refresh_token: data.refresh_token,
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    user: data.user || (session && session.user) || null,
    profile: (session && session.profile) || null };
}
const actorName = () =>
  (session && session.profile && (session.profile.name || session.profile.email)) ||
  (session && session.user && session.user.email) ||
  (DB.demoUser && (DB.demoUser.name || DB.demoUser.email)) ||
  ("Demo " + DB.role);

/* ---------- Supabase via fetch (Auth REST + PostgREST) ---------- */
async function sbFetch(path, opts) {
  opts = opts || {};
  const res = await fetch(SUPABASE.url.replace(/\/$/, "") + path, {
    method: opts.method || "GET",
    headers: {
      "apikey": SUPABASE.anonKey,
      "Authorization": "Bearer " + ((session && session.access_token) || SUPABASE.anonKey),
      "Content-Type": "application/json",
      ...(opts.prefer ? { "Prefer": opts.prefer } : {}),
      ...(opts.headers || {})
    },
    body: opts.body == null ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const msg = (data && (data.msg || data.message || data.error_description || data.error)) ||
      ("Request failed (" + res.status + ")");
    throw new Error(msg);
  }
  return data;
}
const rest = (table, query) => "/rest/v1/" + table + (query ? "?" + query : "");
async function refreshSession() {
  if (!LIVE || !session || !session.refresh_token) return false;
  if (session.expires_at && session.expires_at > Math.floor(Date.now() / 1000) + 60) return true;
  try {
    const data = await sbFetch("/auth/v1/token?grant_type=refresh_token",
      { method: "POST", body: { refresh_token: session.refresh_token } });
    const profile = session.profile;
    setSession(sessionFromAuth(data));
    session.profile = profile; setSession(session);
    return true;
  } catch (e) { setSession(null); return false; }
}

/* Row <-> local mapping */
const sheetFromRow = r => ({ id: r.id, orgId: r.org_id, name: r.name, part: r.part || "",
  line: r.line || "", station: r.station || "", status: r.status, version: r.version || 1,
  fields: Array.isArray(r.fields) ? r.fields : [] });
const sheetToRow = s => ({ id: s.id, org_id: DB.org.id, name: s.name, part: s.part || "",
  line: s.line || "", station: s.station || "", status: s.status,
  version: s.version || 1, fields: s.fields,
  created_by: session && session.user ? session.user.id : null });
const inspFromRow = r => ({ id: r.id, orgId: r.org_id, sheetId: r.sheet_id,
  sheetName: r.sheet_name, part: r.part, line: r.line, shift: r.shift,
  operator: r.operator_name, ts: r.created_at, result: r.result,
  defects: r.defects || {}, answers: r.answers || {} });
const inspToRow = i => ({ id: i.id, org_id: DB.org.id,
  sheet_id: isUuid(i.sheetId) ? i.sheetId : null, sheet_name: i.sheetName,
  part: i.part, line: i.line, shift: i.shift,
  operator_id: session && session.user ? session.user.id : null,
  operator_name: i.operator, result: i.result,
  defects: i.defects || {}, answers: i.answers || {} });
const userFromProfile = p => ({ id: p.id, name: p.name || p.email || "User",
  email: p.email || "", role: p.role });

async function loadLiveData() {
  const uidAuth = session.user.id;
  let profiles = await sbFetch(rest("profiles", "id=eq." + uidAuth + "&select=*"));
  let profile = profiles && profiles[0];
  if (!profile) {
    // Invite first: an invited user joins the inviting org with the invited
    // role; only users with no pending invite bootstrap their own org.
    profile = await acceptInviteIfAny();
    if (!profile) profile = await bootstrapOrg();
  }
  session.profile = profile; setSession(session);
  DB.role = profile.role;
  const orgs = await sbFetch(rest("organizations", "id=eq." + profile.org_id + "&select=*"));
  if (orgs && orgs[0]) {
    const md = (orgs[0].master_data && typeof orgs[0].master_data === "object")
      ? orgs[0].master_data : null; // null until master_data migration runs
    DB.org = { id: orgs[0].id, name: orgs[0].name, plant: orgs[0].plant || "",
      plan: orgs[0].plan || "free",
      lines: Array.isArray(orgs[0].lines) ? orgs[0].lines : [],
      shifts: Array.isArray(orgs[0].shifts) && orgs[0].shifts.length ? orgs[0].shifts : ["1st", "2nd", "3rd"],
      parts: md && Array.isArray(md.parts) ? md.parts : (DB.org.parts || []),
      stations: md && Array.isArray(md.stations) ? md.stations : (DB.org.stations || []) };
    Object.assign(DB.org, normalizeMaster(DB.org));
  }
  const [sheets, inspections, team, invites, audit] = await Promise.all([
    sbFetch(rest("check_sheets", "select=*&order=created_at.desc")),
    sbFetch(rest("inspections", "select=*&order=created_at.desc&limit=500")),
    sbFetch(rest("profiles", "select=*&order=created_at.asc")),
    sbFetch(rest("invites", "select=*&order=created_at.desc")).catch(() => []),
    sbFetch(rest("audit_log", "select=*&order=created_at.desc&limit=200")).catch(() => [])
  ]);
  DB.sheets = (sheets || []).map(sheetFromRow);
  // Keep locally queued inspections visible alongside server rows.
  const queuedLocal = DB.inspections.filter(i => i.queued);
  DB.inspections = (inspections || []).map(inspFromRow)
    .concat(queuedLocal.filter(q => !(inspections || []).some(r => r.id === q.id)));
  DB.users = (team || []).map(userFromProfile);
  DB.invites = (invites || []).map(r => ({ id: r.id, email: r.email, role: r.role,
    status: r.status, ts: r.created_at }));
  if (audit && audit.length) {
    DB.audit = audit.map(r => ({ id: r.id, ts: r.created_at, actor: r.actor_name,
      event: r.event, detail: r.detail }));
  }
  save();
}
/* Invite acceptance: on first login with no profile, check for a pending
   invite for this email BEFORE bootstrapping a new org. If found, insert
   own profile into the inviting org with the invited role (RLS:
   profiles_insert_invited requires the pending invite to match org+role),
   then mark the invite accepted. Returns the profile, or null if no invite. */
async function acceptInviteIfAny() {
  const email = (session.user.email || "").trim().toLowerCase();
  if (!email) return null;
  const invites = await sbFetch(rest("invites",
    "email=eq." + encodeURIComponent(email) +
    "&status=eq.pending&select=*&order=created_at.asc&limit=1"));
  const invite = invites && invites[0];
  if (!invite) return null;
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY)); } catch (e) {}
  const meta = (session.user && session.user.user_metadata) || {};
  const name = (pending && pending.name) || meta.name || session.user.email;
  await sbFetch(rest("profiles", "on_conflict=id"), { method: "POST",
    prefer: "resolution=ignore-duplicates,return=minimal",
    body: { id: session.user.id, org_id: invite.org_id, name,
            email: session.user.email, role: invite.role } });
  await sbFetch(rest("invites", "id=eq." + invite.id), { method: "PATCH",
    prefer: "return=minimal", body: { status: "accepted" } });
  const profiles = await sbFetch(
    rest("profiles", "id=eq." + session.user.id + "&select=*"));
  if (!profiles || !profiles[0]) {
    throw new Error("Invite acceptance did not complete. Please try logging in again.");
  }
  try { localStorage.removeItem(PENDING_KEY); } catch (e) {}
  return profiles[0];
}
/* First-user bootstrap: create the organization, then own profile as admin.
   Uses the pending signup details when email confirmation delayed the session.
   RLS trap avoided: org_read requires id = current_org_id(), which is null
   before the profile exists, so inserts must NOT return=representation
   (returning the row fails the select policy and rolls back the insert).
   Generate the org UUID client-side, insert return=minimal, then fetch the
   profile by id (profiles_read allows id = auth.uid()).
   The org id is persisted in the pending record before inserting so a retry
   after a partial failure reuses the same org instead of orphaning a new one;
   ignore-duplicates makes both inserts idempotent. */
async function bootstrapOrg() {
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY)); } catch (e) {}
  const meta = (session.user && session.user.user_metadata) || {};
  const orgName = (pending && pending.orgName) || meta.org_name || "My Plant";
  const name = (pending && pending.name) || meta.name || session.user.email;
  const orgId = (pending && isUuid(pending.orgId)) ? pending.orgId : uuid();
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(
      { ...(pending || {}), orgName, name, orgId }));
  } catch (e) {}
  await sbFetch(rest("organizations", "on_conflict=id"), { method: "POST",
    prefer: "resolution=ignore-duplicates,return=minimal",
    body: { id: orgId, name: orgName, plant: "", lines: ["Line 1"],
            shifts: ["1st", "2nd", "3rd"] } });
  await sbFetch(rest("profiles", "on_conflict=id"), { method: "POST",
    prefer: "resolution=ignore-duplicates,return=minimal",
    body: { id: session.user.id, org_id: orgId, name,
            email: session.user.email, role: "admin" } });
  const profiles = await sbFetch(
    rest("profiles", "id=eq." + session.user.id + "&select=*"));
  if (!profiles || !profiles[0]) {
    throw new Error("Profile setup did not complete. Please try logging in again.");
  }
  try { localStorage.removeItem(PENDING_KEY); } catch (e) {}
  return profiles[0];
}
function liveWrite(promise, failMsg) {
  if (!LIVE || !session) return;
  promise.catch(e => toast((failMsg || "Sync failed") + ": " + e.message));
}
/* Org sync incl. master data. If the master_data column does not exist yet
   (migration not run), retry without it so settings still sync and parts/
   stations simply stay on this device. */
let masterSyncWarned = false;
function syncOrg() {
  if (!LIVE || !session || !isUuid(DB.org.id)) return;
  const base = { name: DB.org.name, plant: DB.org.plant,
    lines: DB.org.lines, shifts: DB.org.shifts };
  const url = rest("organizations", "id=eq." + DB.org.id);
  sbFetch(url, { method: "PATCH", prefer: "return=minimal",
    body: { ...base, master_data: { parts: DB.org.parts, stations: DB.org.stations } } })
    .catch(() => sbFetch(url, { method: "PATCH", prefer: "return=minimal", body: base })
      .then(() => { if (!masterSyncWarned) { masterSyncWarned = true;
        toast("Saved on this device. Parts/stations sync needs the master_data update."); } })
      .catch(e => toast("Settings sync failed: " + e.message)));
}
function syncSheet(sheet) {
  if (!LIVE || !session) return;
  if (!isUuid(sheet.id)) {
    const old = sheet.id; sheet.id = uuid();
    DB.inspections.forEach(i => { if (i.sheetId === old) i.sheetId = sheet.id; });
    if (designId === old) designId = sheet.id;
    save();
  }
  liveWrite(sbFetch(rest("check_sheets", "on_conflict=id"), { method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal", body: sheetToRow(sheet) }),
    "Sheet sync failed");
}
let sheetSyncTimer = null;
function scheduleSheetSync(sheet) {
  clearTimeout(sheetSyncTimer);
  sheetSyncTimer = setTimeout(() => syncSheet(sheet), 800);
}

/* ---------- Audit log ---------- */
function logAudit(event, detail) {
  const entry = { id: uuid(), ts: new Date().toISOString(), actor: actorName(), event, detail: detail || "" };
  DB.audit.unshift(entry);
  DB.audit = DB.audit.slice(0, 500);
  save();
  if (LIVE && session && isUuid(DB.org.id)) {
    sbFetch(rest("audit_log"), { method: "POST", prefer: "return=minimal",
      body: { id: entry.id, org_id: DB.org.id, actor_id: session.user.id,
              actor_name: entry.actor, event, detail: entry.detail } }).catch(() => {});
  }
  return entry;
}

/* ---------- Offline queue ---------- */
let syncing = false;
async function syncQueue() {
  if (syncing || !DB.queue.length) return;
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  syncing = true;
  let synced = 0;
  try {
    for (const item of [...DB.queue]) {
      if (LIVE) {
        if (!session) break;
        await sbFetch(rest("inspections"), { method: "POST",
          prefer: "return=minimal", body: inspToRow(item) });
      }
      dequeue(DB.queue, item.id);
      const rec = DB.inspections.find(i => i.id === item.id);
      if (rec) delete rec.queued;
      synced++;
    }
  } catch (e) { /* still offline / server error: keep the rest queued */ }
  syncing = false;
  save();
  if (synced) { toast("Synced " + synced + " queued inspection" + (synced > 1 ? "s" : "")); renderHeader(); render(); }
}

/* ---------- View state ---------- */
let view = "dashboard";
let inspectState = null;   // {sheetId, shift, operator, answers, startedAt, timerId, lastResult}
let designId = null;       // sheet being designed
let designExpanded = null; // index of the one open check editor
let designMetaOpen = false;
let designPreview = false;
let designConfirm = false;
let designTemplates = false;
let authView = false;
let authMode = "login";    // login | signup
let authError = "";
let authNotice = "";
let authFieldErrors = {};
let showPassword = false;
let reportFilter = { from: "", to: "", line: "", shift: "", result: "", range: "all" };
let inspectPick = { sheetId: null, shift: null, operator: null };
let sheetSearch = "";
/* Motion state: animate only on real screen changes / the exact tap,
   never on every re-render, so rapid inspection tapping stays instant. */
let lastScreenKey = null, lastTabIndex = 0;
let justAnswered = null;   // {id, kind: "pf"|"choice"|"count-up"|"count-down"}
let justSubmitted = false, justPicked = null, prevProgressPct = null;
const reducedMotion = () => inBrowser &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const scrollBehavior = () => reducedMotion() ? "auto" : "smooth";
function hideWithMotion(el) {
  if (!el || el.hidden) return;
  if (reducedMotion()) { el.hidden = true; return; }
  el.classList.add("closing");
  setTimeout(() => { el.hidden = true; el.classList.remove("closing"); }, 190);
}
function showWithMotion(el) {
  if (!el) return;
  el.classList.remove("closing"); el.hidden = false;
}
let designModalClosing = false;
function closeDesignModal(done) {
  const m = document.querySelector(".design-modal");
  if (!m || reducedMotion() || designModalClosing) { if (!designModalClosing) done(); return; }
  designModalClosing = true; m.classList.add("closing");
  setTimeout(() => { designModalClosing = false; done(); }, 190);
}
const cap = r => r ? r[0].toUpperCase() + r.slice(1) : r;

const inBrowser = typeof document !== "undefined";
const $app = inBrowser ? document.getElementById("app") : null;
const $tabs = inBrowser ? document.getElementById("tabs") : null;
const $role = inBrowser ? document.getElementById("roleSelect") : null;

function allowedViews() {
  const v = ["dashboard"];
  if (can("inspect")) v.push("inspect");
  if (can("design")) v.push("sheets");
  if (can("reports")) v.push("reports");
  v.push("team");
  if (can("settings")) v.push("settings");
  if (can("audit")) v.push("audit");
  v.push("pricing");
  return v;
}
const VIEW_LABELS = { dashboard: "Dashboard", inspect: "Inspect", sheets: "Check Sheets",
  reports: "Reports", team: "Team", settings: "Settings", audit: "Audit", pricing: "Pricing" };

function toast(msg) {
  if (!inBrowser) return;
  const t = document.getElementById("toast");
  const wasShown = t.classList.contains("show");
  t.textContent = msg; t.classList.add("show");
  if (wasShown && !reducedMotion() && t.animate)
    t.animate([{ transform: "translateX(-50%) scale(.96)" },
               { transform: "translateX(-50%) scale(1)" }],
              { duration: 180, easing: "cubic-bezier(.22,.9,.28,1)" });
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 3000);
}
function renderHeader() {
  if (!inBrowser) return;
  const badge = document.getElementById("modeBadge");
  badge.textContent = LIVE ? "Live" : "Demo";
  badge.className = "badge" + (LIVE ? " live" : "");
  const qb = document.getElementById("queueBadge");
  qb.hidden = !DB.queue.length;
  qb.textContent = "Queued: " + DB.queue.length;
  const roleWrap = document.getElementById("roleWrap");
  if (LIVE) {
    // No session = no role chip (never show a stale Admin after logout).
    roleWrap.innerHTML = session
      ? '<span class="role-pill">' + esc(DB.role) + "</span>" : "";
  } else {
    if (!$role || !document.contains($role)) {
      roleWrap.innerHTML = '<label for="roleSelect">Role</label>' +
        '<select id="roleSelect" aria-label="Active role">' +
        ROLES.map(r => '<option value="' + r + '"' + (DB.role === r ? " selected" : "") + ">" +
          r[0].toUpperCase() + r.slice(1) + "</option>").join("") + "</select>";
      document.getElementById("roleSelect").addEventListener("change", onRoleSwitch);
    } else {
      $role.value = DB.role;
    }
  }
  const userBox = document.getElementById("userBox");
  if (LIVE && session) {
    userBox.innerHTML = '<span class="who">' + esc(actorName()) + "</span>" +
      '<button class="header-btn" data-act="logout">Log out</button>';
  } else if (!LIVE && DB.demoUser) {
    userBox.innerHTML = '<span class="who">' + esc(actorName()) + "</span>" +
      '<button class="header-btn" data-act="logout">Log out</button>';
  } else {
    userBox.innerHTML = '<button class="header-btn" data-act="open-auth">' +
      (LIVE ? "Log in" : "Demo log in") + "</button>";
  }
}
function onRoleSwitch(e) {
  DB.role = e.target.value; save();
  if (!allowedViews().includes(view)) view = allowedViews()[0];
  toast("Role: " + DB.role);
  renderHeader(); render();
}
function todayInspections() {
  const k = todayKey(new Date());
  return DB.inspections.filter(i => todayKey(i.ts) === k);
}
function onboardingSteps() {
  return [
    { label: "Set up your plant", done: !!(DB.org.name && !DB.org.sample), go: "settings" },
    { label: "Create your first check sheet", done: DB.sheets.some(s => !s.sample), go: "sheets" },
    { label: "Invite your team", done: DB.invites.length > 0 || DB.users.filter(u => !u.sample).length > 1, go: "team" },
    { label: "Run your first inspection", done: DB.inspections.some(i => !i.sample), go: "inspect" }
  ];
}

/* ---------- Auth view ---------- */
function viewAuth() {
  const liveFields = LIVE ? `
    <div class="auth-tabs" role="tablist" data-mode="${authMode}">
      <button class="${authMode === "login" ? "active" : ""}" data-act="auth-mode" data-mode="login">Log in</button>
      <button class="${authMode === "signup" ? "active" : ""}" data-act="auth-mode" data-mode="signup">Create plant account</button>
    </div>
    ${authMode === "signup" ? `
      <label class="f" for="authName">Your name</label>
      <input type="text" id="authName" autocomplete="name" placeholder="Your name" aria-invalid="${!!authFieldErrors.name}"><div class="field-error">${esc(authFieldErrors.name || "")}</div>
      <label class="f" for="authOrg">Plant name</label>
      <input type="text" id="authOrg" autocomplete="organization" placeholder="e.g. Acme Automotive — Plant 1" aria-invalid="${!!authFieldErrors.org}"><div class="field-error">${esc(authFieldErrors.org || "")}</div>` : ""}
    <label class="f" for="authEmail">Email</label>
    <input type="email" id="authEmail" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="you@company.com" aria-invalid="${!!authFieldErrors.email}" aria-describedby="err-email">
    <div class="field-error" id="err-email">${esc(authFieldErrors.email || "")}</div>
    <label class="f" for="authPassword">Password</label>
    <div class="password-wrap">
      <input type="${showPassword ? "text" : "password"}" id="authPassword" autocomplete="${authMode === "signup" ? "new-password" : "current-password"}" placeholder="Password" aria-invalid="${!!authFieldErrors.password}" aria-describedby="err-password">
      <button type="button" class="password-toggle" data-act="toggle-password" aria-label="${showPassword ? "Hide password" : "Show password"}">${showPassword ? "Hide" : "Show"}</button>
    </div>
    <div class="${authFieldErrors.password ? "field-error" : "field-hint"}" id="err-password">${esc(authFieldErrors.password || (authMode === "signup" ? "At least 6 characters." : ""))}</div>
    ${authMode === "login" ? `<button type="button" class="link-btn" data-act="forgot-password">Forgot password?</button>` : ""}
    <button class="btn primary btn-block btn-xl auth-submit"
      data-act="${authMode === "signup" ? "auth-signup" : "auth-login"}">
      ${authMode === "signup" ? "Create account" : "Log in"}</button>
    <p class="muted small">${authMode === "signup"
      ? "The first user becomes the organization Admin. Invite inspectors and supervisors afterwards from Team."
      : "Your role comes from your organization profile."}</p>`
  : `
    <p class="muted">Demo mode needs no account. Optionally set a demo identity —
    role switching at the top still controls permissions.</p>
    <label class="f" for="demoName">Name</label>
    <input type="text" id="demoName" placeholder="Your name">
    <label class="f" for="demoEmail">Email (optional)</label>
    <input type="email" id="demoEmail" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="you@company.com">
    <button class="btn primary btn-block btn-xl auth-submit" data-act="demo-login">Continue in demo</button>
    <button class="btn btn-block auth-skip" data-act="close-auth">Skip — just use the demo</button>`;
  return `<div class="auth-wrap">
  <div class="auth-hero">
    <div class="mark">QI</div>
    <h1>Quality Inspection</h1>
    <p>Fast check sheets for high-volume plants. Inspect in seconds, see yield live.</p>
    <div class="auth-chips"><span>Glove-friendly</span><span>Works offline</span><span>FPY + Pareto</span></div>
  </div>
  <section class="card">
    <h2>${!LIVE ? "Demo log in" : authMode === "signup" ? "Create your plant account" : "Welcome back"}</h2>
    <p class="muted">${!LIVE ? "Try everything on this device. No account needed."
      : authMode === "signup" ? "One account for your plant. You will be the Admin."
      : "Log in to your plant workspace."}</p>
    ${authError ? `<div class="error-box">${esc(authError)}</div>` : ""}
    ${authNotice ? `<div class="ok-box">${esc(authNotice)}</div>` : ""}
    ${liveFields}
  </section>
  <p class="auth-footer">Need help? Ask your plant Admin to invite you, or contact support. Your data stays in your plant workspace.</p></div>`;
}
async function authSignup() {
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPassword").value;
  const name = document.getElementById("authName").value.trim();
  const orgName = document.getElementById("authOrg").value.trim();
  authError = ""; authNotice = ""; authFieldErrors = {};
  if (!name) authFieldErrors.name = "Enter your name.";
  if (!orgName) authFieldErrors.org = "Enter your plant name.";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) authFieldErrors.email = "Enter a valid email.";
  if (!password || password.length < 6) authFieldErrors.password = "Use at least 6 characters.";
  if (Object.keys(authFieldErrors).length) { render(); return; }
  try {
    const data = await sbFetch("/auth/v1/signup", { method: "POST",
      body: { email, password, data: { name, org_name: orgName } } });
    if (data && data.access_token) {
      setSession(sessionFromAuth(data));
      await loadLiveData(); // bootstraps org + admin profile
      authView = false; view = "dashboard";
      toast("Welcome — organization created, you are Admin");
    } else {
      // Email confirmation is on: finish bootstrap on first login.
      try { localStorage.setItem(PENDING_KEY, JSON.stringify({ email, name, orgName })); } catch (e) {}
      authMode = "login";
      authNotice = "Account created. Confirm your email, then log in — your organization will be set up automatically.";
    }
  } catch (e) { authError = "Sign-up failed: " + e.message; }
  renderHeader(); render();
}
async function authLogin() {
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPassword").value;
  authError = ""; authNotice = ""; authFieldErrors = {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) authFieldErrors.email = "Enter a valid email.";
  if (!password) authFieldErrors.password = "Enter your password.";
  if (Object.keys(authFieldErrors).length) { render(); return; }
  try {
    const data = await sbFetch("/auth/v1/token?grant_type=password",
      { method: "POST", body: { email, password } });
    setSession(sessionFromAuth(data));
    await loadLiveData();
    authView = false; view = "dashboard";
    toast("Logged in as " + actorName());
    syncQueue();
  } catch (e) {
    setSession(null);
    authError = "Log in failed: " + e.message +
      " Check your connection and Supabase setup; your local demo data is untouched.";
  }
  renderHeader(); render();
}
async function forgotPassword() {
  const emailEl = document.getElementById("authEmail");
  const email = emailEl ? emailEl.value.trim() : "";
  authError = ""; authNotice = ""; authFieldErrors = {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    authFieldErrors.email = "Enter your email above, then tap Forgot password.";
    render(); return;
  }
  try {
    await sbFetch("/auth/v1/recover", { method: "POST", body: { email } });
    authNotice = "If an account exists for " + email + ", a password reset email is on its way. Check your inbox.";
  } catch (e) { authError = "Could not send reset email: " + e.message; }
  render();
}
async function logout() {
  if (LIVE && session) {
    try { await sbFetch("/auth/v1/logout", { method: "POST" }); } catch (e) {}
    setSession(null);
    authView = true; authMode = "login";
  }
  // Clear role/session UI state so no stale Admin chip or nav remains.
  DB.role = "viewer";
  DB.demoUser = null; save();
  inspectState = null; designId = null;
  toast("Logged out");
  renderHeader(); render();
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
     <td><span class="pill ${i.result}">${i.result.toUpperCase()}</span>${i.queued ? ' <span class="pill queued">QUEUED</span>' : ""}</td></tr>`).join("");
  const steps = onboardingSteps();
  const doneSteps = steps.filter(x => x.done).length;
  const nextStep = steps.findIndex(x => !x.done);
  const onboarding = DB.role === "admin" && doneSteps < steps.length ? `
  <section class="card"><h2>Get started${DB.org.name ? " — " + esc(DB.org.name) : ""}</h2>
    <p class="muted small">${doneSteps} of ${steps.length} done. Do the next step:</p>
    <div class="progress" aria-hidden="true"><div style="width:${Math.round(doneSteps / steps.length * 100)}%"></div></div>
    <ul class="checklist">${steps.map((x, i) => `
      <li class="${x.done ? "done" : ""}"><span class="box">${x.done ? "✓" : i + 1}</span>
      <span class="what">${esc(x.label)}</span>
      ${i === nextStep ? `<button class="btn small-btn primary go" data-view="${x.go}">Start →</button>` : ""}</li>`).join("")}
    </ul></section>` : "";
  const primaryCta = can("inspect") && publishedSheets().length
    ? `<button class="btn primary btn-block btn-xl dash-cta" data-view="inspect">▶ Start inspection</button>`
    : can("design")
    ? `<button class="btn primary btn-block btn-xl dash-cta" data-view="sheets">+ Create a check sheet</button>`
    : can("reports")
    ? `<button class="btn primary btn-block btn-xl dash-cta" data-view="reports">View reports</button>` : "";
  return `
  ${DB.queue.length ? `<div class="notice">⏳ ${DB.queue.length} inspection${DB.queue.length > 1 ? "s" : ""} queued offline — they sync automatically when connection returns.
    <button class="btn small-btn" data-act="sync-now">Sync now</button></div>` : ""}
  ${onboarding}
  ${primaryCta}
  <div class="grid cols4">
    <div class="kpi ${!s.total ? "" : s.fpy >= 95 ? "good" : s.fpy >= 85 ? "" : "bad"}"><div class="v">${s.total ? s.fpy + "%" : "—"}</div><div class="l">First pass yield (today)</div></div>
    <div class="kpi"><div class="v">${s.total}</div><div class="l">Inspected today</div></div>
    <div class="kpi good"><div class="v">${s.passed}</div><div class="l">Passed</div></div>
    <div class="kpi bad"><div class="v">${s.failed}</div><div class="l">Failed</div></div>
  </div>
  <div class="grid cols2 dash-grid">
    <section class="card"><h2>Top defects today</h2>
      ${s.top.length ? s.top.slice(0, 6).map(([k, n]) =>
        `<div class="bar-row"><span><strong>${esc(k)}</strong></span><span>${n}</span>
         <div class="bar"><div style="width:${Math.round(n / maxDef * 100)}%"></div></div></div>`).join("")
        : `<div class="empty">No defects recorded today. Good shift.</div>`}
    </section>
    <section class="card"><h2>Hourly tally</h2>
      ${hourRows ? `<div class="table-wrap"><table><thead><tr><th>Hour</th><th>Inspected</th><th>Pass</th><th>Fail</th><th>FPY</th></tr></thead><tbody>${hourRows}</tbody></table></div>`
        : `<div class="empty plain">No inspections yet today.</div>`}
    </section>
  </div>
  <section class="card"><h2>Recent submissions</h2>
    ${recent ? `<div class="table-wrap"><table class="recent-table"><thead><tr><th>Time</th><th>Part · Line</th><th>Operator</th><th>Result</th></tr></thead><tbody>${recent}</tbody></table></div>`
      : `<div class="empty plain">Nothing submitted yet.</div>`}
  </section>`;
}

/* ---------- Inspect (fast) ---------- */
function publishedSheets() { return DB.sheets.filter(s => s.status === "published"); }
function viewInspect() {
  const sheets = publishedSheets();
  if (!inspectState) {
    if (!sheets.length) return `<section class="card"><h2>Inspect</h2>
      <div class="empty plain">No published check sheets yet.${can("design") ? " Create and publish one first." : " Ask a supervisor to publish one."}</div>
      ${can("design") ? `<button class="btn primary btn-block btn-xl" data-view="sheets">+ Create a check sheet</button>` : ""}</section>`;
    const ops = DB.users.filter(u => u.role === "inspector" || u.role === "supervisor" || u.role === "admin");
    const shifts = DB.org.shifts && DB.org.shifts.length ? DB.org.shifts : ["1st", "2nd", "3rd"];
    if (!sheets.some(x => x.id === inspectPick.sheetId)) inspectPick.sheetId = sheets[0].id;
    if (!shifts.includes(inspectPick.shift)) {
      const h = new Date().getHours();
      inspectPick.shift = shifts.find(x => /1/.test(x) && h >= 6 && h < 14)
        || shifts.find(x => /2/.test(x) && h >= 14 && h < 22)
        || shifts.find(x => /3/.test(x)) || shifts[0];
    }
    const me = actorName();
    if (!ops.some(u => u.name === inspectPick.operator))
      inspectPick.operator = (ops.find(u => u.name === me) || ops[0] || { name: "Operator" }).name;
    return `<section class="card inspect-start"><h2>Start inspection</h2>
      <p class="muted">Tap a sheet, check shift and operator, then Start.</p>
      ${DB.queue.length ? `<div class="notice">⏳ ${DB.queue.length} queued offline — auto-sync on reconnect.</div>` : ""}
      <div class="f-label">1 · Check sheet</div>
      <div class="pick-list">${sheets.map(sh => `
        <button class="pick-card ${inspectPick.sheetId === sh.id ? "sel" : ""}${justPicked === "sheet:" + sh.id ? " just-set" : ""}" data-act="pick-sheet" data-id="${esc(sh.id)}" aria-pressed="${inspectPick.sheetId === sh.id}">
          <span class="pick-main"><span class="pick-title">${esc(sh.name)}</span>
          <span class="pick-sub">${[sh.part, sh.line, sh.station].filter(Boolean).map(esc).join(" · ")} · ${sh.fields.length} checks</span></span>
          <span class="pick-check" aria-hidden="true">${inspectPick.sheetId === sh.id ? "✓" : ""}</span>
        </button>`).join("")}</div>
      <div class="f-label">2 · Shift</div>
      <div class="chip-row">${shifts.map(x =>
        `<button class="chip ${inspectPick.shift === x ? "sel" : ""}${justPicked === "shift:" + x ? " just-set" : ""}" data-act="pick-shift" data-v="${esc(x)}" aria-pressed="${inspectPick.shift === x}">${esc(x)}</button>`).join("")}</div>
      <div class="f-label">3 · Operator</div>
      <div class="chip-row">${(ops.length ? ops : [{ name: "Operator" }]).map(u =>
        `<button class="chip ${inspectPick.operator === u.name ? "sel" : ""}${justPicked === "operator:" + u.name ? " just-set" : ""}" data-act="pick-operator" data-v="${esc(u.name)}" aria-pressed="${inspectPick.operator === u.name}">${esc(u.name)}</button>`).join("")}</div>
      <button class="btn primary btn-block btn-xl start-btn" data-act="start-inspect">▶ Start inspection</button>
      <p class="muted small keyboard-hint">Keyboard: <span class="kbd">P</span> pass · <span class="kbd">F</span> fail · <span class="kbd">Enter</span> submit &amp; next.</p>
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
        <button class="pass ${v === "pass" ? "sel-pass" : ""}${justAnswered && justAnswered.id === f.id && v === "pass" ? " just-set" : ""}" data-act="pf" data-f="${f.id}" data-v="pass">✓ PASS</button>
        <button class="fail ${v === "fail" ? "sel-fail" : ""}${justAnswered && justAnswered.id === f.id && v === "fail" ? " just-set" : ""}" data-act="pf" data-f="${f.id}" data-v="fail">✕ FAIL</button></div>`;
    } else if (f.type === "defect") {
      body = `<div class="counter">
        <button data-act="count" data-f="${f.id}" data-d="-1" aria-label="Minus one">−</button>
        <div class="count${justAnswered && justAnswered.id === f.id ? " " + justAnswered.kind : ""}">${Number(v) || 0}</div>
        <button class="plus" data-act="count" data-f="${f.id}" data-d="1" aria-label="Plus one defect">+</button></div>
        <div class="muted small counter-label">defects found</div>`;
    } else if (f.type === "numeric") {
      const ok = fieldDone(f, v) && !fieldFailed(f, v);
      const ng = fieldFailed(f, v);
      body = `<div class="numwrap">
        <input type="number" inputmode="decimal" step="any" placeholder="Enter value" value="${v == null ? "" : esc(v)}"
          data-num="${f.id}" aria-label="${esc(f.label)}">
        <div class="spec ${ok ? "ok" : ng ? "ng" : ""}">${f.lsl != null ? f.lsl : "—"} to ${f.usl != null ? f.usl : "—"}${f.unit ? " " + esc(f.unit) : ""}<br>${ok ? "IN SPEC ✓" : ng ? "OUT OF SPEC ✕" : "spec"}</div></div>`;
    } else if (f.type === "dropdown") {
      body = `<div class="choices">${(f.options || []).map(o =>
        `<button class="${v === o ? "sel" : ""}${justAnswered && justAnswered.id === f.id && v === o ? " just-set" : ""}" data-act="choice" data-f="${f.id}" data-v="${esc(o)}">${esc(o)}</button>`).join("")}</div>`;
    } else if (f.type === "checkbox") {
      body = `<label class="bigcheck"><input type="checkbox" data-check="${f.id}" ${v ? "checked" : ""}><span>Done</span></label>`;
    } else {
      body = `<input type="text" placeholder="Type note" value="${esc(v || "")}" data-text="${f.id}" aria-label="${esc(f.label)}">`;
    }
    return `<div class="field ${cls}" id="inspect-field-${f.id}"><div class="flabel">${esc(f.label)}${f.required ? ' <span class="req">*</span>' : ""}</div>
      ${f.help ? `<div class="fhelp">${esc(f.help)}</div>` : ""}${body}</div>`;
  }).join("");
  return `
  ${inspectState.lastResult ? `<div class="result-banner ${inspectState.lastResult}${justSubmitted ? " just-in" : ""}">Last part: ${inspectState.lastResult.toUpperCase()}${inspectState.lastQueued ? " (queued offline)" : ""} — next part ready</div>` : ""}
  <section class="card">
    <div class="inspect-head">
      <div class="inspect-title"><h2>${esc(sheet.name)}</h2>
      <div class="muted">${esc(sheet.part)} · ${esc(sheet.line)} · ${esc(sheet.station || "")} · Shift ${esc(inspectState.shift)} · ${esc(inspectState.operator)}</div>
      <div class="muted small">Keys: <span class="kbd">P</span> pass next · <span class="kbd">F</span> fail next · <span class="kbd">Enter</span> submit${DB.queue.length ? " · ⏳ " + DB.queue.length + " queued" : ""}</div></div>
      <div class="timer" id="timer" aria-label="Elapsed time">${String(Math.floor((Date.now() - inspectState.startedAt) / 60000)).padStart(2, "0")}:${String(Math.floor((Date.now() - inspectState.startedAt) / 1000) % 60).padStart(2, "0")}</div>
    </div>
    <div class="progress" id="inspectProgress" data-pct="${pct}" role="progressbar" aria-valuenow="${doneReq}" aria-valuemin="0" aria-valuemax="${req.length}" aria-label="Required checks done"><div style="width:${pct}%"></div></div>
    <div class="muted small">${doneReq} of ${req.length} required checks done</div>
  </section>
  ${fieldsHtml}
  <div class="submit-bar">
    <div class="submit-row">
      <button class="btn ghost-btn" data-act="stop-inspect">Stop</button>
      <button class="btn primary submit-btn" data-act="submit-next">${doneReq < req.length
        ? (req.length - doneReq) + " check" + (req.length - doneReq === 1 ? "" : "s") + " left ↓"
        : "Submit &amp; next part →"}</button>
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
async function submitInspection() {
  const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
  const a = inspectState.answers;
  const missing = sheet.fields.filter(f => f.required && !fieldDone(f, a[f.id]));
  if (missing.length) { buzz([60, 40, 60]);
    toast("Still needed: " + missing[0].label + (missing.length > 1 ? " (+" + (missing.length - 1) + " more)" : ""));
    const el = document.getElementById("inspect-field-" + missing[0].id);
    if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    return false; }
  const defects = {};
  let failed = false;
  sheet.fields.forEach(f => {
    if (fieldFailed(f, a[f.id])) { failed = true; defects[f.label] = (defects[f.label] || 0) + 1; }
    if (f.type === "defect" && Number(a[f.id]) > 0) { defects[f.label] = (defects[f.label] || 0) + Number(a[f.id]); failed = true; }
  });
  const result = failed ? "fail" : "pass";
  const rec = { id: uuid(), sheetId: sheet.id, sheetName: sheet.name, part: sheet.part,
    line: sheet.line, shift: inspectState.shift, operator: inspectState.operator,
    ts: new Date().toISOString(), result, defects, answers: { ...a } };
  DB.inspections.push(rec);
  let queued = false;
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    queued = true;
  } else if (LIVE) {
    try {
      await sbFetch(rest("inspections"), { method: "POST", prefer: "return=minimal", body: inspToRow(rec) });
    } catch (e) { queued = true; }
  }
  if (queued) { rec.queued = true; enqueue(DB.queue, rec); }
  save();
  logAudit("inspection_submitted",
    sheet.name + " · " + result.toUpperCase() + (queued ? " (queued offline)" : ""));
  inspectState.answers = {};
  inspectState.lastResult = result; justSubmitted = true; prevProgressPct = null;
  inspectState.lastQueued = queued;
  inspectState.startedAt = Date.now();
  buzz(result === "pass" ? [25, 40, 25] : [70, 50, 70, 50, 70]);
  toast(queued ? "Queued offline: " + result.toUpperCase() : "Saved: " + result.toUpperCase());
  renderHeader(); render(); window.scrollTo(0, 0);
  return true;
}

/* ---------- Check sheets + designer ---------- */
const PLAIN_TYPES = { passfail: "Pass / Fail", numeric: "Take a measurement",
  defect: "Count defects", dropdown: "Choose an answer",
  checkbox: "Tick when done", text: "Write a note" };
function makeField(type, label, extra) {
  const f = { id: uid(), type, label: label || "", required: type !== "defect" && type !== "text" };
  if (type === "dropdown") f.options = ["OK", "Not OK"];
  if (type === "numeric") { f.lsl = null; f.usl = null; f.unit = ""; }
  return Object.assign(f, extra || {});
}
function checkSummary(f) {
  if (f.type === "numeric") {
    const lo = f.lsl == null ? "?" : f.lsl, hi = f.usl == null ? "?" : f.usl;
    return "Measurement " + lo + "–" + hi + (f.unit ? " " + f.unit : "");
  }
  if (f.type === "dropdown") return "Choose answer" +
    ((f.options || []).filter(Boolean).length ? ": " + f.options.filter(Boolean).join(" / ") : "");
  return PLAIN_TYPES[f.type] || f.type;
}
const CHECK_TEMPLATES = [
  { key: "visual", name: "Visual", icon: "◉", desc: "Surface, coating, damage", fields: () => [
    makeField("passfail", "Surface free of damage"), makeField("passfail", "No dents or scratches"),
    makeField("passfail", "Coating / paint OK"), makeField("defect", "Count visual defects"),
    makeField("text", "Note (optional)") ] },
  { key: "weld", name: "Weld", icon: "✦", desc: "Welds, spatter, bead", fields: () => [
    makeField("passfail", "Weld present at all locations"), makeField("passfail", "No cracks or porosity"),
    makeField("passfail", "Spatter acceptable"), makeField("defect", "Count weld defects"),
    makeField("numeric", "Weld bead size", { unit: "mm" }) ] },
  { key: "dimensional", name: "Dimensional", icon: "↔", desc: "Measurements with limits", fields: () => [
    makeField("numeric", "Hole position", { unit: "mm" }), makeField("numeric", "Hole diameter", { unit: "mm" }),
    makeField("numeric", "Overall length", { unit: "mm" }), makeField("numeric", "Overall width", { unit: "mm" }),
    makeField("passfail", "Free of burrs") ] },
  { key: "torque", name: "Torque", icon: "⟳", desc: "Bolts and torque mark", fields: () => [
    makeField("numeric", "Bolt torque", { unit: "Nm" }), makeField("passfail", "All bolts present"),
    makeField("passfail", "Torque mark applied"), makeField("defect", "Count loose or missing bolts") ] },
  { key: "label", name: "Label", icon: "▤", desc: "Part number and barcode", fields: () => [
    makeField("passfail", "Label present"),
    makeField("dropdown", "Part number on label", { options: ["Correct label", "Wrong label", "Label missing"] }),
    makeField("passfail", "Barcode scans"), makeField("passfail", "Label readable") ] },
  { key: "packaging", name: "Packaging", icon: "▦", desc: "Quantity and container", fields: () => [
    makeField("dropdown", "Quantity in container", { options: ["Correct quantity", "Short", "Over"] }),
    makeField("passfail", "Packaging undamaged"), makeField("passfail", "Dunnage correct"),
    makeField("passfail", "Label on container"), makeField("defect", "Count damaged parts") ] }
];
function resetDesignerState() {
  designExpanded = null; designMetaOpen = false;
  designPreview = false; designConfirm = false; designTemplates = false;
}
function focusEl(id) {
  requestAnimationFrame(() => { const el = document.getElementById(id);
    if (el) { el.focus(); if (el.select) el.select(); } });
}
function scrollToCheck(i) {
  requestAnimationFrame(() => { const el = document.getElementById("check-row-" + i);
    if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: "center" }); });
}
function refreshDesignerChrome(sheet) {
  const issues = sheetIssues(sheet);
  const st = document.getElementById("designStatus");
  if (st) {
    st.textContent = issues.length ? "⚠ Fix " + issues.length + (issues.length === 1 ? " issue" : " issues")
      : "✓ All " + sheet.fields.length + " checks ready";
    st.className = "design-status " + (issues.length ? "bad" : "good");
  }
  sheet.fields.forEach((f, i) => {
    const sum = document.getElementById("check-summary-" + i);
    if (sum) sum.textContent = checkSummary(f) + (f.required ? " · Required" : "");
    const lab = document.getElementById("check-label-" + i);
    if (lab) lab.textContent = f.label || "Untitled check";
  });
}

function viewSheets() {
  if (designId) return viewDesigner();
  const q = sheetSearch.trim().toLowerCase();
  const sorted = [...DB.sheets].sort((a, b) =>
    (a.status === b.status ? 0 : a.status === "published" ? -1 : 1) ||
    String(a.name).localeCompare(String(b.name)));
  const shown = q ? sorted.filter(sh =>
    [sh.name, sh.part, sh.line, sh.station].join(" ").toLowerCase().includes(q)) : sorted;
  const items = shown.map(sh => `
    <div class="sheet-item">
      <div class="sheet-main"><div class="t">${esc(sh.name)}</div>
      <div class="muted small">${[sh.part, sh.line, sh.station].filter(x => String(x || "").trim()).map(esc).join(" · ")}${sh.part || sh.line || sh.station ? " · " : ""}${sh.fields.length} checks · v${sh.version || 1}</div></div>
      <span class="pill ${sh.status === "published" ? "pub" : "draft"}">${sh.status === "published" ? "Published" : "Draft"}</span>
      <div class="sheet-actions">
        <button class="btn small-btn primary" data-act="design" data-id="${esc(sh.id)}">Edit checks</button>
        <button class="btn small-btn" data-act="toggle-pub" data-id="${esc(sh.id)}">${sh.status === "published" ? "Unpublish" : "Publish"}</button>
        <button class="btn small-btn text-btn" data-act="dup-sheet" data-id="${esc(sh.id)}">Duplicate</button>
        <button class="btn small-btn text-btn danger-text" data-act="del-sheet" data-id="${esc(sh.id)}">Delete</button>
      </div>
    </div>`).join("");
  return `<section class="card"><h2>Check sheets</h2>
    <p class="muted">Design once, inspectors tap. Published sheets appear in Inspect.</p>
    <button class="btn primary btn-block btn-xl" data-act="new-sheet">+ New check sheet</button>
    ${DB.sheets.length > 3 ? `<label class="sr-only" for="sheetSearch">Search check sheets</label>
      <input type="text" id="sheetSearch" class="sheet-search" placeholder="Search by name, part, line…"
        value="${esc(sheetSearch)}" autocomplete="off">` : ""}
    <div class="sheet-list">${items || (DB.sheets.length
      ? `<div class="empty plain">No sheets match “${esc(sheetSearch)}”.</div>`
      : `<div class="empty plain">No check sheets yet. Tap New check sheet and pick a template.</div>`)}</div>
  </section>`;
}
function viewDesigner() {
  const s = DB.sheets.find(x => x.id === designId);
  if (!s) { designId = null; return viewSheets(); }
  const issues = sheetIssues(s);
  const issueFields = new Set(issues.filter(x => x.field != null).map(x => x.field));
  const metaSummary = [s.part, s.line, s.station].filter(x => String(x || "").trim()).join(" · ")
    || "Add part, line and station";
  const templateCards = `<div class="template-grid">${CHECK_TEMPLATES.map(t => `
    <button class="template-card" data-act="apply-template" data-key="${t.key}">
      <span class="template-icon" aria-hidden="true">${t.icon}</span>
      <span class="template-name">${t.name}</span>
      <span class="template-desc">${t.desc}</span></button>`).join("")}</div>`;

  const rows = s.fields.map((f, idx) => {
    const open = designExpanded === idx;
    const bad = issueFields.has(idx);
    let editor = "";
    if (open) {
      let essentials = "";
      if (f.type === "numeric") essentials = `
        <div class="row">
          <div><label class="f">Minimum (LSL)</label>
            <input type="number" inputmode="decimal" step="any" placeholder="e.g. 15.90"
              value="${f.lsl == null ? "" : f.lsl}" data-bind="lsl" data-i="${idx}"></div>
          <div><label class="f">Maximum (USL)</label>
            <input type="number" inputmode="decimal" step="any" placeholder="e.g. 16.10"
              value="${f.usl == null ? "" : f.usl}" data-bind="usl" data-i="${idx}"></div>
          <div class="unit-box"><label class="f">Unit</label>
            <input type="text" placeholder="mm" value="${esc(f.unit || "")}" data-bind="unit" data-i="${idx}"></div>
        </div>
        ${bad ? `<div class="field-issue">Add both limits. Minimum must be lower than Maximum.</div>` : ""}`;
      else if (f.type === "dropdown") essentials = `
        <label class="f">Answer choices</label>
        ${(f.options || []).map((o, j) => `<div class="answer-row">
          <input type="text" value="${esc(o)}" placeholder="Answer ${j + 1}"
            data-option="${j}" data-i="${idx}" aria-label="Answer ${j + 1}">
          <button class="icon-btn" data-act="del-answer" data-i="${idx}" data-j="${j}"
            aria-label="Remove answer ${j + 1}">✕</button></div>`).join("")}
        <button class="btn small-btn" data-act="add-answer" data-i="${idx}">+ Add answer</button>
        ${bad ? `<div class="field-issue">Add at least two answer choices.</div>` : ""}`;
      else if (f.type === "defect") essentials =
        `<p class="muted small">Inspector taps + for each defect found. Any count above zero fails the part.</p>`;
      else if (f.type === "passfail") essentials =
        `<p class="muted small">Inspector taps PASS or FAIL. Big glove-friendly buttons.</p>`;
      editor = `<div class="check-editor">
        <label class="f" for="check-label-input-${idx}">What should be checked?</label>
        <input id="check-label-input-${idx}" type="text" value="${esc(f.label)}"
          placeholder="e.g. Weld appearance OK" data-bind="label" data-i="${idx}">
        <label class="f">How should they answer?</label>
        <select data-type-change="${idx}">${FIELD_TYPES.map(t =>
          `<option value="${t[0]}" ${t[0] === f.type ? "selected" : ""}>${PLAIN_TYPES[t[0]] || t[1]}</option>`).join("")}</select>
        ${essentials}
        <details class="design-details" ${f.help ? "open" : ""}>
          <summary>Instructions for inspector (optional)</summary>
          <input type="text" value="${esc(f.help || "")}" data-bind="help" data-i="${idx}"
            placeholder="e.g. No cracks, spatter, or missed welds">
        </details>
        <details class="design-details">
          <summary>More options</summary>
          <label class="switch"><input type="checkbox" data-bind="required" data-i="${idx}"
            ${f.required ? "checked" : ""}> Required check</label>
          <div class="editor-actions">
            <button class="btn small-btn" data-act="move" data-i="${idx}" data-d="-1"
              ${idx === 0 ? "disabled" : ""} aria-label="Move check up">↑ Move up</button>
            <button class="btn small-btn" data-act="move" data-i="${idx}" data-d="1"
              ${idx === s.fields.length - 1 ? "disabled" : ""} aria-label="Move check down">↓ Move down</button>
            <button class="btn small-btn" data-act="dup-field" data-i="${idx}">Duplicate check</button>
            <button class="btn small-btn danger" data-act="del-field" data-i="${idx}">Remove check</button>
          </div>
        </details>
        <button class="btn primary done-btn" data-act="collapse-check">Done</button>
      </div>`;
    }
    return `<div class="check-row ${open ? "open" : ""} ${bad ? "has-issue" : ""}" id="check-row-${idx}">
      <button class="check-head" data-act="toggle-check" data-i="${idx}"
        aria-expanded="${open}" aria-label="Edit check ${idx + 1}: ${esc(f.label || "untitled")}">
        <span class="check-num">${idx + 1}</span>
        <span class="check-main">
          <span class="check-label" id="check-label-${idx}">${esc(f.label || "Untitled check")}</span>
          <span class="check-summary" id="check-summary-${idx}">${esc(checkSummary(f))}${f.required ? " · Required" : ""}</span>
        </span>
        ${bad ? `<span class="issue-dot" aria-label="Needs fixing">⚠</span>` : ""}
        <span class="check-chevron" aria-hidden="true">${open ? "▾" : "›"}</span>
      </button>${editor}</div>`;
  }).join("");

  const previewFields = s.fields.map(f => {
    let body = "";
    if (f.type === "passfail") body = `<div class="pf"><button class="pass" disabled>✓ PASS</button><button class="fail" disabled>✕ FAIL</button></div>`;
    else if (f.type === "defect") body = `<div class="counter"><button disabled>−</button><div class="count">0</div><button class="plus" disabled>+</button><span class="muted">defects</span></div>`;
    else if (f.type === "numeric") body = `<div class="numwrap"><input type="number" placeholder="Enter value" disabled>
      <div class="spec">${f.lsl == null ? "—" : f.lsl} to ${f.usl == null ? "—" : f.usl}${f.unit ? " " + esc(f.unit) : ""}<br>spec</div></div>`;
    else if (f.type === "dropdown") body = `<div class="choices">${(f.options || []).filter(Boolean).map(o => `<button disabled>${esc(o)}</button>`).join("")}</div>`;
    else if (f.type === "checkbox") body = `<label class="bigcheck"><input type="checkbox" disabled><span>Done</span></label>`;
    else body = `<input type="text" placeholder="Type note" disabled>`;
    return `<div class="field"><div class="flabel">${esc(f.label || "Untitled check")}${f.required ? ' <span class="req">*</span>' : ""}</div>
      ${f.help ? `<div class="fhelp">${esc(f.help)}</div>` : ""}${body}</div>`;
  }).join("");

  return `<div class="designer">
    <section class="card design-head-card">
      <div class="design-top">
        <button class="btn small-btn" data-act="back-sheets">← All sheets</button>
        <span class="draft-saved">✓ Draft saved</span>
        <span class="pill ${s.status === "published" ? "pub" : "draft"}">${esc(s.status)}</span>
        ${s.status === "published" ? `<button class="btn small-btn" data-act="toggle-pub" data-id="${esc(s.id)}">Unpublish</button>` : ""}
      </div>
      <label class="sr-only" for="sheetName">Sheet name</label>
      <input id="sheetName" class="sheet-name-input" type="text" value="${esc(s.name)}"
        placeholder="Sheet name" data-meta="name">
      <button class="meta-summary" data-act="toggle-meta" aria-expanded="${designMetaOpen}">
        <span>${esc(metaSummary)}</span><span aria-hidden="true">${designMetaOpen ? "▾" : "›"}</span></button>
      ${designMetaOpen ? `<div class="meta-fields">
        <div><label class="f">Part number</label><input type="text" value="${esc(s.part)}" data-meta="part" list="orgParts" placeholder="Pick or type part number" autocomplete="off">
          <datalist id="orgParts">${(DB.org.parts || []).map(pt => `<option value="${esc(pt.number)}" label="${esc(pt.name)}">`).join("")}</datalist>
          ${findPart(DB.org, s.part) && findPart(DB.org, s.part).name ? `<div class="muted small part-name-hint">${esc(findPart(DB.org, s.part).name)}</div>` : ""}</div>
        <div><label class="f">Line</label><input type="text" value="${esc(s.line)}" data-meta="line" list="orgLines" placeholder="e.g. Line 3">
          <datalist id="orgLines">${(DB.org.lines || []).map(l => `<option value="${esc(l)}">`).join("")}</datalist></div>
        <div><label class="f">Station</label><input type="text" value="${esc(s.station || "")}" data-meta="station" list="orgStations" placeholder="Pick or type station" autocomplete="off">
          <datalist id="orgStations">${(DB.org.stations || []).map(x => `<option value="${esc(x)}">`).join("")}</datalist></div>
      </div>` : ""}
    </section>

    ${!s.fields.length ? `<section class="card">
      <h2>Start with a template</h2>
      <p class="muted">Tap one and the checks load ready to edit. Or start from scratch below.</p>
      ${templateCards}
      <button class="btn btn-block start-scratch-btn" data-act="start-scratch">Start from scratch</button>
    </section>` : `<section class="card check-list-card">
      <div class="check-list-head"><h2>Checks (${s.fields.length})</h2>
        <button class="btn small-btn" data-act="toggle-templates" aria-expanded="${designTemplates}">Add from template</button></div>
      ${designTemplates ? templateCards : ""}
      <div class="check-list">${rows}</div>
    </section>`}

    <section class="card quick-add-card">
      <label class="f quick-label" for="quickCheck">Add check</label>
      <div class="quick-add">
        <input id="quickCheck" type="text" placeholder="Type your next check..."
          autocomplete="off" enterkeyhint="done">
        <button class="btn primary" data-act="quick-add">Add</button>
      </div>
      <div class="quick-chips" aria-label="Add a different kind of check">
        <button data-act="quick-type" data-type="numeric">Measure</button>
        <button data-act="quick-type" data-type="defect">Count</button>
        <button data-act="quick-type" data-type="dropdown">Choice</button>
        <button data-act="quick-type" data-type="text">Note</button>
      </div>
      <p class="muted small">Typing and tapping Add creates a Pass / Fail check. Changes save automatically${LIVE ? " and sync to your organization" : " on this device"}.</p>
    </section>

    <div class="submit-bar design-bar">
      <div id="designStatus" class="design-status ${issues.length ? "bad" : "good"}">${
        issues.length ? "⚠ Fix " + issues.length + (issues.length === 1 ? " issue" : " issues")
                      : "✓ All " + s.fields.length + " checks ready"}</div>
      <div class="design-bar-btns">
        <button class="btn" data-act="toggle-preview">Preview</button>
        <button class="btn primary" data-act="publish-sheet">${s.status === "published" ? "Publish update" : "Publish sheet"}</button>
      </div>
    </div>

    ${designPreview ? `<div class="design-modal" role="dialog" aria-modal="true" aria-label="Inspector preview">
      <div class="design-modal-card">
        <div class="design-modal-head"><div><h2>Inspector preview</h2>
          <div class="muted small">${esc(s.name)} · ${esc(metaSummary)}</div></div>
          <button class="icon-btn" data-act="toggle-preview" aria-label="Close preview">✕</button></div>
        ${previewFields || `<div class="empty">Add a check to preview.</div>`}
        <button class="btn primary btn-block" data-act="toggle-preview">Done</button>
      </div></div>` : ""}

    ${designConfirm ? `<div class="design-modal" role="dialog" aria-modal="true" aria-label="Publish check sheet">
      <div class="design-modal-card">
        <h2>Publish this sheet?</h2>
        <p class="muted">Inspectors will see it in Inspect right away.</p>
        <dl class="confirm-list">
          <div><dt>Sheet</dt><dd>${esc(s.name)}</dd></div>
          <div><dt>Part</dt><dd>${esc(s.part)}</dd></div>
          <div><dt>Line</dt><dd>${esc(s.line)}</dd></div>
          <div><dt>Station</dt><dd>${esc(s.station)}</dd></div>
          <div><dt>Checks</dt><dd>${s.fields.length}</dd></div>
        </dl>
        <div class="btn-row">
          <button class="btn" data-act="cancel-publish">Keep editing</button>
          <button class="btn primary" data-act="confirm-publish">Publish sheet</button>
        </div>
      </div></div>` : ""}
  </div>`;
}

/* ---------- Reports ---------- */
function filteredInspections() {
  return DB.inspections.filter(i => {
    const day = todayKey(i.ts);
    return (!reportFilter.from || day >= reportFilter.from) &&
      (!reportFilter.to || day <= reportFilter.to) &&
      (!reportFilter.line || i.line === reportFilter.line) &&
      (!reportFilter.shift || i.shift === reportFilter.shift) &&
      (!reportFilter.result || i.result === reportFilter.result);
  });
}
function breakdownHtml(title, groups) {
  if (!groups.length) return `<section class="card"><h2>${esc(title)}</h2><div class="empty plain">No data yet.</div></section>`;
  const rows = groups.map(g => `<tr><td><strong>${esc(g.key)}</strong></td><td>${g.total}</td>
    <td>${g.passed}</td><td>${g.failed}</td><td>${g.fpy}%</td></tr>`).join("");
  const bars = groups.map(g => `<div class="bar-row"><span>${esc(g.key)}</span><span>${g.fpy}% FPY</span>
    <div class="bar teal"><div style="width:${g.fpy}%"></div></div></div>`).join("");
  return `<section class="card"><h2>${esc(title)}</h2>${bars}
    <div class="table-wrap breakdown-table"><table><thead><tr><th></th><th>Inspected</th><th>Pass</th><th>Fail</th><th>FPY</th></tr></thead>
    <tbody>${rows}</tbody></table></div></section>`;
}
function viewReports() {
  const lines = [...new Set(DB.inspections.map(i => i.line).filter(Boolean))];
  const shifts = [...new Set(DB.inspections.map(i => i.shift).filter(Boolean))];
  const list = [...filteredInspections()].sort((a, b) => b.ts.localeCompare(a.ts));
  const s = statsFor(list);
  const trend = trendByDay(list);
  const par = pareto(list);
  const maxPar = par.length ? par[0].count : 1;
  const rows = list.slice(0, 100).map(i => `<tr>
    <td>${new Date(i.ts).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"})}</td>
    <td>${esc(i.sheetName)}<div class="muted small">${esc(i.part)} · ${esc(i.line)} · Shift ${esc(i.shift)}</div></td>
    <td>${esc(i.operator)}</td>
    <td>${esc(Object.entries(i.defects || {}).map(([k, n]) => k + " ×" + n).join(", ") || "—")}</td>
    <td><span class="pill ${i.result}">${i.result.toUpperCase()}</span>${i.queued ? ' <span class="pill queued">QUEUED</span>' : ""}</td></tr>`).join("");
  const rangeBtn = (key, label) => `<button class="chip ${reportFilter.range === key ? "sel" : ""}" data-act="report-range" data-range="${key}" aria-pressed="${reportFilter.range === key}">${label}</button>`;
  return `<section class="card"><h2>Reports</h2>
    <div class="chip-row range-row">${rangeBtn("today", "Today")}${rangeBtn("7d", "Last 7 days")}${rangeBtn("30d", "Last 30 days")}${rangeBtn("all", "All time")}</div>
    <div class="filter-grid">
      <div><label class="f">From</label><input type="date" data-filter="from" value="${esc(reportFilter.from)}"></div>
      <div><label class="f">To</label><input type="date" data-filter="to" value="${esc(reportFilter.to)}"></div>
      <div><label class="f">Line</label><select data-filter="line"><option value="">All lines</option>
        ${lines.map(l => `<option ${reportFilter.line === l ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>
      <div><label class="f">Shift</label><select data-filter="shift"><option value="">All shifts</option>
        ${shifts.map(x => `<option ${reportFilter.shift === x ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></div>
      <div><label class="f">Result</label><select data-filter="result"><option value="">Pass + Fail</option>
        <option value="pass" ${reportFilter.result === "pass" ? "selected" : ""}>Pass</option>
        <option value="fail" ${reportFilter.result === "fail" ? "selected" : ""}>Fail</option></select></div>
    </div>
    <div class="summary-strip">
      <div><strong>${s.total}</strong><span>Inspected</span></div>
      <div><strong>${s.total ? s.fpy + "%" : "—"}</strong><span>First pass yield</span></div>
      <div><strong class="good-text">${s.passed}</strong><span>Passed</span></div>
      <div><strong class="bad-text">${s.failed}</strong><span>Failed</span></div>
    </div>
    <div class="btn-row">
      <button class="btn primary" data-act="csv">⬇ Export CSV</button>
      <button class="btn" data-act="clear-filters">Clear filters</button>
    </div>
  </section>
  <div class="grid cols2">
    <section class="card"><h2>FPY trend by day</h2>
      ${trend.length ? trend.map(g => `<div class="bar-row"><span><strong>${esc(g.key)}</strong> <span class="muted small">(${g.total} inspected)</span></span><span>${g.fpy}%</span>
        <div class="bar ${g.fpy >= 95 ? "green" : "teal"}"><div style="width:${g.fpy}%"></div></div></div>`).join("")
        : `<div class="empty plain">No inspections in this range.</div>`}
    </section>
    <section class="card"><h2>Defect Pareto</h2>
      ${par.length ? par.slice(0, 10).map(p => `<div class="bar-row"><span><strong>${esc(p.label)}</strong>
        <span class="muted small">${p.pct}% · cum ${p.cumulative}%</span></span><span>${p.count}</span>
        <div class="bar"><div style="width:${Math.round(p.count / maxPar * 100)}%"></div></div></div>`).join("")
        : `<div class="empty plain">No defects in this range. Good.</div>`}
    </section>
  </div>
  <div class="grid cols2">
    ${breakdownHtml("Per line", groupStats(list, i => i.line).sort((a, b) => b.total - a.total))}
    ${breakdownHtml("Per shift", groupStats(list, i => "Shift " + i.shift).sort((a, b) => a.key.localeCompare(b.key)))}
  </div>
  <section class="card"><h2>Inspections</h2>
    ${rows ? `<div class="table-wrap"><table class="inspections-table"><thead><tr><th>When</th><th>Sheet</th><th>Operator</th><th>Defects</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<div class="empty plain">No inspections match these filters.</div>`}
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
  toast("CSV exported (" + list.length + " rows)");
}

/* ---------- Team ---------- */
function viewTeam() {
  const matrix = ROLES.map(r => `<tr><td><strong>${cap(r)}</strong></td>
    <td>${PERMS[r].design ? "✓" : "—"}</td><td>${PERMS[r].inspect ? "✓" : "—"}</td>
    <td>${PERMS[r].reports ? "✓" : "—"}</td><td>${PERMS[r].users ? "✓" : "—"}</td></tr>`).join("");
  const users = DB.users.map(u => `<tr>
    <td><strong>${esc(u.name)}</strong>${u.email ? `<div class="muted small">${esc(u.email)}</div>` : ""}</td>
    <td>${can("users")
      ? `<select class="role-select" data-user-role="${esc(u.id)}" aria-label="Role for ${esc(u.name)}">
           ${ROLES.map(r => `<option value="${r}" ${u.role === r ? "selected" : ""}>${cap(r)}</option>`).join("")}</select>`
      : esc(u.role)}</td>
    <td>${can("users") ? `<button class="btn small-btn danger" data-act="del-user" data-id="${esc(u.id)}">Remove</button>` : ""}</td></tr>`).join("");
  const invites = DB.invites.map(inv => `<tr><td>${esc(inv.email)}</td><td>${cap(inv.role)}</td>
    <td><span class="pill ${esc(inv.status)}">${esc(inv.status)}</span></td>
    <td class="muted small">${inv.ts ? new Date(inv.ts).toLocaleDateString() : ""}</td></tr>`).join("");
  return `
  <section class="card"><h2>Team${DB.org.name ? " — " + esc(DB.org.name) : ""}</h2>
    <p class="muted">Your role: <strong>${cap(DB.role)}</strong>${LIVE ? "" : " (demo: switch roles at the top to see what each role can do)"}.</p>
    ${users ? `<div class="table-wrap"><table class="users-table"><thead><tr><th>Member</th><th>Role</th><th></th></tr></thead><tbody>${users}</tbody></table></div>`
      : `<div class="empty plain">No members yet.</div>`}
    ${can("users") ? `<h3>Invite by email</h3>
      <div class="form-row">
        <div class="form-grow"><label class="f" for="inviteEmail">Email</label>
          <input type="email" id="inviteEmail" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="teammate@company.com"></div>
        <div><label class="f" for="inviteRole">Role</label>
          <select id="inviteRole">${ROLES.map(r => `<option value="${r}" ${r === "inspector" ? "selected" : ""}>${cap(r)}</option>`).join("")}</select></div>
        <button class="btn primary form-btn" data-act="invite">Invite</button>
      </div>
      <p class="muted small">Tell them to create an account with this exact email. They join your plant automatically with this role.</p>`
      : `<p class="muted small">Only Admin can invite members or change roles.</p>`}
    ${invites ? `<h3>Invites</h3><div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Sent</th></tr></thead><tbody>${invites}</tbody></table></div>` : ""}
    ${!LIVE && can("users") ? `<h3>Add demo user</h3><div class="form-row">
      <div class="form-grow"><label class="f" for="newUserName">Name</label><input type="text" id="newUserName" placeholder="Name"></div>
      <div><label class="f" for="newUserRole">Role</label><select id="newUserRole">${ROLES.map(r => `<option value="${r}">${cap(r)}</option>`).join("")}</select></div>
      <button class="btn form-btn" data-act="add-user">+ Add</button></div>` : ""}
  </section>
  <section class="card"><h2>Role-based access</h2>
    <div class="table-wrap"><table class="matrix-table"><thead><tr><th>Role</th><th>Design</th><th>Inspect</th><th>Reports</th><th>Users</th></tr></thead>
    <tbody>${matrix}</tbody></table></div>
  </section>
  ${!LIVE ? `<section class="card"><h2>Demo data</h2>
    <p class="muted">Sample sheet, users, and inspections are labeled "(sample)". Remove them before real use.</p>
    <div class="btn-row">
      <button class="btn danger" data-act="remove-sample">Remove sample data</button>
      <button class="btn" data-act="reset-demo">Reset demo</button>
    </div></section>` : ""}`;
}

/* ---------- Settings ---------- */
function masterSection(kind, title, hint, items, addHtml) {
  const rows = items.map(it => {
    const value = kind === "parts" ? it.number : it;
    const label = kind === "parts"
      ? `<strong>${esc(it.number)}</strong>${it.name ? ` <span class="muted">· ${esc(it.name)}</span>` : ""}`
      : esc(it);
    return `<div class="master-row"><span class="master-main">${label}</span>
      <button class="master-del" data-act="del-master" data-kind="${kind}"
        data-value="${esc(value)}" aria-label="Remove ${esc(value)}">✕</button></div>`;
  }).join("");
  return `<section class="card master-card" id="master-${kind}">
    <div class="master-head"><h2>${title}</h2><span class="master-count">${items.length}</span></div>
    <p class="muted small">${hint}</p>
    <div class="master-list">${rows || `<div class="empty plain compact">Nothing here yet. Add the first one below.</div>`}</div>
    ${addHtml}
  </section>`;
}
function viewSettings() {
  const o = DB.org;
  const partsHtml = masterSection("parts", "Parts",
    "Supervisors pick these in the check sheet designer. Part name auto-fills the sheet name.",
    o.parts || [],
    `<div class="master-add">
       <input type="text" id="addPartNumber" placeholder="Part number" aria-label="Part number" autocomplete="off">
       <input type="text" id="addPartName" placeholder="Part name" aria-label="Part name" autocomplete="off">
       <button class="btn primary" data-act="add-master" data-kind="parts">Add</button>
     </div>`);
  const simple = (kind, title, hint, ph) => masterSection(kind, title, hint, o[kind] || [],
    `<div class="master-add">
       <input type="text" id="add-${kind}" placeholder="${ph}" aria-label="${title}" autocomplete="off" enterkeyhint="done">
       <button class="btn primary" data-act="add-master" data-kind="${kind}">Add</button>
     </div>`);
  return `<section class="card"><h2>Organization settings</h2>
    <p class="muted">Plan: <strong>${esc(o.plan || "free")}</strong> · Mode: <strong>${LIVE ? "Live (Supabase)" : "Demo (this device)"}</strong>
    ${DB.queue.length ? ` · <strong>${DB.queue.length} queued</strong> <button class="btn small-btn" data-act="sync-now">Sync now</button>` : ""}</p>
    <label class="f" for="setOrgName">Organization name</label>
    <input type="text" id="setOrgName" value="${esc(o.name)}" placeholder="e.g. Acme Automotive">
    <label class="f" for="setPlant">Plant</label>
    <input type="text" id="setPlant" value="${esc(o.plant)}" placeholder="e.g. Plant 1 — Jasper">
    <button class="btn primary btn-block auth-submit" data-act="save-settings">Save settings</button>
  </section>
  <div class="master-title"><h2>Master data</h2>
    <p class="muted small">Admin only. Add parts, lines, stations and shifts once — everyone then picks from lists instead of typing.</p>
    <div class="chip-row jump-row">
      <a class="chip chip-link" href="#master-parts">Parts</a>
      <a class="chip chip-link" href="#master-lines">Lines</a>
      <a class="chip chip-link" href="#master-stations">Stations</a>
      <a class="chip chip-link" href="#master-shifts">Shifts</a>
    </div></div>
  ${partsHtml}
  ${simple("lines", "Lines", "Production lines supervisors can pick in the designer.", "e.g. Line 3")}
  ${simple("stations", "Stations", "Inspection stations, e.g. Final QC, Weld Cell.", "e.g. Final QC")}
  ${simple("shifts", "Shifts", "Inspectors pick their shift when starting an inspection.", "e.g. 1st")}`;
}

/* ---------- Audit ---------- */
function viewAudit() {
  const rows = DB.audit.slice(0, 100).map(a => `<div class="audit-row">
    <span class="audit-dot" aria-hidden="true"></span>
    <div class="audit-main"><strong>${esc(cap(a.event.replace(/_/g, " ")))}</strong>
      ${a.detail ? `<div class="muted small">${esc(a.detail)}</div>` : ""}
      <div class="muted small">${esc(a.actor)} · ${new Date(a.ts).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"})}</div>
    </div></div>`).join("");
  return `<section class="card"><h2>Audit log</h2>
    <p class="muted">Who did what, newest first.</p>
    ${rows ? `<div class="audit-list">${rows}</div>`
      : `<div class="empty plain">No events yet. Publish a sheet or submit an inspection.</div>`}
  </section>`;
}

/* ---------- Pricing (display only, no checkout) ---------- */
function viewPricing() {
  const plans = [
    { id: "free", name: "Free", price: "$0", per: "forever, one line",
      features: ["1 line, up to 5 users", "Flexible check sheet designer", "Fast inspection + offline queue", "Dashboard FPY + CSV export", "Demo / single-plant use"] },
    { id: "plant", name: "Plant", price: "$49", per: "per plant / month, at launch", featured: true,
      features: ["Unlimited lines & shifts", "Unlimited inspectors", "Team invites + role permissions", "Reports: trend, Pareto, per-line/shift", "Audit log", "Cloud sync across devices"] },
    { id: "enterprise", name: "Enterprise", price: "Custom", per: "multi-plant",
      features: ["Multiple plants / organizations", "SSO and advanced access control", "API + data export", "Priority support", "Custom retention"] }
  ];
  return `<section class="card"><h2>Pricing</h2>
    <p class="muted">Paid plans are not open yet — this page is a preview only, there is no checkout.
    Join the waitlist and we will email you at launch.</p></section>
  <div class="pricing">${plans.map(p => `
    <div class="plan ${p.featured ? "featured" : ""}">
      <h3>${esc(p.name)}${p.featured ? ' <span class="pill pub">Most popular</span>' : ""}</h3>
      <div class="price">${esc(p.price)}</div><div class="per">${esc(p.per)}</div>
      <ul>${p.features.map(f => `<li>${esc(f)}</li>`).join("")}</ul>
      <button class="btn ${p.featured ? "primary" : ""} btn-block" data-act="waitlist-plan" data-plan="${p.id}">Get notified</button>
    </div>`).join("")}
  </div>
  <section class="card waitlist-card" id="waitlistCard"><h2>Join the waitlist</h2>
    <div class="form-row">
      <div class="form-grow"><label class="f" for="waitlistEmail">Email</label>
        <input type="email" id="waitlistEmail" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="you@company.com"></div>
      <div><label class="f" for="waitlistPlan">Plan</label>
        <select id="waitlistPlan">
          <option value="plant">Plant</option><option value="enterprise">Enterprise</option><option value="free">Free</option>
        </select></div>
      <button class="btn primary form-btn" data-act="waitlist">Join waitlist</button>
    </div>
    <p class="muted small">${DB.waitlist.length
      ? "On this device: " + DB.waitlist.map(w => esc(w.email) + " (" + esc(w.plan) + ")").join(", ")
      : "No waitlist sign-ups on this device yet."} No payment is taken.</p>
  </section>`;
}


/* ---------- Native app feel: haptics, install prompt, bottom tab bar ---------- */
function buzz(pattern) {
  try { if (typeof navigator !== "undefined" && navigator.vibrate) navigator.vibrate(pattern); } catch (e) {}
}
const PRIMARY_TABS = [
  { view: "dashboard", label: "Dashboard", icon: "⌂" },
  { view: "inspect", label: "Inspect", icon: "✓" },
  { view: "sheets", label: "Sheets", icon: "☰" },
  { view: "reports", label: "Reports", icon: "▥" }
];
const MORE_ICONS = { team: "👥", settings: "⚙", audit: "🕘", pricing: "★",
  dashboard: "⌂", inspect: "✓", sheets: "☰", reports: "▥" };
let moreOpen = false;
function renderBottomNav() {
  if (!inBrowser) return;
  const nav = document.getElementById("bottomNav");
  const sheet = document.getElementById("moreSheet");
  if (!nav) return;
  if (authView || (LIVE && !session)) { nav.innerHTML = ""; if (sheet) sheet.hidden = true; return; }
  const views = allowedViews();
  const primary = PRIMARY_TABS.filter(t => views.includes(t.view));
  const more = views.filter(v => !primary.some(t => t.view === v));
  const moreActive = more.includes(view);
  nav.style.gridTemplateColumns = "repeat(" + (primary.length + 1) + ",1fr)";
  nav.innerHTML = primary.map(t =>
    `<button class="${view === t.view ? "active" : ""}" data-view="${t.view}" aria-label="${t.label}">
       <span class="ic">${t.icon}</span>${t.label}</button>`).join("") +
    `<button class="${moreActive ? "active" : ""}" data-act="more-toggle" aria-label="More">
       <span class="ic">⋯</span>More</button>`;
  if (sheet) {
    if (!moreOpen && !sheet.hidden && sheet.innerHTML && !reducedMotion()) {
      if (!sheet.classList.contains("closing")) {
        sheet.classList.add("closing");
        setTimeout(() => { if (!moreOpen) { sheet.hidden = true;
          sheet.classList.remove("closing"); } }, 190);
      }
      return;
    }
    sheet.classList.remove("closing");
    sheet.hidden = !moreOpen;
    if (moreOpen) {
      sheet.innerHTML = '<div class="more-head"><h3>More</h3>' +
        '<button class="icon-btn more-close" data-act="more-toggle" aria-label="Close menu">✕</button></div>' + more.map(v =>
        `<button class="more-item ${view === v ? "active" : ""}" data-view="${v}">
           <span class="ic">${MORE_ICONS[v] || "•"}</span>${VIEW_LABELS[v]}</button>`).join("") +
        (isStandalone() ? "" :
          `<button class="more-item" data-act="install-app"><span class="ic">⬇</span>Install App</button>`);
    }
  }
}
function isStandalone() {
  return typeof window !== "undefined" &&
    (window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true);
}
function isIOS() {
  return typeof navigator !== "undefined" &&
    (/iphone|ipad|ipod/i.test(navigator.userAgent) ||
     (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
}
let deferredInstall = null;
function maybeShowInstallBanner() {
  if (!inBrowser || isStandalone()) return;
  try { if (localStorage.getItem("qi-install-dismissed")) return; } catch (e) {}
  const b = document.getElementById("installBanner");
  if (b && (deferredInstall || isIOS())) showWithMotion(b);
}
async function promptInstall() {
  const b = document.getElementById("installBanner");
  if (deferredInstall) {
    deferredInstall.prompt();
    const choice = await deferredInstall.userChoice.catch(() => null);
    deferredInstall = null;
    hideWithMotion(b);
    if (choice && choice.outcome === "accepted") toast("Installing QInspect…");
  } else if (isIOS()) {
    const m = document.getElementById("iosInstallModal");
    showWithMotion(m);
    hideWithMotion(b);
  } else {
    toast("Use your browser menu: Install app / Add to Home Screen");
  }
}
if (inBrowser) {
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault(); deferredInstall = e; maybeShowInstallBanner();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstall = null;
    const b = document.getElementById("installBanner");
    hideWithMotion(b);
    toast("QInspect installed");
  });
  if ("serviceWorker" in navigator &&
      (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    });
  }
  const startView = new URLSearchParams(location.search).get("view");
  if (startView && VIEW_LABELS[startView]) view = startView;
}

/* ---------- Render + events ---------- */
function render() {
  if (!inBrowser) return;
  document.body.classList.toggle("auth-mode", authView || (LIVE && !session));
  const views0 = allowedViews();
  const screenKey = (authView || (LIVE && !session)) ? "auth:" + authMode
    : view + (view === "sheets" && designId ? ":design" : "")
           + (view === "inspect" && inspectState ? ":run" : "");
  const tabIndex = Math.max(0, views0.indexOf(view));
  let enterClass = "";
  if (screenKey !== lastScreenKey) {
    enterClass = lastScreenKey === null ? "view-enter-fade"
      : screenKey.endsWith(":design") || screenKey.endsWith(":run") ? "view-enter-fwd"
      : lastScreenKey.endsWith(":design") || lastScreenKey.endsWith(":run") ? "view-enter-back"
      : tabIndex > lastTabIndex ? "view-enter-fwd"
      : tabIndex < lastTabIndex ? "view-enter-back" : "view-enter-fade";
    lastScreenKey = screenKey; lastTabIndex = tabIndex;
  }
  const finishRender = () => {
    $app.classList.remove("view-enter-fwd", "view-enter-back", "view-enter-fade");
    if (enterClass) { void $app.offsetWidth; $app.classList.add(enterClass); }
    if (enterClass && !reducedMotion()) {
      document.querySelectorAll(".tab.active, .bottom-nav button.active")
        .forEach(el => el.classList.add("nav-pop"));
      // KPI count-up (dashboard arrival only)
      $app.querySelectorAll(".kpi .v").forEach(el => {
        const m = el.textContent.trim().match(/^(\d+)(%?)$/);
        if (!m || !el.animate) return;
        const end = Number(m[1]), suffix = m[2], t0 = performance.now();
        const step = now => {
          const k = Math.min(1, (now - t0) / 480);
          el.textContent = Math.round(end * (1 - Math.pow(1 - k, 3))) + suffix;
          if (k < 1 && document.contains(el)) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    }
    // Progress tween between answers (element is recreated each render)
    const bar = document.querySelector("#inspectProgress > div");
    if (bar) {
      const pct = Number(document.getElementById("inspectProgress").dataset.pct) || 0;
      if (prevProgressPct !== null && prevProgressPct !== pct &&
          !reducedMotion() && bar.animate)
        bar.animate([{ width: prevProgressPct + "%" }, { width: pct + "%" }],
                    { duration: 320, easing: "cubic-bezier(.22,.9,.28,1)" });
      prevProgressPct = pct;
    } else if (view !== "inspect" || !inspectState) prevProgressPct = null;
    justAnswered = null; justSubmitted = false; justPicked = null;
  };
  if (authView || (LIVE && !session)) {
    $tabs.innerHTML = "";
    $app.innerHTML = viewAuth();
    renderBottomNav(); finishRender();
    return;
  }
  const views = allowedViews();
  if (!views.includes(view)) view = views[0];
  $tabs.innerHTML = views.map(v =>
    `<button class="tab ${v === view ? "active" : ""}" data-view="${v}">${VIEW_LABELS[v]}</button>`).join("");
  $app.innerHTML =
    view === "dashboard" ? viewDashboard() :
    view === "inspect" ? viewInspect() :
    view === "sheets" ? viewSheets() :
    view === "reports" ? viewReports() :
    view === "team" ? viewTeam() :
    view === "settings" ? viewSettings() :
    view === "audit" ? viewAudit() : viewPricing();
  if (view === "inspect" && inspectState) startTimer();
  renderBottomNav(); finishRender();
}
if (inBrowser) {
  if ($role) $role.addEventListener("change", onRoleSwitch);
  document.addEventListener("click", e => {
    if (e.target.classList && e.target.classList.contains("design-modal")) {
      closeDesignModal(() => { designPreview = false; designConfirm = false; render(); });
      return;
    }
    if (moreOpen && !e.target.closest("#moreSheet") && !e.target.closest("#bottomNav")) {
      moreOpen = false; renderBottomNav();
    }
    const tab = e.target.closest("[data-view]");
    if (tab) { view = tab.dataset.view; moreOpen = false; buzz(10); render(); window.scrollTo(0, 0); return; }
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    const sheet = designId ? DB.sheets.find(s => s.id === designId) : null;
    if (act === "more-toggle") { moreOpen = !moreOpen; buzz(10); renderBottomNav(); }
    else if (act === "install-app") { moreOpen = false; renderBottomNav(); promptInstall(); }
    else if (act === "install-dismiss") {
      try { localStorage.setItem("qi-install-dismissed", "1"); } catch (err) {}
      hideWithMotion(document.getElementById("installBanner"));
    }
    else if (act === "install-close") { hideWithMotion(document.getElementById("iosInstallModal")); }
    else if (act === "open-auth") { authView = true; authError = ""; render(); }
    else if (act === "close-auth") { authView = false; render(); }
    else if (act === "auth-mode") { authMode = b.dataset.mode; authError = ""; authNotice = ""; authFieldErrors = {}; render(); }
    else if (act === "auth-login") authLogin();
    else if (act === "forgot-password") forgotPassword();
    else if (act === "toggle-password") {
      showPassword = !showPassword;
      const pw = document.getElementById("authPassword");
      const val = pw ? pw.value : "";
      render();
      const pw2 = document.getElementById("authPassword");
      if (pw2) { pw2.value = val; pw2.focus(); }
    }
    else if (act === "auth-signup") authSignup();
    else if (act === "demo-login") {
      const name = document.getElementById("demoName").value.trim();
      const email = document.getElementById("demoEmail").value.trim();
      DB.demoUser = { name: name || "Demo user", email }; save();
      authView = false; toast("Demo identity set"); renderHeader(); render();
    }
    else if (act === "logout") logout();
    else if (act === "sync-now") syncQueue();
    else if (act === "pick-sheet") { inspectPick.sheetId = b.dataset.id; justPicked = "sheet:" + b.dataset.id; buzz(10); render(); }
    else if (act === "pick-shift") { inspectPick.shift = b.dataset.v; justPicked = "shift:" + b.dataset.v; buzz(10); render(); }
    else if (act === "pick-operator") { inspectPick.operator = b.dataset.v; justPicked = "operator:" + b.dataset.v; buzz(10); render(); }
    else if (act === "start-inspect") {
      inspectState = { sheetId: inspectPick.sheetId,
        shift: inspectPick.shift,
        operator: inspectPick.operator,
        answers: {}, startedAt: Date.now(), lastResult: null, lastQueued: false };
      render(); window.scrollTo(0, 0);
    } else if (act === "stop-inspect") { clearInterval(inspectState.timerId); inspectState = null; render(); }
    else if (act === "submit-next") submitInspection();
    else if (act === "pf") { inspectState.answers[b.dataset.f] = b.dataset.v; justAnswered = { id: b.dataset.f, kind: "pf" }; buzz(b.dataset.v === "pass" ? 20 : [45, 40, 45]); render(); }
    else if (act === "choice") { inspectState.answers[b.dataset.f] = b.dataset.v; justAnswered = { id: b.dataset.f, kind: "choice" }; buzz(15); render(); }
    else if (act === "count") {
      const f = b.dataset.f;
      inspectState.answers[f] = Math.max(0, (Number(inspectState.answers[f]) || 0) + Number(b.dataset.d));
      justAnswered = { id: f, kind: Number(b.dataset.d) > 0 ? "count-up" : "count-down" };
      buzz(Number(b.dataset.d) > 0 ? 30 : 12); render();
    }
    else if (act === "new-sheet") {
      const s = { id: LIVE ? uuid() : uid(), name: "New check sheet", part: "", line: (DB.org.lines || [])[0] || "", station: "",
        status: "draft", version: 1,
        fields: [] };
      DB.sheets.unshift(s); save(); designId = s.id; resetDesignerState();
      logAudit("sheet_created", s.name); syncSheet(s); render();
    }
    else if (act === "design") { designId = b.dataset.id; resetDesignerState(); render(); window.scrollTo(0, 0); }
    else if (act === "back-sheets") { designId = null; resetDesignerState(); render(); }
    else if (act === "toggle-pub") {
      const s = DB.sheets.find(x => x.id === b.dataset.id);
      if (s.status !== "published" && sheetIssues(s).length) {
        designId = s.id; resetDesignerState();
        const first = sheetIssues(s)[0];
        if (first.meta) designMetaOpen = true;
        if (first.field != null) designExpanded = first.field;
        toast("Fix first: " + first.message); render();
        if (first.field != null) scrollToCheck(first.field);
        return;
      }
      s.status = s.status === "published" ? "draft" : "published";
      if (s.status === "published") s.version = (s.version || 1) + 1;
      delete s.sample;
      save(); logAudit(s.status === "published" ? "sheet_published" : "sheet_unpublished",
        s.name + " v" + (s.version || 1));
      syncSheet(s); toast(s.name + ": " + s.status); render();
    }
    else if (act === "dup-sheet") {
      const s = DB.sheets.find(x => x.id === b.dataset.id);
      const copy = JSON.parse(JSON.stringify(s));
      copy.id = LIVE ? uuid() : uid(); copy.name += " (copy)"; copy.status = "draft"; copy.version = 1;
      copy.fields.forEach(f => { f.id = uid(); }); delete copy.sample;
      DB.sheets.unshift(copy); save();
      logAudit("sheet_created", copy.name); syncSheet(copy);
      toast("Duplicated"); render();
    }
    else if (act === "del-sheet") {
      if (!confirm("Delete this check sheet?")) return;
      const s = DB.sheets.find(x => x.id === b.dataset.id);
      DB.sheets = DB.sheets.filter(x => x.id !== b.dataset.id);
      if (designId === b.dataset.id) designId = null;
      save(); logAudit("sheet_deleted", s ? s.name : b.dataset.id);
      if (LIVE && session && isUuid(b.dataset.id)) {
        liveWrite(sbFetch(rest("check_sheets", "id=eq." + b.dataset.id),
          { method: "DELETE", prefer: "return=minimal" }), "Sheet delete failed");
      }
      render();
    }
    else if (act === "toggle-meta") { designMetaOpen = !designMetaOpen; render(); }
    else if (act === "toggle-templates") { designTemplates = !designTemplates; render(); }
    else if (act === "start-scratch") { focusEl("quickCheck"); }
    else if (act === "apply-template" && sheet) {
      const t = CHECK_TEMPLATES.find(x => x.key === b.dataset.key);
      if (!t) return;
      const startAt = sheet.fields.length;
      sheet.fields.push(...t.fields());
      if (!sheet.name || sheet.name === "New check sheet")
        sheet.name = t.name + " inspection" + (sheet.part ? " — " + sheet.part : "");
      delete sheet.sample; designTemplates = false;
      const firstBad = sheetIssues(sheet).find(x => x.field != null && x.field >= startAt);
      designExpanded = firstBad ? firstBad.field : null;
      save(); scheduleSheetSync(sheet); render();
      toast(t.name + " checks added");
      if (firstBad) scrollToCheck(firstBad.field);
    }
    else if (act === "toggle-check" && sheet) {
      const i = Number(b.dataset.i);
      const next = designExpanded === i ? null : i;
      const open = document.querySelector(".check-editor");
      if (open && designExpanded !== null && !reducedMotion()) {
        open.classList.add("closing");
        setTimeout(() => { designExpanded = next; render();
          if (next != null) focusEl("check-label-input-" + i); }, 150);
      } else {
        designExpanded = next; render();
        if (designExpanded != null) focusEl("check-label-input-" + i);
      }
    }
    else if (act === "collapse-check") {
      const open = document.querySelector(".check-editor");
      if (open && !reducedMotion()) {
        open.classList.add("closing");
        setTimeout(() => { designExpanded = null; render(); }, 150);
      } else { designExpanded = null; render(); }
    }
    else if (act === "quick-add" && sheet) {
      const input = document.getElementById("quickCheck");
      const label = input ? input.value.trim() : "";
      if (!label) { toast("Type the check first"); focusEl("quickCheck"); return; }
      sheet.fields.push(makeField("passfail", label));
      delete sheet.sample; designExpanded = null;
      save(); scheduleSheetSync(sheet); render(); focusEl("quickCheck");
    }
    else if (act === "quick-type" && sheet) {
      const input = document.getElementById("quickCheck");
      const typed = input ? input.value.trim() : "";
      const defaults = { numeric: "Measurement", defect: "Count defects",
        dropdown: "Choose an answer", text: "Note" };
      sheet.fields.push(makeField(b.dataset.type, typed || defaults[b.dataset.type] || "New check"));
      delete sheet.sample; designExpanded = sheet.fields.length - 1;
      save(); scheduleSheetSync(sheet); render();
      focusEl("check-label-input-" + designExpanded); scrollToCheck(designExpanded);
    }
    else if (act === "dup-field" && sheet) {
      const i = Number(b.dataset.i);
      const copy = JSON.parse(JSON.stringify(sheet.fields[i])); copy.id = uid();
      sheet.fields.splice(i + 1, 0, copy); designExpanded = i + 1;
      delete sheet.sample; save(); scheduleSheetSync(sheet); render(); scrollToCheck(i + 1);
    }
    else if (act === "add-answer" && sheet) {
      const f = sheet.fields[Number(b.dataset.i)];
      f.options = f.options || []; f.options.push("");
      delete sheet.sample; save(); scheduleSheetSync(sheet); render();
    }
    else if (act === "del-answer" && sheet) {
      const f = sheet.fields[Number(b.dataset.i)];
      (f.options || []).splice(Number(b.dataset.j), 1);
      delete sheet.sample; save(); scheduleSheetSync(sheet); render();
    }
    else if (act === "toggle-preview") {
      if (designPreview) closeDesignModal(() => { designPreview = false; render(); });
      else { designPreview = true; render(); }
    }
    else if (act === "publish-sheet" && sheet) {
      const issues = sheetIssues(sheet);
      if (issues.length) {
        const first = issues[0];
        if (first.meta) { designMetaOpen = true; render(); window.scrollTo(0, 0); }
        else if (first.field != null) { designExpanded = first.field; render(); scrollToCheck(first.field); }
        else { render(); focusEl("quickCheck"); }
        toast(first.message);
        return;
      }
      designConfirm = true; render();
    }
    else if (act === "cancel-publish") { closeDesignModal(() => { designConfirm = false; render(); }); }
    else if (act === "confirm-publish" && sheet) {
      if (sheetIssues(sheet).length) { designConfirm = false; render(); return; }
      sheet.status = "published"; sheet.version = (sheet.version || 1) + 1;
      delete sheet.sample; designConfirm = false;
      save(); logAudit("sheet_published", sheet.name + " v" + sheet.version);
      syncSheet(sheet); toast(sheet.name + " published"); render();
    }
    else if (act === "add-field" && sheet) {
      const type = document.getElementById("newType").value;
      const f = { id: uid(), type, label: "New check", required: true };
      if (type === "numeric") { f.lsl = 0; f.usl = 100; }
      if (type === "dropdown") f.options = ["OK", "Not OK"];
      sheet.fields.push(f); delete sheet.sample; save(); scheduleSheetSync(sheet); render();
    }
    else if (act === "del-field" && sheet) {
      sheet.fields.splice(Number(b.dataset.i), 1); designExpanded = null;
      delete sheet.sample; save(); scheduleSheetSync(sheet); render(); toast("Check removed");
    }
    else if (act === "move" && sheet) {
      const i = Number(b.dataset.i), j = i + Number(b.dataset.d);
      if (j < 0 || j >= sheet.fields.length) return;
      [sheet.fields[i], sheet.fields[j]] = [sheet.fields[j], sheet.fields[i]];
      if (designExpanded === i) designExpanded = j;
      delete sheet.sample; save(); scheduleSheetSync(sheet); render(); scrollToCheck(j);
    }
    else if (act === "csv") exportCsv();
    else if (act === "clear-filters") {
      reportFilter = { from: "", to: "", line: "", shift: "", result: "", range: "all" }; render();
    }
    else if (act === "report-range") {
      const r = b.dataset.range;
      const fmt = d => todayKey(d);
      const now = new Date();
      reportFilter.range = r;
      if (r === "today") { reportFilter.from = fmt(now); reportFilter.to = fmt(now); }
      else if (r === "7d" || r === "30d") {
        const back = new Date(now); back.setDate(back.getDate() - (r === "7d" ? 6 : 29));
        reportFilter.from = fmt(back); reportFilter.to = fmt(now);
      } else { reportFilter.from = ""; reportFilter.to = ""; }
      render();
    }
    else if (act === "invite") {
      const email = document.getElementById("inviteEmail").value.trim().toLowerCase();
      const role = document.getElementById("inviteRole").value;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast("Enter a valid email"); return; }
      if (DB.invites.some(i => i.email === email && i.status === "pending")) {
        toast("Already invited: " + email); return;
      }
      const inv = { id: uuid(), email, role, status: "pending", ts: new Date().toISOString() };
      DB.invites.unshift(inv); save();
      logAudit("invite_sent", email + " as " + role);
      if (LIVE && session) {
        liveWrite(sbFetch(rest("invites"), { method: "POST", prefer: "return=minimal",
          body: { id: inv.id, org_id: DB.org.id, email, role, invited_by: session.user.id } }),
          "Invite sync failed");
      }
      toast("Invite recorded for " + email); render();
    }
    else if (act === "add-user") {
      const name = document.getElementById("newUserName").value.trim();
      if (!name) { toast("Enter a name"); return; }
      DB.users.push({ id: uid(), name, email: "", role: document.getElementById("newUserRole").value });
      save(); render();
    }
    else if (act === "del-user") {
      const u = DB.users.find(x => x.id === b.dataset.id);
      DB.users = DB.users.filter(x => x.id !== b.dataset.id);
      save(); logAudit("user_removed", u ? u.name : b.dataset.id);
      if (LIVE && session && isUuid(b.dataset.id)) {
        liveWrite(sbFetch(rest("profiles", "id=eq." + b.dataset.id),
          { method: "DELETE", prefer: "return=minimal" }), "Remove failed");
      }
      render();
    }
    else if (act === "save-settings") {
      DB.org.name = document.getElementById("setOrgName").value.trim();
      DB.org.plant = document.getElementById("setPlant").value.trim();
      delete DB.org.sample;
      save(); logAudit("settings_changed", DB.org.name + " · " + DB.org.plant);
      syncOrg();
      toast("Settings saved"); renderHeader(); render();
    }
    else if (act === "add-master" || act === "del-master") {
      if (!can("settings")) { toast("Only Admin can change master data"); return; }
      const kind = b.dataset.kind;
      if (act === "add-master") {
        const r = kind === "parts"
          ? addMasterItem(DB.org, kind,
              document.getElementById("addPartNumber").value,
              document.getElementById("addPartName").value)
          : addMasterItem(DB.org, kind, document.getElementById("add-" + kind).value);
        if (!r.ok) { toast(r.error); return; }
        toast("Added");
      } else {
        removeMasterItem(DB.org, kind, b.dataset.value);
        toast("Removed");
      }
      delete DB.org.sample;
      save(); logAudit("master_data_changed", kind);
      syncOrg(); buzz(10); render();
      const next = document.getElementById(kind === "parts" ? "addPartNumber" : "add-" + kind);
      if (next && act === "add-master") next.focus();
    }
    else if (act === "waitlist-plan") {
      const sel = document.getElementById("waitlistPlan");
      if (sel) sel.value = b.dataset.plan;
      const card = document.getElementById("waitlistCard");
      if (card) card.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
      focusEl("waitlistEmail");
    }
    else if (act === "waitlist") {
      const email = document.getElementById("waitlistEmail").value.trim().toLowerCase();
      const plan = document.getElementById("waitlistPlan").value;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast("Enter a valid email"); return; }
      if (!DB.waitlist.some(w => w.email === email)) {
        DB.waitlist.push({ email, plan, ts: new Date().toISOString() }); save();
      }
      if (LIVE) {
        sbFetch(rest("waitlist"), { method: "POST", prefer: "return=minimal",
          body: { email, plan } })
          .then(() => toast("You are on the waitlist"))
          .catch(() => toast("Saved on this device (waitlist sync unavailable)"));
      } else {
        toast("You are on the waitlist (saved on this device)");
      }
      render();
    }
    else if (act === "remove-sample") {
      DB.users = DB.users.filter(u => !u.sample);
      DB.sheets = DB.sheets.filter(s => !s.sample);
      DB.inspections = DB.inspections.filter(i => !i.sample);
      if (DB.org.sample) { DB.org.name = ""; DB.org.plant = ""; delete DB.org.sample; }
      designId = null; inspectState = null; save(); toast("Sample data removed"); render();
    }
    else if (act === "reset-demo") {
      if (!confirm("Reset all demo data?")) return;
      DB = seedData(); designId = null; inspectState = null; view = "dashboard";
      save(); renderHeader(); render();
    }
  });
  document.addEventListener("input", e => {
    const el = e.target;
    if (el.id === "sheetSearch") {
      sheetSearch = el.value;
      const pos = el.selectionStart;
      render();
      const again = document.getElementById("sheetSearch");
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
      return;
    }
    if (el.dataset.num && inspectState) {
      inspectState.answers[el.dataset.num] = el.value;
      const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
      const f = sheet.fields.find(x => x.id === el.dataset.num);
      const spec = el.parentElement.querySelector(".spec");
      if (spec && f) {
        const ok = fieldDone(f, el.value) && !fieldFailed(f, el.value);
        const ng = fieldFailed(f, el.value);
        const st = ok ? "ok" : ng ? "ng" : "";
        if (spec.dataset.state !== st && st && !reducedMotion() && spec.animate)
          spec.animate([{ transform: "scale(.94)" }, { transform: "scale(1)" }],
                       { duration: 200, easing: "cubic-bezier(.22,.9,.28,1)" });
        spec.dataset.state = st;
        spec.className = "spec " + st;
        spec.innerHTML = (f.lsl == null ? "—" : f.lsl) + " to " + (f.usl == null ? "—" : f.usl) +
          (f.unit ? " " + esc(f.unit) : "") +
          "<br>" + (ok ? "IN SPEC ✓" : ng ? "OUT OF SPEC ✕" : "spec");
      }
      return;
    }
    if (el.dataset.text && inspectState) { inspectState.answers[el.dataset.text] = el.value; return; }
    if (el.dataset.check && inspectState) { inspectState.answers[el.dataset.check] = el.checked; render(); return; }
    const sheet = designId ? DB.sheets.find(s => s.id === designId) : null;
    if (sheet && el.dataset.meta) {
      sheet[el.dataset.meta] = el.value; delete sheet.sample;
      if (el.dataset.meta === "part" && el.value.trim() &&
          (!sheet.name || sheet.name === "New check sheet" ||
           / inspection$/.test(sheet.name))) {
        const pt = findPart(DB.org, el.value);
        sheet.name = (pt && pt.name ? pt.name : el.value.trim()) + " inspection";
        const nameEl = document.getElementById("sheetName");
        if (nameEl) nameEl.value = sheet.name;
      }
      save(); scheduleSheetSync(sheet); refreshDesignerChrome(sheet); return;
    }
    if (sheet && el.dataset.option != null) {
      const f = sheet.fields[Number(el.dataset.i)];
      if (f) { f.options = f.options || []; f.options[Number(el.dataset.option)] = el.value; }
      delete sheet.sample; save(); scheduleSheetSync(sheet); refreshDesignerChrome(sheet); return;
    }
    if (sheet && el.dataset.bind) {
      const f = sheet.fields[Number(el.dataset.i)];
      const k = el.dataset.bind;
      if (k === "required") f.required = el.checked;
      else if (k === "usl" || k === "lsl") f[k] = el.value === "" ? null : Number(el.value);
      else if (k === "options") f.options = el.value.split("\n").map(x => x.trim()).filter(Boolean);
      else f[k] = el.value;
      delete sheet.sample;
      save(); scheduleSheetSync(sheet); refreshDesignerChrome(sheet);
    }
  });
  document.addEventListener("change", e => {
    const el = e.target;
    if (el.dataset.filter) { reportFilter[el.dataset.filter] = el.value; if (el.dataset.filter === "from" || el.dataset.filter === "to") reportFilter.range = ""; render(); return; }
    if (el.dataset.userRole) {
      const u = DB.users.find(x => x.id === el.dataset.userRole);
      if (u && can("users")) {
        const old = u.role; u.role = el.value; delete u.sample; save();
        logAudit("role_changed", u.name + ": " + old + " → " + u.role);
        if (LIVE && session && isUuid(u.id)) {
          liveWrite(sbFetch(rest("profiles", "id=eq." + u.id), { method: "PATCH",
            prefer: "return=minimal", body: { role: u.role } }), "Role sync failed");
        }
        toast(u.name + " is now " + u.role); render();
      }
      return;
    }
    const sheet2 = designId ? DB.sheets.find(s => s.id === designId) : null;
    if (sheet2 && el.dataset.typeChange != null) {
      const f = sheet2.fields[Number(el.dataset.typeChange)];
      if (f) {
        f.type = el.value;
        if (f.type === "numeric") { if (f.lsl === undefined) f.lsl = null;
          if (f.usl === undefined) f.usl = null; if (f.unit === undefined) f.unit = ""; }
        if (f.type === "dropdown" && !(f.options || []).length) f.options = ["OK", "Not OK"];
        delete sheet2.sample; save(); scheduleSheetSync(sheet2); render();
      }
      return;
    }
    if (designId && el.dataset.bind) render(); // refresh after editing a field
  });
  /* Shop-floor keyboard shortcuts: P pass, F fail (next unanswered
     pass/fail), Enter submit & next when required checks are complete.
     Ignored while typing in any input/textarea/select. */
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      if (moreOpen) { moreOpen = false; renderBottomNav(); }
      if (designPreview || designConfirm) closeDesignModal(() => { designPreview = false; designConfirm = false; render(); });
      const m = document.getElementById("iosInstallModal");
      hideWithMotion(m);
      return;
    }
    if (e.key === "Enter" && e.target && e.target.tagName === "INPUT") {
      const id = e.target.id || "";
      const click = sel => { const el = document.querySelector(sel); if (el) { e.preventDefault(); el.click(); } };
      if (["authName", "authOrg", "authEmail", "authPassword"].includes(id))
        click(authMode === "signup" ? '[data-act="auth-signup"]' : '[data-act="auth-login"]');
      else if (id === "demoName" || id === "demoEmail") click('[data-act="demo-login"]');
      else if (id === "inviteEmail") click('[data-act="invite"]');
      else if (id === "waitlistEmail") click('[data-act="waitlist"]');
      else if (id === "newUserName") click('[data-act="add-user"]');
      else if (id === "setOrgName" || id === "setPlant") click('[data-act="save-settings"]');
      if (["authName","authOrg","authEmail","authPassword","demoName","demoEmail","inviteEmail","waitlistEmail","newUserName","setOrgName","setPlant"].includes(id)) return;
    }
    if (e.key === "Enter" && e.target &&
        (e.target.id === "quickCheck" || e.target.id.startsWith("add-") ||
         e.target.id === "addPartNumber" || e.target.id === "addPartName")) {
      if (e.target.id !== "quickCheck") {
        e.preventDefault();
        const kind = e.target.id.startsWith("add-") ? e.target.id.slice(4) : "parts";
        const add = document.querySelector(`[data-act="add-master"][data-kind="${kind}"]`);
        if (add) add.click();
        return;
      }
      e.preventDefault();
      const add = document.querySelector('[data-act="quick-add"]');
      if (add) add.click();
      return;
    }
    if (view !== "inspect" || !inspectState || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    const sheet = DB.sheets.find(s => s.id === inspectState.sheetId);
    if (!sheet) return;
    const key = e.key.toLowerCase();
    if (key === "p" || key === "f") {
      const next = sheet.fields.find(f => f.type === "passfail" && !fieldDone(f, inspectState.answers[f.id]));
      if (next) {
        inspectState.answers[next.id] = key === "p" ? "pass" : "fail"; justAnswered = { id: next.id, kind: "pf" };
        e.preventDefault(); render();
      }
    } else if (e.key === "Enter") {
      const complete = sheet.fields.filter(f => f.required)
        .every(f => fieldDone(f, inspectState.answers[f.id]));
      if (complete) { e.preventDefault(); submitInspection(); }
    }
  });
  let scrollTick = false;
  window.addEventListener("scroll", () => {
    if (scrollTick) return; scrollTick = true;
    requestAnimationFrame(() => {
      document.body.classList.toggle("scrolled", window.scrollY > 8);
      scrollTick = false;
    });
  }, { passive: true });
  window.addEventListener("online", () => { toast("Back online — syncing queue"); syncQueue(); });
  window.addEventListener("offline", () => toast("Offline — inspections will queue"));

  /* ---------- Init ---------- */
  renderHeader();
  render();
  maybeShowInstallBanner();
  (async () => {
    if (LIVE && session) {
      try {
        if (await refreshSession()) {
          await loadLiveData();
          authView = false;
          renderHeader(); render();
          syncQueue();
        } else {
          authView = true; renderHeader(); render();
        }
      } catch (e) {
        authError = "Could not load your organization: " + e.message +
          " Showing locally cached data; check connection and try logging in again.";
        authView = !session;
        renderHeader(); render();
        if (!authView) toast(authError);
      }
    } else {
      if (LIVE && !session) authView = true;
      renderHeader(); render();
      syncQueue(); // demo: mark any queued inspections synced
    }
  })();
}

/* Node export for tests/logic.test.js (ignored in the browser). */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { PERMS, ROLES, canFor, statsFor, fieldDone, fieldFailed,
    groupStats, trendByDay, pareto, enqueue, dequeue, esc, todayKey, isUuid, sheetIssues,
    normalizeMaster, addMasterItem, removeMasterItem, findPart };
}
