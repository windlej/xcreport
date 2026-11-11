#!/usr/bin/env python3
"""
importer/audit_schools.py — periodic sanity check on the schools table.

Compares every school in the DB against the canonical WA registry
(importer/statistics/wa-schools.json) and reports:

  1. WA-flagged schools not in the registry — the dangerous ones. Before the
     registry existed the CSV importer defaulted every new school to
     state='WA'/is_wa_school=1, so an out-of-state team at an open
     invitational could silently pollute rankings, speed ratings, and WA
     pages. This section surfaces those.
  2. OOS-flagged schools that ARE in the registry — a real WA school that was
     mistakenly created out-of-state (immune to rankings, but missing from WA
     pages).
  3. Out-of-state schools with no state set (state = '') — they render as
     'OOS' on the site; fill in the real state so the badge is useful.
  4. Registry names with no matching DB school — mostly name-format drift
     between the registry and how a school is actually stored.

Read-only by default. Pass --fix to write the obviously-safe corrections:
section 2 -> is_wa_school=1 / state='WA'; section 1 -> is_wa_school=0 with
state cleared (the real state has to be set manually). --fix also clears any
speed_rating still attached to an out-of-state result, so a mislabeled
invitational team disappears from the leaderboard immediately instead of
waiting for the next full ratings recompute. Runs against Turso when
TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, else the local
data/xcreport.db — same as the importer.

Usage:
  python audit_schools.py                     # report only
  python audit_schools.py --fix               # apply safe corrections
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from import_csv import _defluff, _load_wa_registry


def main():
    p = argparse.ArgumentParser(description="Audit the schools table against the WA registry.")
    p.add_argument("--fix", action="store_true", help="apply safe is_wa_school corrections (default: report only)")
    args = p.parse_args()

    conn = db.connect()
    registry_keys = _load_wa_registry()

    schools = conn.execute(
        """SELECT s.id, s.name, s.state, s.is_wa_school,
                  (SELECT COUNT(*) FROM results r WHERE r.school_id = s.id) AS results
           FROM schools s ORDER BY s.name"""
    ).fetchall()

    wa_not_in_reg = []   # is_wa_school=1, name not in registry -> suspected OOS
    oos_in_reg = []      # is_wa_school=0, name in registry -> suspected WA
    oos_no_state = []    # is_wa_school=0 and state blank
    db_keys = set()

    for (sid, name, state, is_wa, results) in schools:
        key = _defluff(name)
        db_keys.add(key)
        in_reg = key in registry_keys
        if is_wa and not in_reg:
            wa_not_in_reg.append((sid, name, state, is_wa, results))
        elif not is_wa and in_reg:
            oos_in_reg.append((sid, name, state, is_wa, results))
        if not is_wa and not (state or "").strip():
            oos_no_state.append((sid, name, state, is_wa, results))

    missing_from_db = sorted(registry_keys - db_keys)

    def printable(row):
        sid, name, state, is_wa, results = row
        return f"  {name:<46} {str(state or '?') if not is_wa else 'WA':>3}  {results:>3} result(s)  (school #{sid})"

    print(f"\n=== WA registry audit ({len(schools)} schools in DB, {len(registry_keys)} registry names) ===\n")

    print(f"[1] WA-flagged NOT in registry — suspected out-of-state ({len(wa_not_in_reg)}):")
    for r in wa_not_in_reg:
        print(printable(r))
    if not wa_not_in_reg:
        print("  (none)")

    print(f"\n[2] OOS-flagged but IN registry — suspected WA ({len(oos_in_reg)}):")
    for r in oos_in_reg:
        print(printable(r))
    if not oos_in_reg:
        print("  (none)")

    print(f"\n[3] Out-of-state with no state set ({len(oos_no_state)}):")
    for r in oos_no_state:
        print(printable(r))
    if not oos_no_state:
        print("  (none)")

    print(f"\n[4] Registry names with no matching DB school ({len(missing_from_db)}):")
    for key in missing_from_db[:60]:
        print(f"  {key}")
    if len(missing_from_db) > 60:
        print(f"  ... and {len(missing_from_db) - 60} more")
    if not missing_from_db:
        print("  (none)")

    if not args.fix:
        print("\nRead-only run — pass --fix to apply the section 1/2 corrections.")
        return

    n = 0
    for row in oos_in_reg:
        sid, name, state, is_wa, results = row
        conn.execute("UPDATE schools SET is_wa_school = 1, state = 'WA' WHERE id = ?", (sid,))
        print(f"  FIXED '{name}' -> WA (in registry but was flagged out-of-state)")
        n += 1
    for row in wa_not_in_reg:
        sid, name, state, is_wa, results = row
        conn.execute("UPDATE schools SET is_wa_school = 0, state = '' WHERE id = ?", (sid,))
        print(f"  FIXED '{name}' -> out-of-state, state cleared (not in registry; set the real state manually)")
        n += 1
    conn.commit()

    # The speed-rating pipeline used to rate every school. Clear ratings that
    # were computed while these schools were mislabeled WA so the leaderboard
    # is clean immediately instead of waiting for the next full recompute.
    stale = conn.execute(
        """SELECT COUNT(*) FROM results
           WHERE speed_rating IS NOT NULL
             AND school_id IN (SELECT id FROM schools WHERE is_wa_school = 0)"""
    ).fetchone()[0]
    if stale:
        conn.execute(
            """UPDATE results SET speed_rating = NULL
               WHERE speed_rating IS NOT NULL
                 AND school_id IN (SELECT id FROM schools WHERE is_wa_school = 0)"""
        )
        conn.commit()
        print(f"Cleared {stale} out-of-state speed rating(s).")

    print(f"\nApplied {n} correction(s). Re-run without --fix to see what remains.")


if __name__ == "__main__":
    main()