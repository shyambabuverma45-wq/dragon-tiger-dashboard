# Dragon Tiger House Exposure Bot

An educational risk-management desk that teaches hedging, exposure balancing, safety limits, and probability using the Dragon Tiger card game. Runs on desktop, mobile (360px+), PWA, and WebXR / 3D (`xrblocks` + Three.js), backed by a Node.js 22 + Express + Socket.IO server (`server.ts`).

> **Educational tool. Simulation is not real money.**  
> **Own-table use only:** Use the Live Bridge, Setup Center, and userscript strictly on a website/table you own or have written permission to automate, and comply with all applicable rules and laws.

---

## Quick Start (One Command)

Requires **Node.js 22 or newer**.

- **macOS / Linux:** `./start.sh` (or `npm run setup`)
- **Windows:** `start.bat` (or `npm run setup`)

`setup.mjs` verifies Node 22+, installs dependencies on first run if `node_modules/` is missing, runs the test suite (`npm test`), starts the server on `http://localhost:3000`, and opens the dashboard in your browser when a desktop session is available.

---

## Available Commands (`package.json`)

| Command | Script | Description |
| --- | --- | --- |
| `npm run setup` | `node setup.mjs` | Verify Node 22+, install deps if needed, run `npm test`, launch on port `3000` |
| `npm start` | `node --experimental-strip-types server.ts` | Start the Node 22 + Express backend (serves Vite in dev, `dist/` in production) |
| `npm run dev` | `node --experimental-strip-types server.ts` | Start the development server on `http://localhost:3000` |
| `npm run build` | `vite build && node scripts/clean-dist.mjs` | Build the production frontend + PWA service worker into `dist/` (and strip private `aistudio` assets) |
| `npm run preview` | `vite preview` | Preview the built `dist/` bundle locally |
| `npm run clean` | `rm -rf dist` | Remove the production `dist/` directory |
| `npm run lint` | `tsc --noEmit` | Run strict TypeScript type-checking across frontend, server, and tests |
| `npm test` | `node --experimental-strip-types --test ...` | Run all **175 tests** across all 16 test files (0 skipped) |
| `npm run test:core` | `node --experimental-strip-types --test ...` | Run core engine & strategy tests (`botInsight`, `rtpReport`, `sideBets`, `supervisor`) |

### Test Suite Breakdown (`175` Total Tests)

| Test File | Count | Coverage |
| --- | --- | --- |
| `src/engine/decideBet.test.ts` | 28 | Core `decideBet`, Lowest/Exposure strategies, safety caps, tie refunds, live settlement |
| `src/engine/sideBets.test.ts` | 16 | 35 side-bet markets, Big/Small/Odd/Even/Red/Black/Suited Tie payouts & brute-force probability checks |
| `src/engine/autoDetect.test.ts` | 16 | Card parsing, side-bet DOM selector reading (all markets flagged `unverified`), auto-handshake & live side-bet safety |
| `src/ui/homeLoginPage.test.ts` | 10 | Home Login gate, Create Master Admin + Setup Token flow, optional `REQUIRE_2FA` mode & Header banner, 6-digit TOTP paste/auto-submit, mandatory QR 2FA setup & wipe, 401/idle auto-logout |
| `src/ui/liveSetupWizard.test.ts` | 10 | Setup wizard flow, Pre-flight gates, API URL building, browser kind detection, and pinging live bridge |
| `src/ui/setupCenterPanel.test.ts` | 3 | SetupCenterPanel deduplication of Cloudflare 403, ephemeral disk warning banner, browser bridge buttons, and live strip state matching |
| `src/ui/setupDoctor.test.ts` | 4 | Setup Doctor 15-point diagnostic self-check agent (read-only verification, handshake, freshness, ready summary, and zero-bet guarantee) |
| `src/ui/cardReveal.test.ts` | 6 | Card reveal logic in LIVE mode with 0 points, dealing status, previous round visibility, and highest/lowest bet side comparison |
| `src/agent/installScript.test.ts` | 6 | Personalized `/install/hbb.user.js` `@match` & `PRESET` injection, validation, headers, and telemetries |
| `src/agent/exposureRelay.test.ts` | 2 | ExposureRelayStore pool validation, snapshot expiry, auth on POST `/api/exposure/push`, and CORS origin lock |
| `src/agent/agent.test.ts` | 16 | Agent security policy, path traversal, `/assets/aistudio` 404 block, encryption/auth, tool backups, DOM analysis, session auth, and rate limiting |
| `src/setup/setup.test.ts` | 28 | Setup Center SQLite DB, AES-256-GCM encryption key enforcement (64-hex & 44-char base64), `MASTER_ADMIN_SETUP_TOKEN`, `REQUIRE_2FA` optional/mandatory modes, `.disk-check` & ephemeral disk warning, RBAC, TOTP 2FA, admin & one-time `EMERGENCY_2FA_RESET_ID` recovery, lockout, quick-start, health badges, and connection test |
| `src/agent/openClawBridge.test.ts` | 3 | OpenClaw HMAC signature computation/verification, config detection, and chat webhook prompt execution |
| `src/engine/rtpReport.test.ts` | 7 | Theoretical RTP maths, player return for side, tracker vs engine PnL, reset, CSV export, bounded memory, and published RTP parser |
| `src/engine/botInsight.test.ts` | 7 | HIGH/LOW side detection, countdown, blockers, gap shortfall, 6,000-round High/Low tracker, and bot-side recording |
| `src/engine/supervisor.test.ts` | 13 | Anomaly detection (z-score, chi-square, streaks, ties, changed rounds), stale ping/stop/auto-resume, user stop protection, and critical anomaly handling |

