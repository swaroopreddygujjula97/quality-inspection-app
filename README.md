# Quality Inspection — Shop Floor SaaS

Quality inspection for a high-volume, fast-paced automotive facility.
Very easy to use: huge tap targets (64px+ buttons, 84px PASS/FAIL), one-tap
checks, defect tally counters, numeric entry with instant green/red spec
feedback, Submit & Next Part. Works with gloves, mobile-first, high contrast.

**No build step. No CDN dependencies.** Plain `index.html` + `styles.css` +
`app.js`; Supabase is called with `fetch` (Auth REST + PostgREST) directly.
Runs fully offline in demo mode; add Supabase config for multi-tenant live mode.

## Features

- **Multi-tenant organizations**: every sheet, inspection, invite, and audit
  entry belongs to an organization. Row-level security scopes all data to the
  caller's org — one plant can never see another plant's data.
- **Auth + roles**: email/password login and sign-up. Roles: Admin (design
  sheets, manage team, settings), Supervisor (design/edit, reports, audit),
  Inspector (run published sheets only), Viewer (read-only dashboard/reports).
  In demo mode a role switcher at the top previews permissions; in live mode
  the role comes from the user's profile. A clear **Demo / Live** badge shows
  which mode you are in.
- **Onboarding checklist** (Admin): create organization → design first sheet →
  invite team → run first inspection, auto-checked from your data.
- **Flexible check sheet designer**: create / edit / duplicate / publish
  sheets. Field types: pass/fail, defect tally counter, numeric with USL/LSL
  auto pass/fail, dropdown with custom options, checkbox, text. Reorder
  up/down, required toggle, help text, live preview.
- **Fast inspection**: pick sheet + shift + operator, tap Start, big PASS/FAIL
  buttons, defect + counters, numeric instant IN SPEC / OUT OF SPEC, progress
  bar, timer, Submit & Next Part with minimal typing.
- **Keyboard shortcuts** (inspection screen, ignored while typing):
  `P` = pass next unanswered pass/fail, `F` = fail it, `Enter` = submit &
  next when required checks are complete.
- **Offline queue**: inspections submitted while offline (or when a live save
  fails) queue on the device with a visible **Queued: n** badge and sync
  automatically when connection returns (`online` event, or "Sync now").
- **Dashboard**: today first pass yield (FPY), inspected / passed / failed,
  top defects, hourly tally, recent submissions.
- **Reports**: date-range (from/to) + line / shift / result filters, CSV
  export of the filtered set, FPY trend by day, defect Pareto with cumulative
  %, per-line and per-shift breakdowns.
- **Team**: member list, Admin-only role dropdowns, invite by email + role
  (invites are recorded with pending status).
- **Settings** (Admin): organization name, plant, lines list, shifts list.
  Lines feed the designer; shifts feed the inspection start screen.
- **Audit log**: sheet created/published, inspection submitted, role changed,
  invite sent, settings changed — stored locally in demo, in `audit_log` live.
- **Pricing page**: Free / Plant / Enterprise cards, display only, with a
  waitlist email form. **There is no checkout or payment anywhere in the app.**
- **Sample data**: automotive suspension-parts sheet, sample users, and sample
  inspections, all labeled "(sample)" and removable in Team (demo mode).

## Run locally (demo)

```sh
cd quality-inspection-app
python3 -m http.server 8000
# open http://localhost:8000
```

Demo mode stores everything in the browser (localStorage), including the
offline queue, audit log, invites, and waitlist sign-ups. No account needed;
an optional demo log-in just sets the name shown in the header/audit log.

## SaaS architecture

```
Browser (static, GitHub Pages / Vercel)
  index.html · styles.css · app.js        <- no build, no CDN
        |
        |  fetch() with apikey + Bearer JWT
        v
Supabase
  Auth REST    /auth/v1/signup, /auth/v1/token, /auth/v1/logout
  PostgREST    /rest/v1/organizations | profiles | check_sheets |
               inspections | invites | audit_log | waitlist
  Postgres     row-level security = the security boundary
```

- **Demo mode** (`window.QI_SUPABASE` absent): localStorage is the database.
  Everything works offline; the queue "syncs" by marking items synced.
