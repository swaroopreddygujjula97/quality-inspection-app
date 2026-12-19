# QInspect — Native App Guide

QInspect is one codebase with three ways to run it:

| Route | Cost | What you get |
|---|---|---|
| **PWA install (now)** | Free | Install from the browser to the home screen. Full-screen, own icon, offline launch, bottom tab bar. No app store review. |
| **Android app (Play Store)** | $25 one-time (Google Play developer account) | Real store listing via Capacitor wrap. |
| **iOS app (App Store)** | $99/year (Apple Developer Program) + a Mac with Xcode | Real store listing via Capacitor wrap. |

Recommendation: ship the PWA now, get plants using it, wrap for the stores when a customer asks for it.

## 1. PWA install (free, works today)

Live app: https://swaroopreddygujjula97.github.io/quality-inspection-app/

- **Android (Chrome):** open the link, tap **Install** on the banner (or Chrome menu → Install app). QInspect lands on the home screen and opens full-screen.
- **iPhone/iPad (Safari):** open the link, tap **Share** → **Add to Home Screen** → **Add**. iOS has no automatic install prompt; the app shows these steps in its install banner/modal.
- **Desktop (Chrome/Edge):** install icon in the address bar.

What makes it feel native: standalone display (no browser chrome), navy splash/theme, bottom tab bar (Dashboard / Inspect / Sheets / Reports / More), safe-area insets for notched phones, haptic buzz on PASS/FAIL/submit (Android; iOS Safari does not expose vibration to web apps), and a service worker that caches the app shell so it launches offline. Inspections taken offline queue on the device and sync on reconnect. Supabase API calls are never cached, so live data is never stale.

Deploy note: after changing `index.html`, `app.js`, or `styles.css`, bump `CACHE_VERSION` in `sw.js` so installed phones pick up the new shell promptly.

## 2. Capacitor wrap (real store builds, later)

Capacitor wraps this exact static site in a native shell. Config is ready: `capacitor.config.json` (appId `com.qinspect.app`, appName `QInspect`, webDir `.`) and `package.json` with Capacitor 6 dependencies and scripts.

Prerequisites: Node.js 18+. iOS builds additionally require macOS + Xcode. Android builds require Android Studio.

```bash
npm install
npx cap add android     # one-time: creates android/ native project
npx cap add ios         # one-time, macOS only: creates ios/ native project
npm run cap:sync        # copy web files into native projects after every web change
npm run cap:android     # sync + open Android Studio
npm run cap:ios         # sync + open Xcode
```

### Android (Google Play)
1. `npm run cap:android`, let Android Studio sync Gradle.
2. Set app icon/splash from `icons/icon-512.png` (Android Studio: right-click `res` → New → Image Asset).
3. Build → Generate Signed App Bundle, create a keystore, **back it up** (losing it means losing the store listing).
4. Play Console ($25 one-time developer account): create app, upload the `.aab`, fill listing, privacy policy URL, data-safety form, submit for review.

### iOS (App Store)
1. Apple Developer Program membership ($99/year) and a Mac.
2. `npm run cap:ios`, open the workspace in Xcode, select your team under Signing & Capabilities.
3. Set app icon from `icons/icon-512.png` in the asset catalog.
4. Product → Archive → Distribute App → App Store Connect. Create the listing in App Store Connect, add screenshots, privacy details, submit for review. Note Apple guideline 4.2: wrapped websites need native-feeling functionality; QInspect's offline queue, haptics, and role-based workflows help, but budget time for review feedback.

### Store costs summary
- Google Play: **$25 one-time**.
- Apple Developer: **$99/year**, renewed annually or the app is removed from sale.
- PWA: **$0**, forever.

## 3. Icons and splash
Generated programmatically (navy rounded square, teal shield, white checkmark), no external assets:
- `icons/icon-192.png`, `icons/icon-512.png` — PWA / store source
- `icons/icon-maskable-512.png` — Android adaptive icon safe zone
- `icons/apple-touch-icon.png` (180×180) — iOS home screen
- `icons/splash-1170x2532.png` — iOS startup image

Regenerate or replace these files to rebrand; keep the same names and sizes.

## 4. Limits, plainly
- iOS PWA: no vibration API, no background sync, storage can be evicted if the app is unused for weeks, install is manual via Share sheet. The Capacitor iOS build removes these limits.
- Service worker requires HTTPS (GitHub Pages qualifies) or localhost.
- No push notifications in the PWA build; add via Capacitor plugins in the native wrap if needed.
- Payments are intentionally absent. Store billing/subscriptions come later under the lawful business structure.