---

## Features

- **Simulation Mode (Default):** In-memory 30-second betting rounds with optional simulated players, quick manual player bets, instant `Last Ns` / `Settle Now` controls, and unbiased `crypto.getRandomValues()` card draws independent of all stakes. Runs fully offline even with **no AI API keys** configured.
- **Two Hedging Strategies:**
  - `lowest`: matches Dragon and Tiger stake totals when the difference exceeds `threshold`.
  - `exposure`: equalizes payout-weighted net house outcomes (`pool - payout * stake`) and skips bets that would not shrink the gap.
- **Side-Bet Engine:** Tracks and settles 35 Dragon/Tiger/Pair/Rank side markets in simulation; DOM auto-detect selectors (`src/config/sideBetSelectors.ts`) remain explicitly flagged `unverified` until verified against your own site.
- **Safety Circuit Breakers:** Emergency `KILL BOT`, `maxBetPerRound`, `maxBetsPerRound`, `lastNSeconds`, `minBalance`, `maxDailyLoss`, and `Reset Risk Lock`. Bet limit presets include `200 / 500 / 1000 / 2000 / 5000 / 10000 / Custom`.
- **Dry-Run Protection:** **Dry-Run is ON by default.** Turning Dry-Run OFF requires explicit confirmation and displays a red `LIVE` banner.
- **Card Reveal & Round Explainer:** 3D flip-card reveal with winner highlight and a plain-language summary of stakes, gap, bot action, and round P&L.
- **Fast-Forward 1,000 Rounds:** Counterfactual simulation comparing cumulative house P&L and exposure swings **with vs without** the bot.
- **5-Lesson Learn Panel:** Interactive sandboxes for Rules & Payouts, Exposure, Lowest vs Exposure Strategies, Safety Limits, and House Edge Over Time.
- **Low-Side Autopilot card (new, top of desk):** Live HIGH / LOW side with a Dragon-vs-Tiger balance bar, the bot's planned bet on the LOW side, a countdown to the bot window, gap left uncovered by caps, and a plain-language list of every reason the bot will **not** bet (Bot OFF, KILL, daily loss, low balance, live disconnected/stale, Dry-Run, equal sides, threshold, bet count/budget used) — `src/engine/botInsight.ts`, `src/ui/AutopilotCard.ts`.
- **Auto-Supervisor card (new):** Runs every second on its own. LIVE: when data goes stale it pings the bridge (auto-reconnect), after N seconds (default 10) sends `stop` so the site does not bet on old totals, and sends `start` again once data is fresh — only if the supervisor itself stopped it, never if you stopped it. Critical anomaly → stops the bot (LIVE `stop` / Simulation Bot OFF) and waits for you; never auto-resumes. Never raises any limit. Toggles saved in the browser — `src/engine/supervisor.ts`, `src/ui/SupervisorCard.ts`.
- **Anomaly detector:** tie rate and Dragon-vs-Tiger z-tests (200+ results), 10/13+ streaks, card-rank chi-square, identical result repeated 3×, card-vs-winner mismatch, and a round whose result changes after being seen — `src/engine/anomaly.ts`.
- **High vs Low tracker (in RTP Report tab):** per round records HIGH/LOW side, winner and bot side; shows LOW-win %, HIGH-win %, bot-side win % and a 30-round chip strip.
- **RTP / House Edge Report (new tab):** Merged from `casino-rtp-scraper-xr`. Tracks real settled rounds (player stakes only, bot excluded) and shows actual vs theoretical RTP for Dragon / Tiger / Tie and every side-bet market, result frequency vs expected (6/13, 6/13, 1/13), a small-sample warning under 500 rounds, Excel-safe CSV export, and a **Published RTP compare** box that fetches your own site's JSON/HTML RTP page and parses it without ever inventing values (`src/engine/rtpReport.ts`, `src/engine/rtpParser.ts`, `src/ui/RtpReportPanel.ts`, sample at `public/sample-rtp.json`).
- **Audit Log & CSV Export:** Filterable log with one-click CSV export compatible with the manual importer.
- **Live Bridge & Embed Kit:** Origin-verified `postMessage` bridge (`source: 'HBB'`, wildcards `*` are never accepted), `HBBEmitter` integration snippet, Self-Test Feed, and manual CSV/JSON paste import.
- **Setup Center & Database:** Guided connection wizard, AES-256-GCM credential encryption, RBAC (`master_admin`, `operator`, `auditor`), login lockout, TOTP 2FA, backup/restore, Socket.IO real-time strip, and embedded **SQLite** (`.agent-data/setup-center.db`, tracked via `migrations/001_setup_center.sqlite.sql`). On Render, a **Persistent Disk (paid Starter plan)** mounted at `/opt/render/project/src/.agent-data` is required so login accounts and 2FA survive restarts.
- **AI Command Center:** Server-side streaming assistant supporting Gemini (`GEMINI_API_KEY`) and optional OpenAI-compatible adapters (`OPENAI_API_KEY`) with circuit breaker & exponential backoff. Never exposes API keys to browser code.
- **3D / WebXR Desk & PWA:** Interactive Three.js / `xrblocks` 3D table + spatial UI cards and installable offline-capable PWA.