- **Live mode** (`window.QI_SUPABASE` set): login is required. On login the
  app loads the profile (role + org), organization, sheets, last 500
  inspections, team, invites, and audit log, then writes through to
  PostgREST. Sessions (access + refresh token) live in localStorage and are
  refreshed automatically. If a load fails, the app says so and falls back to
  locally cached data instead of blanking.
- **Multi-tenancy**: `profiles.org_id` ties a user to one organization;
  `check_sheets.org_id`, `inspections.org_id`, `invites.org_id`, and
  `audit_log.org_id` scope every row. Helper functions
  `public.current_org_id()` / `public.current_role()` (security definer, so
  policies don't recurse on `profiles`) drive every RLS policy.

## Supabase setup (live mode)

1. Create a free project at supabase.com.
2. Open **SQL Editor**, paste `supabase/schema.sql`, run it. It is idempotent
   (safe to re-run; also upgrades a v1 database in place).
3. In **Settings → API**, copy the Project URL and the `anon` public key.
4. Add this line to `index.html` **before** the `app.js` script tag:
   ```html
   <script>window.QI_SUPABASE = { url: "https://YOUR-PROJECT.supabase.co", anonKey: "YOUR-ANON-KEY" };</script>
   ```
5. Deploy (below), open the site, and **Create plant account**.

### Bootstrap the first Admin

Sign-up is the bootstrap: the first user enters organization name + email +
password, and the client then inserts an `organizations` row followed by their
own `profiles` row with `role = 'admin'`. If email confirmation is enabled in
Supabase Auth, there is no session yet — the app stores the pending org name,
asks the user to confirm and log in, and finishes the same bootstrap on first
login. Teammates then sign up with their invited email; an Admin confirms
their role in Team (invite acceptance is manual in this version — see
Limitations). A manual SQL alternative is commented at the end of
`supabase/schema.sql`.

## Deploy

**GitHub Pages** (current setup): push this folder to GitHub, then
Settings → Pages → Deploy from branch (`main`, root). No build command.

**Vercel** (alternative): import the GitHub repo, framework preset **Other**,
build command empty, output directory `.`. Every `git push` redeploys.

## Security notes

- The Supabase **anon key is public by design** — it only identifies the
  project. Row-level security decides what each signed-in user can read/write.
- **Never put the `service_role` key in frontend code** or this repo. It
  bypasses RLS completely.
- All user-entered text is HTML-escaped before rendering.
- Waitlist emails can be inserted by anyone (pricing page) but cannot be read
  through the API (`waitlist_no_read` policy); read them in the Supabase
  dashboard.
- Known hardening TODO: the bootstrap `profiles_insert_self` policy lets a
  signed-in user insert their own profile row (needed for first-user setup).
  Before charging money, replace it with a security-definer RPC that creates
  org + admin profile atomically only when no profile exists, and validate
  invites server-side.

## Tests

```sh
node --check app.js          # syntax
node tests/logic.test.js     # permissions, FPY, Pareto, offline queue, escaping
```

`app.js` guards all DOM/localStorage access, so Node can `require()` it and
test the pure functions the UI actually uses.

## Limitations (honest list)

- **No payments.** Pricing is display-only with a waitlist; there is no
  checkout, subscription, or plan enforcement (`organizations.plan` is just a
  label). Monetization is intentionally on hold.
- Invite acceptance is manual: invites are recorded, but the invitee signs up
  normally and an Admin sets their role; there is no invite-token flow or
  invite email sending yet.
- Live mode loads the most recent 500 inspections; reports filter within
  that window. Server-side aggregation/pagination is future work.
- Offline queue syncs inspections only; sheet/settings edits made offline in
  live mode are kept locally and re-synced on the next edit, not queued.
- One organization per user (no org switcher); audit log shows the latest 100.
- Supabase free tier pauses after inactivity and caps database size — fine
  for pilots; a plant running three shifts daily will outgrow it
  (paid tier is roughly $25/month).

## Files

- `index.html` — page shell (optional `window.QI_SUPABASE` config comment)
- `styles.css` — navy/teal, glove-friendly tap targets
- `app.js` — all app logic: demo + live Supabase via fetch, offline queue
- `supabase/schema.sql` — multi-tenant Postgres tables + org-scoped RLS (v2)
- `tests/logic.test.js` — Node tests for the pure logic
- `README.md` — this file
