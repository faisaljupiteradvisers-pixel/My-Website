"""Deploy the FollowFK cloud side to Supabase (safe to run again any time).

Usage:  python deploy_cloud.py            -> secrets, both Edge Functions, migrations 005-007, a test call
        python deploy_cloud.py --functions-only
        python deploy_cloud.py --site https://followfk.followfk.workers.dev   -> login emails link to the live site
Paddle: put the webhook secret in C:\\FollowFK_Data\\secrets\\paddle_webhook_secret.txt, run again.
Webhook URL for Paddle: https://<project>.supabase.co/functions/v1/paddle-webhook

1. Function secrets: VAPID keys (C:\\FollowFK_Data\\secrets\\vapid.json) and a cron
   secret (C:\\FollowFK_Data\\secrets\\cron_secret.txt, created once).
2. Edge Functions "reminders" and "process-calls" (process-calls bundles web/js/ai-core.js,
   the same AI code the web app uses).
3. Vault secret for pg_cron + migrations 005, 006, 007.
4. Calls both functions once and prints the answer.

No secret is ever written into the code folder or git.
"""
import json
import pathlib
import secrets
import sys

import requests

from run_sql import PROJECT_REF, TOKEN_FILE, run

ROOT = pathlib.Path(__file__).resolve().parent.parent
SECRETS_DIR = TOKEN_FILE.parent
API = f"https://api.supabase.com/v1/projects/{PROJECT_REF}"
MIGRATIONS = ["005_cloud_reminders.sql", "006_control_devices_jobs.sql", "007_cron_process_calls.sql", "008_billing.sql"]
PADDLE_SECRET_FILE = "paddle_webhook_secret.txt"  # in SECRETS_DIR; from Paddle → Developer tools → Notifications


def headers():
    return {"Authorization": f"Bearer {TOKEN_FILE.read_text(encoding='utf-8').strip()}"}


def cron_secret() -> str:
    f = SECRETS_DIR / "cron_secret.txt"
    if not f.exists():
        f.write_text(secrets.token_urlsafe(32), encoding="utf-8")
    return f.read_text(encoding="utf-8").strip()


def deploy_function(slug: str, files: dict):
    multipart = [("metadata", (None, json.dumps({"entrypoint_path": "index.ts", "name": slug, "verify_jwt": False}), "application/json"))]
    for name, data in files.items():
        multipart.append(("file", (name, data, "application/typescript" if name.endswith(".ts") else "application/javascript")))
    r = requests.post(f"{API}/functions/deploy", params={"slug": slug}, headers=headers(), files=multipart, timeout=180)
    if r.status_code >= 300:
        sys.exit(f"Deploy of {slug} failed: HTTP {r.status_code} {r.text[:1500]}")
    print(f"function {slug} deployed (version {r.json().get('version')})")


def set_site(url: str):
    """Login emails (confirm / reset password) must link to the live website."""
    url = url.rstrip("/")
    r = requests.patch(f"{API}/config/auth", headers=headers(), timeout=60,
                       json={"site_url": url, "uri_allow_list": f"{url}/**,http://localhost:8765/**"})
    if r.status_code >= 300:
        sys.exit(f"Auth URL update failed: HTTP {r.status_code} {r.text[:500]}")
    print("auth site URL set to", url)


def main():
    if "--site" in sys.argv:
        set_site(sys.argv[sys.argv.index("--site") + 1])
        return
    vapid = json.loads((SECRETS_DIR / "vapid.json").read_text(encoding="utf-8"))
    cs = cron_secret()

    sec = [
        {"name": "VAPID_PUBLIC_KEY", "value": vapid["public_key"]},
        {"name": "VAPID_PRIVATE_KEY", "value": vapid["private_key"]},
        {"name": "VAPID_SUBJECT", "value": vapid["subject"]},
        {"name": "CRON_SECRET", "value": cs},
    ]
    pf = SECRETS_DIR / PADDLE_SECRET_FILE
    if pf.exists() and pf.read_text(encoding="utf-8").strip():
        sec.append({"name": "PADDLE_WEBHOOK_SECRET", "value": pf.read_text(encoding="utf-8").strip()})
        print("Paddle webhook secret found")
    sf = SECRETS_DIR / "paddle_sandbox_webhook_secret.txt"  # Paddle sandbox (test cards); admin test only
    if sf.exists() and sf.read_text(encoding="utf-8").strip():
        sec.append({"name": "PADDLE_SANDBOX_WEBHOOK_SECRET", "value": sf.read_text(encoding="utf-8").strip()})
        print("Paddle sandbox webhook secret found")
    r = requests.post(f"{API}/secrets", headers=headers(), timeout=60, json=sec)
    if r.status_code >= 300:
        sys.exit(f"Setting secrets failed: HTTP {r.status_code} {r.text[:500]}")
    print("secrets set")

    fn = ROOT / "supabase" / "functions"
    deploy_function("reminders", {"index.ts": (fn / "reminders" / "index.ts").read_bytes()})
    deploy_function("process-calls", {
        "index.ts": (fn / "process-calls" / "index.ts").read_bytes(),
        "ai-core.js": (ROOT / "web" / "js" / "ai-core.js").read_bytes(),
    })
    deploy_function("paddle-webhook", {"index.ts": (fn / "paddle-webhook" / "index.ts").read_bytes()})
    deploy_function("wa-agent", {
        "index.ts": (fn / "wa-agent" / "index.ts").read_bytes(),
        "templates.js": (fn / "wa-agent" / "templates.js").read_bytes(),
        "assistant.js": (fn / "wa-agent" / "assistant.js").read_bytes(),
        "ai-core.js": (ROOT / "web" / "js" / "ai-core.js").read_bytes(),
    })
    if "--functions-only" in sys.argv:
        return

    esc = cs.replace("'", "''")
    run(f"""
    do $$
    declare sid uuid;
    begin
      select id into sid from vault.secrets where name = 'followfk_cron_secret';
      if sid is null then perform vault.create_secret('{esc}', 'followfk_cron_secret');
      else perform vault.update_secret(sid, '{esc}'); end if;
    end $$;
    """)
    print("vault secret stored")

    for m in MIGRATIONS:
        run((ROOT / "supabase" / "migrations" / m).read_text(encoding="utf-8"))
        print("applied", m)

    for slug in ("reminders", "process-calls"):
        r = requests.post(f"https://{PROJECT_REF}.supabase.co/functions/v1/{slug}", headers={"x-cron-secret": cs}, json={}, timeout=60)
        print(f"test {slug}:", r.status_code, r.text[:300])


if __name__ == "__main__":
    main()