---

## Environment Variables (`.env.example`)

Copy `.env.example` to `.env` for local configuration (never commit `.env` or log secret values):

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` | Set to `production` to serve `dist/` and enforce strict startup security checks |
| `PORT` | `3000` | HTTP server port (`8080` inside Docker / Cloud Run) |
| `GEMINI_API_KEY` | *(empty)* | Server-side Gemini API key (`@google/genai`). App still runs Simulation without it |
| `OPENAI_API_KEY` | *(empty)* | Optional server-side OpenAI-compatible adapter key |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Optional base URL for OpenAI-compatible endpoints |
| `OPENAI_MODEL` | `gpt-4o-mini` | Model ID for the OpenAI-compatible adapter |
| `SETUP_ENCRYPTION_KEY` | *(empty)* | **Required in `NODE_ENV=production`**: 32-byte AES-256-GCM key as 64 hex chars or 32-byte base64. Generate via `openssl rand -hex 32`. In development only, leaving it unset uses a random per-boot in-memory key with a warning |
| `MASTER_ADMIN_SETUP_TOKEN` | *(empty)* | **Required in `NODE_ENV=production`**: secret setup token needed on the Create Master Admin screen (`POST /api/setup/auth/bootstrap-admin`) so strangers cannot claim admin after a disk reset. Optional in development |
| `REQUIRE_2FA` | *(empty = `true`)* | **Hinglish:** `false` = **test mode** (login/signup par 2FA QR screen force nahi hogi, aur `master_admin` ko header me yellow warning banner dikhega; par jis user ne 2FA pehle se ON kiya hai usse 6-digit code phir bhi manga jayega). `true` ya empty = **2FA mandatory** (default) |
| `RENDER_DISK_MOUNTED` | *(empty)* | Set to `true` after attaching a Render Persistent Disk at `/opt/render/project/src/.agent-data` (otherwise startup & Setup Center display `[DATA WARNING]`) |
| `MYSQL_URL` | *(empty)* | Optional MySQL URL used only for health check / `app_secrets` encryption key; **does NOT store users, passwords, or 2FA** (those always live in SQLite `.agent-data/setup-center.db`) |
| `ALLOWED_AGENT_ORIGINS` | *(empty)* | Comma-separated allowed CORS origins for split deployments (wildcards `*` ignored) |
| `VITE_AGENT_API_BASE` | *(empty)* | Client build-time URL when hosting the static frontend separately from `server.ts` |
| `EMERGENCY_2FA_RESET_USER` | *(empty)* | Temporary single-admin 2FA recovery username; must be paired with `EMERGENCY_2FA_RESET_ID` |
| `EMERGENCY_2FA_RESET_ID` | *(empty)* | One-time random reset ID (generate via `openssl rand -hex 8`); used once to prevent re-resetting on restarts, then remove both env vars |

---

## Health Endpoint (`/healthz`)

`GET /healthz` is registered before the SPA fallback with `Cache-Control: no-store` and returns JSON with no secrets:

```json
{
  "status": "ok",
  "uptime": 12,
  "time": "2026-12-04T10:00:00.000Z"
}
```

---

## Userscript Installation (`hbb-mobile.user.js`)

The userscript lets your own authorized Dragon Tiger page stream live table state over an origin-locked `postMessage` channel (`Dry-Run` is ON by default on every page load).

1. **Direct / Personalized Install:** When the server is running, open:
   `http://localhost:3000/install/hbb.user.js?site=https://your-own-site.example`  
   This dynamically sets `// @match https://your-own-site.example/*` and embeds your dashboard's origin into `PRESET` (no wildcards `*`, `https://` required except `localhost`).
