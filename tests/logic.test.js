"use strict";
/* Pure-logic tests: node tests/logic.test.js
   app.js guards all DOM/localStorage access, so it can be required in Node. */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { canFor, statsFor, fieldDone, fieldFailed, groupStats, trendByDay,
        pareto, enqueue, dequeue, esc, isUuid, sheetIssues,
        normalizeMaster, addMasterItem, removeMasterItem, findPart } = require("../app.js");

let passed = 0;
function check(name, fn) { fn(); passed++; console.log("ok - " + name); }

check("role permissions", () => {
  assert.strictEqual(canFor("admin", "users"), true);
  assert.strictEqual(canFor("admin", "settings"), true);
  assert.strictEqual(canFor("supervisor", "design"), true);
  assert.strictEqual(canFor("supervisor", "users"), false);
  assert.strictEqual(canFor("inspector", "inspect"), true);
  assert.strictEqual(canFor("inspector", "design"), false);
  assert.strictEqual(canFor("inspector", "reports"), false);
  assert.strictEqual(canFor("viewer", "reports"), true);
  assert.strictEqual(canFor("viewer", "inspect"), false);
  assert.strictEqual(canFor("nobody", "inspect"), false);
});

const sample = [
  { ts: "2026-12-18T08:00:00", line: "Line 3", shift: "1st", result: "pass", defects: {} },
  { ts: "2026-12-18T09:00:00", line: "Line 3", shift: "1st", result: "fail", defects: { Weld: 2 } },
  { ts: "2026-12-19T08:00:00", line: "Line 1", shift: "2nd", result: "pass", defects: {} },
  { ts: "2026-12-19T09:00:00", line: "Line 1", shift: "2nd", result: "fail", defects: { Weld: 1, Label: 1 } }
];

check("FPY + top defects", () => {
  const s = statsFor(sample);
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.passed, 2);
  assert.strictEqual(s.failed, 2);
  assert.strictEqual(s.fpy, 50);
  assert.deepStrictEqual(s.top[0], ["Weld", 3]);
  assert.strictEqual(statsFor([]).fpy, 0);
});

check("field done/failed incl. USL/LSL", () => {
  const pf = { type: "passfail" };
  assert.strictEqual(fieldDone(pf, "pass"), true);
  assert.strictEqual(fieldDone(pf, undefined), false);
  assert.strictEqual(fieldFailed(pf, "fail"), true);
  const num = { type: "numeric", lsl: 24.7, usl: 25.3 };
  assert.strictEqual(fieldDone(num, "25.0"), true);
  assert.strictEqual(fieldDone(num, ""), false);
  assert.strictEqual(fieldFailed(num, 25.0), false);
  assert.strictEqual(fieldFailed(num, 25.31), true);
  assert.strictEqual(fieldFailed(num, 24.69), true);
  assert.strictEqual(fieldFailed({ type: "dropdown" }, "Wrong label"), true);
  assert.strictEqual(fieldFailed({ type: "dropdown" }, "Correct label"), false);
  assert.strictEqual(fieldDone({ type: "defect" }, 0), true);
  assert.strictEqual(fieldDone({ type: "checkbox" }, true), true);
  assert.strictEqual(fieldDone({ type: "text" }, "  "), false);
});

check("group stats / trend / pareto", () => {
  const byLine = groupStats(sample, i => i.line);
  const line3 = byLine.find(g => g.key === "Line 3");
  assert.strictEqual(line3.total, 2);
  assert.strictEqual(line3.fpy, 50);
  const trend = trendByDay(sample);
  assert.strictEqual(trend.length, 2);
  assert.ok(trend[0].key < trend[1].key);
  const par = pareto(sample);
  assert.strictEqual(par[0].label, "Weld");
  assert.strictEqual(par[0].count, 3);
  assert.strictEqual(par[0].pct, 75);
  assert.strictEqual(par[par.length - 1].cumulative, 100);
});

check("offline queue enqueue/dequeue idempotent", () => {
  const q = [];
  enqueue(q, { id: "a" });
  enqueue(q, { id: "a" }); // duplicate submit must not double-queue
  enqueue(q, { id: "b" });
  assert.strictEqual(q.length, 2);
  dequeue(q, "a");
  assert.deepStrictEqual(q.map(x => x.id), ["b"]);
  dequeue(q, "missing");
  assert.strictEqual(q.length, 1);
});

check("escaping + uuid check", () => {
  assert.strictEqual(esc('<script>"x"</script>'),
    "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
  assert.strictEqual(isUuid("123e4567-e89b-12d3-a456-426614174000"), true);
  assert.strictEqual(isUuid("demo-id"), false);
});

check("bootstrap RLS regression: return=minimal + client org UUID", () => {
  // Regression: return=representation on organizations insert failed RLS
  // (org_read needs current_org_id(), null before profile exists).
  const src = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.ok(!/prefer:\s*"[^"]*return=representation/.test(src),
    "no live insert may use return=representation");
  const boot = src.slice(src.indexOf("async function bootstrapOrg"),
                         src.indexOf("function liveWrite"));
  assert.ok(boot.includes("const orgId ="), "org id generated client-side");
  assert.ok(boot.includes("uuid()"), "org id uses uuid helper");
  assert.ok(boot.includes('rest("organizations", "on_conflict=id")'));
  assert.ok(boot.includes("resolution=ignore-duplicates,return=minimal"));
  assert.ok(boot.includes("body: { id: orgId,"), "explicit org id inserted");
  assert.ok(boot.includes("org_id: orgId"), "profile points at client org id");
  assert.ok(boot.includes('rest("profiles", "id=eq."'),
    "profile fetched by id after insert");
  // Every other live write must also stay return=minimal.
  const writes = src.match(/prefer: "[^"]*"/g) || [];
  assert.ok(writes.length > 0);
  writes.forEach(w => assert.ok(w.includes("return=minimal"),
    "live write missing return=minimal: " + w));
});

