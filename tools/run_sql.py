"""Run a .sql file on the FollowFK Supabase project via the Supabase Management API.

Usage:  python run_sql.py <file.sql>          -> runs the file
        python run_sql.py --query "select 1"  -> runs one query

The personal access token is read from C:\\FollowFK_Data\\secrets\\supabase_token.txt
(never stored in the code folder or in git).
"""
import json
import pathlib
import sys

import requests

PROJECT_REF = "wyggsdxplvduerqfeurq"
TOKEN_FILE = pathlib.Path(r"C:\FollowFK_Data\secrets\supabase_token.txt")
API = f"https://api.supabase.com/v1/projects/{PROJECT_REF}/database/query"


def run(sql: str):
    token = TOKEN_FILE.read_text(encoding="utf-8").strip()
    if not token.startswith("sbp_"):
        sys.exit(f"Token in {TOKEN_FILE} does not look like a Supabase access token (sbp_...).")
    r = requests.post(
        API,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json={"query": sql, "read_only": False},
        timeout=120,
    )
    if r.status_code >= 300:
        sys.exit(f"FAILED HTTP {r.status_code}: {r.text[:2000]}")
    return r.json()


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--query":
        sql_text = sys.argv[2]
    elif len(sys.argv) == 2:
        sql_text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
    else:
        sys.exit(__doc__)
    print(json.dumps(run(sql_text), indent=2, default=str)[:20000])