2. **Manual Install:** Copy `/public/hbb-mobile.user.js` into Tampermonkey / Violentmonkey / Userscripts on mobile or desktop, and edit the `// @match` line to match **only your own domain**.
3. **Origin Lock:** In the dashboard's **Live / Import** tab, enter your site's exact `https://` origin in **Feed A**. Keep **Dry-Run: ON** while testing.

---

## Hindi / Hinglish Guide — AI Command Center Kaise Use Karein

1. **Server Key Set Karein (Optional for Simulation):** AI Command Center use karne ke liye server environment mein `GEMINI_API_KEY` (ya `OPENAI_API_KEY`) set karein. Bina key ke bhi poora **Simulation**, **XR/3D Desk**, aur **Setup Center** kaam karta hai.
2. **Tab Kholen:** Dashboard mein **AI Command** tab par click karein.
3. **Natural Language Commands (Hindi/Hinglish/English):**
   - `"Last round mein bot ne Dragon par bet kyun lagaya?"` — bot decision aur exposure gap explain karta hai.
   - `"1000 rounds fast-forward chala kar risk compare karo"` — counterfactual simulation run karke drawdown aur P&L batata hai.
   - `"Exposure strategy aur threshold 500 set karo"` — safety rules aur settings adjust karta hai (live/destructive changes par approval maangta hai).
4. **Safety Rule:** Passwords, cookies, aur API keys kabhi browser ya Cloud AI ko nahi bheje jaate; sab credentials AES-256-GCM se server-side encrypted rehte hain.

---

## Home Login + 2FA (Hinglish step by step)

Dashboard open hone se pehle ek full-screen **Home Login + 2FA gate** aata hai (mobile 360px+ aur desktop dono par kaam karta hai). Ye existing Setup Center auth backend (`hbb_setup_sid` session cookie + `x-csrf-token`) ko reuse karta hai.

