# Quality Inspection — Shop Floor App

Quality inspection for a high-volume, fast-paced automotive facility.
Very easy to use: huge tap targets (64px+ buttons, 84px PASS/FAIL), one-tap
checks, defect tally counters, numeric entry with instant green/red spec
feedback, Submit & Next Part. Works with gloves, mobile-first, high contrast.

No build step. No external CDN dependencies. Works offline in demo mode.

## Features

- **Roles with permissions enforced**: Admin (design sheets, manage users,
  reports), Supervisor (design/edit, reports), Inspector (run published
  sheets only), Viewer (read-only dashboard/reports). Switch roles at the
  top in demo mode to see the UI change.
- **Flexible check sheet designer**: create / edit / duplicate / publish
  sheets. Field types: pass/fail, defect tally counter, numeric with
  USL/LSL auto pass/fail, dropdown with custom options, checkbox, text.
  Reorder up/down, required toggle, help text, live preview.
- **Fast inspection**: pick sheet + shift + operator, tap Start, big
  PASS/FAIL buttons, defect + counters, numeric instant IN SPEC / OUT OF
  SPEC, progress bar, timer, Submit & Next Part with minimal typing.
- **Dashboard**: today first pass yield (FPY), inspected / passed / failed,
  top defects, hourly tally, recent submissions.
- **Reports**: filter by line / shift / result, CSV export.
- **Sample data**: automotive suspension-parts sheet, sample users, and
  sample inspections, all labeled "(sample)" and removable in Access.

## Run locally

```sh
cd quality-inspection-app
python3 -m http.server 8000
# open http://localhost:8000
```

Demo mode stores data in the browser (localStorage). No account needed.

## Deploy free (5 steps)

1. **GitHub**: create a free repo and push this folder.
   ```sh
   git init && git add . && git commit -m "Quality inspection app"
   git branch -M main
   git remote add origin https://github.com/<you>/quality-inspection-app.git
   git push -u origin main
   ```
2. **Vercel** (or Netlify / Cloudflare Pages): sign up free, "Add New
   Project", import the GitHub repo. Framework preset: **Other**. Build
   command: leave empty. Output directory: `.` (root). Deploy. You get a
   public `https://<project>.vercel.app` link. Every `git push` redeploys.
3. **Supabase** (free project): create a project at supabase.com, open
   **SQL Editor**, paste `supabase/schema.sql`, run it. This creates the
   tables and row-level security policies for the four roles.
4. **Users**: in Supabase **Authentication**, add users (email + password),
   then insert a row per user into `profiles` with their role
   (`admin` / `supervisor` / `inspector` / `viewer`) — see the commented
   example at the end of `schema.sql`.
5. **Connect the app**: in Supabase **Settings → API**, copy the Project
   URL and the `anon` public key. Add this line to `index.html` **before**
   the `app.js` script tag, then push:
   ```html
   <script>window.QI_SUPABASE = { url: "https://YOUR-PROJECT.supabase.co", anonKey: "YOUR-ANON-KEY" };</script>
   ```
   The anon key is public by design; row-level security protects the data.
   Never put the `service_role` key in frontend code.

> Note: this build ships fully working in demo mode. Wiring live Supabase
> reads/writes + login screens is the next step once your project exists;
> the schema and RLS policies are ready for it.

## Free-tier limits (plain talk)

- Vercel/Netlify/Cloudflare free tiers are plenty for a prototype and
  early users.
- Supabase free tier pauses after inactivity and caps database size.
  Fine for testing and demos; a plant running three shifts daily will
  outgrow it (paid tier is roughly $25/month).
- Free subdomain is included; a custom domain is optional (~$10–15/year).

## Files

- `index.html` — page shell
- `styles.css` — navy/teal, glove-friendly tap targets
- `app.js` — all app logic, demo mode via localStorage
- `supabase/schema.sql` — Postgres tables + RLS role policies
- `README.md` — this file

No payment features.