check("invite acceptance before bootstrap + invite RLS policies", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const load = src.slice(src.indexOf("async function loadLiveData"),
                         src.indexOf("/* Invite acceptance"));
  assert.ok(load.indexOf("acceptInviteIfAny()") > -1 &&
            load.indexOf("acceptInviteIfAny()") < load.indexOf("bootstrapOrg()"),
    "pending invite must be checked before bootstrapping a new org");
  const accept = src.slice(src.indexOf("async function acceptInviteIfAny"),
                           src.indexOf("/* First-user bootstrap"));
  assert.ok(accept.includes("&status=eq.pending"), "queries pending invites");
  assert.ok(accept.includes("org_id: invite.org_id"), "joins inviting org");
  assert.ok(accept.includes("role: invite.role"), "uses invited role");
  assert.ok(accept.includes('method: "PATCH"') &&
            accept.includes('status: "accepted"'), "marks invite accepted");
  assert.ok(accept.includes("return=minimal"), "profile insert return=minimal");
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "supabase", "schema.sql"), "utf8");
  ["has_pending_invite", "profiles_insert_invited", "invites_invitee_read",
   "invites_invitee_update", "org_select_bootstrap_orphan"].forEach(p =>
    assert.ok(sql.includes(p), "schema missing " + p));
  assert.strictEqual(
    (sql.match(/create policy org_select_bootstrap_orphan/g) || []).length, 1,
    "orphan policy exactly once");
  assert.ok(sql.includes("drop policy if exists org_select_bootstrap_orphan"),
    "orphan policy idempotent");
  assert.ok(/lower\(email\) = lower\(auth\.jwt\(\) ->> 'email'\)/.test(sql),
    "invitee matched by JWT email");
  assert.ok(sql.includes("add column if not exists active boolean"),
    "profiles.active migration present");
  assert.ok(/profiles_insert_self[\s\S]*?not public\.org_has_profiles\(org_id\)/.test(sql),
    "bootstrap self-insert restricted to profile-less orgs");
});

check("logout clears role/session UI state", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const out = src.slice(src.indexOf("async function logout"),
                        src.indexOf("/* ---------- Dashboard"));
  assert.ok(out.includes("setSession(null)"), "session cleared");
  assert.ok(out.includes('DB.role = "viewer"'), "role reset on logout");
  const header = src.slice(src.indexOf("function renderHeader"),
                           src.indexOf("function onRoleSwitch"));
  assert.ok(header.includes("session\n      ? '<span class=\"role-pill\">'") ||
            /roleWrap\.innerHTML = session/.test(header),
    "live role chip only rendered with a session");
  const sw = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  assert.ok(sw.includes('CACHE_VERSION = "qinspect-v11"'), "cache bumped to v11");
});

check("designer validation sheetIssues", () => {
  const ok = { name: "Weld inspection", part: "SA-1", line: "Line 3", station: "Final QC",
    fields: [{ type: "passfail", label: "Weld OK" },
             { type: "numeric", label: "Gap", lsl: 15.9, usl: 16.1 },
             { type: "dropdown", label: "Label", options: ["Correct", "Wrong"] }] };
  assert.deepStrictEqual(sheetIssues(ok), []);
  const bad = { name: "", part: "", line: "Line 3", station: "",
    fields: [{ type: "numeric", label: "", lsl: 16.1, usl: 15.9 },
             { type: "numeric", label: "Torque", lsl: null, usl: null },
             { type: "dropdown", label: "Label", options: ["Only"] }] };
  const issues = sheetIssues(bad);
  assert.ok(issues.some(i => i.meta === "part"));
  assert.ok(issues.some(i => i.field === 0 && /higher/.test(i.message)));
  assert.ok(issues.some(i => i.field === 1 && /Minimum/.test(i.message)));
  assert.ok(issues.some(i => i.field === 2 && /two answer/.test(i.message)));
  assert.ok(sheetIssues({ name: "x", part: "p", line: "l", station: "s", fields: [] })
    .some(i => /at least one check/.test(i.message)));
});


check("master data helpers", () => {
  const org = { lines: ["Line 1", "Line 1", " "], shifts: [], parts: [], stations: [] };
  Object.assign(org, normalizeMaster(org));
  assert.deepStrictEqual(org.lines, ["Line 1"]);
  assert.deepStrictEqual(org.shifts, ["1st", "2nd", "3rd"]);
  assert.strictEqual(addMasterItem(org, "parts", "SA-1042", "Suspension Arm").ok, true);
  assert.strictEqual(addMasterItem(org, "parts", "sa-1042", "Dup").ok, false);
  assert.strictEqual(addMasterItem(org, "parts", "  ").ok, false);
  assert.strictEqual(findPart(org, "SA-1042").name, "Suspension Arm");
  assert.strictEqual(addMasterItem(org, "stations", "Final QC").ok, true);
  assert.strictEqual(addMasterItem(org, "stations", "final qc").ok, false);
  assert.strictEqual(addMasterItem(org, "shifts", "4th").ok, true);
  removeMasterItem(org, "parts", "SA-1042");
  assert.strictEqual(findPart(org, "SA-1042"), null);
  assert.deepStrictEqual(org.stations, ["Final QC"]);
});

console.log("\n" + passed + " tests passed");