1. **First-time Master Admin banana (`Create Master Admin`):**
   - Pehli baar jab koi admin account nahi hota (`needsMasterAdmin = true`), **Create Master Admin** screen dikhegi.
   - Username aur strong password daalein (**min 10 chars, 1 uppercase, 1 lowercase, 1 number, 1 symbol**). Production (`NODE_ENV=production`) me server par set kiya gaya `MASTER_ADMIN_SETUP_TOKEN` bhi **Setup Token** box me daalna zaroori hoga.
   - Submit karne ke baad seedha mandatory **2-Factor Authentication (2FA)** setup screen khul jayegi (2FA complete kiye bina dashboard nahi khulega) — jab tak server par `REQUIRE_2FA=false` set na ho. Agar `REQUIRE_2FA=false` hai (test mode), to Create Master Admin ya Sign in ke baad seedha dashboard khul jayega aur `master_admin` ko header me `"2FA is OFF (test mode) — set REQUIRE_2FA=true before live use."` yellow banner dikhega (Setup Center me optional **Enable Optional 2FA (TOTP)** button phir bhi available rehta hai, aur jin users ne 2FA ON kiya hai unse 6-digit code zaroor maanga jayega).

2. **Google Authenticator / Authy me QR Scan aur 2FA ON karna:**
   - Apne phone me **Google Authenticator**, **Authy**, ya **Microsoft Authenticator** app kholein.
   - `+` dabayein aur screen par dikh raha **QR code scan** karein (agar camera available na ho to 4-4 letters me dikha manual secret **Copy** karke app me paste karein).
   - App me aaya **6-digit code** yahan ke 6 boxes me daalein (6th digit ya paste par auto-submit hota hai).
   - Verify hote hi `"2FA ON ho gaya"` dikhega, QR aur secret turant memory/DOM se delete ho jayenge, aur dashboard khul jayega.

3. **Rozana Login (`Sign in`) aur Auto-Logout Safety:**
   - Username + password daalne ke baad 6-digit TOTP code step aayega (30-second countdown ring ke saath). Wrong/missing code ya lockout timer server se clear error me dikhta hai.
   - Login hone ke baad top header me aapka username, role, green **`2FA ON`** badge, aur **`Logout`** button dikhega.
   - **Auto-logout:** Agar server session expire ho (`401`), ya **30 minutes** tak koi mouse/touch/keyboard/scroll activity na ho (minute 29 par 60-second `"Stay signed in"` warning aati hai), to dashboard lock hokar wapas login page dikha dega.

4. **Phone kho jaane par Recovery:**
   - **Option A (Doosra `master_admin` maujood ho):**
     1. Doosre `master_admin` se dashboard login karwayein aur **Setup Center** tab kholein.
     2. **Step 1 → Users & Roles** section open karein aur jis user ka phone kho gaya hai uske saamne **Reset 2FA** par click karein.
     3. Confirmation box me admin apna **current password** aur apna **current 6-digit authenticator code** daal kar **Confirm Reset 2FA** dabayein (self-reset allowed nahi hai).
     4. Target user ki purani 2FA clear ho jayegi aur saare active sessions logout ho jayenge — next login par unhe automatic naya QR scan karne ki screen milegi.
   - **Option B (Sirf ek hi admin ho aur phone kho jaye — Render One-Time Emergency Reset):**
     1. Terminal me ek random one-time ID banayein: `openssl rand -hex 8`
     2. **Render Dashboard** me apni service kholein → **Environment** tab par jayein.
     3. **Dono** environment variables add karein:
        - `EMERGENCY_2FA_RESET_USER` = apna exact `username`
        - `EMERGENCY_2FA_RESET_ID` = upar generate kiya hua random ID (e.g. `a1b2c3d4e5f60708`)
        → **Save Changes** par click karein (service restart hogi).
     4. Restart ke baad dashboard par apne username + password se login karein — aapko automatic mandatory **2FA setup (naya QR)** screen dikhegi, use naye phone me scan karke 6-digit code confirm karein.
     5. **Safety:** Ye reset ek ID par sirf **ek hi baar** chalta hai (used ID database me lock ho jaata hai). QR scan aur verify karne ke baad Render → Environment me jakar **dono** (`EMERGENCY_2FA_RESET_USER` aur `EMERGENCY_2FA_RESET_ID`) ko **DELETE** karke Save kar dein.
   - **Note:** Password, TOTP secret, ya 6-digit codes kabhi `localStorage`, `sessionStorage`, ya browser console me save nahi kiye jaate.

