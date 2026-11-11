#!/usr/bin/env python3
"""sync_local_db.py — copy the Turso primary into a local SQLite file.

The Astro build normally reads an embedded replica, but its sync can fail on
some networks (connection reset / long hang). This makes a complete local
snapshot instead, so `TURSO_DATABASE_URL` can be unset and the build can run
against a plain file.

Usage:
  python sync_local_db.py                     # writes data/xcreport-full.db
  python sync_local_db.py --out data/x.db
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import libsql

REPO_ROOT = Path(__file__).resolve().parent.parent
OLD_DB = REPO_ROOT / "data" / "xcreport.db"

# Parents first; PRAGMA foreign_keys is off while loading.
TABLES = [
    "courses",
    "schools",
    "athletes",
    "meets",
    "races",
    "school_classifications",
    "athlete_enrollments",
    "athlete_aliases",
    "results",
    "team_scores",
    "race_ratings",
    "race_comparisons",
    "rankings",
    "state_championships",
    "course_corrections",
    "blog_posts",
]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default=str(REPO_ROOT / "data" / "xcreport-full.db"))
    args = p.parse_args()
    out = Path(args.out)
    if out.exists():
        out.unlink()

    url = os.environ.get("TURSO_DATABASE_URL")
    token = os.environ.get("TURSO_AUTH_TOKEN")
    if not url:
        raise SystemExit("TURSO_DATABASE_URL is not set")
    remote = libsql.connect(database=url, auth_token=token)

    # Use the current local schema (including migrations) as the template.
    old = sqlite3.connect(str(OLD_DB))
    schema_rows = old.execute(
        "SELECT type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' "
        "ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END"
    ).fetchall()
    old.close()

    local = sqlite3.connect(str(out))
    local.execute("PRAGMA foreign_keys=OFF")
    for _, sql in schema_rows:
        local.execute(sql)
    local.commit()

    for table in TABLES:
        cols = [r[1] for r in local.execute(f"PRAGMA table_info({table})").fetchall()]
        if not cols:
            print(f"  !! local table missing: {table}")
            continue
        rows = remote.execute(f"SELECT {', '.join(cols)} FROM {table}").fetchall()
        if rows:
            placeholders = ",".join("?" * len(cols))
            local.executemany(
                f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({placeholders})",
                rows,
            )
        local.commit()
        print(f"  {table}: {len(rows)}")

    local.execute("PRAGMA foreign_keys=ON")
    local.commit()
    local.execute("VACUUM")
    local.close()
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
