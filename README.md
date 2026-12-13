# FollowFK: cloud CRM for call-based follow-ups

## How it fits together (all on free plans)

| Part | Where | What |
|---|---|---|
| Web app (CRM) | Cloudflare Pages, folder `web/` | Login, dashboard, follow-ups, clients, calls, Apps & recorders, settings, admin |
| Database, logins, files | Supabase | Postgres with per-user RLS, email login, `recordings` storage bucket |
| Cloud jobs | Supabase Edge Functions + pg_cron (every minute) | `reminders`: Web Push for due follow-ups. `process-calls`: AI notes for uploaded recordings |
| Android recorder | `android/` → `web/downloads/FollowFK-CallSync.apk` | Uploads the phone's call recordings with caller name/number from the call log |
| Windows recorder | `pc-recorder/` → `web/downloads/FollowFK-Recorder.exe` | Auto-records WhatsApp / Phone Link / browser calls (mic + computer sound) |
| Code backup | GitHub (private repo) | Cloudflare Pages deploys the `web/` folder from it on every push |

### Recording → notes (one path for every recorder)
1. A recorder uploads the audio to `recordings/<user id>/...` and adds a row to `call_jobs`.
2. `process-calls` (cron, every minute) claims the job, runs Gemini with **the user's own key**
   using `web/js/ai-core.js` (the same prompt and save rules as the web recorder), and writes the
   client + call log + follow-up chain.
3. Failures retry by themselves (network: back-off; quota: hourly; missing key: as soon as the user saves one).
   Audio is deleted `keep_audio_days` after the notes are made (admin setting, default 7).

### Admin control
Admin page → **Control**: one switch turns FollowFK off for every user (enforced in RLS via
`is_active_user()`, so phone/PC apps stop too); close signups; message to all users; Android
latest/minimum version (forces the update banner in the app); audio retention. Users can be
blocked / extended individually. The admin always keeps access.

## Database migrations (in order)
`001` accounts · `002` per-user data (applied) · `003` trial + push · `004` Gemini model ·
`005` reminders cron · `006` admin control, devices, call_jobs · `007` process-calls cron.

`python tools/deploy_cloud.py` applies 005–007, sets the function secrets and deploys both Edge
Functions (safe to run again). Secrets live in `C:\FollowFK_Data\secrets` (never in git):
`supabase_token.txt`, `vapid.json`, `cron_secret.txt`, `android_signing.properties`, the keystore.

## Builds
- Android: `cd android; gradle assembleRelease` (JDK 17, SDK in `C:\AndroidSdk`), then copy
  `app/build/outputs/apk/release/app-release.apk` to `web/downloads/FollowFK-CallSync.apk`, raise
  `versionCode`, and set the new code in Admin → app versions.
- Windows: `pc-recorder/build.ps1` (needs `pip install -r requirements.txt pyinstaller`).

## Live setup (done 12 Dec 2026)
- Website: **https://followfk.github.io** (repo FollowFK/followfk.github.io = web folder; free). Older addresses (workers.dev, https://faisaljupiteradvisers-pixel.github.io/My-Website/) forward there (Cloudflare Worker "followfk", static assets from `web/`
  via `wrangler.jsonc`; every push to GitHub redeploys it).
- GitHub: `faisaljupiteradvisers-pixel/My-Website` holds **only this folder**, as clean snapshots without the
  old history. Publish copy: `C:\FollowFK_Data\publish` (copy changed files there, commit, `git push`).
- `python tools/deploy_cloud.py`: cloud functions + migrations (done).
- `python tools/deploy_cloud.py --site https://followfk.followfk.workers.dev`: login email links (done).
- The site URL is also built into the Android app (`Cloud.WEB_APP`) and the PC recorder (`WEB_APP`).

Still to do:
- Supabase → Authentication → SMTP: add a free SMTP sender (Brevo / Resend). The built-in sender
   only allows a few emails per hour, which is not enough for real signups.

## Free-plan limits to watch
Supabase free: 500 MB database, 1 GB files (audio is auto-deleted), 50 MB per upload, 500k Edge
Function calls/month (two crons ≈ 87k), the project pauses after 7 days with no activity.
Cloudflare Pages free: unlimited bandwidth, 25 MB per file.