---

## Setup Doctor kaise use karein (Hinglish, step by step)

Setup Doctor ek built-in self-check agent hai jo bina koi bet lagaye aapke live setup ke 15 critical parameters ek click me check karta hai:

1. **Kahan milega?** — **Live / Import** tab aur **Setup Center** ke sabse upar bada button dikhega: `🩺 Setup Doctor — Poora Check Karo`.
2. **Kya check hota hai?** — Ye 15 points check karta hai:
   - (a) Server health (`/healthz`)
   - (b) Login & 2FA state (Role & REQUIRE_2FA)
   - (c) Storage & Render Disk warning
   - (d) Saved site URL (HTTPS valid)
   - (e) Userscript handshake (pichle 60s me ping mila ya nahi)
   - (f) Origin lock (exact match, no wildcard `*`)
   - (g) Live data freshness (<5s)
   - (h) Round & timer active
   - (i) Totals read (Dragon, Tiger, Tie)
   - (j) Balance vs minBalance
   - (k) Main bet selectors detected by AutoSetup
   - (l) Side bets status (unverified warning)
   - (m) Bot decision dry check (current totals par decideBet simulation)
   - (n) Safety status (Dry-Run ON, KILL switch OFF)
   - (o) Idle logout warning (30-min auto-logout notice)
3. **Report Actions:**
   - **Dobara check karo:** Live status re-run karne ke liye.
   - **Report copy karo:** Kisi bhi password, token ya cookie ke bina clean plain-text report copy karne ke liye.
   - **AI se samjhao:** Agar `GEMINI_API_KEY` set hai, to ye button report ko AI Assistant ko bhej kar Hinglish me samjha deta hai ki kya theek karna hai.

---

## Deployment

### 1. Docker & Docker Compose (Recommended)

The multi-stage `deploy/app.dockerfile` builds `dist/` in stage 1 (`node:22-slim`), installs production-only dependencies in stage 2, runs as non-root `USER node` on port `8080` (`NODE_ENV=production`), and configures a Docker `HEALTHCHECK` against `GET /healthz`.

1. Generate a 32-byte encryption key:
   ```bash
   export SETUP_ENCRYPTION_KEY=$(openssl rand -hex 32)
   ```
2. Build and run with `docker-compose.yml` (persists `.agent-data` inside the `dt-bot-agent-data` volume):
   ```bash
   docker compose up --build -d
   ```
   Or build and run directly with Docker:
   ```bash
   docker build -f deploy/app.dockerfile -t dt-exposure-bot .
   docker run -d -p 8080:8080 \
     -e NODE_ENV=production \
     -e SETUP_ENCRYPTION_KEY="$SETUP_ENCRYPTION_KEY" \
     -e GEMINI_API_KEY="$GEMINI_API_KEY" \
     -v dt-bot-agent-data:/app/.agent-data \
     dt-exposure-bot
   ```
3. Verify health:
   ```bash
   curl http://localhost:8080/healthz
   ```

### 2. Google Cloud Run (Single Container)

```bash
gcloud run deploy dt-ai-desk --source . --port 8080 \
  --set-env-vars NODE_ENV=production \
  --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest,SETUP_ENCRYPTION_KEY=SETUP_ENCRYPTION_KEY:latest
```

### 3. Local Production Run (Without Docker)

```bash
npm run build
export NODE_ENV=production
export PORT=8080
export SETUP_ENCRYPTION_KEY=$(openssl rand -hex 32)
node --experimental-strip-types server.ts
```

### 4. Split Static Frontend + Separate Backend

1. Deploy `server.ts` with `ALLOWED_AGENT_ORIGINS=https://your-static-frontend.example` and a valid `SETUP_ENCRYPTION_KEY`.
2. Build the static frontend with `VITE_AGENT_API_BASE=https://your-backend.example npm run build`.
3. Serve both over **HTTPS** so `postMessage` origin verification and authenticated sessions work properly.

### 5. Render par 1-click deploy (Hinglish, step by step)

`render.yaml` ab poori tarah automatic Blueprint setup karta hai (Starter plan, Singapore region, 1 GB Persistent Disk `/opt/render/project/src/.agent-data`, `NODE_VERSION=22`, `RENDER_DISK_MOUNTED=true`, aur auto-generated `SETUP_ENCRYPTION_KEY` + `MASTER_ADMIN_SETUP_TOKEN`). Aapko Render par haath se koi secret ya disk setting type nahi karni padegi:

1. **GitHub par code push karein:**
   - AI Studio se apna latest code GitHub repo (`dragon-tiger-dashboard`) par push karein.
2. **Render Blueprint open karein:**
   - `render.com` par login karein → **New +** → **Blueprint** select karein → apna `dragon-tiger-dashboard` repo choose karein.
3. **Optional Gemini Key daal kar Apply karein:**
   - Blueprint form me **sirf optional** `GEMINI_API_KEY` bharein (agar AI Command use karna ho; bina key ke bhi Simulation aur baaki sab chalta hai) → **Apply** par click karein (Starter plan + 1 GB Persistent Disk charge active hoga).
4. **Auto-generated Setup Token copy karein:**
   - Deploy complete hone ke baad Render Service → **Environment** tab open karein aur auto-generated `MASTER_ADMIN_SETUP_TOKEN` ki value copy karein.
5. **Master Admin banayein aur 2FA ON karein:**
   - Apna Render app URL kholein → **Create Master Admin** screen par username, strong password, aur copy kiya hua `MASTER_ADMIN_SETUP_TOKEN` daalein → Authenticator app me **QR scan** karke **6-digit code** verify karein.
6. **Health Check verify karein:**
   - Browser me `https://<your-app>.onrender.com/healthz` kholein aur verify karein ki `{"status":"ok", ...}` return ho raha hai.

> **Zaroori Note:** Agar aapke Render account me is app ki koi **purani service** pehle se bani hui hai, to use **delete** karke upar diye Blueprint steps se **dobara** banayein, taaki `render.yaml` ka Persistent Disk, Starter plan, aur auto-generated keys sahi tarah apply ho sakein.

---

## Troubleshooting

- **Server exits immediately in production (`SETUP_ENCRYPTION_KEY` error):**  
  In `NODE_ENV=production`, `server.ts` intentionally refuses to start without a valid 32-byte key (64 hex chars or 32-byte base64). Generate one with `openssl rand -hex 32` and export it as `SETUP_ENCRYPTION_KEY`.
- **AI Command Center says API key missing:**  
  Verify `GEMINI_API_KEY` (or `OPENAI_API_KEY`) is set in server environment variables, not browser code. Simulation, Learn, 3D/XR, and Setup Center continue working without AI keys.
- **Cross-origin request denied (`403`):**  
  Check that `ALLOWED_AGENT_ORIGINS` includes the exact `https://host` origin (never `*` and never `"null"` from sandboxed iframes).
- **SQLite Persistence & `MYSQL_URL`:**  
  Setup Center users, passwords, sessions, and 2FA are always stored in SQLite at `.agent-data/setup-center.db`. On Render, attach a Persistent Disk (paid Starter plan) at `/opt/render/project/src/.agent-data` and set `RENDER_DISK_MOUNTED=true` so login/2FA survive restarts. (`MYSQL_URL` only checks database health / `app_secrets` key; it does not store user accounts or 2FA.)
- **Stale PWA assets after updating:**  
  Clear site data / unregister the service worker in browser DevTools or rebuild with `npm run clean && npm run build`.
- **AI Studio attachments (public/assets/aistudio/):** AI Studio stores chat uploads here. They are never published: removed from dist/ after build (scripts/clean-dist.mjs), excluded from the PWA cache, ignored by git/Docker, and blocked with 404 by the server.

